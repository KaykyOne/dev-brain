import "server-only";

import { and, asc, count, desc, eq, getTableColumns, isNotNull, or, sql } from "drizzle-orm";

import { db } from "@/db";
import { agentTaskMessages, agentTasks, vpsTaskRuns, vpsTaskSessions } from "@/db/schema";
import type { TaskMessageView } from "@/lib/tasks/service";

import { compactionTimeoutMs } from "./session-queue";

export type VpsSession = Omit<typeof vpsTaskSessions.$inferSelect, "compactedContext">;
const { compactedContext, ...sessionColumns } = getTableColumns(vpsTaskSessions);

const ownsTask = (ownerId: string, taskId: string) =>
  and(eq(agentTasks.id, taskId), eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, "vps"));

export function listVpsSessions(ownerId: string, taskId: string) {
  const expired = sql`${vpsTaskSessions.status} = 'compacting' and ${vpsTaskSessions.createdAt} < now() - ${compactionTimeoutMs} * interval '1 millisecond'`;
  return db.select({
    ...sessionColumns,
    status: sql<VpsSession["status"]>`case when ${expired} then 'failed' else ${vpsTaskSessions.status} end`,
    error: sql<string | null>`case when ${expired} then 'A compactação foi interrompida. Tente novamente.' else ${vpsTaskSessions.error} end`,
  }).from(vpsTaskSessions)
    .innerJoin(agentTasks, eq(vpsTaskSessions.taskId, agentTasks.id))
    .where(ownsTask(ownerId, taskId)).orderBy(desc(vpsTaskSessions.createdAt), desc(vpsTaskSessions.id));
}

export async function readVpsSession(ownerId: string, taskId: string, sessionId: string) {
  const [session] = await db.select({ compactedContext }).from(vpsTaskSessions)
    .innerJoin(agentTasks, eq(vpsTaskSessions.taskId, agentTasks.id))
    .where(and(ownsTask(ownerId, taskId), eq(vpsTaskSessions.id, sessionId))).limit(1);
  if (!session) return null;
  const rows = await db.select().from(agentTaskMessages).where(eq(agentTaskMessages.vpsSessionId, sessionId))
    .orderBy(asc(agentTaskMessages.createdAt), asc(agentTaskMessages.id));
  const messages: TaskMessageView[] = rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
  return { ...session, messages };
}

export const vpsRunsPerPage = 15;
const runColumns = {
  id: vpsTaskRuns.id, sessionId: vpsTaskRuns.sessionId, status: vpsTaskRuns.status,
  startedAt: vpsTaskRuns.startedAt, finishedAt: vpsTaskRuns.finishedAt, error: vpsTaskRuns.error,
  agent: vpsTaskSessions.agent, model: vpsTaskRuns.model, runner: vpsTaskRuns.runner, promptChars: vpsTaskRuns.promptChars,
  usage: vpsTaskRuns.usage, planningUsage: vpsTaskRuns.planningUsage,
};

export async function listVpsRuns(ownerId: string, taskId: string, page: number) {
  const query = db.select({ total: count() }).from(vpsTaskRuns)
    .innerJoin(agentTasks, eq(vpsTaskRuns.taskId, agentTasks.id)).where(ownsTask(ownerId, taskId));
  const [{ total }] = await query;
  const pages = Math.max(1, Math.ceil(total / vpsRunsPerPage));
  const currentPage = Math.min(page, pages);
  const runs = await db.select(runColumns).from(vpsTaskRuns)
    .innerJoin(agentTasks, eq(vpsTaskRuns.taskId, agentTasks.id))
    .innerJoin(vpsTaskSessions, eq(vpsTaskRuns.sessionId, vpsTaskSessions.id))
    .where(ownsTask(ownerId, taskId)).orderBy(desc(vpsTaskRuns.startedAt), desc(vpsTaskRuns.id))
    .limit(vpsRunsPerPage).offset((currentPage - 1) * vpsRunsPerPage);
  return { runs, page: currentPage, pages, total };
}

export async function readVpsRunLog(ownerId: string, taskId: string, runId: string) {
  const [run] = await db.select({ ...runColumns, log: vpsTaskRuns.logTail }).from(vpsTaskRuns)
    .innerJoin(agentTasks, eq(agentTasks.id, vpsTaskRuns.taskId))
    .innerJoin(vpsTaskSessions, eq(vpsTaskRuns.sessionId, vpsTaskSessions.id))
    .where(and(ownsTask(ownerId, taskId), eq(vpsTaskRuns.id, runId))).limit(1);
  return run ?? null;
}

export async function readVpsRunResources(ownerId: string, taskId: string, runId: string) {
  const [run] = await db.select({
    samples: vpsTaskRuns.resourceSamples, limits: vpsTaskRuns.resourceLimits,
  }).from(vpsTaskRuns).innerJoin(agentTasks, eq(agentTasks.id, vpsTaskRuns.taskId))
    .where(and(ownsTask(ownerId, taskId), eq(vpsTaskRuns.id, runId))).limit(1);
  return run;
}

export function sumVpsUsage(ownerId: string, taskId: string) {
  const total = (key: "input" | "output" | "cacheWrite" | "cachedInput" | "reasoningOutput") =>
    sql<string | null>`sum(case when ${vpsTaskRuns.usage}->>${key} is not null or ${vpsTaskRuns.planningUsage}->>${key} is not null
      then coalesce((${vpsTaskRuns.usage}->>${key})::bigint, 0) + coalesce((${vpsTaskRuns.planningUsage}->>${key})::bigint, 0) end)`;
  return db.select({
    sessionId: vpsTaskRuns.sessionId, runs: count(), input: total("input"), output: total("output"),
    cachedInput: total("cachedInput"), cacheWrite: total("cacheWrite"), reasoningOutput: total("reasoningOutput"),
  }).from(vpsTaskRuns).innerJoin(agentTasks, eq(agentTasks.id, vpsTaskRuns.taskId))
    .where(and(ownsTask(ownerId, taskId), or(isNotNull(vpsTaskRuns.usage), isNotNull(vpsTaskRuns.planningUsage)))).groupBy(vpsTaskRuns.sessionId);
}
