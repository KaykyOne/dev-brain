import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveSpawn } from './runner';
import { AgentId } from './types';

/** Um modelo escolhível no formulário e no chat. `id` é o que vai para `--model` / `-m`. */
export interface ModelOption {
  id: string;
  label: string;
  description?: string;
  group: string;
}

export const GROUP_ALIASES = 'Apelidos (sempre o mais novo)';
export const GROUP_IDS = 'IDs completos';
export const GROUP_CODEX = 'Modelos do Codex';
export const GROUP_USER = 'Seus modelos';

/** Apelidos que o Claude Code aceita (lista da CLI instalada; serve de reserva se ela não responder). */
export const CLAUDE_FALLBACK_ALIASES = ['opus', 'sonnet', 'haiku', 'fable', 'best', 'opusplan', 'opus[1m]', 'sonnet[1m]', 'fable[1m]'];

/** IDs completos conhecidos do Claude. Podem ser usados para fixar uma versão. */
export const CLAUDE_FULL_IDS: ModelOption[] = [
  { id: 'claude-fable-5-1', label: 'Fable 5.1', group: GROUP_IDS },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', group: GROUP_IDS },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', group: GROUP_IDS },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', group: GROUP_IDS },
];

const ALIAS_INFO: Record<string, { label: string; description: string }> = {
  opus: { label: 'Opus', description: 'O mais capaz, para tarefas difíceis' },
  sonnet: { label: 'Sonnet', description: 'Equilibrado entre qualidade e custo' },
  haiku: { label: 'Haiku', description: 'Rápido e barato' },
  fable: { label: 'Fable', description: 'Família Fable' },
  best: { label: 'Best', description: 'O melhor modelo disponível na sua conta' },
  opusplan: { label: 'Opus Plan', description: 'Opus para planejar e Sonnet para executar' },
};

export function describeAlias(alias: string): { label: string; description?: string } {
  const long = alias.endsWith('[1m]');
  const base = long ? alias.slice(0, -4) : alias;
  const info = ALIAS_INFO[base];
  if (!info) {
    return { label: alias };
  }
  return { label: long ? `${info.label} · contexto de 1M` : info.label, description: long ? `${info.description}, com janela de 1M de tokens` : info.description };
}

export const codexHome = (): string => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

/** Modelo padrão do `config.toml` do Codex. */
export function codexDefaultModel(home = codexHome()): string | undefined {
  try {
    return fs.readFileSync(path.join(home, 'config.toml'), 'utf8').match(/^model\s*=\s*"([^"]+)"/m)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Modelos que o Codex oferece à sua conta: o `models_cache.json` que a própria CLI mantém atualizado.
 * Só os "visíveis" entram, na ordem de prioridade que o Codex usa.
 */
export function readCodexModels(home = codexHome()): ModelOption[] {
  const out: ModelOption[] = [];
  try {
    const data = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
    const list: any[] = Array.isArray(data?.models) ? data.models : [];
    list
      .filter((m) => typeof m?.slug === 'string' && (m.visibility === undefined || m.visibility === 'list'))
      .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
      .forEach((m) =>
        out.push({
          id: m.slug,
          label: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.slug,
          description: typeof m.description === 'string' ? shorten(m.description, 120) : undefined,
          group: GROUP_CODEX,
        }),
      );
  } catch {
    // sem cache: só o padrão do config.toml
  }
  const def = codexDefaultModel(home);
  if (def && !out.some((m) => m.id === def)) {
    out.unshift({ id: def, label: def, description: 'Padrão do seu config.toml', group: GROUP_CODEX });
  }
  return out;
}

function shorten(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}

/** Extrai os apelidos de "Usage: /model <name>. Available: sonnet, opus, ..., or a full model ID." */
export function parseClaudeAvailable(text: string): string[] {
  const m = text.match(/Available:\s*([^\n]+)/i);
  if (!m) {
    return [];
  }
  return m[1]
    .replace(/,?\s*or a full model ID\.?\s*$/i, '')
    .replace(/\.\s*$/, '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && !/\s/.test(s) && s !== 'default');
}

/** Pergunta à CLI do Claude quais apelidos ela aceita (`/model`). Demora (~13 s): rode em segundo plano. */
export function fetchClaudeAliases(command: string, timeoutMs = 60_000): Promise<string[]> {
  const spec = resolveSpawn(command, ['-p', '/model']);
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (list: string[]) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(list);
      }
    };
    const child = spawn(spec.file, spec.args, { shell: spec.shell, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, NO_COLOR: '1' } });
    const timer = setTimeout(() => {
      child.kill();
      finish([]);
    }, timeoutMs);
    child.stdout?.on('data', (d) => (out += d.toString()));
    child.on('error', () => finish([]));
    child.on('close', () => finish(parseClaudeAvailable(out)));
  });
}

interface Store {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void> | void;
}

const ALIAS_KEY = 'agentTasks.claudeAliases';
const ALIAS_TTL_MS = 24 * 60 * 60 * 1000;

/** Catálogo de modelos por agente, com cache e atualização em segundo plano. */
export class ModelCatalog {
  private aliases?: { list: string[]; at: number };
  private readonly listeners = new Set<() => void>();
  private refreshing?: Promise<void>;

  private store?: Store;

  constructor(
    store?: Store,
    private readonly claudeCommand: () => string = () => 'claude',
    private readonly home: () => string = codexHome,
  ) {
    if (store) {
      this.useStore(store);
    }
  }

  /** Passa a guardar (e a ler) os apelidos do Claude no armazenamento da extensão. */
  useStore(store: Store): void {
    this.store = store;
    const saved = store.get<{ list: string[]; at: number }>(ALIAS_KEY);
    if (saved?.list?.length && !this.aliases) {
      this.aliases = saved;
    }
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** Lista para os seletores. `extra` são os modelos que você acrescentou nas configurações. */
  options(agent: AgentId, extra: string[] = []): ModelOption[] {
    const own = [...new Set(extra.map((s) => s.trim()).filter(Boolean))];
    let base: ModelOption[];
    if (agent === 'claude') {
      const aliases = this.aliases?.list.length ? this.aliases.list : CLAUDE_FALLBACK_ALIASES;
      base = [...aliases.map((id) => ({ id, ...describeAlias(id), group: GROUP_ALIASES })), ...CLAUDE_FULL_IDS];
    } else {
      base = readCodexModels(this.home());
    }
    const seen = new Set(base.map((m) => m.id));
    return [...base, ...own.filter((id) => !seen.has(id)).map((id) => ({ id, label: id, group: GROUP_USER }))];
  }

  /** Atualiza os apelidos do Claude se o cache passou de 24 h (ou com `force`). Nunca lança. */
  refresh(force = false): Promise<void> {
    const fresh = this.aliases && Date.now() - this.aliases.at < ALIAS_TTL_MS;
    if (fresh && !force) {
      return Promise.resolve();
    }
    this.refreshing ??= fetchClaudeAliases(this.claudeCommand())
      .then(async (list) => {
        if (list.length) {
          this.aliases = { list, at: Date.now() };
          await this.store?.update(ALIAS_KEY, this.aliases);
          this.listeners.forEach((cb) => cb());
        }
      })
      .catch(() => undefined)
      .finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }
}
