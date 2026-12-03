import "server-only";

import { randomUUID } from "node:crypto";
import { and, eq, lte, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import { vpsAgentConnections as connections, vpsAgentUsage } from "@/db/schema";
import { TASK_AGENTS, type TaskAgentId } from "@/lib/validations/task";

const lifetime = 15 * 60_000;
const inputStore = globalThis as typeof globalThis & {
  vpsClaudeLoginInputs?: Map<string, { code?: string; expiresAt: number }>;
};
const inputs = inputStore.vpsClaudeLoginInputs ??= new Map();

export const browserConnectionAction = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["login", "logout", "cancel"]), agent: z.enum(TASK_AGENTS) }),
  z.object({ action: z.literal("submit"), id: z.uuid(), code: z.string().trim().regex(/^[A-Za-z0-9._~+/=#%-]{1,4096}$/) }),
  z.object({ action: z.literal("usage"), agent: z.enum(TASK_AGENTS), force: z.boolean().default(false) }),
]);

export const workerConnectionAction = z.object({
  action: z.literal("connection"),
  runner: z.string().min(1).max(100),
  id: z.uuid(),
  url: z.url().max(4096).optional(),
  deviceCode: z.string().regex(/^[A-Z0-9]{4,6}-[A-Z0-9]{4,6}$/).optional(),
  result: z.enum(["done", "failed"]).optional(),
  inputReceived: z.boolean().optional(),
});

function officialUrl(agent: TaskAgentId, value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  return agent === "codex"
    ? url.hostname === "auth.openai.com" && url.pathname === "/codex/device"
    : ["claude.ai", "platform.claude.com", "console.anthropic.com"].includes(url.hostname)
      && url.pathname === "/oauth/authorize" && url.search.length > 1;
}

const scope = (ownerId: string, agent: TaskAgentId) => and(eq(connections.ownerId, ownerId), eq(connections.agent, agent));

async function expire(ownerId: string) {
  const expired = await db.update(connections).set({ status: "failed", url: null, deviceCode: null })
    .where(and(eq(connections.ownerId, ownerId), lte(connections.expiresAt, new Date()),
      sql`${connections.status} in ('queued', 'running')`)).returning({ id: connections.id });
  for (const { id } of expired) inputs.delete(id);
}

export async function listConnections(ownerId: string) {
  await expire(ownerId);
  const rows = await db.select({
    id: connections.id, agent: connections.agent, command: connections.command, status: connections.status,
    url: connections.url, deviceCode: connections.deviceCode,
  }).from(connections).where(eq(connections.ownerId, ownerId));
  return rows.map((row) => ({ ...row, inputSent: inputs.has(row.id) }));
}

export async function enqueueConnection(ownerId: string, agent: TaskAgentId, command: "login" | "logout") {
  await expire(ownerId);
  const next = { id: randomUUID(), command, status: "queued" as const, expiresAt: new Date(Date.now() + lifetime) };
  await db.transaction(async (tx) => {
    const [row] = await tx.insert(connections).values({ ownerId, agent, ...next }).onConflictDoUpdate({
      target: [connections.ownerId, connections.agent],
      set: { ...next, runner: null, url: null, deviceCode: null },
      setWhere: sql`${connections.status} not in ('queued', 'running')`,
    }).returning({ id: connections.id });
    if (row) await tx.delete(vpsAgentUsage).where(and(eq(vpsAgentUsage.ownerId, ownerId), eq(vpsAgentUsage.agent, agent)));
  });
}

export async function cancelConnection(ownerId: string, agent: TaskAgentId) {
  const rows = await db.update(connections).set({ status: "cancelled", url: null, deviceCode: null })
    .where(and(scope(ownerId, agent), sql`${connections.status} in ('queued', 'running')`))
    .returning({ id: connections.id });
  for (const { id } of rows) inputs.delete(id);
}

export async function submitClaudeCode(ownerId: string, id: string, code: string) {
  await expire(ownerId);
  const [row] = await db.select({ expiresAt: connections.expiresAt }).from(connections).where(and(
    scope(ownerId, "claude"), eq(connections.id, id), eq(connections.command, "login"),
    eq(connections.status, "running"), sql`${connections.url} is not null`,
  )).limit(1);
  if (!row || inputs.has(id)) return false;
  const expiresAt = row.expiresAt.getTime();
  inputs.set(id, { code, expiresAt });
  const timer = setTimeout(() => inputs.delete(id), Math.max(expiresAt - Date.now(), 0));
  timer.unref();
  return true;
}

export async function claimConnection(ownerId: string, runner: string) {
  await expire(ownerId);
  return db.transaction(async (tx) => {
    const abandoned = await tx.update(connections).set({ status: "failed", url: null, deviceCode: null })
      .where(and(eq(connections.ownerId, ownerId), eq(connections.status, "running"), ne(connections.runner, runner)))
      .returning({ id: connections.id });
    for (const { id } of abandoned) inputs.delete(id);
    const [next] = await tx.select().from(connections).where(and(eq(connections.ownerId, ownerId),
      eq(connections.status, "queued"))).orderBy(connections.expiresAt).limit(1).for("update", { skipLocked: true });
    if (!next) return null;
    await tx.update(connections).set({ runner, status: "running" }).where(eq(connections.id, next.id));
    return { id: next.id, agent: next.agent, command: next.command };
  });
}

export async function exchangeConnection(ownerId: string, input: z.infer<typeof workerConnectionAction>) {
  await expire(ownerId);
  return db.transaction(async (tx) => {
    const match = and(eq(connections.ownerId, ownerId), eq(connections.id, input.id),
      eq(connections.runner, input.runner), eq(connections.status, "running"));
    const [row] = await tx.select().from(connections).where(match).limit(1).for("update");
    if (!row) return { active: false };
    if (input.result) {
      await tx.update(connections).set({ status: input.result, url: null, deviceCode: null }).where(match);
      inputs.delete(input.id);
      return { active: false };
    }
    if (row.command === "login" && input.url && officialUrl(row.agent, input.url)
      && (row.agent === "claude" || input.deviceCode)) {
      await tx.update(connections).set({ url: input.url, deviceCode: row.agent === "codex" ? input.deviceCode : null }).where(match);
    }
    const pending = inputs.get(input.id);
    if (pending && input.inputReceived) pending.code = undefined;
    return { active: true, code: pending && pending.expiresAt > Date.now() ? pending.code : undefined };
  });
}
