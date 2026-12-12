import "server-only";

import { createHash, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";

import { db } from "@/db";
import { users, vpsAgentWorkers } from "@/db/schema";
import { env } from "@/lib/env";
import type { TaskAgentId } from "@/lib/validations/task";

const hash = (value: string) => createHash("sha256").update(value).digest();
const OFFLINE_AFTER_MS = 30_000;

export function isVpsWorkerOwner(email: string) {
  return email.toLowerCase() === env.ADMIN_EMAIL.toLowerCase();
}

export async function authenticateVpsWorker(request: Request) {
  const token = env.VPS_AGENT_WORKER_TOKEN;
  const authorization = request.headers.get("authorization") ?? "";
  if (!token || !timingSafeEqual(hash(authorization), hash(`Bearer ${token}`))) return null;
  const [owner] = await db.select({ id: users.id }).from(users)
    .where(eq(users.email, env.ADMIN_EMAIL.toLowerCase())).limit(1);
  return owner ?? null;
}

export async function recordVpsWorkerStatus(ownerId: string, agents: Record<TaskAgentId, boolean>, projects: string[], workspace: boolean, projectWork: boolean, followUps: boolean, staticReview: boolean, repositoryFiles: boolean) {
  const status = { agents, projects, workspace, projectWork, followUps, staticReview, repositoryFiles, heartbeatAt: new Date() };
  await db.insert(vpsAgentWorkers).values({ ownerId, ...status })
    .onConflictDoUpdate({ target: vpsAgentWorkers.ownerId, set: status });
}

export async function getVpsWorkerStatus(ownerId: string) {
  const [worker] = await db.select().from(vpsAgentWorkers)
    .where(eq(vpsAgentWorkers.ownerId, ownerId)).limit(1);
  return {
    online: !!worker && Date.now() - worker.heartbeatAt.getTime() < OFFLINE_AFTER_MS,
    agents: worker?.agents ?? { codex: false, claude: false },
    projects: worker?.projects ?? [],
    workspace: worker?.workspace ?? false,
    projectWork: worker?.projectWork ?? false,
    repositoryFiles: worker?.repositoryFiles ?? false,
    followUps: worker?.followUps ?? false,
    staticReview: worker?.staticReview ?? false,
  };
}
