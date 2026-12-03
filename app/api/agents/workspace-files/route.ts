import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import { projects } from "@/db/schema";
import { validateSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { jsonError, readJson } from "@/lib/tasks/auth";
import { saveWorkspaceFile, workspaceFile, workspaceFileLimit, workspaceFileList } from "@/lib/vps-agents/workspace-files";
import { workspaceFilePath } from "@/lib/vps-agents/workspace-paths";
import { isVpsWorkerOwner } from "@/lib/vps-agents/worker";

const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), projectId: z.uuid(), path: z.string(), text: z.string().max(workspaceFileLimit) }),
  z.object({ action: z.literal("remove"), projectId: z.uuid(), path: z.string() }),
]);
const uploadSchema = z.object({ projectId: z.uuid(), path: z.string(), file: z.file().max(workspaceFileLimit) });

async function owner() {
  const user = await validateSession();
  return user && isVpsWorkerOwner(user.email) ? user : null;
}

export async function GET(request: Request) {
  const user = await owner();
  if (!user) return jsonError(403, "Acesso restrito à conta administradora.");
  const params = new URL(request.url).searchParams;
  const id = z.uuid().safeParse(params.get("projectId"));
  if (!id.success) return jsonError(400, "Projeto inválido.");
  const [project] = await db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, id.data), eq(projects.ownerId, user.id))).limit(1);
  if (!project) return jsonError(404, "Projeto indisponível.");
  const rawPath = params.get("path");
  if (!rawPath) return NextResponse.json({ files: await workspaceFileList(project.id) }, { headers: { "Cache-Control": "no-store" } });
  const path = workspaceFilePath(rawPath);
  if (!path) return jsonError(400, "Caminho inválido.");
  const content = await workspaceFile(project.id, path);
  if (!content) return jsonError(404, "Arquivo indisponível.");
  return new Response(new Uint8Array(content), { headers: {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(path.split("/").at(-1) ?? "arquivo").replaceAll("'", "%27")}`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  } });
}

export async function POST(request: Request) {
  const user = await owner();
  if (!user || request.headers.get("origin") !== new URL(env.APP_URL).origin) return jsonError(403, "Origem não permitida.");
  let error: string | null;
  if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
    const form = await request.formData().catch(() => null);
    if (!form) return jsonError(400, "Envio inválido.");
    const parsed = uploadSchema.safeParse(Object.fromEntries(form));
    if (!parsed.success) return jsonError(400, "Confira o arquivo e o limite de 2 MiB.");
    const { projectId, path, file } = parsed.data;
    error = await saveWorkspaceFile(user.id, projectId, path || file.name, Buffer.from(await file.arrayBuffer()));
  } else {
    const parsed = requestSchema.safeParse(await readJson(request));
    if (!parsed.success) return jsonError(400, "Confira o caminho e o conteúdo.");
    const input = parsed.data;
    error = await saveWorkspaceFile(user.id, input.projectId, input.path, input.action === "save" ? Buffer.from(input.text) : null);
  }
  return error ? jsonError(409, error) : NextResponse.json({ ok: true });
}
