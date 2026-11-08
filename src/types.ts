export type AgentId = 'claude' | 'codex';
export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export type BranchMode = 'new' | 'existing';

export const AGENT_LABEL: Record<AgentId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
};

export interface TaskAttachment {
  /** Id no DevBrain (tarefas remotas). */
  id?: string;
  name: string;
  mimeType: string;
  size: number;
  /** Caminho local do arquivo, quando já está no disco. */
  path?: string;
}

export interface Task {
  id: string;
  title: string;
  prompt: string;
  agent: AgentId;
  /** Repositório local onde a tarefa roda (tarefas remotas: resolvido pelo projeto do DevBrain). */
  repoRoot: string;
  /** Projeto no DevBrain (tarefas remotas). */
  project?: string;
  projectName?: string;

  /** Pedido do usuário: criar branch nova ou usar uma existente. */
  branchMode: BranchMode;
  /** new: nome desejado (vazio = a IA sugere). existing: branch a usar (local ou remota). */
  requestedBranch?: string;
  /** new: ponto de partida (vazio = branch atual do repositório). */
  baseBranch?: string;

  /** Branch efetiva, resolvida ao iniciar (e atualizada se a IA renomear). */
  branch?: string;
  createBranch?: boolean;
  baseRef?: string;
  autoNamedBranch?: boolean;

  useWorktree: boolean;
  status: TaskStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** Diretório onde o agente rodou. */
  cwd?: string;
  /** Worktree criado/usado pela tarefa (ausente se rodou no checkout principal). */
  worktreePath?: string;
  /** Commit em que a branch estava antes do agente começar. */
  startCommit?: string;
  logPath: string;
  summary?: string;
  error?: string;
  exitCode?: number | null;
  committed?: boolean;
  attachments: TaskAttachment[];

  /** Tarefa do DevBrain. */
  remote?: boolean;
  /** Máquina que executa/executou (tarefas remotas). */
  runner?: string;
  cancelRequested?: boolean;
  source?: string;
}

/** Dados do formulário de nova tarefa. */
export interface NewTaskInput {
  title: string;
  prompt: string;
  agent: AgentId;
  repoRoot: string;
  project?: string;
  branchMode: BranchMode;
  branch: string;
  baseBranch: string;
  useWorktree: boolean;
  attachments: { name: string; mimeType: string; data: Buffer }[];
}

export interface RunnerSettings {
  claude: { command: string; permissionMode: string; extraArgs: string[] };
  codex: { command: string; sandbox: string; extraArgs: string[] };
  worktreeRoot: string;
  setupCommand: string;
  autoCommit: boolean;
  letAgentRenameBranch: boolean;
  promptPreamble: string;
  branchPrefix: string;
}
