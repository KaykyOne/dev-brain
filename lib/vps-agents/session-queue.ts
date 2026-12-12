import "server-only";

import { and, eq, inArray, lt, ne, sql } from "drizzle-orm";

import { db } from "@/db";
import { agentTaskMessages, agentTasks, vpsProjectWork, vpsTaskSessions, type AgentTask } from "@/db/schema";
import { fail, type ActionResult } from "@/lib/action-result";
import { incompatibleVpsCodexModel } from "@/vps-agents/model-policy.mjs";
import type { TaskTransaction } from "./native-runs";

export const vpsFollowUp = "vps:follow-up";
export const compactionTimeoutMs = 90_000;

export async function lockVpsTask(tx: TaskTransaction, ownerId: string, id: string) {
  const [task] = await tx.select().from(agentTasks)
    .where(and(eq(agentTasks.id, id), eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, "vps")))
    .limit(1).for("update");
  return task;
}

export async function vpsQueueIssue(tx: TaskTransaction, task: AgentTask, exceptCompaction?: string) {
  if (task.status === "queued" || task.status === "running") return "Aguarde a execução atual terminar.";
  const [publication] = await tx.select({ id: vpsProjectWork.id }).from(vpsProjectWork)
    .where(and(eq(vpsProjectWork.taskId, task.id), inArray(vpsProjectWork.status, ["pushQueued", "pushing"]))).limit(1);
  if (publication) return "Aguarde a publicação do PR antes de continuar a conversa.";
  await tx.update(vpsTaskSessions).set({ status: "failed", error: "A compactação foi interrompida. Tente novamente." })
    .where(and(eq(vpsTaskSessions.taskId, task.id), eq(vpsTaskSessions.status, "compacting"),
      lt(vpsTaskSessions.createdAt, new Date(Date.now() - compactionTimeoutMs))));
  const [compaction] = await tx.select({ id: vpsTaskSessions.id }).from(vpsTaskSessions)
    .where(and(eq(vpsTaskSessions.taskId, task.id), eq(vpsTaskSessions.status, "compacting"),
      exceptCompaction ? ne(vpsTaskSessions.id, exceptCompaction) : undefined)).limit(1);
  return compaction ? "Já existe uma nova conversa sendo preparada." : null;
}

export async function queueSessionTurn(tx: TaskTransaction, task: AgentTask, session: typeof vpsTaskSessions.$inferSelect, content: string, model?: string) {
  const now = new Date();
  await tx.update(vpsProjectWork).set({ status: "failed", result: null, error: null, runner: null, updatedAt: now })
    .where(and(eq(vpsProjectWork.taskId, task.id), eq(vpsProjectWork.kind, "pr"), ne(vpsProjectWork.status, "done")));
  for (const { workspace } of task.changedRepositories ?? []) {
    if (!workspace) continue;
    await tx.update(vpsProjectWork).set({ result: sql`jsonb_set(${vpsProjectWork.result}, '{publishSha}', to_jsonb(${workspace.headSha}::text))` })
      .where(and(eq(vpsProjectWork.taskId, task.id), eq(vpsProjectWork.bindingId, workspace.bindingId),
        eq(vpsProjectWork.kind, "pr"), eq(vpsProjectWork.status, "done"), sql`${vpsProjectWork.result}->>'publishSha' is null`));
  }
  await tx.insert(agentTaskMessages).values({ taskId: task.id, vpsSessionId: session.id, role: "user", content,
    model: model || null, agent: session.agent, createdAt: now });
  await tx.update(agentTasks).set({
    status: "queued", position: now.getTime(), runner: vpsFollowUp, agent: session.agent, execModel: model || session.model,
    summary: null, error: null, activity: null, logTail: null, prRequest: null,
    startedAt: null, heartbeatAt: null, finishedAt: null, cancelRequestedAt: null,
    ...(task.resultBranch ? { branchMode: "existing", branch: task.resultBranch } : {}),
  }).where(eq(agentTasks.id, task.id));
}

export async function queueNativeFollowUp(ownerId: string, id: string, input: {
  content: string; model: string; agent?: AgentTask["agent"]; sessionId?: string;
}): Promise<ActionResult> {
  return db.transaction(async (tx) => {
    const task = await lockVpsTask(tx, ownerId, id);
    if (!task) return fail("Tarefa não encontrada.");
    const issue = await vpsQueueIssue(tx, task);
    if (issue) return fail(issue);
    const [session] = await tx.select().from(vpsTaskSessions)
      .where(and(eq(vpsTaskSessions.taskId, id), eq(vpsTaskSessions.status, "active"))).limit(1);
    if (!session || (!session.nativeId && !(task.vpsSettings && task.status === "failed"))) return fail("Esta tarefa não tem sessão nativa disponível. Use Nova conversa com contexto.");
    if (input.sessionId && input.sessionId !== session.id) return fail("A sessão ativa mudou. Atualize a tarefa para continuar.");
    if (input.agent && input.agent !== session.agent) return fail("Use Nova conversa com contexto para trocar de agente.");
    if (session.agent === "codex" && incompatibleVpsCodexModel(input.model)) return fail("Escolha um modelo Codex compatível com o modo sem terminal.");
    await queueSessionTurn(tx, task, session, input.content, input.model);
    return { ok: true, data: undefined };
  });
}
