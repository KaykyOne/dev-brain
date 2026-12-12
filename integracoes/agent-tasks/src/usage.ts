import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { codexHome } from './models';
import { resolveSpawn } from './runner';
import { AgentId } from './types';

/** Uma janela de limite (ex.: a sessão de 5 horas, ou a semana). */
export interface UsageWindow {
  label: string;
  /** 0–100. */
  usedPercent: number;
  /** Quando a janela reinicia (epoch em ms), se conseguimos interpretar. */
  resetsAt?: number;
  /** O texto original do reset, usado quando não dá para interpretar a data. */
  resetsText?: string;
}

export interface AgentUsage {
  agent: AgentId;
  ok: boolean;
  /** Plano da conta (ex.: plus, pro), quando a CLI informa. */
  plan?: string;
  windows: UsageWindow[];
  /** Avisos curtos (créditos, limite atingido, dados em cache...). */
  notes: string[];
  error?: string;
  fetchedAt: number;
  /** `cache`: último valor que a CLI gravou em disco (pode estar desatualizado). */
  source: 'live' | 'cache';
}

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

function tzOffsetMs(epoch: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
      .formatToParts(new Date(epoch))
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(epoch / 1000) * 1000;
}

/** Instante (epoch ms) em que o relógio de `timeZone` marca a data/hora dadas. */
function zonedEpoch(y: number, mo: number, d: number, h: number, mi: number, timeZone: string): number {
  const guess = Date.UTC(y, mo, d, h, mi);
  const first = guess - tzOffsetMs(guess, timeZone);
  return guess - tzOffsetMs(first, timeZone);
}

/**
 * Interpreta o reset que o Claude imprime: "Nov 10, 12:30pm (America/Sao_Paulo)", "Nov 13, 10am (...)" ou só "3:15pm (...)".
 * Sem ano no texto: usa o ano corrente, ou o seguinte se a data já tiver passado.
 */
export function parseResetText(text: string, now = Date.now()): number | undefined {
  const m = text.trim().match(/^(?:([A-Za-z]{3,9})\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:\(([^)]+)\))?$/i);
  if (!m) {
    return undefined;
  }
  let hour = +m[3] % 12;
  if (m[5].toLowerCase() === 'pm') {
    hour += 12;
  }
  const minute = m[4] ? +m[4] : 0;
  let zone = m[6]?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
  const nowParts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric' })
      .formatToParts(new Date(now))
      .map((p) => [p.type, p.value]),
  );
  let year = +nowParts.year;
  let month = +nowParts.month - 1;
  let day = +nowParts.day;
  if (m[1]) {
    const mo = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mo === undefined) {
      return undefined;
    }
    month = mo;
    day = +m[2];
    let at = zonedEpoch(year, month, day, hour, minute, zone);
    if (at < now - 24 * 3600 * 1000) {
      at = zonedEpoch(year + 1, month, day, hour, minute, zone);
    }
    return at;
  }
  let at = zonedEpoch(year, month, day, hour, minute, zone);
  if (at < now) {
    at = zonedEpoch(year, month, day + 1, hour, minute, zone);
  }
  return at;
}

function claudeLabel(raw: string): string {
  const label = raw.trim();
  if (/^current session$/i.test(label)) {
    return 'Sessão atual (5 h)';
  }
  const week = label.match(/^current week(?:\s*\((.+)\))?$/i);
  if (week) {
    return !week[1] || /^all models$/i.test(week[1]) ? 'Semana · todos os modelos' : `Semana · ${week[1]}`;
  }
  return label;
}

/** Interpreta a saída de `claude -p "/usage"`. */
export function parseClaudeUsage(text: string, now = Date.now()): Pick<AgentUsage, 'windows' | 'notes' | 'plan'> {
  const windows: UsageWindow[] = [];
  const notes: string[] = [];
  let plan: string | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const m = line.match(/^(.+?):\s*(\d+(?:[.,]\d+)?)%\s*used\s*[·•]\s*resets\s+(.+)$/i);
    if (m) {
      windows.push({
        label: claudeLabel(m[1]),
        usedPercent: Math.min(100, Math.max(0, parseFloat(m[2].replace(',', '.')))),
        resetsAt: parseResetText(m[3], now),
        resetsText: m[3].trim(),
      });
    } else if (/using your subscription/i.test(line)) {
      plan = 'assinatura';
    } else if (/api key|using (an )?api|pay[- ]as[- ]you[- ]go/i.test(line)) {
      notes.push('Usando chave de API: não há limite de plano, a cobrança é por uso.');
    }
  }
  return { windows, notes, plan };
}

/** Roda `claude -p "/usage"` (~3 s). Não precisa de login extra nem lê credenciais. */
export function fetchClaudeUsage(command: string, timeoutMs = 45_000): Promise<AgentUsage> {
  const spec = resolveSpawn(command, ['-p', '/usage']);
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    const finish = (u: Omit<AgentUsage, 'agent' | 'fetchedAt' | 'source'>) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve({ agent: 'claude', fetchedAt: Date.now(), source: 'live', ...u });
      }
    };
    const child = spawn(spec.file, spec.args, { shell: spec.shell, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } });
    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, windows: [], notes: [], error: 'O Claude Code demorou demais para informar o uso.' });
    }, timeoutMs);
    child.stdout?.on('data', (d) => (out += d.toString()));
    child.stderr?.on('data', (d) => (err += d.toString()));
    child.on('error', (e) => finish({ ok: false, windows: [], notes: [], error: `Não foi possível iniciar "${command}": ${e.message}` }));
    child.on('close', () => {
      const parsed = parseClaudeUsage(out);
      if (parsed.windows.length || parsed.notes.length) {
        finish({ ok: true, ...parsed });
      } else {
        const first = (out + '\n' + err).split('\n').map((l) => l.trim()).find(Boolean);
        finish({ ok: false, windows: [], notes: [], error: first ? `Resposta inesperada do Claude Code: ${first.slice(0, 160)}` : 'O Claude Code não informou o uso.' });
      }
    });
  });
}

function windowLabel(minutes: number | undefined, fallback: string): string {
  if (minutes === 300) {
    return 'Janela de 5 h';
  }
  if (minutes === 10080) {
    return 'Semana';
  }
  if (!minutes) {
    return fallback;
  }
  return minutes % 1440 === 0 ? `Janela de ${minutes / 1440} dias` : minutes % 60 === 0 ? `Janela de ${minutes / 60} h` : `Janela de ${minutes} min`;
}

function codexWindow(w: any, fallback: string): UsageWindow | undefined {
  if (!w || typeof (w.usedPercent ?? w.used_percent) !== 'number') {
    return undefined;
  }
  const reset = w.resetsAt ?? w.resets_at;
  return {
    label: windowLabel(w.windowDurationMins ?? w.window_minutes, fallback),
    usedPercent: Math.min(100, Math.max(0, w.usedPercent ?? w.used_percent)),
    resetsAt: typeof reset === 'number' ? reset * 1000 : undefined,
  };
}

/** Converte o objeto de limites do Codex (do app-server ou dos arquivos de sessão). */
export function parseCodexRateLimits(rl: any): Pick<AgentUsage, 'windows' | 'notes' | 'plan'> {
  const windows = [codexWindow(rl?.primary, 'Janela curta'), codexWindow(rl?.secondary, 'Janela longa')].filter((w): w is UsageWindow => !!w);
  const notes: string[] = [];
  const credits = rl?.credits;
  if (credits?.unlimited) {
    notes.push('Créditos ilimitados.');
  } else if (credits?.hasCredits ?? credits?.has_credits) {
    notes.push(`Créditos disponíveis: ${credits.balance}.`);
  }
  const reached = rl?.rateLimitReachedType ?? rl?.rate_limit_reached_type;
  if (reached) {
    notes.push(`Limite atingido (${reached}).`);
  }
  return { windows, notes, plan: typeof (rl?.planType ?? rl?.plan_type) === 'string' ? rl.planType ?? rl.plan_type : undefined };
}

/** Último valor de limites que o Codex gravou nos arquivos de sessão (reserva se o app-server não responder). */
export function readCodexUsageFromSessions(home = codexHome()): AgentUsage | undefined {
  try {
    const files: { file: string; mtime: number }[] = [];
    const walk = (dir: string, depth: number) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory() && depth < 4) {
          walk(p, depth + 1);
        } else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
          files.push({ file: p, mtime: fs.statSync(p).mtimeMs });
        }
      }
    };
    walk(path.join(home, 'sessions'), 0);
    files.sort((a, b) => b.mtime - a.mtime);
    for (const { file, mtime } of files.slice(0, 5)) {
      const size = fs.statSync(file).size;
      const fd = fs.openSync(file, 'r');
      const len = Math.min(size, 256 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      fs.closeSync(fd);
      const lines = buf.toString('utf8').split('\n').reverse();
      for (const line of lines) {
        if (!line.includes('"rate_limits"')) {
          continue;
        }
        try {
          const ev = JSON.parse(line);
          const rl = ev?.payload?.rate_limits ?? ev?.rate_limits;
          const parsed = parseCodexRateLimits(rl);
          if (parsed.windows.length) {
            return {
              agent: 'codex',
              ok: true,
              ...parsed,
              notes: [...parsed.notes, 'Último valor salvo pelo Codex: pode estar desatualizado.'],
              fetchedAt: mtime,
              source: 'cache',
            };
          }
        } catch {
          // linha cortada: tenta a anterior
        }
      }
    }
  } catch {
    // sem sessões
  }
  return undefined;
}

/** Pergunta ao `codex app-server` os limites da conta (ao vivo): `account/rateLimits/read`. */
export function fetchCodexUsage(command: string, timeoutMs = 20_000, home = codexHome()): Promise<AgentUsage> {
  const spec = resolveSpawn(command, ['app-server']);
  return new Promise((resolve) => {
    let done = false;
    let buffer = '';
    const fallback = (reason: string) => {
      const cached = readCodexUsageFromSessions(home);
      finish(cached ? { ...cached } : { agent: 'codex', ok: false, windows: [], notes: [], error: reason, fetchedAt: Date.now(), source: 'live' });
    };
    const finish = (u: AgentUsage) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        try {
          child.kill();
        } catch {
          // já saiu
        }
        resolve(u);
      }
    };
    const child = spawn(spec.file, spec.args, { shell: spec.shell, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, NO_COLOR: '1' } });
    const timer = setTimeout(() => fallback('O Codex demorou demais para informar o uso.'), timeoutMs);
    const send = (o: unknown) => child.stdin?.write(JSON.stringify(o) + '\n');
    child.stdin?.on('error', () => undefined);
    child.on('error', (e) => fallback(`Não foi possível iniciar "${command}": ${e.message}`));
    child.on('close', () => fallback('O Codex encerrou sem informar o uso.'));
    child.stdout?.on('data', (d) => {
      buffer += d.toString();
      let i: number;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (msg.id === 2) {
          const rl = msg.result?.rateLimits ?? msg.result?.rate_limits;
          const parsed = parseCodexRateLimits(rl);
          if (msg.error || !parsed.windows.length) {
            fallback(msg.error?.message ? `Codex: ${String(msg.error.message).slice(0, 160)}` : 'O Codex não informou limites para esta conta.');
          } else {
            finish({ agent: 'codex', ok: true, ...parsed, fetchedAt: Date.now(), source: 'live' });
          }
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-tasks', title: 'Agent Tasks', version: '1.0.0' } } });
  });
}

/** Consulta de uso com cache curto e sem consultas simultâneas repetidas. */
export class UsageService {
  private readonly cache = new Map<AgentId, AgentUsage>();
  private readonly inflight = new Map<AgentId, Promise<AgentUsage>>();

  constructor(
    private readonly commands: () => Record<AgentId, string>,
    private readonly ttlMs = 45_000,
  ) {}

  last(agent: AgentId): AgentUsage | undefined {
    return this.cache.get(agent);
  }

  get(agent: AgentId, force = false): Promise<AgentUsage> {
    const cached = this.cache.get(agent);
    if (!force && cached?.ok && Date.now() - cached.fetchedAt < this.ttlMs && cached.source === 'live') {
      return Promise.resolve(cached);
    }
    let pending = this.inflight.get(agent);
    if (!pending) {
      const cmd = this.commands()[agent];
      pending = (agent === 'claude' ? fetchClaudeUsage(cmd) : fetchCodexUsage(cmd))
        .then((u) => {
          this.cache.set(agent, u);
          return u;
        })
        .finally(() => this.inflight.delete(agent));
      this.inflight.set(agent, pending);
    }
    return pending;
  }
}
