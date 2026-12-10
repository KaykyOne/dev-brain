import "server-only";

import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, sql } from "drizzle-orm";

import { db } from "@/db";
import { agentTaskAttachments, agentTaskMessages, agentTasks, projects, vpsProjectWork, vpsTaskRuns, vpsTaskSessions, type AgentTask } from "@/db/schema";
import { logActivity } from "@/lib/activity";
import { fail, type ActionResult } from "@/lib/action-result";
import { notify } from "@/lib/notifications";
import type { VpsSettings } from "@/lib/validations/vps-execution";
import type { ChangedRepository, CreateTaskValues, EditTaskValues, TaskCommand, TaskProgress, VpsWorkspace } from "@/lib/validations/task";

/** Sem sinal de vida do executor por este tempo, a tarefa em execução é dada como falha. */
import { recordNativeProgress, startNativeRun, type NativeRun } from "@/lib/vps-agents/native-runs";
import { failPublicationDraft, findDrafting, finishPublicationDraft } from "@/lib/vps-agents/publication-draft";
import { queueNativeFollowUp, vpsFollowUp } from "@/lib/vps-agents/session-queue";
const STALE_AFTER_MS = 2 * 60_000;

export type AttachmentInfo = { id: string; name: string; mimeType: string; size: number };

/** Formato público (API e painel). Datas em ISO para atravessar JSON e a fronteira servidor/cliente. */
export type TaskView = {
  id: string;
  project: string;
  projectName: string;
  title: string;
  prompt: string;
  agent: AgentTask["agent"];
  branchMode: AgentTask["branchMode"];
  branch: string | null;
  baseBranch: string | null;
  status: AgentTask["status"];
  position: number;
  source: string;
  runner: string | null;
  resultBranch: string | null;
  vpsBranchName?: string | null;
  vpsSettings?: VpsSettings | null;
  changedRepositories: ChangedRepository[] | null;
  pullRequests: AgentTask["pullRequests"];
  prRequest: AgentTask["prRequest"];
  activity: AgentTask["activity"];
  summary: string | null;
  error: string | null;
  committed: boolean;
  cancelRequested: boolean;
  createdAt: string;
  startedAt: string | null;
  heartbeatAt: string | null;
  finishedAt: string | null;
  attachments: AttachmentInfo[];
  planModel: string | null;
  execModel: string | null;
  planFirst: boolean;
  /** Há sessão do agente: dá para continuar a conversa (na máquina `runner`). */
  hasSession: boolean;
  /** Na fila como continuação de uma conversa (só a máquina `runner` pode executar). */
  isFollowUp: boolean;
  // Só no detalhe (getTask, claim):
  logTail?: string | null;
  plan?: string | null;
  sessionId?: string | null;
  vpsWorkspace?: VpsWorkspace | null;
  nativeRun?: NativeRun;
  publicationDraft?: boolean;
  publicationRevision?: { folder: string; baseSha: string; headSha: string };
  messages?: TaskMessageView[];
};

export type TaskMessageView = {
  id: string;
  role: "user" | "agent" | "plan";
  content: string;
  model: string | null;
  /** Quem respondeu, ou para quem o pedido foi (muda ao trocar de executor). Nulo em mensagens antigas. */
  agent: AgentName | null;
  /** Ao trocar de executor, o usuário pediu para levar o contexto. */
  loadContext: boolean;
  createdAt: string;
};

type AgentName = AgentTask["agent"];
type TaskDestination = AgentTask["destination"];

type NewAttachment = { name: string; mimeType: string; content: Buffer };

const iso = (date: Date | null) => (date ? date.toISOString() : null);

const taskHref = (destination: TaskDestination, id: string) =>
  destination === "vps" ? `/agents/${id}` : `/tasks?task=${id}`;

function toView(
  row: AgentTask,
  project: { slug: string; name: string },
  attachments: AttachmentInfo[],
  withLog = false,
): TaskView {
  return {
    id: row.id,
    project: project.slug,
    projectName: project.name,
    title: row.title,
    prompt: row.prompt,
    agent: row.agent,
    branchMode: row.branchMode,
    branch: row.branch,
    baseBranch: row.baseBranch,
    status: row.status,
    position: row.position,
    source: row.source,
    runner: row.runner,
    resultBranch: row.resultBranch,
    ...(row.destination === "vps" ? { vpsBranchName: row.vpsBranchName, vpsSettings: row.vpsSettings } : {}),
    changedRepositories: row.changedRepositories,
    // A listagem não transporta descrições longas em cada polling; getTask entrega os textos completos.
    pullRequests: withLog ? row.pullRequests : row.pullRequests?.map(pr => ({ ...pr, body: "" })) ?? null,
    prRequest: row.prRequest,
    activity: row.activity,
    summary: row.summary,
    error: row.error,
    committed: row.committed,
    cancelRequested: !!row.cancelRequestedAt,
    createdAt: row.createdAt.toISOString(),
    startedAt: iso(row.startedAt),
    heartbeatAt: iso(row.heartbeatAt),
    finishedAt: iso(row.finishedAt),
    attachments,
    planModel: row.planModel,
    execModel: row.execModel,
    planFirst: row.planFirst,
    hasSession: !!row.sessionId,
    // Na fila e já executada por alguma máquina: é uma continuação (inclusive a que troca de executor, sem sessão).
    isFollowUp: row.status === "queued" && !!row.runner,
    ...(withLog ? { logTail: row.logTail, plan: row.plan, sessionId: row.sessionId, ...(row.destination === "vps" ? { vpsWorkspace: row.vpsWorkspace } : {}) } : {}),
  };
}

async function messagesFor(taskId: string): Promise<TaskMessageView[]> {
  const rows = await db
    .select()
    .from(agentTaskMessages)
    .where(eq(agentTaskMessages.taskId, taskId))
    .orderBy(asc(agentTaskMessages.createdAt));
  return rows.map((m) => ({
    id: m.id,
    role: m.role,
    content: m.content,
    model: m.model,
    agent: m.agent,
    loadContext: m.loadContext,
    createdAt: m.createdAt.toISOString(),
  }));
}

async function attachmentsFor(taskIds: string[]): Promise<Map<string, AttachmentInfo[]>> {
  const map = new Map<string, AttachmentInfo[]>();
  if (taskIds.length === 0) return map;
  const rows = await db
    .select({
      id: agentTaskAttachments.id,
      taskId: agentTaskAttachments.taskId,
      name: agentTaskAttachments.name,
      mimeType: agentTaskAttachments.mimeType,
      size: agentTaskAttachments.size,
    })
    .from(agentTaskAttachments)
    .where(inArray(agentTaskAttachments.taskId, taskIds))
    .orderBy(asc(agentTaskAttachments.createdAt));
  for (const { taskId, ...info } of rows) {
    map.set(taskId, [...(map.get(taskId) ?? []), info]);
  }
  return map;
}

/** Marca como falha as tarefas cujo executor sumiu (VS Code fechado, máquina desligada) e avisa no sino. */
async function reapStaleTasks(ownerId: string, destination: TaskDestination) {
  const cutoff = new Date(Date.now() - STALE_AFTER_MS);
  const reaped = await db.transaction(async (tx) => {
    const drafting = destination === "vps" ? sql`exists (
      select 1 from ${vpsProjectWork} where ${vpsProjectWork.taskId} = ${agentTasks.id} and ${vpsProjectWork.status} = 'drafting'
    )` : sql`false`;
    const reaped = await tx
      .update(agentTasks)
      .set({
        status: sql`case when ${drafting} then 'done'::task_status when ${agentTasks.cancelRequestedAt} is not null then 'cancelled'::task_status else 'failed'::task_status end`,
        error: sql`case when ${drafting} then ${agentTasks.error} else ${destination === "vps"
          ? "O executor da VPS parou de responder." : "O executor parou de responder (VS Code fechado ou máquina desligada)."} end`,
        finishedAt: sql`case when ${drafting} then ${agentTasks.finishedAt} else now() end`,
      })
      .where(and(eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, destination), eq(agentTasks.status, "running"), lt(agentTasks.heartbeatAt, cutoff)))
      .returning({ id: agentTasks.id, projectId: agentTasks.projectId, title: agentTasks.title, status: agentTasks.status, runner: agentTasks.runner });

    if (destination === "vps" && reaped.length) {
      for (const task of reaped) {
        if (task.status === "done") {
          const job = await findDrafting(tx, task.id);
          if (job) await failPublicationDraft(tx, job, "O executor da VPS parou de responder.", new Date());
        }
        await tx.update(vpsTaskSessions).set({ status: "failed", error: "O executor da VPS parou de responder." })
          .where(and(eq(vpsTaskSessions.taskId, task.id), eq(vpsTaskSessions.status, "starting")));
        await tx.update(vpsTaskRuns).set({ status: task.status === "done" ? "failed" : task.status, finishedAt: new Date(), error: "O executor da VPS parou de responder." })
          .where(and(eq(vpsTaskRuns.taskId, task.id), eq(vpsTaskRuns.status, "running")));
      }
    }

    return reaped;
  });

  for (const task of reaped.filter((t) => t.status === "failed")) {
    await notify({
      ownerId,
      projectId: task.projectId,
      kind: "task.failed",
      title: `Tarefa falhou: ${task.title}`,
      body: `O executor${task.runner ? ` (${task.runner})` : ""} parou de responder.`,
      href: taskHref(destination, task.id),
    });
  }
}

export async function listTasks(
  ownerId: string,
  { projects: slugs, status, limit = 200, destination = "vscode" }: {
    projects?: string[];
    status?: AgentTask["status"];
    limit?: number;
    destination?: TaskDestination;
  } = {},
): Promise<TaskView[]> {
  await reapStaleTasks(ownerId, destination);

  const rows = await db
    .select({ task: agentTasks, project: { slug: projects.slug, name: projects.name } })
    .from(agentTasks)
    .innerJoin(projects, eq(projects.id, agentTasks.projectId))
    .where(and(eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, destination), slugs?.length ? inArray(projects.slug, slugs) : undefined,
      status ? eq(agentTasks.status, status) : undefined))
    // Fila e execução primeiro (na ordem da fila); depois as finalizadas, das mais recentes.
    .orderBy(
      sql`case when ${agentTasks.status} = 'running' then 0 when ${agentTasks.status} = 'queued' then 1 when ${agentTasks.prRequest}->>'status' in ('pending', 'processing') then 2 else 3 end`,
      asc(sql`case when ${agentTasks.status} in ('running', 'queued') then ${agentTasks.position} end`),
      desc(sql`coalesce(${agentTasks.finishedAt}, ${agentTasks.createdAt})`),
    )
    .limit(limit);

  const attachments = await attachmentsFor(rows.map((r) => r.task.id));
  return rows.map((r) => toView(r.task, r.project, attachments.get(r.task.id) ?? []));
}

export async function getTask(ownerId: string, id: string, destination: TaskDestination = "vscode", includeMessages = true): Promise<TaskView | null> {
  const [row] = await db
    .select({ task: agentTasks, project: { slug: projects.slug, name: projects.name } })
    .from(agentTasks)
    .innerJoin(projects, eq(projects.id, agentTasks.projectId))
    .where(and(eq(agentTasks.id, id), eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, destination)))
    .limit(1);
  if (!row) return null;
  const [attachments, messages] = await Promise.all([attachmentsFor([id]), includeMessages ? messagesFor(id) : []]);
  return { ...toView(row.task, row.project, attachments.get(id) ?? [], true), messages };
}

export async function createTask({
  ownerId,
  values,
  attachments,
  source,
  destination = "vscode",
  vpsSettings,
}: {
  ownerId: string;
  values: CreateTaskValues;
  attachments: NewAttachment[];
  source: string;
  destination?: TaskDestination;
  vpsSettings?: VpsSettings;
}): Promise<ActionResult<TaskView>> {
  const [project] = await db
    .select({ id: projects.id, slug: projects.slug, name: projects.name, active: projects.active })
    .from(projects)
    .where(and(eq(projects.ownerId, ownerId), eq(projects.slug, values.project)))
    .limit(1);

  if (!project) return fail("Dados inválidos", { project: ["Projeto não encontrado"] });
  if (!project.active) return fail("Dados inválidos", { project: ["Projeto desativado: reative-o para cadastrar tarefas"] });

  const task = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(agentTasks)
      .values({
        ownerId,
        projectId: project.id,
        title: values.title,
        prompt: values.prompt,
        agent: values.agent,
        destination,
        branchMode: values.branchMode,
        branch: values.branch || null,
        baseBranch: values.branchMode === "new" ? values.baseBranch || null : null,
        planModel: values.planModel || null,
        execModel: values.execModel || null,
        planFirst: values.planFirst,
        vpsSettings,
        position: Date.now(),
        source,
      })
      .returning();

    const saved = attachments.length
      ? await tx
          .insert(agentTaskAttachments)
          .values(attachments.map((file) => ({ taskId: row.id, name: file.name, mimeType: file.mimeType, size: file.content.length, content: file.content })))
          .returning({
            id: agentTaskAttachments.id,
            name: agentTaskAttachments.name,
            mimeType: agentTaskAttachments.mimeType,
            size: agentTaskAttachments.size,
          })
      : [];

    return toView(row, project, saved);
  });

  await logActivity({
    action: "task.created",
    actorId: ownerId,
    projectId: project.id,
    metadata: { title: values.title, agent: values.agent, source },
  });

  return { ok: true, data: task };
}

/**
 * Reivindica a próxima tarefa da fila dos projetos informados, de forma atômica (duas máquinas nunca pegam a mesma).
 * Não libera uma tarefa cuja branch já está em execução no mesmo projeto.
 */
export async function claimNextTask(
  ownerId: string,
  slugs: string[],
  runner: string,
  destination: TaskDestination = "vscode",
  agents?: AgentName[],
  vpsFollowUps = false,
  nativeSessions = false,
  publicationDrafts = false,
  executionV2 = false,
): Promise<TaskView | null> {
  await reapStaleTasks(ownerId, destination);

  const claimed = await db.transaction(async (tx) => {
    // Locks de linhas diferentes com SKIP LOCKED não serializam tarefas da mesma branch.
    // Um claim por conta reavalia os conflitos depois que o claim concorrente confirmou o status running.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ownerId}, 0))`);
    if (destination === "vps") {
      const [running] = await tx.select({ id: agentTasks.id }).from(agentTasks)
        .where(and(eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, "vps"), eq(agentTasks.status, "running")))
        .limit(1);
      if (running) return null;
    }
    const [next] = await tx
      .select({ id: agentTasks.id })
      .from(agentTasks)
      .innerJoin(projects, eq(projects.id, agentTasks.projectId))
      .where(
        and(
          eq(agentTasks.ownerId, ownerId),
          eq(agentTasks.status, "queued"),
          eq(agentTasks.destination, destination),
          agents ? inArray(agentTasks.agent, agents) : undefined,
          destination === "vps" && !executionV2 ? isNull(agentTasks.vpsSettings) : undefined,
          destination === "vps" && !publicationDrafts ? sql`not exists (
            select 1 from vps_project_work job where job.task_id = ${agentTasks.id} and job.status = 'drafting'
          )` : undefined,
          inArray(projects.slug, slugs),
          eq(projects.active, true),
          // Continuação de conversa: a sessão do agente só existe na máquina que executou.
          sql`(${agentTasks.runner} is null or ${agentTasks.runner} = ${runner} or (${destination === "vps" && vpsFollowUps} and ${agentTasks.runner} = ${vpsFollowUp}))`,
          sql`not exists (
            select 1 from agent_tasks r
            where r.project_id = ${agentTasks.projectId}
              and r.destination = ${agentTasks.destination}
              and r.status = 'running'
              and (r.branch in (${agentTasks.branch}, ${agentTasks.resultBranch})
                or r.result_branch in (${agentTasks.branch}, ${agentTasks.resultBranch}))
          )`,
        ),
      )
      .orderBy(asc(agentTasks.position))
      .limit(1)
      .for("update", { of: agentTasks, skipLocked: true });

    if (!next) return null;

    const now = new Date();
    const drafting = destination === "vps" ? await findDrafting(tx, next.id) : undefined;
    const [row] = await tx
      .update(agentTasks)
      .set({
        status: "running",
        runner,
        startedAt: now,
        heartbeatAt: now,
        ...(drafting ? {} : { finishedAt: null, error: null, summary: null }),
        logTail: null,
        cancelRequestedAt: null,
      })
      .where(eq(agentTasks.id, next.id))
      .returning();
    const nativeRun = destination === "vps" && nativeSessions ? await startNativeRun(tx, row, runner, now) : undefined;
    const repo = drafting && row.changedRepositories?.find(({ workspace }) => workspace?.bindingId === drafting.bindingId);
    const publicationRevision = repo?.workspace && { folder: repo.path, baseSha: repo.workspace.baseSha, headSha: repo.workspace.headSha };
    return { id: row.id, nativeRun, publicationDraft: !!drafting, publicationRevision };
  });

  if (!claimed) return null;
  const task = await getTask(ownerId, claimed.id, destination, !claimed.nativeRun);
  return task ? { ...task, nativeRun: claimed.nativeRun, publicationDraft: claimed.publicationDraft, publicationRevision: claimed.publicationRevision } : null;
}

/**
 * Progresso enviado pelo executor que reivindicou a tarefa. Retorna se o usuário pediu para cancelar,
 * ou null se a tarefa não está (mais) em execução por este executor.
 */
export async function reportProgress(
  ownerId: string,
  id: string,
  progress: TaskProgress,
  destination: TaskDestination = "vscode",
): Promise<{ cancelRequested: boolean } | null> {
  const final = progress.status !== "running";
  const now = new Date();

  const outcomeRow = await db.transaction(async (tx) => {
    const [before] = await tx
      .select({ plan: agentTasks.plan, cancelRequestedAt: agentTasks.cancelRequestedAt })
      .from(agentTasks)
      .where(and(eq(agentTasks.id, id), eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, destination), eq(agentTasks.runner, progress.runner), eq(agentTasks.status, "running")))
      .limit(1)
      .for("update");
    if (!before) return null;
    const drafting = destination === "vps" ? await findDrafting(tx, id) : undefined;
    const received = final && destination === "vps" && before.cancelRequestedAt ? { ...progress, status: "cancelled" as const } : progress;
    const native = destination === "vps" ? await recordNativeProgress(tx, id, received, now,
      drafting && final ? (value) => finishPublicationDraft(tx, id, drafting, value, now) : undefined) : null;
    if (destination === "vps" && !native) return null;
    const outcome = native?.outcome ?? received;
    const { status } = outcome;

    const [row] = await tx
      .update(agentTasks)
      .set({
        heartbeatAt: now,
        ...(progress.resultBranch ? { resultBranch: progress.resultBranch } : {}),
        ...(progress.logTail !== undefined ? { logTail: progress.logTail } : {}),
        ...(!drafting && progress.committed !== undefined ? { committed: progress.committed } : {}),
        ...(!drafting && progress.changedRepositories !== undefined ? { changedRepositories: progress.changedRepositories } : {}),
        ...(progress.pullRequests !== undefined ? { pullRequests: progress.pullRequests } : {}),
        ...(progress.activity !== undefined ? { activity: progress.activity } : {}),
        ...(progress.sessionId ? { sessionId: progress.sessionId } : {}),
        ...(destination === "vps" && progress.vpsWorkspace ? { vpsWorkspace: sql`coalesce(${agentTasks.vpsWorkspace}, ${JSON.stringify(progress.vpsWorkspace)}::jsonb)` } : {}),
        ...(progress.plan ? { plan: progress.plan } : {}),
        ...(final
          ? drafting ? { status: "done" as const } : {
              status,
              finishedAt: now,
              summary: status === "cancelled" && destination === "vps" ? null : progress.summary ?? null,
              error: status === "failed" || (status === "cancelled" && destination === "vscode") ? progress.error ?? null : null,
            }
          : {}),
      })
      .where(
        and(
          eq(agentTasks.id, id),
          eq(agentTasks.ownerId, ownerId),
          eq(agentTasks.destination, destination),
          eq(agentTasks.runner, progress.runner),
          eq(agentTasks.status, "running"),
        ),
      )
      .returning();

    if (!row) return null;

    // Conversa: o plano (uma vez) e a resposta do agente ao fim de cada execução.
    if (progress.plan && progress.plan !== before?.plan) {
      await tx.insert(agentTaskMessages).values({ taskId: id, role: "plan", vpsSessionId: native?.sessionId, content: progress.plan, model: row.planModel, agent: row.agent, createdAt: now });
    }
    if (final) {
      const content = status === "done" ? outcome.summary || "Concluído."
        : status === "cancelled" ? "Execução cancelada."
        : `Falhou: ${outcome.error ?? "erro desconhecido"}`;
      const [lastUser] = await tx.select({ model: agentTaskMessages.model }).from(agentTaskMessages)
        .where(and(eq(agentTaskMessages.taskId, id), eq(agentTaskMessages.role, "user")))
        .orderBy(desc(agentTaskMessages.createdAt)).limit(1);
      await tx.insert(agentTaskMessages).values({ taskId: id, role: "agent", content, vpsSessionId: native?.sessionId,
        model: native?.model || lastUser?.model || row.execModel, agent: row.agent, createdAt: new Date(now.getTime() + 1) });
    }

    return { row, drafting };
  });
  if (!outcomeRow) return null;
  const { row, drafting } = outcomeRow;

  if (final && !drafting && row.status !== "cancelled") {
    const ok = row.status === "done";
    await notify({
      ownerId,
      projectId: row.projectId,
      kind: ok ? "task.done" : "task.failed",
      title: ok ? `Tarefa concluída: ${row.title}` : `Tarefa falhou: ${row.title}`,
      body: (ok ? row.summary : row.error)?.slice(0, 300) ?? "",
      href: taskHref(destination, row.id),
    });
  }

  return { cancelRequested: !!row.cancelRequestedAt };
}

export async function runTaskCommand(
  ownerId: string,
  id: string,
  command: TaskCommand,
  destination: TaskDestination = "vscode",
): Promise<ActionResult> {
  return db.transaction(async (tx) => {
    const [task] = await tx
      .select()
      .from(agentTasks)
      .where(and(eq(agentTasks.id, id), eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, destination)))
      .limit(1)
      .for("update");
    if (!task) return fail("Tarefa não encontrada");

    if (command === "cancel") {
      if (task.status === "queued") {
        const drafting = destination === "vps" ? await findDrafting(tx, id) : undefined;
        if (drafting) {
          await failPublicationDraft(tx, drafting, "A geração da descrição foi cancelada.", new Date());
          await tx.update(agentTasks).set({ status: "done" }).where(eq(agentTasks.id, id));
          return { ok: true, data: undefined };
        }
        if (destination === "vps") await tx.update(vpsTaskSessions).set({ status: "failed", error: "A abertura da sessão foi cancelada." })
          .where(and(eq(vpsTaskSessions.taskId, id), eq(vpsTaskSessions.status, "starting")));
        await tx.update(agentTasks).set({ status: "cancelled", finishedAt: new Date() }).where(eq(agentTasks.id, id));
      } else if (task.status === "running") {
        // O executor vê o pedido no próximo sinal de vida e interrompe o agente.
        await tx.update(agentTasks).set({ cancelRequestedAt: new Date() }).where(eq(agentTasks.id, id));
      } else {
        return fail("A tarefa já terminou");
      }
      return { ok: true, data: undefined };
    }

    if (task.prRequest?.status === "processing" || task.prRequest?.status === "pending") return fail("Finalize ou cancele o pedido de PR antes de executar novamente");
    if (command === "retry") {
      if (destination === "vps") return fail("Continue a sessão ativa ou use Nova conversa com contexto.");
      if (task.status === "queued" || task.status === "running") return fail("A tarefa ainda está na fila ou em execução");
      const continueOn = task.resultBranch;
      await tx
        .update(agentTasks)
        .set({
          status: "queued",
          position: Date.now(),
          runner: task.resultBranch ? task.runner : null,
          pullRequests: null,
          prRequest: null,
          activity: null,
          summary: null,
          error: null,
          logTail: null,
          committed: false,
          startedAt: null,
          heartbeatAt: null,
          finishedAt: null,
          cancelRequestedAt: null,
          // Rodar de novo começa uma conversa nova.
          sessionId: null,
          plan: null,
          // Continua na branch em que o trabalho ficou.
          ...(continueOn ? { branchMode: "existing" as const, branch: continueOn } : {}),
        })
        .where(eq(agentTasks.id, id));
      await tx.delete(agentTaskMessages).where(eq(agentTaskMessages.taskId, id));
      return { ok: true, data: undefined };
    }

    // up / down: troca de posição com a vizinha na fila do mesmo projeto.
    if (task.status !== "queued") return fail("Só tarefas na fila podem mudar de posição");
    const up = command === "up";
    const [neighbor] = await tx
      .select({ id: agentTasks.id, position: agentTasks.position })
      .from(agentTasks)
      .where(
        and(
          eq(agentTasks.ownerId, ownerId),
          eq(agentTasks.projectId, task.projectId),
          eq(agentTasks.destination, destination),
          eq(agentTasks.status, "queued"),
          ne(agentTasks.id, id),
          up ? lt(agentTasks.position, task.position) : gt(agentTasks.position, task.position),
        ),
      )
      .orderBy(up ? desc(agentTasks.position) : asc(agentTasks.position))
      .limit(1);
    if (!neighbor) return { ok: true, data: undefined };

    await tx.transaction(async (tx) => {
      await tx.update(agentTasks).set({ position: neighbor.position }).where(eq(agentTasks.id, id));
      await tx.update(agentTasks).set({ position: task.position }).where(eq(agentTasks.id, neighbor.id));
    });
    return { ok: true, data: undefined };
  });
}
/**
 * Guarda a mensagem e devolve a tarefa à fila. Na extensão, a sessão depende da máquina.
 * Na VPS, a continuação usa o histórico e o checkout persistente.
 */
export async function addFollowUp(
  ownerId: string,
  id: string,
  { content, model, agent, loadContext, sessionId }: { content: string; model: string; agent?: AgentName; loadContext?: boolean; sessionId?: string },
  destination: TaskDestination = "vscode",
): Promise<ActionResult> {
  if (destination === "vps") return queueNativeFollowUp(ownerId, id, { content, model, agent, sessionId });
  return db.transaction(async (tx) => {
    const [task] = await tx
      .select({ status: agentTasks.status, sessionId: agentTasks.sessionId, resultBranch: agentTasks.resultBranch, agent: agentTasks.agent, prRequest: agentTasks.prRequest })
      .from(agentTasks)
      .where(and(eq(agentTasks.id, id), eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, destination)))
      .limit(1)
      .for("update");
    if (!task) return fail("Tarefa não encontrada");
    if (task.status === "queued" || task.status === "running") return fail("Aguarde a execução atual terminar");
    if (task.prRequest?.status === "processing" || task.prRequest?.status === "pending") return fail("Finalize ou cancele o pedido de PR antes de continuar");
    // Trocar de executor abre uma sessão nova no outro agente: as sessões não passam de uma CLI para a outra.
    const switching = !!agent && agent !== task.agent;
    if (!switching && !task.sessionId) return fail("Esta execução não deixou sessão para continuar. Troque de executor ou use Rodar de novo.");

    await tx.insert(agentTaskMessages).values({
      taskId: id,
      role: "user",
      content,
      model: model || null,
      agent: switching ? agent : task.agent,
      loadContext: switching && !!loadContext,
    });
    await tx.update(agentTasks).set({
      status: "queued",
      position: Date.now(),
      summary: null,
      error: null,
      logTail: null,
      startedAt: null,
      heartbeatAt: null,
      finishedAt: null,
      cancelRequestedAt: null,
      ...(task.resultBranch ? { branchMode: "existing" as const, branch: task.resultBranch } : {}),
      prRequest: null,
      activity: null,
      // Ao trocar de agente, a sessão e os modelos anteriores deixam de valer.
      ...(switching ? { agent, sessionId: null, planModel: null, execModel: model || null } : {}),
    }).where(eq(agentTasks.id, id));
    return { ok: true, data: undefined };
  });
}

/** Salva correções sem executar: exige tarefa encerrada com erro ou cancelada, sob o mesmo lock do claim. */
export async function editTask(ownerId: string, id: string, values: EditTaskValues, destination: TaskDestination = "vscode"): Promise<ActionResult> {
  return db.transaction(async (tx) => {
    const [task] = await tx.select({ status: agentTasks.status }).from(agentTasks)
      .where(and(eq(agentTasks.id, id), eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, destination)))
      .limit(1).for("update");
    if (!task) return fail("Tarefa não encontrada");
    if (task.status !== "failed" && task.status !== "cancelled") {
      return fail("Só é possível editar tarefas com falha ou canceladas. Interrompa a execução e aguarde ela terminar.");
    }
    await tx.update(agentTasks).set({ ...values, planModel: values.planModel || null,
      execModel: values.execModel || null, plan: null, sessionId: null,
    }).where(eq(agentTasks.id, id));
    return { ok: true, data: undefined };
  });
}

export async function deleteTask(ownerId: string, id: string): Promise<ActionResult> {
  const [row] = await db
    .delete(agentTasks)
    .where(and(eq(agentTasks.id, id), eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, "vscode"), ne(agentTasks.status, "running"), sql`coalesce(${agentTasks.prRequest}->>'status', '') not in ('pending', 'processing')`))
    .returning({ id: agentTasks.id });
  return row ? { ok: true, data: undefined } : fail("Tarefa não encontrada ou em execução");
}

/** Remove as tarefas concluídas e canceladas dos projetos informados (ou de todos). */
export async function clearFinishedTasks(ownerId: string, slugs?: string[]): Promise<number> {
  const projectFilter = slugs?.length
    ? inArray(
        agentTasks.projectId,
        db.select({ id: projects.id }).from(projects).where(and(eq(projects.ownerId, ownerId), inArray(projects.slug, slugs))),
      )
    : undefined;
  const rows = await db
    .delete(agentTasks)
    .where(and(eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, "vscode"), inArray(agentTasks.status, ["done", "cancelled"]), projectFilter, sql`coalesce(${agentTasks.prRequest}->>'status', '') not in ('pending', 'processing')`))
    .returning({ id: agentTasks.id });
  return rows.length;
}

export async function getAttachment(ownerId: string, taskId: string, attachmentId: string) {
  const [row] = await db
    .select({
      name: agentTaskAttachments.name,
      mimeType: agentTaskAttachments.mimeType,
      content: agentTaskAttachments.content,
    })
    .from(agentTaskAttachments)
    .innerJoin(agentTasks, eq(agentTasks.id, agentTaskAttachments.taskId))
    .where(
      and(
        eq(agentTaskAttachments.id, attachmentId),
        eq(agentTaskAttachments.taskId, taskId),
        eq(agentTasks.ownerId, ownerId),
        eq(agentTasks.destination, "vscode"),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Projetos da conta, para o seletor do painel. */
export async function listTaskProjects(ownerId: string) {
  return db
    .select({ slug: projects.slug, name: projects.name, defaultBranch: projects.defaultBranch, active: projects.active })
    .from(projects)
    .where(eq(projects.ownerId, ownerId))
    .orderBy(asc(projects.name));
}

export const hasActiveTasks = (tasks: TaskView[]) => tasks.some((t) => t.status === "running" || t.status === "queued");

