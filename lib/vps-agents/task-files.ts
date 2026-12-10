import "server-only";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import { agentTasks, projects } from "@/db/schema";
import { repositoryFilePath } from "@/lib/validations/vps-project-work";
import { workspaceFolderPattern } from "./workspace-paths";

export const taskFilePath = z.object({ folder: z.string().regex(workspaceFolderPattern), path: repositoryFilePath });

export function parseTaskFilePath(value: string) {
  try { return taskFilePath.parse(JSON.parse(value)); } catch { return null; }
}

export async function taskFileContext(ownerId: string, taskId: string, folder: string) {
  const [task] = await db.select({
    project: projects.slug, status: agentTasks.status, workspace: agentTasks.vpsWorkspace, branch: agentTasks.resultBranch,
  }).from(agentTasks).innerJoin(projects, eq(agentTasks.projectId, projects.id))
    .where(and(eq(agentTasks.id, taskId), eq(agentTasks.ownerId, ownerId), eq(projects.ownerId, ownerId),
      eq(agentTasks.destination, "vps"))).limit(1);
  if (!task || task.status === "queued" || task.status === "running") return null;
  const saved = task.workspace?.repositories.some((repo) => repo.folder === folder);
  const legacy = !task.workspace && task.branch === "devbrain/" + taskId && folder === "repo";
  if (!saved && !legacy) return null;
  return { taskId, project: task.project, folder, legacyRoot: !!legacy || !!task.workspace?.legacyRoot };
}
