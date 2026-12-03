import { NextResponse } from "next/server";
import { z } from "zod";
import { authenticateTaskRequest, jsonError, readJson } from "@/lib/tasks/auth";
import { cancelPullRequestJob, requestPullRequests, updatePullRequestJob } from "@/lib/tasks/pull-requests";
import { pullRequestSchema } from "@/lib/validations/task";

const updateSchema = z.object({
  runner: z.string().trim().min(1).max(100), workerId: z.uuid(), requestId: z.uuid(),
  action: z.enum(["claim", "heartbeat", "complete", "cancel"]),
  pullRequests: z.array(pullRequestSchema).max(200).optional(), error: z.string().max(2000).optional(),
}).strict();

export async function POST(request: Request, ctx: RouteContext<"/api/tasks/[id]/pull-requests">) {
  const auth = await authenticateTaskRequest(request);
  if (!auth.ok) return auth.response;
  const { id } = await ctx.params;
  if (!z.uuid().safeParse(id).success) return jsonError(404, "Tarefa não encontrada");
  const text = await request.text();
  let body: unknown = {};
  try { if (text.trim()) body = JSON.parse(text); } catch { return jsonError(400, "Corpo JSON inválido"); }
  const parsed = z.object({ repository: z.string().min(1).max(500).optional() }).strict().safeParse(body);
  if (!parsed.success) return jsonError(400, "Dados inválidos");
  const result = await requestPullRequests(auth.caller.ownerId, id, parsed.data.repository);
  return result.ok ? NextResponse.json({ job: result.data }) : jsonError(409, result.error);
}

export async function PATCH(request: Request, ctx: RouteContext<"/api/tasks/[id]/pull-requests">) {
  const auth = await authenticateTaskRequest(request);
  if (!auth.ok) return auth.response;
  const { id } = await ctx.params;
  if (!z.uuid().safeParse(id).success) return jsonError(404, "Tarefa não encontrada");
  const parsed = updateSchema.safeParse(await readJson(request));
  if (!parsed.success) return jsonError(400, "Dados inválidos");
  const ok = await updatePullRequestJob(auth.caller.ownerId, id, parsed.data);
  return ok ? NextResponse.json({ ok: true }) : jsonError(409, "Pedido indisponível para este executor");
}

export async function DELETE(request: Request, ctx: RouteContext<"/api/tasks/[id]/pull-requests">) {
  const auth = await authenticateTaskRequest(request);
  if (!auth.ok) return auth.response;
  const { id } = await ctx.params;
  if (!z.uuid().safeParse(id).success) return jsonError(404, "Tarefa não encontrada");
  await cancelPullRequestJob(auth.caller.ownerId, id);
  return NextResponse.json({ ok: true });
}
