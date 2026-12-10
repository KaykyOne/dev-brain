import "server-only";

import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { db } from "@/db";
import { agentTaskMessages, vpsTaskRuns, vpsTaskSessions, type AgentTask } from "@/db/schema";
import type { TaskProgress } from "@/lib/validations/task";
import { resolveVpsCodexModel } from "@/vps-agents/model-policy.mjs";

export type TaskTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type NativeRun = {
  id: string;
  nativeId: string | null;
  model: string | null;
  message?: string;
  context?: string;
};

export async function startNativeRun(tx: TaskTransaction, task: AgentTask, runner: string, now: Date): Promise<NativeRun> {
  const [existing] = await tx.select().from(vpsTaskSessions)
    .where(and(eq(vpsTaskSessions.taskId, task.id), inArray(vpsTaskSessions.status, ["starting", "active"])))
    .orderBy(desc(eq(vpsTaskSessions.status, "starting"))).limit(1);
  const [created] = existing ? [] : await tx.insert(vpsTaskSessions).values({
    taskId: task.id, agent: task.agent, model: task.execModel, status: "active", createdAt: now,
  }).returning();
  const session = existing ?? created;
  const [message] = await tx.select({ content: agentTaskMessages.content, model: agentTaskMessages.model })
    .from(agentTaskMessages).where(and(eq(agentTaskMessages.vpsSessionId, session.id), eq(agentTaskMessages.role, "user")))
    .orderBy(desc(agentTaskMessages.createdAt), desc(agentTaskMessages.id)).limit(1);
  const selectedModel = message?.model ?? session.model ?? task.execModel;
  const model = session.agent === "codex" ? resolveVpsCodexModel(selectedModel) : selectedModel;
  const [run] = await tx.insert(vpsTaskRuns).values({ taskId: task.id, sessionId: session.id, runner, status: "running", model, startedAt: now }).returning();
  return { id: run.id, nativeId: session.nativeId, model, message: message?.content,
    context: session.nativeId ? undefined : session.compactedContext ?? undefined };
}

export async function recordNativeProgress(tx: TaskTransaction, taskId: string, progress: TaskProgress, now: Date, finalize?: (progress: TaskProgress) => Promise<TaskProgress>) {
  const [run] = await tx.select({
    id: vpsTaskRuns.id, model: vpsTaskRuns.model, sessionId: vpsTaskRuns.sessionId, nativeId: vpsTaskSessions.nativeId, sessionStatus: vpsTaskSessions.status,
  }).from(vpsTaskRuns).innerJoin(vpsTaskSessions, eq(vpsTaskSessions.id, vpsTaskRuns.sessionId))
    .where(and(eq(vpsTaskRuns.taskId, taskId), eq(vpsTaskRuns.runner, progress.runner), eq(vpsTaskRuns.status, "running")))
    .limit(1).for("update", { of: vpsTaskRuns });
  const reported = progress.nativeRun;
  if (!run) return reported || finalize ? null : { outcome: progress };
  if (!reported || run.id !== reported.id || (run.nativeId && reported.nativeId && run.nativeId !== reported.nativeId)) return null;
  const outcome = finalize ? await finalize(progress) : progress;
  const { status } = outcome;
  const model = reported.model || run.model;
  await tx.update(vpsTaskRuns).set({
    model, status, logTail: progress.logTail,
    usage: reported.usage, planningUsage: reported.planningUsage, resourceLimits: reported.resourceLimits,
    resourceSamples: reported.resourceSample ? sql`case when
      coalesce((${vpsTaskRuns.resourceSamples}->-1->>'at')::bigint, 0) < ${reported.resourceSample.at}
      and coalesce(jsonb_array_length(${vpsTaskRuns.resourceSamples}), 0) < 1500
      then coalesce(${vpsTaskRuns.resourceSamples}, '[]'::jsonb) || ${JSON.stringify([reported.resourceSample])}::jsonb
      else ${vpsTaskRuns.resourceSamples} end` : undefined,
    promptChars: reported.promptChars,
    ...(status !== "running" ? { summary: outcome.summary ?? null, error: outcome.error ?? null, finishedAt: now } : {}),
  }).where(eq(vpsTaskRuns.id, run.id));
  if (run.sessionStatus === "starting" && reported.nativeId) {
    await tx.update(vpsTaskSessions).set({ status: "archived" })
      .where(and(eq(vpsTaskSessions.taskId, taskId), eq(vpsTaskSessions.status, "active")));
  }
  if (reported.nativeId || status !== "running") {
    await tx.update(vpsTaskSessions).set({
      nativeId: run.nativeId ?? reported.nativeId, model, lastInteractionAt: now,
      ...(run.sessionStatus === "starting" ? reported.nativeId ? { status: "active" } : {
        status: "failed", error: progress.error || "A nova sessão não foi iniciada pelo agente.",
      } : {}),
    }).where(eq(vpsTaskSessions.id, run.sessionId));
  }
  return { sessionId: run.sessionId, model, outcome };
}
