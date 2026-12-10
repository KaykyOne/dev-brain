import { randomUUID } from "node:crypto";
import { z } from "zod";

import { validateSession } from "@/lib/auth/session";
import { jsonError } from "@/lib/tasks/auth";
import { repositoryFilePath } from "@/lib/validations/vps-project-work";
import { relayDownload, waitForDownload } from "@/lib/vps-agents/download-relay";
import { githubProjectBindings, isReadyGithubProject } from "@/lib/vps-agents/github";
import { discardDownload, getProjectWork, readProjectWork } from "@/lib/vps-agents/project-work";
import { taskFileContext, taskFilePath } from "@/lib/vps-agents/task-files";
import { authenticateVpsWorker, getVpsWorkerStatus, isVpsWorkerOwner } from "@/lib/vps-agents/worker";

export async function GET(request: Request) {
  const user = await validateSession();
  if (!user || !isVpsWorkerOwner(user.email)) return jsonError(403, "Acesso restrito à conta administradora.");
  const params = new URL(request.url).searchParams;
  const path = repositoryFilePath.safeParse(params.get("path"));
  if (!path.success || !path.data) return jsonError(400, "Caminho inválido.");

  const worker = await getVpsWorkerStatus(user.id);
  if (!worker.online || !worker.repositoryFiles) return jsonError(409, "O executor da VPS está offline ou precisa ser atualizado.");
  const task = z.uuid().safeParse(params.get("taskId"));
  const binding = z.uuid().safeParse(params.get("bindingId"));
  let job: Parameters<typeof readProjectWork>[1];
  if (task.success) {
    const file = taskFilePath.safeParse({ path: path.data, folder: params.get("folder") });
    if (!file.success || !await taskFileContext(user.id, task.data, file.data.folder)) {
      return jsonError(404, "Arquivos da tarefa indisponíveis.");
    }
    job = { bindingId: task.data, taskId: task.data, kind: "taskDownload", path: JSON.stringify(file.data) };
  } else if (binding.success && (await githubProjectBindings(user.id, true)).some((repo) =>
    repo.id === binding.data && isReadyGithubProject(repo))) {
    job = { bindingId: binding.data, kind: "download", path: path.data };
  } else {
    return jsonError(404, "Repositório indisponível.");
  }

  const id = randomUUID();
  const waiting = waitForDownload(id, request.signal);
  let streaming = false;
  try {
    if (!await readProjectWork(user.id, { ...job, id })) return jsonError(429, "Limite de consultas alcançado. Tente novamente.");
    const file = await waiting.response;
    if ("error" in file) return jsonError(409, file.error);
    const name = encodeURIComponent(path.data.split("/").at(-1)!).replace(/['()*]/g, (value) => "%" + value.charCodeAt(0).toString(16));
    const response = new Response(file.body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(file.size),
        "Content-Disposition": "attachment; filename*=UTF-8''" + name,
        "X-Content-Type-Options": "nosniff",
        "X-Accel-Buffering": "no",
        "Cache-Control": "no-store",
      },
    });
    streaming = true;
    return response;
  } finally {
    waiting.cancel();
    if (!streaming) await discardDownload(user.id, id);
  }
}

export async function PUT(request: Request) {
  const owner = await authenticateVpsWorker(request);
  if (!owner) return jsonError(401, "Executor não autorizado.");
  const params = new URL(request.url).searchParams;
  const id = z.uuid().safeParse(params.get("id"));
  const sizeHeader = request.headers.get("x-file-size") ?? "";
  const size = Number(sizeHeader);
  if (!id.success || !/^\d+$/.test(sizeHeader) || !Number.isSafeInteger(size)) return jsonError(400, "Transferência inválida.");
  const job = await getProjectWork(owner.id, id.data);
  if (!job || job.status !== "running" || job.runner !== params.get("runner") ||
    (job.kind !== "download" && job.kind !== "taskDownload")) return jsonError(404, "Transferência indisponível.");
  const sent = await relayDownload(id.data, request.body, size, request.signal);
  return sent ? new Response(null, { status: 204 }) : jsonError(409, "Download encerrado.");
}
