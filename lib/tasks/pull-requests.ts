import "server-only";

import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { agentTasks } from "@/db/schema";
import { fail, type ActionResult } from "@/lib/action-result";
import type { PullRequestJob, TaskPullRequest } from "@/lib/validations/task";

/** O servidor só coordena. Conta e confirmação de push pertencem à extensão local. */
export async function requestPullRequests(ownerId: string, id: string, repository?: string): Promise<ActionResult<PullRequestJob>> {
  return db.transaction(async (tx) => {
    const [task] = await tx.select().from(agentTasks)
      .where(and(eq(agentTasks.id, id), eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, "vscode"))).limit(1).for("update");
    if (!task) return fail("Tarefa não encontrada");
    if (task.status !== "done") return fail("Aguarde a conclusão da tarefa");
    if (!task.runner) return fail("A tarefa não tem executor local registrado");
    if (!task.pullRequests?.length) return fail("O executor ainda não preparou os textos dos PRs. Continue a tarefa pedindo os textos dos PRs.");
    if (repository && !task.pullRequests.some(pr => pr.path === repository)) return fail("Repositório não encontrado nesta tarefa");
    const missing = (task.changedRepositories ?? []).filter(repo => repo.branch && !task.pullRequests?.some(pr => pr.path === repo.path && pr.branch === repo.branch));
    if (missing.length) return fail(`Falta o texto de PR para: ${missing.map(repo => repo.path).join(", ")}. Peça ao agente para prepará-lo na conversa.`);
    if (task.prRequest?.status === "pending" || task.prRequest?.status === "processing") {
      if (task.prRequest.repository !== repository) return fail("Já existe um pedido de PR em andamento para esta tarefa");
      return { ok: true, data: task.prRequest };
    }
    const job: PullRequestJob = { id: randomUUID(), status: "pending", updatedAt: new Date().toISOString(), ...(repository ? { repository } : {}) };
    await tx.update(agentTasks).set({ prRequest: job }).where(eq(agentTasks.id, id));
    return { ok: true, data: job };
  });
}

export type PullRequestUpdate = {
  runner: string;
  workerId: string;
  requestId: string;
  action: "claim" | "heartbeat" | "complete" | "cancel";
  pullRequests?: TaskPullRequest[];
  error?: string;
};

export async function cancelPullRequestJob(ownerId: string, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [task] = await tx.select().from(agentTasks)
      .where(and(eq(agentTasks.id, id), eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, "vscode"))).limit(1).for("update");
    if (!task?.prRequest || !["pending", "processing"].includes(task.prRequest.status)) return;
    await tx.update(agentTasks).set({ prRequest: { ...task.prRequest, status: "cancelled", updatedAt: new Date().toISOString() } })
      .where(eq(agentTasks.id, id));
  });
}

export async function updatePullRequestJob(ownerId: string, id: string, input: PullRequestUpdate): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [task] = await tx.select().from(agentTasks)
      .where(and(eq(agentTasks.id, id), eq(agentTasks.ownerId, ownerId), eq(agentTasks.destination, "vscode"))).limit(1).for("update");
    const job = task?.prRequest;
    if (!task || task.status !== "done" || task.runner !== input.runner || !job || job.id !== input.requestId) return false;
    if (input.action === "claim") {
      // Reabre o pedido depois de um crash. A extensão consulta os PRs existentes antes de criar.
      if (job.status !== "pending" && !(job.status === "processing" && Date.now() - Date.parse(job.updatedAt) > 120_000)) return false;
    } else if (job.status !== "processing" || job.workerId !== input.workerId) return false;
    if (input.pullRequests) {
      // Resultados só podem corresponder aos rascunhos efetivos da tarefa.
      if (input.pullRequests.length !== task.pullRequests?.length || input.pullRequests.some((pr, i) => {
        const original = task.pullRequests![i];
        return pr.path !== original.path || pr.branch !== original.branch || pr.headSha !== original.headSha
          || pr.title !== original.title || pr.body !== original.body
          // O destino é escolhido pelo usuário na extensão. PRs publicados mantêm o destino registrado.
          || (!!original.url && pr.base !== original.base)
          || (!!job.repository && original.path !== job.repository && !isDeepStrictEqual(pr, original));
      })) return false;
    }
    const status = input.action === "complete" ? (input.error ? "failed" : "done")
      : input.action === "cancel" ? "cancelled" : "processing";
    await tx.update(agentTasks).set({
      prRequest: { ...job, workerId: input.workerId, status, updatedAt: new Date().toISOString(), error: input.error },
      ...(input.pullRequests ? { pullRequests: input.pullRequests } : {}),
    }).where(eq(agentTasks.id, id));
    return true;
  });
}
