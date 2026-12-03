import "server-only";

import { and, eq } from "drizzle-orm";

import { agentTasks, vpsProjectWork as jobs } from "@/db/schema";
import { findSecrets } from "@/lib/security/secrets";
import type { TaskProgress } from "@/lib/validations/task";
import { prTextFields } from "@/lib/validations/vps-project-work";

import type { TaskTransaction } from "./native-runs";

export function publicationPrompt(folder: string, repository: string, branch: string | undefined, base: string,
  task: { title: string; prompt: string }) {
  const request = `Gere o título e a descrição em Markdown do PR de **${repository}** (${folder}/)`;
  if (branch) return `${request} da branch \`${branch}\` para \`${base}\`.`;
  const ids = [...new Set(`${task.title} ${task.prompt}`.match(/\b[A-Z][A-Z0-9]{1,15}-[0-9]+\b/g))].slice(0, 6);
  const card = ids.length === 1 ? ` Identificador do card desta tarefa: **${ids[0]}**. Use esse identificador se a skill exigir um ID no nome.` : "";
  return `${request} para \`${base}\`. Antes de escrever o PR, consulte a skill do projeto sobre criação de tarefas e nome de branches e chame workspace_set_branch para definir um nome comum.${card}`;
}

export async function findDrafting(tx: TaskTransaction, taskId: string) {
  const [job] = await tx.select({ id: jobs.id, bindingId: jobs.bindingId }).from(jobs)
    .where(and(eq(jobs.taskId, taskId), eq(jobs.kind, "pr"), eq(jobs.status, "drafting"))).limit(1);
  return job;
}

type Drafting = NonNullable<Awaited<ReturnType<typeof findDrafting>>>;

export async function failPublicationDraft(tx: TaskTransaction, job: Drafting, error: string, now: Date) {
  await tx.update(jobs).set({ status: "failed", result: null, error: error.slice(0, 300), updatedAt: now })
    .where(and(eq(jobs.id, job.id), eq(jobs.status, "drafting")));
}

export async function finishPublicationDraft(tx: TaskTransaction, taskId: string, job: Drafting, progress: TaskProgress, now: Date): Promise<TaskProgress> {
  if (progress.status !== "done") {
    await failPublicationDraft(tx, job, progress.error || "A geração da descrição foi cancelada.", now);
    return progress;
  }
  const [task] = await tx.select({ repositories: agentTasks.changedRepositories }).from(agentTasks)
    .where(eq(agentTasks.id, taskId)).limit(1);
  const sha = task?.repositories?.find(({ workspace }) => workspace?.bindingId === job.bindingId)?.workspace?.headSha;
  const block = progress.summary?.match(/<agent-tasks-prs>([\s\S]*?)<\/agent-tasks-prs>/);
  let candidate: unknown;
  try { candidate = JSON.parse(block?.[1] ?? "null"); } catch { candidate = null; }
  const draft = prTextFields.safeParse(candidate);
  if (!sha || !draft.success || findSecrets(`${draft.data.title}\n${draft.data.body}`).length) {
    const error = "O agente não entregou um título e uma descrição Markdown válidos. Gere o PR novamente.";
    await failPublicationDraft(tx, job, error, now);
    return { ...progress, status: "failed", error, summary: undefined };
  }
  const { title, body } = draft.data;
  await tx.update(jobs).set({
    status: "queued", result: { type: "prText", title, body, publishSha: sha }, error: null, updatedAt: now,
  }).where(and(eq(jobs.id, job.id), eq(jobs.status, "drafting")));
  return { ...progress, summary: `**${title}**\n\n${body}` };
}
