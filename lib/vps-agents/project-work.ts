import "server-only";

import { and, asc, eq, inArray, lt, notInArray, ne, sql } from "drizzle-orm";
import type { z } from "zod";

import { db } from "@/db";
import { agentTaskMessages, agentTasks, vpsTaskSessions, vpsProjectWork as jobs } from "@/db/schema";
import { fail, type ActionResult } from "@/lib/action-result";
import { getTask } from "@/lib/tasks/service";
import { projectWorkWorkerAction } from "@/lib/validations/vps-project-work";
import { githubProjectBindings, isReadyGithubProject } from "./github";
import { publicationPrompt } from "./publication-draft";
import { lockVpsTask, vpsFollowUp, vpsQueueIssue } from "./session-queue";
import { parseQueuedDiff, taskDiffContext } from "./task-diff";
import { parseTaskFilePath, taskFileContext } from "./task-files";
import { failDownload } from "./download-relay";

const readLifetime = 5 * 60_000;
const claimLifetime = 10 * 60_000;

export async function readProjectWork(ownerId: string, { bindingId, kind, path, taskId, id }: {
  bindingId: string; kind: Exclude<typeof jobs.$inferInsert.kind, "pr">; path: string; taskId?: string; id?: string;
}) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${ownerId}), 19)`);
    const condition = and(eq(jobs.ownerId, ownerId), ne(jobs.kind, "pr"));
    await tx.delete(jobs).where(and(condition, lt(jobs.updatedAt, new Date(Date.now() - readLifetime))));
    const [active] = id ? [] : await tx.select({ id: jobs.id }).from(jobs).where(and(condition, eq(jobs.bindingId, bindingId),
      eq(jobs.kind, kind), eq(jobs.path, path), taskId ? eq(jobs.taskId, taskId) : undefined,
      inArray(jobs.status, kind === "diff" || kind === "patch" ? ["queued", "running", "done"] : ["queued", "running"]))).limit(1);
    if (active) return active.id;
    const [count] = await tx.select({ count: sql<number>`count(*)::int` }).from(jobs).where(condition);
    if (count.count >= 120) return null;
    const [job] = await tx.insert(jobs).values({ id, ownerId, bindingId, kind, path, taskId, status: "queued" }).returning({ id: jobs.id });
    return job.id;
  });
}

export async function getProjectWork(ownerId: string, id: string) {
  const [job] = await db.select().from(jobs).where(and(eq(jobs.ownerId, ownerId), eq(jobs.id, id))).limit(1);
  return job;
}

export async function discardDownload(ownerId: string, id: string) {
  await db.delete(jobs).where(and(eq(jobs.ownerId, ownerId), eq(jobs.id, id), inArray(jobs.kind, ["download", "taskDownload"])));
}

function previousBranchPublication(path: string) {
  if (!path) return undefined;
  try {
    const value = JSON.parse(path);
    if (typeof value?.branch === "string" && typeof value.sha === "string" && /^[a-f0-9]{40}$/.test(value.sha)) {
      return { branch: value.branch as string, sha: value.sha as string };
    }
  } catch { /* A publicação pode ter sido criada antes de guardar o nome da branch. */ }
}

export async function listTaskPublications(ownerId: string, taskId: string) {
  const rows = await db.select({ id: jobs.id, bindingId: jobs.bindingId, status: jobs.status, result: jobs.result, error: jobs.error, path: jobs.path })
    .from(jobs).where(and(eq(jobs.ownerId, ownerId), eq(jobs.taskId, taskId), eq(jobs.kind, "pr")));
  return rows.map(({ path, ...job }) => ({ ...job, previousBranch: previousBranchPublication(path)?.branch }));
}

async function publicationContext(ownerId: string, taskId: string, bindingId: string) {
  const [task, bindings] = await Promise.all([getTask(ownerId, taskId, "vps", false), githubProjectBindings(ownerId)]);
  if (task?.status !== "done") return null;
  const binding = bindings.find(({ slug, id }) => slug === task.project && id === bindingId);
  if (!binding?.profileId || !isReadyGithubProject(binding)) return null;
  const changed = task.changedRepositories?.find(({ path, workspace, branch }) =>
    path === binding.folder && workspace?.bindingId === bindingId && branch === `devbrain/${taskId}`);
  if (!changed?.workspace) return null;
  const repeated = bindings.some(({ id, slug, repository }) => id !== binding.id && slug === task.project
    && repository.toLowerCase() === binding.repository.toLowerCase());
  const repeatedChange = repeated && bindings.some((item) => item.id !== binding.id && item.slug === task.project
    && item.repository.toLowerCase() === binding.repository.toLowerCase()
    && task.changedRepositories?.some(({ workspace }) => workspace?.bindingId === item.id));
  if (task.vpsBranchName && repeatedChange) return null;
  const remoteBranch = task.vpsBranchName ?? (repeated ? `devbrain/${taskId}-${bindingId}` : `devbrain/${taskId}`);
  return { binding, publication: { ...changed.workspace, taskId, title: task.title, body: task.summary?.trim() || task.title,
    remoteBranch, namedBranch: task.vpsBranchName ?? undefined } };
}

export async function preparePublication(ownerId: string, taskId: string, bindingId: string,
  agents: Record<"claude" | "codex", boolean>): Promise<ActionResult> {
  const context = await publicationContext(ownerId, taskId, bindingId);
  if (!context) return fail("Confira o vínculo GitHub e as alterações do repositório.");
  return db.transaction(async (tx) => {
    const task = await lockVpsTask(tx, ownerId, taskId);
    if (task?.status !== "done" || (task.vpsBranchName ?? undefined) !== context.publication.namedBranch || !task.changedRepositories?.some(({ workspace }) =>
      workspace?.bindingId === bindingId && workspace.headSha === context.publication.headSha)) {
      return fail("A execução ou a revisão da tarefa mudou. Atualize a página.");
    }
    const issue = await vpsQueueIssue(tx, task);
    if (issue) return fail(issue);
    const [session] = await tx.select().from(vpsTaskSessions).where(and(eq(vpsTaskSessions.taskId, taskId),
      eq(vpsTaskSessions.status, "active"))).limit(1);
    if (!session?.nativeId) return fail("Abra uma sessão em Sessões → Nova conversa com contexto para gerar o PR.");
    if (!agents[session.agent]) return fail("Reconecte o agente desta conversa na aba Conexões.");
    const [job] = await tx.insert(jobs).values({ ownerId, taskId, bindingId, kind: "pr", status: "drafting" })
      .onConflictDoUpdate({
        target: [jobs.taskId, jobs.bindingId],
        targetWhere: sql`kind = 'pr'`,
        set: { status: "drafting", result: null, error: null, runner: null, updatedAt: new Date(),
          path: sql`case when ${jobs.path} = '' and ${jobs.result}->>'type' = 'published'
            and ${jobs.result}->>'publishSha' ~ '^[a-f0-9]{40}$'
            then jsonb_build_object('branch', ${context.publication.remoteBranch}::text, 'sha', ${jobs.result}->>'publishSha')::text
            else ${jobs.path} end` },
        setWhere: and(eq(jobs.ownerId, ownerId), sql`(${jobs.status} = 'failed' or (${jobs.status} = 'prepared' and ${!task.vpsBranchName}) or
          (${jobs.status} = 'done' and ${jobs.result}->>'publishSha' is distinct from ${context.publication.headSha}))`),
      }).returning({ id: jobs.id });
    if (!job) return fail("Já existe um PR ou uma revisão em andamento para este repositório.");
    const now = new Date();
    const { folder, repository, branch } = context.binding;
    await tx.insert(agentTaskMessages).values({ taskId, vpsSessionId: session.id, role: "user", agent: session.agent,
      content: publicationPrompt(folder, repository, context.publication.namedBranch, branch, task), createdAt: now });
    await tx.update(agentTasks).set({ status: "queued", position: now.getTime(), runner: vpsFollowUp,
      agent: session.agent, execModel: session.model, cancelRequestedAt: null }).where(eq(agentTasks.id, taskId));
    return { ok: true, data: undefined };
  });
}

export async function confirmPublication(ownerId: string, id: string, sha: string, branch: string) {
  const job = await getProjectWork(ownerId, id);
  const taskId = job?.taskId;
  if (!taskId || job?.result?.type !== "pr" || job.result.publishSha !== sha || job.result.branch !== branch) return false;
  const context = await publicationContext(ownerId, taskId, job.bindingId);
  if (context?.publication.headSha !== sha || context.publication.remoteBranch !== branch) return false;
  const legacyPublication = !context.publication.namedBranch && previousBranchPublication(job.path)?.branch === branch;
  if (!context.publication.namedBranch && !legacyPublication) return false;
  return db.transaction(async (tx) => {
    const [task] = await tx.select({ changed: agentTasks.changedRepositories, branchName: agentTasks.vpsBranchName }).from(agentTasks)
      .where(and(eq(agentTasks.id, taskId), eq(agentTasks.ownerId, ownerId), eq(agentTasks.status, "done"))).for("update");
    if (!task || (task.branchName ?? undefined) !== context.publication.namedBranch || !task.changed?.some(({ workspace }) =>
      workspace?.bindingId === job.bindingId && workspace.headSha === sha)) return false;
    const [queued] = await tx.update(jobs).set({ status: "pushQueued", updatedAt: new Date(), error: null, runner: null })
      .where(and(eq(jobs.id, id), eq(jobs.ownerId, ownerId), inArray(jobs.status, ["prepared", "pushFailed"]),
        sql`${jobs.result}->>'publishSha' = ${sha} and ${jobs.result}->>'branch' = ${branch}`)).returning({ id: jobs.id });
    return !!queued;
  });
}

export async function claimProjectWork(ownerId: string, runner: string, readOnly: boolean, taskDiff = false, namedBranches = false, repositoryFiles = false) {
  const job = await db.transaction(async (tx) => {
    const expired = new Date(Date.now() - claimLifetime);
    await tx.update(jobs).set({ status: "failed", runner: null, error: "A preparação expirou." })
      .where(and(eq(jobs.ownerId, ownerId), eq(jobs.status, "running"), lt(jobs.updatedAt, expired)));
    await tx.update(jobs).set({ status: "pushFailed", runner: null, error: "Confira o GitHub e confirme novamente para retomar." })
      .where(and(eq(jobs.ownerId, ownerId), eq(jobs.status, "pushing"),
        lt(jobs.updatedAt, expired)));
    const [row] = await tx.select().from(jobs).where(and(eq(jobs.ownerId, ownerId),
      taskDiff ? undefined : notInArray(jobs.kind, ["diff", "patch"]),
      repositoryFiles ? undefined : notInArray(jobs.kind, ["size", "download", "taskTree", "taskDownload"]),
      namedBranches ? undefined : sql`(${jobs.kind} <> 'pr' or not exists (
        select 1 from ${agentTasks} where ${agentTasks.id} = ${jobs.taskId} and ${agentTasks.vpsBranchName} is not null
      ))`,
      readOnly ? and(eq(jobs.status, "queued"), ne(jobs.kind, "pr")) : inArray(jobs.status, ["queued", "pushQueued"])))
      .orderBy(asc(jobs.updatedAt)).limit(1).for("update", { skipLocked: true });
    if (!row) return null;
    await tx.update(jobs).set({ runner, updatedAt: new Date(), status: row.status === "pushQueued" ? "pushing" : "running" })
      .where(eq(jobs.id, row.id));
    return row;
  });
  if (!job) return null;
  if (job.kind === "taskTree" || job.kind === "taskDownload") {
    const request = parseTaskFilePath(job.path);
    const context = request && job.taskId ? await taskFileContext(ownerId, job.taskId, request.folder) : null;
    if (context && request) return { id: job.id, kind: job.kind, path: request.path, taskFiles: context };
    await completeProjectWork(ownerId, { action: "projectWorkResult", id: job.id, runner,
      outcome: { type: "error", error: "Os arquivos desta tarefa estão indisponíveis." } });
    return null;
  }
  if (job.kind === "diff" || job.kind === "patch") {
    const request = parseQueuedDiff(job.path);
    const context = request && job.taskId ? await taskDiffContext(ownerId, job.taskId, request.folder) : null;
    if (context && request && context.revision === request.revision && context.bindingId === job.bindingId) {
      return { id: job.id, kind: job.kind, taskDiff: { ...context, file: request.file, previousPath: request.previousPath } };
    }
    await completeProjectWork(ownerId, { action: "projectWorkResult", id: job.id, runner,
      outcome: { type: "error", error: "A revisão da tarefa mudou. Abra as alterações novamente." } });
    return null;
  }
  const reading = job.kind !== "pr";
  const context = reading || !job.taskId ? null : await publicationContext(ownerId, job.taskId, job.bindingId);
  const binding = reading
    ? (await githubProjectBindings(ownerId, true)).find(({ id }) => id === job.bindingId)
    : context?.binding;
  if (!binding || !isReadyGithubProject(binding) || (!repositoryFiles && !binding.profileId)) {
    await completeProjectWork(ownerId, { action: "projectWorkResult", id: job.id, runner,
      outcome: { type: "error", error: "O vínculo ou o perfil do repositório está indisponível." } });
    return null;
  }
  const text = job.result?.type === "prText" || job.result?.type === "pr" ? job.result : undefined;
  if (text && text.publishSha !== context?.publication.headSha) {
    await completeProjectWork(ownerId, { action: "projectWorkResult", id: job.id, runner,
      outcome: { type: "error", error: "As alterações do repositório mudaram. Gere a descrição novamente." } });
    return null;
  }
  const publication = context && (text ? { ...context.publication, title: text.title, body: text.body } : context.publication);
  const previousPublication = job.kind === "pr" ? previousBranchPublication(job.path) : undefined;
  return { id: job.id, kind: job.kind, path: job.path, binding, publication, previousPublication,
    confirmation: job.status === "pushQueued" && job.result?.type === "pr" ? job.result : undefined };
}

export async function completeProjectWork(ownerId: string, input: z.infer<typeof projectWorkWorkerAction>) {
  const { id, runner, outcome } = input;
  const job = await getProjectWork(ownerId, id);
  if (job?.runner !== runner || !["running", "pushing"].includes(job.status)) return;
  const pushing = job.status === "pushing";
  if (outcome.type !== "error" && outcome.type !== (pushing ? "published" : job.kind)) return;
  const result = outcome.type === "error" ? job.result
    : outcome.type === "published" && job.result?.type === "pr" ? { ...outcome, publishSha: job.result.publishSha } : outcome;
  const status = outcome.type === "error" ? (outcome.code === "branchTaken" && pushing ? "prepared" : pushing ? "pushFailed" : "failed") : outcome.type === "pr" ? "prepared" : "done";
  const publishedPath = outcome.type === "published" && job.result?.type === "pr"
    ? JSON.stringify({ branch: job.result.branch, sha: job.result.publishSha }) : undefined;
  const [updated] = await db.update(jobs).set({ status, result, runner: null, updatedAt: new Date(), path: publishedPath,
    error: outcome.type === "error" ? outcome.error : null })
    .where(and(eq(jobs.ownerId, ownerId), eq(jobs.id, id), eq(jobs.runner, runner), eq(jobs.status, job.status)))
    .returning({ id: jobs.id });
  if (updated && outcome.type === "error" && (job.kind === "download" || job.kind === "taskDownload")) failDownload(id, outcome.error);
}
