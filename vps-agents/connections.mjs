import { setTimeout as sleep } from "node:timers/promises";

import { runContainer, runDocker } from "./docker.mjs";

const codex = ["codex", "-c", 'cli_auth_credentials_store="file"'];
const claudeHosts = new Set(["claude.ai", "platform.claude.com", "console.anthropic.com"]);

export function nativeAuthCommand(agent, command) {
  if (agent === "codex") {
    return command === "login" ? [...codex, "login", "--device-auth"] : [...codex, "logout"];
  }
  return command === "login" ? ["claude", "auth", "login", "--claudeai"] : ["claude", "auth", "logout"];
}

export function readLoginPrompt(agent, output) {
  const clean = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  if (agent === "codex") {
    const url = "https://auth.openai.com/codex/device";
    const deviceCode = clean.match(/\b([A-Z0-9]{4,6}-[A-Z0-9]{4,6})(?=\s)/)?.[1];
    return clean.includes(url) && deviceCode ? { url, deviceCode } : {};
  }
  for (const [value] of clean.matchAll(/https:\/\/[^\s<>"]+(?=\s)/g)) {
    try {
      const url = new URL(value);
      if (claudeHosts.has(url.hostname) && !url.username && !url.password && !url.port
        && url.pathname === "/oauth/authorize" && url.search.length > 1) return { url: url.href };
    } catch {
      continue;
    }
  }
  return {};
}

export async function runConnection({ request, config, api, runner, status, isStopping }) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(request.id)
    || !["claude", "codex"].includes(request.agent) || !["login", "logout"].includes(request.command)) return;

  const { id, agent, command } = request;
  const name = `devbrain-agent-login-${id}`;
  const sync = (payload = {}) => api({ action: "connection", runner, id, ...payload });
  let output = "";
  let sendCode;
  let finished = false;
  let succeeded = false;
  let inputReceived = false;
  let lastAccepted = Date.now();
  let lastHeartbeat = 0;
  const settled = new AbortController();

  const execution = runContainer(config, {
    agent,
    name,
    command: ["timeout", "--kill-after=5s", "900s", ...nativeAuthCommand(agent, command)],
    onOutput: command === "login" ? (chunk) => { output = (output + chunk).slice(-8192); } : undefined,
    onInput: agent === "claude" && command === "login" ? (write) => { sendCode = write; } : undefined,
  }).then((result) => { succeeded = result.code === 0; }).catch(() => {}).finally(() => {
    finished = true;
    settled.abort();
  });

  while (!finished) {
    try {
      const reply = await sync({ ...readLoginPrompt(agent, output), inputReceived });
      if (!reply.active) {
        await runDocker(["rm", "-f", name]);
        await execution;
        return;
      }
      lastAccepted = Date.now();
      if (reply.code && sendCode && !inputReceived) {
        sendCode(`${reply.code}\n`);
        inputReceived = true;
      }
      if (Date.now() - lastHeartbeat > 5000) {
        await api({ action: "poll", runner, ...status, claim: false });
        lastHeartbeat = Date.now();
      }
    } catch {
      // A próxima consulta retoma a tentativa, enquanto o executor ainda tiver contato recente.
    }
    if (!finished && (isStopping() || Date.now() - lastAccepted > 30_000)) {
      await runDocker(["rm", "-f", name]);
      break;
    }
    await sleep(1100, undefined, { signal: settled.signal }).catch(() => {});
  }
  await execution;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await sync({ result: succeeded ? "done" : "failed" });
      return;
    } catch {
      await sleep(1000);
    }
  }
}
