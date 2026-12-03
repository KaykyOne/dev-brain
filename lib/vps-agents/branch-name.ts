import "server-only";

import { and, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import { agentTasks, vpsGithubRepositories, vpsProjectWork } from "@/db/schema";
import { fail, type ActionResult } from "@/lib/action-result";
import { validVpsBranchName } from "@/vps-agents/branch-name.mjs";

import { lockVpsTask } from "./session-queue";

export const vpsBranchNameSchema = z.string().trim().refine(validVpsBranchName, "Informe um nome de branch Git válido.");

export async function setVpsBranchName(ownerId: string, taskId: string, value: string, runner?: string): Promise<ActionResult<{ branch: string }>> {
  const name = vpsBranchNameSchema.safeParse(value);
  if (!name.success) return fail("Informe um nome de branch Git válido.");
  return db.transaction(async (tx) => {
    const task = await lockVpsTask(tx, ownerId, taskId);
    if (!task) return fail("Tarefa da VPS indisponível.");
    if (runner ? task.status !== "running" || task.runner !== runner : task.status === "running" || task.status === "queued") {
      return fail("Aguarde a execução atual terminar para alterar a branch.");
    }
    if (task.vpsBranchName === name.data) return { ok: true, data: { branch: name.data } };
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${task.projectId}), 41)`);
    const [duplicate] = await tx.select({ id: agentTasks.id }).from(agentTasks).where(and(
      eq(agentTasks.projectId, task.projectId), eq(agentTasks.vpsBranchName, name.data), ne(agentTasks.id, taskId),
    )).limit(1);
    if (duplicate) return fail("Outra tarefa deste projeto já usa esse nome de branch.");
    const [base] = await tx.select({ id: vpsGithubRepositories.id }).from(vpsGithubRepositories)
      .where(and(eq(vpsGithubRepositories.projectId, task.projectId), eq(vpsGithubRepositories.branch, name.data))).limit(1);
    if (base || task.baseBranch === name.data) return fail("Use um nome diferente da branch base do repositório.");
    const publications = await tx.select({ status: vpsProjectWork.status }).from(vpsProjectWork)
      .where(and(eq(vpsProjectWork.taskId, taskId), eq(vpsProjectWork.kind, "pr"))).for("update");
    if (publications.some(({ status }) => ["running", "pushQueued", "pushing", "pushFailed", "done"].includes(status))) {
      return fail("A branch só pode mudar antes da publicação dos PRs. Confira se há uma publicação em andamento ou já iniciada.");
    }
    await tx.update(agentTasks).set({ vpsBranchName: name.data }).where(eq(agentTasks.id, taskId));
    await tx.update(vpsProjectWork).set({ status: "queued", error: null, updatedAt: new Date() })
      .where(and(eq(vpsProjectWork.taskId, taskId), eq(vpsProjectWork.kind, "pr"), eq(vpsProjectWork.status, "prepared")));
    return { ok: true, data: { branch: name.data } };
  });
}
