"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { fail, type ActionResult } from "@/lib/action-result";
import { getCurrentUser } from "@/lib/auth/dal";
import { addFollowUp, createTask, getTask, runTaskCommand } from "@/lib/tasks/service";
import { defaultVpsCodexModel, incompatibleVpsCodexModel } from "@/vps-agents/model-policy.mjs";
import { createTaskSchema, taskMessageSchema, TASK_AGENTS } from "@/lib/validations/task";

import { openCompactedSession } from "./compact-session";
import { getVpsTaskAvailability } from "./projects";
import { isVpsWorkerOwner } from "./worker";

export async function queueVpsTask(input: unknown): Promise<ActionResult<{ id: string }>> {
  const user = await getCurrentUser();
  if (!isVpsWorkerOwner(user.email)) return fail("Executor da VPS indisponível para esta conta.");
  const parsed = createTaskSchema.extend({ target: z.string().max(80).optional() }).safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Dados inválidos");

  const { projects, worker } = await getVpsTaskAvailability(user.id);
  if (!worker.online) return fail("O executor da VPS está offline.");
  if (!worker.agents[parsed.data.agent]) return fail("Conecte o agente na aba Conexões.");
  const project = projects.find(({ slug }) => slug === parsed.data.project);
  if (!project || project.issue) return fail(project?.issue ?? "Projeto indisponível para execução na VPS.");
  const { target, ...values } = parsed.data;
  if (values.agent === "codex") {
    if (incompatibleVpsCodexModel(values.execModel)) return fail("Escolha GPT-5.6 Sol ou Luna para usar o Codex sem terminal na VPS.");
    values.execModel ||= defaultVpsCodexModel;
  }
  if (target) {
    if (!project.repos.some(({ folder }) => folder === target)) return fail("Repositório indisponível no projeto.");
    const prompt = `Repositório alvo: ${target}/.\n\n${values.prompt}`;
    const valid = createTaskSchema.safeParse({ ...values, prompt });
    if (!valid.success) return fail("Reduza o tamanho das instruções para indicar um repositório alvo.");
    values.prompt = prompt;
  }

  const result = await createTask({
    ownerId: user.id,
    values,
    attachments: [],
    source: "web",
    destination: "vps",
  });
  if (!result.ok) return result;

  revalidatePath("/agents");
  return { ok: true, data: { id: result.data.id } };
}

export async function interruptVpsTask(id: string): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!z.uuid().safeParse(id).success) return fail("Tarefa não encontrada");

  const result = await runTaskCommand(user.id, id, "cancel", "vps");
  if (result.ok) {
    revalidatePath("/agents");
    revalidatePath(`/agents/${id}`);
  }
  return result;
}

async function conversationAccess(id: string, agent?: (typeof TASK_AGENTS)[number]) {
  const user = await getCurrentUser();
  if (!isVpsWorkerOwner(user.email)) return fail("Executor da VPS indisponível para esta conta.");
  if (!z.uuid().safeParse(id).success) return fail("Tarefa não encontrada.");
  const [task, availability] = await Promise.all([
    getTask(user.id, id, "vps", false), getVpsTaskAvailability(user.id),
  ]);
  if (!task) return fail("Tarefa não encontrada.");
  const { worker, projects } = availability;
  if (!worker.online) return fail("O executor da VPS está offline.");
  if (!worker.followUps) return fail("Atualize o executor da VPS para continuar a conversa.");
  if (!worker.agents[agent ?? task.agent]) return fail("Conecte o agente na aba Conexões.");
  const project = projects.find(({ slug }) => slug === task.project);
  if (!project || project.issue) return fail(project?.issue ?? "Projeto indisponível para execução na VPS.");

  return { ok: true as const, data: user.id };
}

export async function sendVpsTaskMessage(id: string, input: unknown): Promise<ActionResult> {
  const parsed = taskMessageSchema.extend({ sessionId: z.uuid() }).safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Dados inválidos.");
  const access = await conversationAccess(id, parsed.data.agent);
  if (!access.ok) return access;
  const result = await addFollowUp(access.data, id, parsed.data, "vps");
  if (result.ok) revalidatePath(`/agents/${id}`);
  return result;
}

export async function createVpsConversation(id: string, input: unknown): Promise<ActionResult<{ sessionId: string }>> {
  const parsed = taskMessageSchema.pick({ model: true }).extend({
    agent: z.enum(TASK_AGENTS),
    sessionId: z.uuid(),
    message: z.string().trim().max(50_000).optional(),
  }).safeParse(input);
  if (!parsed.success) return fail("Confira o agente, modelo e a mensagem inicial.");
  if (parsed.data.agent === "codex" && incompatibleVpsCodexModel(parsed.data.model)) {
    return fail("Escolha um modelo Codex compatível com o modo sem terminal.");
  }
  const access = await conversationAccess(id, parsed.data.agent);
  if (!access.ok) return access;
  const result = await openCompactedSession(access.data, id, parsed.data);
  revalidatePath(`/agents/${id}`);
  return result;
}
