import { runContainer } from "./docker.mjs";

const clampPercent = (value) => Math.max(0, Math.min(100, value));
const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function parseClaudeReset(text, now) {
  const m = text.match(/^(?:([A-Za-z]{3,9})\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(UTC\)$/i);
  if (!m) return undefined;
  const current = new Date(now);
  const year = current.getUTCFullYear();
  const month = m[1] ? months.indexOf(m[1].slice(0, 3).toLowerCase()) : current.getUTCMonth();
  const day = m[2] ? Number(m[2]) : current.getUTCDate();
  const minutes = Number(m[4] ?? 0);
  const hours = Number(m[3]);
  if (month < 0 || day < 1 || day > 31 || hours < 1 || hours > 12 || minutes > 59) return undefined;
  const hour = hours % 12 + (m[5].toLowerCase() === "pm" ? 12 : 0);
  let reset = Date.UTC(year, month, day, hour, minutes);
  if (m[1] && new Date(reset).getUTCMonth() !== month) return undefined;
  if (m[1] && reset < now - 86_400_000) reset = Date.UTC(year + 1, month, day, hour, minutes);
  if (!m[1] && reset < now) reset += 86_400_000;
  return reset;
}

function windowLabel(minutes, fallback) {
  if (minutes === 10080) return "Semana";
  if (!Number.isFinite(minutes) || minutes <= 0) return fallback;
  if (minutes % 1440 === 0) return `Janela de ${minutes / 1440} dias`;
  if (minutes % 60 === 0) return `Janela de ${minutes / 60} h`;
  return `Janela de ${minutes} min`;
}

export function parseCodexUsage(limits) {
  const windows = [[limits?.primary, "Janela curta"], [limits?.secondary, "Janela longa"]].flatMap(([window, fallback]) => {
    const used = window?.usedPercent ?? window?.used_percent;
    if (!Number.isFinite(used)) return [];
    const reset = window.resetsAt ?? window.resets_at;
    return [{
      label: windowLabel(window.windowDurationMins ?? window.window_minutes, fallback),
      usedPercent: clampPercent(used),
      resetsAt: Number.isSafeInteger(reset) && reset >= 0 && reset < 10_000_000_000 ? reset * 1000 : undefined,
    }];
  });
  const notes = [];
  if (limits?.credits?.unlimited) notes.push("Créditos ilimitados.");
  else if (limits?.credits?.hasCredits ?? limits?.credits?.has_credits) {
    const balance = String(limits.credits.balance ?? "");
    if (/^[\d.,]+$/.test(balance)) notes.push(`Créditos disponíveis: ${balance}.`);
  }
  if (limits?.rateLimitReachedType ?? limits?.rate_limit_reached_type) notes.push("Limite atingido.");
  const plan = limits?.planType ?? limits?.plan_type;
  return { windows, notes, plan: typeof plan === "string" ? plan.slice(0, 64) : undefined };
}

export function parseClaudeUsage(text, now = Date.now()) {
  const windows = [];
  const notes = [];
  let plan;
  for (const line of text.split("\n")) {
    const match = line.trim().match(/^(.+?):\s*(\d+(?:[.,]\d+)?)%\s*used\s*[·•]\s*resets\s+(.+)$/i);
    if (match) {
      const raw = match[1].trim();
      const week = raw.match(/^current week(?:\s*\((.+)\))?$/i);
      let label = raw;
      if (/^current session$/i.test(raw)) label = "Sessão atual (5 h)";
      else if (week) label = `Semana · ${!week[1] || /^all models$/i.test(week[1]) ? "todos os modelos" : week[1]}`;
      windows.push({
        label: label.slice(0, 80),
        usedPercent: clampPercent(Number(match[2].replace(",", "."))),
        resetsAt: parseClaudeReset(match[3].trim(), now),
        resetsText: match[3].trim().slice(0, 160),
      });
    } else if (/using your subscription/i.test(line)) {
      plan = "Assinatura";
    } else if (/api key|pay[- ]as[- ]you[- ]go/i.test(line) && !notes.length) {
      notes.push("A conta usa cobrança por uso da API.");
    }
  }
  return { windows: windows.slice(0, 12), notes, plan };
}

async function codexUsage(config) {
  let write;
  let close;
  let sample;
  const send = (message) => write?.(JSON.stringify(message) + "\n");
  await runContainer(config, {
    agent: "codex",
    command: ["timeout", "--kill-after=3s", "20s", "codex", "-c", 'cli_auth_credentials_store="file"', "app-server", "--listen", "stdio://"],
    onInput(sendInput, closeInput) {
      write = sendInput;
      close = closeInput;
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "devbrain", title: "DevBrain", version: "1.0.0" } } });
    },
    onLine(line) {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.id === 1) {
        if (message.error) return close?.();
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read" });
      } else if (message?.id === 2) {
        if (!message.error) sample = parseCodexUsage(message.result?.rateLimits ?? message.result?.rate_limits);
        close?.();
      }
    },
  });
  return sample;
}

export async function readAgentUsage(agent, config) {
  try {
    let sample;
    if (agent === "codex") {
      sample = await codexUsage(config);
    } else if (agent === "claude") {
      const result = await runContainer(config, {
        agent,
        command: ["timeout", "--kill-after=3s", "45s", "env", "-u", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
          "DISABLE_TELEMETRY=1", "DISABLE_ERROR_REPORTING=1", "NO_COLOR=1", "TZ=UTC", "claude", "-p", "/usage"],
      });
      if (result.code === 0) sample = parseClaudeUsage(result.stdout);
    }
    return sample && (sample.windows.length || sample.notes.length) ? { ...sample, fetchedAt: Date.now() } : null;
  } catch {
    return null;
  }
}
