import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Execution, maxParallel, readRunnerSettings, saveAttachments } from './executor';
import { notifyFinished } from './notify';
import { ConnectionInfo, FollowUpOptions, TaskQueueApi } from './queueApi';
import { validateTaskEdit } from './taskEdit';
import { NewTaskInput, Task, TaskEdit } from './types';

const TASKS_KEY = 'agentTasks.tasks';
const PAUSED_KEY = 'agentTasks.paused';

export function storageDirs(ctx: vscode.ExtensionContext) {
  const base = (ctx.storageUri ?? ctx.globalStorageUri).fsPath;
  return {
    logDir: path.join(base, 'logs'),
    attachmentsDir: path.join(base, 'attachments'),
    worktreeRoot: path.join(ctx.globalStorageUri.fsPath, 'worktrees'),
  };
}

/** Migra tarefas salvas pela versão anterior (sem branchMode/attachments). */
function upgrade(task: Task): Task {
  if (!task.branchMode) {
    task.branchMode = 'existing';
    task.requestedBranch = task.branch;
  }
  task.attachments ??= [];
  return task;
}

/** Resposta do agente guardada na conversa (resumo, ou o motivo da falha). */
export function agentReply(result: { ok: boolean; cancelled: boolean; summary?: string; error?: string }): string {
  if (result.cancelled) {
    return 'Execução cancelada.';
  }
  return result.ok ? result.summary || 'Concluído.' : `Falhou: ${result.error ?? 'erro desconhecido'}`;
}

/** Fila só desta janela, guardada no workspace (sem DevBrain). */
export class LocalTaskQueue implements TaskQueueApi {
  private tasks: Task[];
  private paused: boolean;
  private readonly running = new Map<string, Execution>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly dirs: ReturnType<typeof storageDirs>;
  get worktreeRoot() {
    return this.dirs.worktreeRoot;
  }

  constructor(private readonly ctx: vscode.ExtensionContext) {
    this.dirs = storageDirs(ctx);
    fs.mkdirSync(this.dirs.logDir, { recursive: true });

    this.tasks = ctx.workspaceState.get<Task[]>(TASKS_KEY, []).map(upgrade);
    this.paused = ctx.workspaceState.get<boolean>(PAUSED_KEY, false);
    // Tarefas que estavam rodando quando a janela fechou foram interrompidas.
    for (const t of this.tasks) {
      if (t.status === 'running') {
        t.status = 'failed';
        t.error = 'Interrompida: o VS Code foi fechado durante a execução.';
        t.finishedAt = Date.now();
      }
    }
    this.commit();
    void vscode.commands.executeCommand('setContext', 'agentTasks.paused', this.paused);
  }

  dispose(): void {
    for (const run of this.running.values()) {
      run.cancel();
    }
    this.changed.dispose();
  }

  connection(): ConnectionInfo {
    return { mode: 'local', ok: true };
  }

  all(): readonly Task[] {
    return this.tasks;
  }

  get(id: string): Task | undefined {
    return this.tasks.find((t) => t.id === id);
  }

  isPaused(): boolean {
    return this.paused;
  }

  isLocal(): boolean {
    return true;
  }

  async refresh(): Promise<void> {
    this.changed.fire();
  }

  async create(input: NewTaskInput): Promise<Task> {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const task: Task = {
      id,
      title: input.title,
      prompt: input.prompt,
      agent: input.agent,
      repoRoot: input.repoRoot,
      branchMode: input.branchMode,
      requestedBranch: input.branch || undefined,
      baseBranch: input.baseBranch || undefined,
      useWorktree: input.useWorktree,
      status: 'queued',
      createdAt: Date.now(),
      logPath: path.join(this.dirs.logDir, `${id}.log`),
      attachments: saveAttachments(path.join(this.dirs.attachmentsDir, id), input.attachments),
      planModel: input.planModel || undefined,
      execModel: input.execModel || undefined,
      planFirst: input.planFirst,
      messages: [],
    };
    this.tasks.push(task);
    this.commit();
    this.pump();
    return task;
  }

  async setPaused(paused: boolean): Promise<void> {
    this.paused = paused;
    await this.ctx.workspaceState.update(PAUSED_KEY, paused);
    await vscode.commands.executeCommand('setContext', 'agentTasks.paused', paused);
    this.commit();
    if (!paused) {
      this.pump();
    }
  }

  async move(id: string, delta: -1 | 1): Promise<void> {
    const queued = this.tasks.filter((t) => t.status === 'queued');
    const i = queued.findIndex((t) => t.id === id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= queued.length) {
      return;
    }
    const a = this.tasks.indexOf(queued[i]);
    const b = this.tasks.indexOf(queued[j]);
    [this.tasks[a], this.tasks[b]] = [this.tasks[b], this.tasks[a]];
    this.commit();
  }

  async cancel(id: string): Promise<void> {
    const t = this.get(id);
    if (!t) {
      return;
    }
    if (t.status === 'running') {
      this.running.get(id)?.cancel();
    } else if (t.status === 'queued') {
      t.status = 'cancelled';
      t.finishedAt = Date.now();
      this.commit();
      this.pump();
    }
  }

  async retry(id: string): Promise<void> {
    const t = this.get(id);
    if (!t || t.status === 'running' || t.status === 'queued') {
      return;
    }
    Object.assign(t, {
      status: 'queued',
      error: undefined,
      summary: undefined,
      exitCode: undefined,
      finishedAt: undefined,
      startedAt: undefined,
      // Rodar de novo começa uma conversa nova.
      sessionId: undefined,
      hasSession: false,
      isFollowUp: false,
      plan: undefined,
      followUp: undefined,
      messages: [],
    });
    // Continua na branch em que o trabalho ficou.
    if (t.branch) {
      t.branchMode = 'existing';
      t.requestedBranch = t.branch;
    }
    this.commit();
    this.pump();
  }

  async edit(id: string, input: TaskEdit): Promise<void> {
    const task = this.get(id);
    if (!task) throw new Error('Tarefa não encontrada.');
    if (task.status !== 'failed' && task.status !== 'cancelled') {
      throw new Error('Só é possível editar tarefas com falha ou canceladas. Aguarde a execução terminar.');
    }
    Object.assign(task, validateTaskEdit(input), { plan: undefined, sessionId: undefined,
      hasSession: false, isFollowUp: false, followUp: undefined });
    this.commit();
  }

  async followUp(id: string, content: string, model?: string, opts: FollowUpOptions = {}): Promise<void> {
    const t = this.get(id);
    if (!t) {
      return;
    }
    if (t.status === 'queued' || t.status === 'running') {
      throw new Error('Aguarde a execução atual terminar.');
    }
    // Trocar de executor abre uma sessão nova no outro agente (sessões não passam de uma CLI para a outra).
    const switching = !!opts.agent && opts.agent !== t.agent;
    if (!switching && !t.sessionId) {
      throw new Error('Esta execução não deixou sessão para continuar. Troque de executor ou use "Rodar de novo".');
    }
    content = content.trim();
    if (!content || content.length > 50_000) throw new Error('A mensagem deve ter de 1 a 50 mil caracteres.');
    const loadContext = switching && !!opts.loadContext;
    t.messages = [
      ...(t.messages ?? []),
      { role: 'user', content, at: Date.now(), model: model || undefined, agent: switching ? opts.agent : t.agent, loadContext: loadContext || undefined },
    ];
    if (switching) {
      // Os modelos eram do agente anterior: valem os do novo (o escolhido agora, ou o padrão da CLI).
      Object.assign(t, { agent: opts.agent, sessionId: undefined, hasSession: false, planModel: undefined, execModel: model || undefined });
    }
    Object.assign(t, { status: 'queued', followUp: { content, model, loadContext }, isFollowUp: true, error: undefined, finishedAt: undefined, startedAt: undefined });
    this.commit();
    this.pump();
  }

  updateLocalState(id: string, patch: Pick<Task, 'cwd' | 'worktreePath' | 'repoStates' | 'pullRequests'>): void {
    const t = this.get(id);
    if (t) {
      Object.assign(t, patch);
      this.commit();
    }
  }

  async loadDetail(id: string): Promise<Task | undefined> {
    return this.get(id);
  }

  async remove(id: string): Promise<Task | undefined> {
    const t = this.get(id);
    if (!t || t.status === 'running') {
      return undefined;
    }
    this.tasks = this.tasks.filter((x) => x.id !== id);
    for (const f of [t.logPath, `${t.logPath}.last.txt`]) {
      fs.rm(f, { force: true }, () => undefined);
    }
    fs.rm(path.join(this.dirs.attachmentsDir, id), { recursive: true, force: true }, () => undefined);
    this.commit();
    return t;
  }

  async clearFinished(): Promise<void> {
    for (const t of this.tasks.filter((t) => t.status === 'done' || t.status === 'cancelled')) {
      await this.remove(t.id);
    }
  }

  pump(): void {
    if (this.paused) {
      return;
    }
    for (const next of this.tasks.filter((t) => t.status === 'queued')) {
      if (this.running.size >= maxParallel()) {
        break;
      }
      if (this.conflicts(next)) {
        continue;
      }
      this.start(next);
    }
  }

  private conflicts(task: Task): boolean {
    return this.tasks.some(
      (r) =>
        r.status === 'running' &&
        r.repoRoot === task.repoRoot &&
        (((task.followUp ? task.branch : task.requestedBranch) &&
          (r.branch ?? r.requestedBranch) === (task.followUp ? task.branch : task.requestedBranch)) || (!r.useWorktree && !task.useWorktree)),
    );
  }

  private start(task: Task): void {
    task.status = 'running';
    task.startedAt = Date.now();
    task.error = undefined;
    task.summary = undefined;
    this.commit();

    const reserved = () =>
      new Set(
        this.tasks
          .filter((t) => t.id !== task.id && t.repoRoot === task.repoRoot && t.status === 'running' && t.branch)
          .map((t) => t.branch!),
      );
    const exec = new Execution(task, readRunnerSettings(this.worktreeRoot), reserved, (patch) => {
      Object.assign(task, patch);
      this.commit();
    });
    this.running.set(task.id, exec);

    void exec.done.then((result) => {
      this.running.delete(task.id);
      task.finishedAt = Date.now();
      task.exitCode = result.exitCode;
      task.summary = result.summary;
      task.committed = result.committed;
      task.status = result.cancelled ? 'cancelled' : result.ok ? 'done' : 'failed';
      task.error = result.cancelled ? 'Cancelada' : result.error;
      task.sessionId = result.sessionId ?? task.sessionId;
      task.syncNote = result.syncNote;
      task.hasSession = !!task.sessionId;
      const turnModel = task.followUp ? task.followUp.model || task.execModel : task.execModel;
      const messages = [...(task.messages ?? [])];
      if (result.plan) {
        messages.push({ role: 'plan', content: result.plan, at: Date.now(), model: task.planModel, agent: task.agent });
      }
      messages.push({ role: 'agent', content: agentReply(result), at: Date.now(), model: turnModel, agent: task.agent });
      task.messages = messages;
      task.followUp = undefined;
      task.isFollowUp = false;
      this.commit();
      if (task.status !== 'cancelled') {
        void notifyFinished(task);
      }
      this.pump();
    });
  }

  private commit(): void {
    void this.ctx.workspaceState.update(TASKS_KEY, this.tasks);
    this.changed.fire();
  }
}
