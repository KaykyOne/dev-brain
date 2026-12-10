import { NextResponse } from "next/server";
import { z } from "zod";

import { validateSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { jsonError, readJson } from "@/lib/tasks/auth";
import { repositoryFilePath } from "@/lib/validations/vps-project-work";
import { setVpsBranchName } from "@/lib/vps-agents/branch-name";
import { githubProjectBindings, isReadyGithubProject } from "@/lib/vps-agents/github";
import { confirmPublication, getProjectWork, preparePublication, readProjectWork } from "@/lib/vps-agents/project-work";
import { parseQueuedDiff, taskDiffContext, taskDiffRequest } from "@/lib/vps-agents/task-diff";
import { parseTaskFilePath, taskFileContext, taskFilePath } from "@/lib/vps-agents/task-files";
import { getVpsWorkerStatus, isVpsWorkerOwner } from "@/lib/vps-agents/worker";

const inputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["tree", "file", "size"]), bindingId: z.uuid(), path: repositoryFilePath }),
  taskFilePath.extend({ action: z.literal("taskTree"), taskId: z.uuid() }),
  taskDiffRequest,
  z.object({ action: z.literal("prepare"), taskId: z.uuid(), bindingId: z.uuid() }),
  z.object({ action: z.literal("renameBranch"), taskId: z.uuid(), branch: z.string().max(180) }),
  z.object({ action: z.literal("confirm"), id: z.uuid(), branch: z.string().min(1).max(220), sha: z.string().regex(/^[a-f0-9]{40}$/) }),
]);

async function browserOwner(request: Request) {
  if (request.headers.has("authorization")) return null;
  if (request.method === "POST" && request.headers.get("origin") !== new URL(env.APP_URL).origin) return null;
  const user = await validateSession();
  return user && isVpsWorkerOwner(user.email) ? user : null;
}

export async function GET(request: Request) {
  const user = await browserOwner(request);
  if (!user) return jsonError(403, "Acesso restrito à conta administradora.");
  const id = z.uuid().safeParse(new URL(request.url).searchParams.get("id"));
  if (!id.success) return jsonError(400, "Consulta inválida.");
  const job = await getProjectWork(user.id, id.data);
  if (!job) return jsonError(404, "Consulta expirada ou indisponível.");
  if (job.kind === "taskTree") {
    const file = parseTaskFilePath(job.path);
    if (!file || !job.taskId || !await taskFileContext(user.id, job.taskId, file.folder)) {
      return jsonError(409, "Os arquivos da tarefa estão indisponíveis.");
    }
  }
  if (job.kind === "diff" || job.kind === "patch") {
    const params = parseQueuedDiff(job.path);
    const context = params && job.taskId ? await taskDiffContext(user.id, job.taskId, params.folder) : null;
    if (!context || context.revision !== params?.revision) return jsonError(409, "A revisão mudou. Abra as alterações novamente.");
  }
  if (!job.taskId && !(await githubProjectBindings(user.id, true)).some((binding) =>
    binding.id === job.bindingId && isReadyGithubProject(binding))) return jsonError(404, "Repositório indisponível.");
  return NextResponse.json({ status: job.status, result: job.result, error: job.error }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const user = await browserOwner(request);
  if (!user) return jsonError(403, "Origem ou sessão não autorizada.");
  const parsed = inputSchema.safeParse(await readJson(request));
  if (!parsed.success) return jsonError(400, "Solicitação inválida.");
  const input = parsed.data;
  if (input.action === "renameBranch") {
    const result = await setVpsBranchName(user.id, input.taskId, input.branch);
    return result.ok ? NextResponse.json({ ok: true }) : jsonError(409, result.error);
  }
  const worker = await getVpsWorkerStatus(user.id);
  if (!worker.online) return jsonError(409, "O executor da VPS está offline.");
  if (!worker.projectWork) return jsonError(409, "O executor da VPS precisa ser atualizado.");
  if ((input.action === "size" || input.action === "taskTree") && !worker.repositoryFiles) {
    return jsonError(409, "Atualize o executor da VPS para acessar os arquivos.");
  }
  if (input.action === "taskTree") {
    const { taskId, folder, path } = input;
    if (!await taskFileContext(user.id, taskId, folder)) return jsonError(409, "Os arquivos da tarefa estão indisponíveis.");
    const id = await readProjectWork(user.id, { bindingId: taskId, taskId, kind: input.action, path: JSON.stringify({ folder, path }) });
    return id ? NextResponse.json({ id }) : jsonError(429, "Limite de consultas alcançado. Aguarde alguns minutos.");
  }
  if (input.action === "confirm") {
    const ok = await confirmPublication(user.id, input.id, input.sha, input.branch);
    return ok ? NextResponse.json({ ok }) : jsonError(409, "A publicação não está disponível para esta revisão.");
  }
  if (input.action === "prepare") {
    if (!worker.followUps) return jsonError(409, "Atualize o executor da VPS para gerar o PR na conversa.");
    const result = await preparePublication(user.id, input.taskId, input.bindingId, worker.agents);
    return result.ok ? NextResponse.json({ ok: true }) : jsonError(409, result.error);
  }
  if ("folder" in input) {
    const { taskId, folder, file, previousPath } = input;
    const context = await taskDiffContext(user.id, taskId, folder);
    if (!context) return jsonError(409, "As alterações deste repositório estão indisponíveis.");
    if (input.revision && input.revision !== context.revision) return jsonError(409, "A revisão mudou. Abra as alterações novamente.");
    const id = await readProjectWork(user.id, { taskId, bindingId: context.bindingId, kind: input.action,
      path: JSON.stringify({ folder, file, previousPath, revision: context.revision }) });
    return id ? NextResponse.json({ id }) : jsonError(429, "Limite de consultas alcançado. Aguarde alguns minutos.");
  }
  if ((input.action === "file" && !input.path) || (input.action === "size" && input.path)) {
    return jsonError(400, "Caminho inválido.");
  }
  const binding = (await githubProjectBindings(user.id, true)).find(({ id }) => id === input.bindingId);
  if (!binding || !isReadyGithubProject(binding)) return jsonError(409, "O repositório ainda não está disponível na VPS.");
  if (!binding.profileId && !worker.repositoryFiles) return jsonError(409, "Atualize o executor da VPS para acessar este repositório.");
  const id = await readProjectWork(user.id, { ...input, kind: input.action });
  return id ? NextResponse.json({ id }) : jsonError(429, "Limite de consultas alcançado. Aguarde alguns minutos.");
}
