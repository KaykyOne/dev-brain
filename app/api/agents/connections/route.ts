import { NextResponse } from "next/server";

import { validateSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { jsonError, readJson } from "@/lib/tasks/auth";
import { browserConnectionAction, cancelConnection, enqueueConnection, listConnections, submitClaudeCode } from "@/lib/vps-agents/connections";
import { listAgentUsage, requestAgentUsage } from "@/lib/vps-agents/usage";
import { getVpsWorkerStatus, isVpsWorkerOwner } from "@/lib/vps-agents/worker";

async function owner() {
  const user = await validateSession();
  return user && isVpsWorkerOwner(user.email) ? user : null;
}

export async function GET() {
  const user = await owner();
  if (!user) return jsonError(403, "Acesso restrito à conta administradora.");
  const [worker, connections, usage] = await Promise.all([getVpsWorkerStatus(user.id), listConnections(user.id), listAgentUsage(user.id)]);
  return NextResponse.json({ online: worker.online, agents: worker.agents, connections, usage }, {
    headers: { "Cache-Control": "no-store" },
  });
}

export async function POST(request: Request) {
  const user = await owner();
  if (!user || request.headers.get("origin") !== new URL(env.APP_URL).origin) return jsonError(403, "Origem não permitida.");
  const parsed = browserConnectionAction.safeParse(await readJson(request));
  if (!parsed.success) return jsonError(400, "Dados inválidos.");
  const input = parsed.data;
  if (input.action === "cancel") {
    await cancelConnection(user.id, input.agent);
  } else if (input.action === "submit") {
    if (!await submitClaudeCode(user.id, input.id, input.code)) return jsonError(409, "O prompt de login está indisponível.");
  } else {
    const worker = await getVpsWorkerStatus(user.id);
    if (!worker.online) return jsonError(409, "O executor da VPS está offline.");
    if (input.action === "usage") {
      if (!worker.agents[input.agent]) return jsonError(409, "Conecte o agente para consultar os limites.");
      const connections = await listConnections(user.id);
      if (connections.some((item) => item.agent === input.agent && ["queued", "running"].includes(item.status))) {
        return jsonError(409, "Aguarde a conexão do agente.");
      }
      await requestAgentUsage(user.id, input.agent, input.force);
    } else {
      await enqueueConnection(user.id, input.agent, input.action);
    }
  }
  return NextResponse.json({ ok: true });
}
