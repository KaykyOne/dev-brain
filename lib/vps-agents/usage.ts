import "server-only";

import { randomUUID } from "node:crypto";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";

import { db } from "@/db";
import { vpsAgentUsage as usage } from "@/db/schema";
import type { AgentUsageSample, AgentUsageView } from "@/lib/validations/agent-usage";
import type { TaskAgentId } from "@/lib/validations/task";

const requestTimeoutMs = 90_000;

export async function listAgentUsage(ownerId: string): Promise<AgentUsageView[]> {
  const rows = await db.select({
    agent: usage.agent, status: usage.status, sample: usage.sample, updatedAt: usage.updatedAt,
  }).from(usage).where(eq(usage.ownerId, ownerId));
  return rows.map(({ agent, status, sample, updatedAt }) => ({
    agent,
    status: status === "running" && Date.now() - updatedAt.getTime() > requestTimeoutMs ? "failed" : status,
    sample,
  }));
}

export async function requestAgentUsage(ownerId: string, agent: TaskAgentId, force: boolean) {
  const now = Date.now();
  const next = { requestId: randomUUID(), status: "queued" as const, updatedAt: new Date(now) };
  await db.insert(usage).values({ ownerId, agent, ...next }).onConflictDoUpdate({
    target: [usage.ownerId, usage.agent],
    set: next,
    setWhere: or(
      and(inArray(usage.status, ["ready", "failed"]), lt(usage.updatedAt, new Date(now - (force ? 10_000 : 45_000)))),
      and(eq(usage.status, "running"), lt(usage.updatedAt, new Date(now - requestTimeoutMs))),
    ),
  });
}

export async function claimAgentUsage(ownerId: string, agents: TaskAgentId[]) {
  if (!agents.length) return [];
  const now = new Date();
  return db.update(usage).set({ status: "running", updatedAt: now, requestId: sql`gen_random_uuid()` }).where(and(
    eq(usage.ownerId, ownerId), inArray(usage.agent, agents),
    or(eq(usage.status, "queued"), and(eq(usage.status, "running"), lt(usage.updatedAt, new Date(now.getTime() - requestTimeoutMs)))),
  )).returning({ id: usage.requestId, agent: usage.agent });
}

export async function completeAgentUsage(ownerId: string, agent: TaskAgentId, id: string, sample: AgentUsageSample | null) {
  await db.update(usage).set({
    status: sample ? "ready" : "failed", updatedAt: new Date(), sample: sample ?? sql`${usage.sample}`,
  }).where(and(eq(usage.ownerId, ownerId), eq(usage.agent, agent), eq(usage.requestId, id), eq(usage.status, "running")));
}
