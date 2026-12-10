import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { DevBrainClient, DevBrainError, RemoteTask } from './devbrain';
import { Execution, maxParallel, readRunnerSettings, safeFileName, uniqueName } from './executor';
import { notifyFinished } from './notify';
import { resolveProjects } from './projects';
import { storageDirs } from './queue';
import { ConnectionInfo, FollowUpOptions, TaskQueueApi } from './queueApi';
import { RunResult } from './runner';
import { NewTaskInput, Task, TaskEdit } from './types';

const META_KEY = 'agentTasks.remoteMeta';
const PAUSED_KEY = 'agentTasks.paused';
const HEARTBEAT_MS = 10_000;

/** O que só esta máquina sabe sobre uma tarefa do DevBrain que ela executou. */
interface LocalMeta {
  repoRoot: string;
  logPath: string;
  useWorktree: boolean;
  cwd?: string;
  worktreePath?: string;
  startCommit?: string;
  branch?: string;
  exitCode?: number | null;
  attachmentPaths?: Record<string, string>;
  repoStates?: Task['repoStates'];
  pullRequests?: Task['pullRequests'];
}

export const runnerName = () =>
  vscode.workspace.getConfiguration('agentTasks').get<string>('runnerName', '').trim() || os.hostname();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Fila guardada no DevBrain. Esta janela lista as tarefas dos projetos abertos, reivindica a próxima da fila
 * (atomicamente no servidor), executa e reporta progresso, log e resultado.
 */
export class RemoteTaskQueue implements TaskQueueApi {
  private tasks: Task[] = [];
  private readonly live = new Map<string, Task>();
  private readonly execs = new Map<string, Execution>();
  private projects = new Map<string, string>();
  private conn: ConnectionInfo;
  private paused: boolean;
  private claiming = false;
  private refreshing?: Promise<void>;
  private readonly timer: NodeJS.Timeout;
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly dirs: ReturnType<typeof storageDirs>;
  private readonly runner = runnerName();
  get worktreeRoot() {
    return this.dirs.worktreeRoot;
  }

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly client: DevBrainClient,
  ) {
    this.dirs = storageDirs(ctx);
    fs.mkdirSync(this.dirs.logDir, { recursive: true });
    this.paused = ctx.workspaceState.get<boolean>(PAUSED_KEY, false);
    this.conn = { mode: 'devbrain', url: client.baseUrl, ok: true, message: 'Conectando…' };
    void vscode.commands.executeCommand('setContext', 'agentTasks.paused', this.paused);

    const seconds = Math.max(3, vscode.workspace.getConfiguration('agentTasks').get<number>('devbrain.pollSeconds', 5));
    this.timer = setInterval(() => void this.tick(), seconds * 1000);
    void this.tick();
  }

  dispose(): void {
    clearInterval(this.timer);
    for (const [id, exec] of this.execs) {
      exec.cancel();
      void this.client
        .progress(id, { runner: this.runner, status: 'failed', error: 'Interrompida: o VS Code foi fechado durante a execução.', logTail: exec.logTail() })
        .catch(() => undefined);
    }
    this.changed.dispose();
  }

  private async tick(): Promise<void> {
    await this.refresh();
    this.pump();
  }

  connection(): ConnectionInfo {
    return {
      ...this.conn,
      projects: [...this.projects].map(([slug, repoRoot]) => ({ slug, repoRoot })),
    };
  }

  all(): readonly Task[] {
    return this.tasks;
  }

  get(id: string): Task | undefined {
    return this.live.get(id) ?? this.tasks.find((t) => t.id === id);
  }

  isPaused(): boolean {
    return this.paused;
  }

  isLocal(task: Task): boolean {
    return this.execs.has(task.id) || !!this.meta()[task.id];
  }

  async setPaused(paused: boolean): Promise<void> {
    this.paused = paused;
    await this.ctx.workspaceState.update(PAUSED_KEY, paused);
    await vscode.commands.executeCommand('setContext', 'agentTasks.paused', paused);
    this.changed.fire();
    if (!paused) {
      this.pump();
    }
  }

  // ---------- sincronização ----------

  refresh(): Promise<void> {
    this.refreshing ??= this.doRefresh().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    this.projects = await resolveProjects(this.ctx);
    if (this.projects.size === 0) {
      this.tasks = [...this.live.values()];
      this.conn = {
        mode: 'devbrain',
        url: this.client.baseUrl,
        ok: false,
        message: 'Nenhum repositório aberto está associado a um projeto do DevBrain.',
      };
      this.changed.fire();
      return;
    }
    try {
      const remote = await this.client.list([...this.projects.keys()]);
      const seen = new Set<string>();
      this.tasks = remote.map((rt) => {
        seen.add(rt.id);
        const running = this.live.get(rt.id);
        if (running) {
          running.cancelRequested = rt.cancelRequested;
          return running;
        }
        return this.toTask(rt);
      });
      for (const [id, task] of this.live) {
        if (!seen.has(id)) {
          this.tasks.unshift(task);
        }
      }
      this.conn = { mode: 'devbrain', url: this.client.baseUrl, ok: true };
    } catch (e) {
      this.conn = { mode: 'devbrain', url: this.client.baseUrl, ok: false, message: (e as Error).message };
    }
    this.changed.fire();
  }

  private meta(): Record<string, LocalMeta> {
    return this.ctx.workspaceState.get<Record<string, LocalMeta>>(META_KEY, {});
  }

  private saveMeta(task: Task, extra: Partial<LocalMeta> = {}): void {
    const all = { ...this.meta() };
    const prev = all[task.id];
    all[task.id] = {
      ...prev,
      repoRoot: task.repoRoot,
      logPath: task.logPath,
      useWorktree: task.useWorktree,
      cwd: task.cwd,
      worktreePath: task.worktreePath,
      startCommit: task.startCommit,
      branch: task.branch,
      exitCode: task.exitCode,
      repoStates: task.repoStates,
      pullRequests: task.pullRequests,
      ...extra,
    };
    void this.ctx.workspaceState.update(META_KEY, all);
  }

  private dropMeta(id: string): void {
    const all = { ...this.meta() };
    delete all[id];
    void this.ctx.workspaceState.update(META_KEY, all);
  }

  private toTask(rt: RemoteTask): Task {
    const meta = this.meta()[rt.id];
    const useWorktree = meta?.useWorktree ?? vscode.workspace.getConfiguration('agentTasks').get('useWorktree', true);
    const iso = (v: string | null) => (v ? Date.parse(v) : undefined);
    return {
      id: rt.id,
      title: rt.title,
      prompt: rt.prompt,
      agent: rt.agent,
      repoRoot: meta?.repoRoot ?? this.projects.get(rt.project) ?? '',
      project: rt.project,
      projectName: rt.projectName,
      branchMode: rt.branchMode,
      requestedBranch: rt.branch ?? undefined,
      baseBranch: rt.baseBranch ?? undefined,
      branch: rt.resultBranch ?? meta?.branch ?? (rt.branchMode === 'existing' ? rt.branch ?? undefined : undefined),
      useWorktree,
      status: rt.status,
      createdAt: Date.parse(rt.createdAt),
      startedAt: iso(rt.startedAt),
      finishedAt: iso(rt.finishedAt),
      cwd: meta?.cwd,
      worktreePath: meta?.worktreePath,
      startCommit: meta?.startCommit,
      repoStates: meta?.repoStates,
      changedRepositories: rt.changedRepositories,
      pullRequests: rt.pullRequests ?? meta?.pullRequests,
      prRequest: rt.prRequest,
      activity: rt.activity,
      logPath: meta?.logPath ?? path.join(this.dirs.logDir, `${rt.id}.log`),
      summary: rt.summary ?? undefined,
      error: rt.error ?? undefined,
      exitCode: meta?.exitCode,
      committed: rt.committed,
      attachments: rt.attachments.map((a) => ({ ...a, path: meta?.attachmentPaths?.[a.id] })),
      remote: true,
      runner: rt.runner ?? undefined,
      cancelRequested: rt.cancelRequested,
      source: rt.source,
      planModel: rt.planModel ?? undefined,
      execModel: rt.execModel ?? undefined,
      planFirst: rt.planFirst,
      plan: rt.plan ?? undefined,
      sessionId: rt.sessionId ?? undefined,
      hasSession: rt.hasSession,
      isFollowUp: rt.isFollowUp,
      messages: rt.messages?.map((m) => ({
        role: m.role,
        content: m.content,
        at: Date.parse(m.createdAt),
        model: m.model ?? undefined,
        agent: m.agent ?? undefined,
        loadContext: m.loadContext || undefined,
      })),
    };
  }

  // ---------- execução ----------

  pump(): void {
    if (this.paused || this.claiming || !this.conn.ok || this.projects.size === 0) {
      return;
    }
    if (this.execs.size >= maxParallel()) {
      return;
    }
    this.claiming = true;
    void (async () => {
      try {
        while (!this.paused && this.execs.size < maxParallel()) {
          const rt = await this.client.claim([...this.projects.keys()], this.runner);
          if (!rt) {
            break;
          }
          await this.start(rt);
        }
      } catch (e) {
        this.conn = { ...this.conn, ok: false, message: (e as Error).message };
        this.changed.fire();
      } finally {
        this.claiming = false;
      }
    })();
  }

  private async start(rt: RemoteTask): Promise<void> {
    const task = this.toTask(rt);
    // Continuação: as mensagens do usuário depois da última resposta do agente. Sem sessão (troca de executor),
    // a execução abre uma sessão nova no mesmo workspace, levando o contexto se o usuário pediu.
    if (rt.messages?.length) {
      const lastAgent = rt.messages.map((m) => m.role).lastIndexOf('agent');
      const pending = lastAgent >= 0 ? rt.messages.slice(lastAgent + 1).filter((m) => m.role === 'user') : [];
      if (pending.length) {
        task.followUp = {
          content: pending.map((m) => m.content).join('\n\n'),
          model: pending[pending.length - 1].model ?? undefined,
          loadContext: pending.some((m) => m.loadContext),
        };
      }
    }
    if (!task.followUp) task.repoRoot = this.projects.get(rt.project) ?? '';
    task.status = 'running';
    task.startedAt = Date.now();
    task.runner = this.runner;
    if (!task.followUp) task.useWorktree = vscode.workspace.getConfiguration('agentTasks').get('useWorktree', true);
    this.live.set(task.id, task);
    this.tasks = [task, ...this.tasks.filter((t) => t.id !== task.id)];
    this.changed.fire();

    if (!task.repoRoot) {
      await this.reportFinal(task, { ok: false, cancelled: false, committed: false, error: `O projeto ${rt.project} não está aberto nesta janela.` }, '');
      return;
    }

    // Anexos: baixa para uma pasta da tarefa, fora do repositório (não entram no commit).
    try {
      const dir = path.join(this.dirs.attachmentsDir, task.id);
      const used = new Set<string>();
      const paths: Record<string, string> = {};
      for (const a of task.attachments) {
        const dest = path.join(dir, uniqueName(safeFileName(a.name), used));
        if (!fs.existsSync(dest)) {
          await this.client.downloadAttachment(task.id, a.id!, dest);
        }
        a.path = dest;
        paths[a.id!] = dest;
      }
      this.saveMeta(task, { attachmentPaths: paths });
    } catch (e) {
      await this.reportFinal(task, { ok: false, cancelled: false, committed: false, error: (e as Error).message }, '');
      return;
    }

    const reserved = () =>
      new Set(
        [...this.live.values()]
          .filter((t) => t.id !== task.id && t.repoRoot === task.repoRoot && t.branch)
          .map((t) => t.branch!),
      );
    const exec = new Execution(task, readRunnerSettings(this.worktreeRoot), reserved, (patch) => {
      Object.assign(task, patch);
      if (Object.keys(patch).some(key => key !== 'activity')) this.saveMeta(task);
      this.changed.fire();
    });
    this.execs.set(task.id, exec);

    const heartbeat = setInterval(async () => {
      try {
        const { cancelRequested } = await this.client.progress(task.id, {
          runner: this.runner,
          status: 'running',
          activity: task.activity ?? undefined,
          logTail: exec.logTail(),
          resultBranch: task.branch,
          changedRepositories: task.repoStates?.filter((s) => s.touched).map((s) => ({ path: s.rel, branch: s.branch })),
          sessionId: task.sessionId,
          plan: task.plan?.slice(0, 50_000),
        });
        if (cancelRequested && !task.cancelRequested) {
          task.cancelRequested = true;
          exec.cancel();
          this.changed.fire();
        }
      } catch (e) {
        // 409: o servidor não considera mais esta máquina como executora (tarefa excluída ou dada como morta).
        if (e instanceof DevBrainError && (e.status === 409 || e.status === 404)) {
          exec.cancel();
        }
      }
    }, HEARTBEAT_MS);

    void exec.done.then(async (result) => {
      clearInterval(heartbeat);
      this.execs.delete(task.id);
      await this.reportFinal(task, result, exec.logTail());
    });
  }

  private async reportFinal(task: Task, result: RunResult, logTail: string): Promise<void> {
    task.finishedAt = Date.now();
    task.exitCode = result.exitCode;
    task.summary = result.summary;
    task.committed = result.committed;
    task.status = result.cancelled ? 'cancelled' : result.ok ? 'done' : 'failed';
    task.error = result.cancelled ? 'Cancelada' : result.error;
    task.sessionId = result.sessionId ?? task.sessionId;
    task.syncNote = result.syncNote;
    task.followUp = undefined;
    this.saveMeta(task);

    const report = {
      runner: this.runner,
      status: task.status as 'done' | 'failed' | 'cancelled',
      resultBranch: task.branch,
      changedRepositories: task.repoStates?.filter((s) => s.touched).map((s) => ({ path: s.rel, branch: s.branch })),
      pullRequests: task.pullRequests ?? undefined,
      activity: task.activity ?? undefined,
      summary: task.summary?.slice(0, 20_000),
      error: task.error?.slice(0, 5_000),
      logTail,
      committed: task.committed,
      sessionId: task.sessionId,
      plan: (result.plan ?? task.plan)?.slice(0, 50_000),
    };
    for (const wait of [0, 2000, 5000, 15000]) {
      await sleep(wait);
      try {
        await this.client.progress(task.id, report);
        break;
      } catch (e) {
        if (e instanceof DevBrainError && e.status >= 400 && e.status < 500) {
          break; // não adianta repetir
        }
      }
    }

    this.live.delete(task.id);
    this.changed.fire();
    if (task.status !== 'cancelled') {
      void notifyFinished(task);
    }
    await this.refresh();
    this.pump();
  }

  // ---------- comandos ----------

  async create(input: NewTaskInput): Promise<Task> {
    if (!input.project) {
      throw new Error('Este repositório não está associado a um projeto do DevBrain.');
    }
    const rt = await this.client.create({
      planModel: input.planModel,
      execModel: input.execModel,
      planFirst: input.planFirst,
      project: input.project,
      title: input.title,
      prompt: input.prompt,
      agent: input.agent,
      branchMode: input.branchMode,
      branch: input.branch,
      baseBranch: input.baseBranch,
      attachments: input.attachments,
    });
    await this.refresh();
    this.pump();
    return this.get(rt.id) ?? this.toTask(rt);
  }

  async cancel(id: string): Promise<void> {
    await this.client.command(id, 'cancel');
    this.execs.get(id)?.cancel();
    await this.refresh();
    this.pump();
  }

  async edit(id: string, input: TaskEdit): Promise<void> {
    await this.client.edit(id, input);
    await this.refresh();
  }

  async followUp(id: string, content: string, model?: string, opts: FollowUpOptions = {}): Promise<void> {
    await this.client.message(id, content, model ?? '', opts);
    await this.refresh();
    this.pump();
  }

  updateLocalState(id: string, patch: Pick<Task, 'cwd' | 'worktreePath' | 'repoStates' | 'pullRequests'>): void {
    const t = this.get(id);
    if (t) {
      Object.assign(t, patch);
      this.saveMeta(t);
      this.changed.fire();
    }
  }

  async loadDetail(id: string): Promise<Task | undefined> {
    const live = this.live.get(id);
    if (live) return live;
    try {
      const detail = this.toTask(await this.client.get(id));
      return detail;
    } catch {
      return live ?? this.get(id);
    }
  }

  async retry(id: string): Promise<void> {
    await this.client.command(id, 'retry');
    await this.refresh();
    this.pump();
  }

  async remove(id: string): Promise<Task | undefined> {
    const task = this.get(id);
    await this.client.remove(id);
    if (task) {
      fs.rm(task.logPath, { force: true }, () => undefined);
    }
    fs.rm(path.join(this.dirs.attachmentsDir, id), { recursive: true, force: true }, () => undefined);
    this.dropMeta(id);
    await this.refresh();
    return task;
  }

  async move(id: string, delta: -1 | 1): Promise<void> {
    await this.client.command(id, delta < 0 ? 'up' : 'down');
    await this.refresh();
  }

  async clearFinished(): Promise<void> {
    await this.client.clearFinished([...this.projects.keys()]);
    await this.refresh();
  }
}
