import "server-only";

import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import { agentTasks, projects, vpsProjectWork } from "@/db/schema";
import { workspaceFolderPattern } from "./workspace-paths";

const gitPath = z.string().min(1).max(4096).refine((name) =>
  !name.includes("\0") && name.split("/").every((part) => part && !/^\.{1,2}$|^\.git$/i.test(part)));
export const taskDiffRequest = z.object({
  action: z.enum(["diff", "patch"]),
  taskId: z.uuid(),
  folder: z.string().regex(workspaceFolderPattern),
  file: gitPath.optional(),
  previousPath: gitPath.optional(),
  revision: z.string().max(200).optional(),
}).refine(({ action, file }) => action === "patch" ? !!file : !file);
const queuedDiff = z.object({ folder: z.string().regex(workspaceFolderPattern), file: gitPath.optional(),
  previousPath: gitPath.optional(), revision: z.string() });

export function parseQueuedDiff(value: string) {
  try { return queuedDiff.parse(JSON.parse(value)); } catch { return null; }
}

export async function taskDiffContext(ownerId: string, taskId: string, folder: string) {
  const [task] = await db.select({
    drafting: sql<boolean>`exists (select 1 from ${vpsProjectWork}
      where ${vpsProjectWork.taskId} = ${agentTasks.id} and ${vpsProjectWork.status} = 'drafting')`,
    project: projects.slug, branch: agentTasks.resultBranch, status: agentTasks.status,
    changed: agentTasks.changedRepositories, workspace: agentTasks.vpsWorkspace, committed: agentTasks.committed,
    finishedAt: agentTasks.finishedAt, startedAt: agentTasks.startedAt,
  }).from(agentTasks).innerJoin(projects, eq(agentTasks.projectId, projects.id))
    .where(and(eq(agentTasks.ownerId, ownerId), eq(projects.ownerId, ownerId), eq(agentTasks.id, taskId),
      eq(agentTasks.destination, "vps"))).limit(1);
  if (!task || (!task.drafting && (task.status === "queued" || task.status === "running")) || task.branch !== `devbrain/${taskId}`) return null;
  const repo = task.changed?.find(({ path }) => path === folder);
  if (!repo && (task.changed?.length || !task.committed || folder !== "repo")) return null;
  const saved = task.workspace?.repositories.find((item) => item.folder === folder);
  return {
    taskId, project: task.project, folder, branch: task.branch, legacyRoot: task.workspace?.legacyRoot,
    baseSha: repo?.workspace?.baseSha ?? saved?.baseSha,
    headSha: repo?.workspace?.headSha,
    bindingId: repo?.workspace?.bindingId ?? saved?.bindingId ?? taskId,
    revision: (task.finishedAt ?? task.startedAt)?.toISOString() ?? task.branch,
  };
}
