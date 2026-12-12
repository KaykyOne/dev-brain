import { TaskPullRequest, PullRequestJob, ExecutionActivity } from './types';
import { TaskEdit } from './types';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Tarefa como o DevBrain devolve (GET /api/tasks, claim). */
export interface RemoteTask {
  id: string;
  project: string;
  projectName: string;
  title: string;
  prompt: string;
  agent: 'claude' | 'codex';
  branchMode: 'new' | 'existing';
  branch: string | null;
  baseBranch: string | null;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  position: number;
  source: string;
  runner: string | null;
  resultBranch: string | null;
  pullRequests?: TaskPullRequest[] | null;
  prRequest?: PullRequestJob | null;
  activity?: ExecutionActivity | null;
  changedRepositories?: { path: string; branch?: string }[] | null;
  summary: string | null;
  error: string | null;
  committed: boolean;
  cancelRequested: boolean;
  createdAt: string;
  startedAt: string | null;
  heartbeatAt: string | null;
  finishedAt: string | null;
  attachments: { id: string; name: string; mimeType: string; size: number }[];
  planModel: string | null;
  execModel: string | null;
  planFirst: boolean;
  hasSession: boolean;
  isFollowUp: boolean;
  // Só no detalhe (get, claim):
  plan?: string | null;
  sessionId?: string | null;
  messages?: {
    id: string;
    role: 'user' | 'agent' | 'plan';
    content: string;
    model: string | null;
    agent?: 'claude' | 'codex' | null;
    loadContext?: boolean;
    createdAt: string;
  }[];
}

export interface RemoteProject {
  slug: string;
  name: string;
  defaultBranch: string;
  active: boolean;
}

export interface ProgressReport {
  runner: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  resultBranch?: string;
  summary?: string;
  error?: string;
  logTail?: string;
  committed?: boolean;
  sessionId?: string;
  plan?: string;
  pullRequests?: TaskPullRequest[];
  activity?: ExecutionActivity;
  changedRepositories?: { path: string; branch?: string }[];
}

export class DevBrainError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Normaliza a URL informada: aceita a URL do painel ou a do MCP (…/api/mcp). */
export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/api\/mcp$/, '');
}

/** Lê a URL e a chave do servidor MCP "devbrain" já configurado no Claude Code (~/.claude.json). */
export function detectFromClaudeConfig(): { url?: string; token?: string } {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    const servers: unknown[] = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== 'object') {
        return;
      }
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (key === 'mcpServers' && value && typeof value === 'object' && 'devbrain' in value) {
          servers.push((value as Record<string, unknown>).devbrain);
        } else {
          walk(value);
        }
      }
    };
    walk(raw);
    for (const server of servers as { url?: string; headers?: Record<string, string> }[]) {
      const auth = server?.headers?.Authorization ?? server?.headers?.authorization;
      const token = auth?.match(/^Bearer\s+(dvb_\S+)$/i)?.[1];
      if (server?.url) {
        return { url: normalizeBaseUrl(server.url), token };
      }
    }
  } catch {
    // sem config do Claude Code
  }
  return { token: process.env.DEVBRAIN_TOKEN?.startsWith('dvb_') ? process.env.DEVBRAIN_TOKEN : undefined };
}

export class DevBrainClient {
  readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly token: string,
  ) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
  }

  private async request<T>(method: string, route: string, body?: unknown, timeoutMs = 20_000): Promise<T> {
    const isForm = body instanceof FormData;
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/json',
          ...(body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new DevBrainError(`Não foi possível falar com o DevBrain em ${this.baseUrl}: ${(e as Error).message}`, 0);
    }
    const text = await response.text();
    let data: any = undefined;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      // resposta não-JSON (ex.: página de erro do proxy)
    }
    if (!response.ok) {
      const fieldMsg = data?.fieldErrors ? Object.values(data.fieldErrors).flat().filter(Boolean)[0] : undefined;
      throw new DevBrainError(fieldMsg ? `${data.error}: ${fieldMsg}` : data?.error ?? `HTTP ${response.status}`, response.status);
    }
    return data as T;
  }

  async requestPullRequests(id: string, repository?: string): Promise<PullRequestJob> {
    return (await this.request<{ job: PullRequestJob }>('POST', `/api/tasks/${id}/pull-requests`, repository ? { repository } : undefined)).job;
  }
  async cancelPullRequests(id: string): Promise<void> {
    await this.request('DELETE', `/api/tasks/${id}/pull-requests`);
  }
  async updatePullRequests(id: string, input: { runner: string; workerId: string; requestId: string; action: 'claim' | 'heartbeat' | 'complete' | 'cancel'; pullRequests?: TaskPullRequest[]; error?: string }): Promise<void> {
    await this.request('PATCH', `/api/tasks/${id}/pull-requests`, input);
  }

  async projects(): Promise<RemoteProject[]> {
    return (await this.request<{ projects: RemoteProject[] }>('GET', '/api/tasks/projects')).projects;
  }

  async list(projects: string[]): Promise<RemoteTask[]> {
    const query = projects.length ? `?projects=${encodeURIComponent(projects.join(','))}` : '';
    return (await this.request<{ tasks: RemoteTask[] }>('GET', `/api/tasks${query}`)).tasks;
  }

  async create(input: {
    project: string;
    title: string;
    prompt: string;
    agent: string;
    branchMode: string;
    branch: string;
    baseBranch: string;
    planModel: string;
    execModel: string;
    planFirst: boolean;
    attachments: { name: string; mimeType: string; data: Buffer }[];
  }): Promise<RemoteTask> {
    const form = new FormData();
    for (const key of ['project', 'title', 'prompt', 'agent', 'branchMode', 'branch', 'baseBranch', 'planModel', 'execModel'] as const) {
      form.set(key, input[key]);
    }
    form.set('planFirst', String(input.planFirst));
    for (const file of input.attachments) {
      form.append('attachments', new Blob([new Uint8Array(file.data)], { type: file.mimeType }), file.name);
    }
    return (await this.request<{ task: RemoteTask }>('POST', '/api/tasks', form, 120_000)).task;
  }

  async edit(id: string, input: TaskEdit): Promise<void> {
    await this.request('PUT', `/api/tasks/${id}`, input);
  }

  async get(id: string): Promise<RemoteTask> {
    return (await this.request<{ task: RemoteTask }>('GET', `/api/tasks/${id}`)).task;
  }

  async message(id: string, content: string, model = '', opts: { agent?: string; loadContext?: boolean } = {}): Promise<void> {
    await this.request('POST', `/api/tasks/${id}/messages`, { content, model, ...opts });
  }

  async claim(projects: string[], runner: string): Promise<RemoteTask | null> {
    return (await this.request<{ task: RemoteTask | null }>('POST', '/api/tasks/claim', { projects, runner })).task;
  }

  async progress(id: string, report: ProgressReport): Promise<{ cancelRequested: boolean }> {
    return this.request('PATCH', `/api/tasks/${id}`, report);
  }

  async command(id: string, command: 'cancel' | 'retry' | 'up' | 'down'): Promise<void> {
    await this.request('POST', `/api/tasks/${id}`, { command });
  }

  async remove(id: string): Promise<void> {
    await this.request('DELETE', `/api/tasks/${id}`);
  }

  async clearFinished(projects: string[]): Promise<number> {
    const query = projects.length ? `?projects=${encodeURIComponent(projects.join(','))}` : '';
    return (await this.request<{ removed: number }>('DELETE', `/api/tasks${query}`)).removed;
  }

  async downloadAttachment(taskId: string, attachmentId: string, dest: string): Promise<void> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/api/tasks/${taskId}/attachments/${attachmentId}`, {
        headers: { Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      throw new DevBrainError(`Falha ao baixar anexo: ${(e as Error).message}`, 0);
    }
    if (!response.ok) {
      throw new DevBrainError(`Falha ao baixar anexo (HTTP ${response.status})`, response.status);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(await response.arrayBuffer()));
  }
}
