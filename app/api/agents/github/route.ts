import { NextResponse } from "next/server";

import { validateSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { jsonError, readJson } from "@/lib/tasks/auth";
import { applyGithubAction, githubBrowserAction, githubPanel } from "@/lib/vps-agents/github";
import { getVpsWorkerStatus, isVpsWorkerOwner } from "@/lib/vps-agents/worker";

async function owner() {
  const user = await validateSession();
  return user && isVpsWorkerOwner(user.email) ? user : null;
}

export async function GET() {
  const user = await owner();
  if (!user) return jsonError(403, "Acesso restrito à conta administradora.");
  const [worker, panel] = await Promise.all([getVpsWorkerStatus(user.id), githubPanel(user.id)]);
  return NextResponse.json({ ...panel, online: worker.online }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const user = await owner();
  if (!user || request.headers.get("origin") !== new URL(env.APP_URL).origin) return jsonError(403, "Origem não permitida.");
  const parsed = githubBrowserAction.safeParse(await readJson(request));
  if (!parsed.success) return jsonError(400, "Confira os dados enviados.");
  if (!await applyGithubAction(user.id, parsed.data)) return jsonError(409, "Perfil, projeto ou repositório indisponível.");
  return NextResponse.json({ ok: true });
}
