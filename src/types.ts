export type AgentId = 'claude' | 'codex';
export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export const AGENT_LABEL: Record<AgentId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
};

export interface Task {
  id: string;
  title: string;
  prompt: string;
  agent: AgentId;
  repoRoot: string;
  /** Branch onde a tarefa trabalha. */
  branch: string;
  /** Criar a branch (a partir de baseRef) se ela ainda não existir. */
  createBranch: boolean;
  /** Ponto de partida da branch nova (branch local ou remota). */
  baseRef?: string;
  /** Nome gerado automaticamente: a IA pode renomear. */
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
}

export interface RunnerSettings {
  claude: { command: string; permissionMode: string; extraArgs: string[] };
  codex: { command: string; sandbox: string; extraArgs: string[] };
  worktreeRoot: string;
  setupCommand: string;
  autoCommit: boolean;
  letAgentRenameBranch: boolean;
  promptPreamble: string;
}
