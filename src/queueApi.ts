import * as vscode from 'vscode';
import { NewTaskInput, Task } from './types';

/** Estado da conexão com o DevBrain, exibido na barra lateral. */
export interface ConnectionInfo {
  mode: 'local' | 'devbrain';
  url?: string;
  ok: boolean;
  message?: string;
  /** Projetos do DevBrain atendidos por esta janela (slug → repositório local). */
  projects?: { slug: string; repoRoot: string }[];
}

/** Fila de tarefas: local (só nesta janela) ou sincronizada com o DevBrain. */
export interface TaskQueueApi extends vscode.Disposable {
  readonly onDidChange: vscode.Event<void>;
  readonly worktreeRoot: string;
  all(): readonly Task[];
  get(id: string): Task | undefined;
  connection(): ConnectionInfo;
  isPaused(): boolean;
  setPaused(paused: boolean): Promise<void>;
  create(input: NewTaskInput): Promise<Task>;
  cancel(id: string): Promise<void>;
  retry(id: string): Promise<void>;
  remove(id: string): Promise<Task | undefined>;
  move(id: string, delta: -1 | 1): Promise<void>;
  clearFinished(): Promise<void>;
  /** Começa as próximas tarefas, se houver vaga. */
  pump(): void;
  /** Força uma sincronização (no modo DevBrain). */
  refresh(): Promise<void>;
  /** Tarefa executando nesta máquina (tem log, worktree e diff locais). */
  isLocal(task: Task): boolean;
}
