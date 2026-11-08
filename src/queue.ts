import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { notifyFinished } from './notify';
import { TaskRun } from './runner';
import { RunnerSettings, Task } from './types';

const TASKS_KEY = 'agentTasks.tasks';
const PAUSED_KEY = 'agentTasks.paused';

export class TaskQueue implements vscode.Disposable {
  private tasks: Task[];
  private paused: boolean;
  private readonly running = new Map<string, TaskRun>();
  private readonly logStreams = new Map<string, fs.WriteStream>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  readonly logDir: string;
  readonly worktreeRoot: string;

  constructor(private readonly ctx: vscode.ExtensionContext) {
    const base = (ctx.storageUri ?? ctx.globalStorageUri).fsPath;
    this.logDir = path.join(base, 'logs');
    this.worktreeRoot = path.join(ctx.globalStorageUri.fsPath, 'worktrees');
    fs.mkdirSync(this.logDir, { recursive: true });

    this.tasks = ctx.workspaceState.get<Task[]>(TASKS_KEY, []);
    this.paused = ctx.workspaceState.get<boolean>(PAUSED_KEY, false);
    // Tarefas que estavam rodando quando a janela fechou foram interrompidas.
    for (const t of this.tasks) {
      if (t.status === 'running') {
        t.status = 'failed';
        t.error = 'Interrompida: o VS Code foi fechado durante a execução.';
        t.finishedAt = Date.now();
      }
    }
    void this.save();
    void vscode.commands.executeCommand('setContext', 'agentTasks.paused', this.paused);
  }

  dispose(): void {
    for (const run of this.running.values()) {
      run.cancel();
    }
    for (const s of this.logStreams.values()) {
      s.end();
    }
    this.changed.dispose();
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

  newId(): string {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  logPathFor(id: string): string {
    return path.join(this.logDir, `${id}.log`);
  }

  /** Branches reservadas por tarefas ainda não concluídas (para não gerar nomes repetidos). */
  reservedBranches(repoRoot: string): Set<string> {
    return new Set(
      this.tasks
        .filter((t) => t.repoRoot === repoRoot && (t.status === 'queued' || t.status === 'running'))
        .map((t) => t.branch),
    );
  }

  add(task: Task): void {
    this.tasks.push(task);
    this.commit();
  }

  async setPaused(paused: boolean): Promise<void> {
    this.paused = paused;
    await this.ctx.workspaceState.update(PAUSED_KEY, paused);
    await vscode.commands.executeCommand('setContext', 'agentTasks.paused', paused);
    this.commit();
  }

  move(id: string, delta: -1 | 1): void {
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

  cancel(id: string): void {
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
    }
  }

  retry(id: string): void {
    const t = this.get(id);
    if (!t || t.status === 'running' || t.status === 'queued') {
      return;
    }
    t.status = 'queued';
    t.error = undefined;
    t.summary = undefined;
    t.exitCode = undefined;
    t.finishedAt = undefined;
    t.startedAt = undefined;
    // Re-execução continua de onde parou: não pede de novo para renomear a branch.
    t.autoNamedBranch = false;
    this.commit();
  }

  remove(id: string): Task | undefined {
    const t = this.get(id);
    if (!t || t.status === 'running') {
      return undefined;
    }
    this.tasks = this.tasks.filter((x) => x.id !== id);
    for (const f of [t.logPath, `${t.logPath}.last.txt`]) {
      fs.rm(f, { force: true }, () => undefined);
    }
    this.commit();
    return t;
  }

  clearFinished(): Task[] {
    const done = this.tasks.filter((t) => t.status === 'done' || t.status === 'cancelled');
    for (const t of done) {
      this.remove(t.id);
    }
    return done;
  }

  /** Inicia as próximas tarefas da fila respeitando paralelismo e conflitos de branch. */
  pump(): void {
    if (this.paused) {
      return;
    }
    const max = Math.max(1, vscode.workspace.getConfiguration('agentTasks').get<number>('maxParallel', 1));
    for (const next of this.tasks.filter((t) => t.status === 'queued')) {
      if (this.running.size >= max) {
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
        (r.branch === task.branch || (!r.useWorktree && !task.useWorktree)),
    );
  }

  private start(task: Task): void {
    task.status = 'running';
    task.startedAt = Date.now();
    task.error = undefined;
    task.summary = undefined;
    this.commit();

    const stream = fs.createWriteStream(task.logPath, { flags: 'a' });
    this.logStreams.set(task.id, stream);
    const run = new TaskRun(
      task,
      this.runnerSettings(),
      (text) => stream.write(text),
      (patch) => {
        Object.assign(task, patch);
        this.commit();
      },
    );
    this.running.set(task.id, run);

    void run.run().then((result) => {
      this.running.delete(task.id);
      task.finishedAt = Date.now();
      task.exitCode = result.exitCode;
      task.summary = result.summary;
      task.committed = result.committed;
      task.status = result.cancelled ? 'cancelled' : result.ok ? 'done' : 'failed';
      task.error = result.cancelled ? 'Cancelada' : result.error;
      stream.end();
      this.logStreams.delete(task.id);
      this.commit();
      if (task.status !== 'cancelled') {
        void notifyFinished(task);
      }
      this.pump();
    });
  }

  private runnerSettings(): RunnerSettings {
    const c = vscode.workspace.getConfiguration('agentTasks');
    return {
      claude: {
        command: c.get('claude.command', 'claude'),
        permissionMode: c.get('claude.permissionMode', 'auto'),
        extraArgs: c.get<string[]>('claude.extraArgs', []),
      },
      codex: {
        command: c.get('codex.command', 'codex'),
        sandbox: c.get('codex.sandbox', 'workspace-write'),
        extraArgs: c.get<string[]>('codex.extraArgs', []),
      },
      worktreeRoot: this.worktreeRoot,
      setupCommand: c.get('worktreeSetupCommand', ''),
      autoCommit: c.get('autoCommit', true),
      letAgentRenameBranch: c.get('letAgentRenameBranch', true),
      promptPreamble: c.get('promptPreamble', ''),
    };
  }

  private commit(): void {
    void this.save();
    this.changed.fire();
  }

  private save(): Thenable<void> {
    return this.ctx.workspaceState.update(TASKS_KEY, this.tasks);
  }
}
