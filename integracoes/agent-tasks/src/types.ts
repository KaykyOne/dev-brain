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

/** Estado de um repositório do workspace durante/depois da execução. */
export interface RepoState {
  /** Caminho relativo à raiz do workspace ('.' quando o workspace é o próprio repositório). */
  rel: string;
  /** Repositório original (onde ficam as branches). */
  root: string;
  /** Branch deste repositório (pode diferir entre repositórios quando a IA as cria). */
  branch?: string;
  /** Onde o agente vê este repositório (worktree da tarefa ou o próprio checkout). */
  dir: string;
  /** dir é um worktree criado pela tarefa. */
  worktree: boolean;
  /** A branch foi criada pela tarefa neste repositório. */
  created: boolean;
  baseRef?: string;
  /** Branch em que o checkout estava antes (para devolver ao remover uma branch vazia sem worktree). */
  previousBranch?: string;
  startCommit?: string;
  wasClean?: boolean;
  fresh?: boolean;
  /** O agente alterou este repositório (commits ou arquivos). */
  touched?: boolean;
  /** Branch vazia removida no fim (repositório não alterado). */
  dropped?: boolean;
}

export interface TaskMessage {
  role: 'user' | 'agent' | 'plan';
  content: string;
  at: number;
  model?: string;
  /** Agente da mensagem: quem respondeu, ou para quem o pedido foi (muda quando o executor é trocado). */
  agent?: AgentId;
  /** O usuário pediu para carregar o contexto (o que foi feito e a tarefa) ao trocar de executor. */
  loadContext?: boolean;
}

export interface TaskPullRequest {
  path: string; branch: string; base?: string; title: string; body: string; headSha: string; publishedHeadSha?: string;
  url?: string; account?: string; error?: string;
}
export interface PullRequestJob {
  id: string; status: 'pending' | 'processing' | 'done' | 'failed' | 'cancelled'; updatedAt: string; workerId?: string; repository?: string; error?: string;
}
export interface ExecutionActivity {
  phase: 'waiting' | 'preparing' | 'setup' | 'planning' | 'executing' | 'finalizing' | 'syncing' | 'finished';
  detail: string; updatedAt: number;
  phases: { phase: string; startedAt: number; durationMs?: number }[];
  events: { at: number; kind: 'message' | 'tool' | 'error'; text: string }[];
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

  useWorktree: boolean;
  status: TaskStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** Diretório onde o agente rodou (pasta da tarefa num workspace com vários repositórios). */
  cwd?: string;
  /** Repositórios do workspace e o estado de cada um. */
  repoStates?: RepoState[];
  pullRequests?: TaskPullRequest[] | null;
  prRequest?: PullRequestJob | null;
  activity?: ExecutionActivity | null;
  changedRepositories?: { path: string; branch?: string }[] | null;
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

  /** Modelos (alias/id da CLI). Vazio = padrão da CLI. */
  planModel?: string;
  execModel?: string;
  /** Antes de executar, o modelo de planejamento gera um plano (sem alterar arquivos). */
  planFirst?: boolean;
  plan?: string;
  /** Sessão do agente (para continuar a conversa nesta máquina). */
  sessionId?: string;
  /** Conversa: plano, respostas do agente e continuações (o pedido inicial é o `prompt`). */
  messages?: TaskMessage[];
  /** Há sessão para continuar (no DevBrain o id fica só no detalhe). */
  hasSession?: boolean;
  /** Na fila como continuação de conversa. */
  isFollowUp?: boolean;
  /** Continuação pendente: a próxima execução retoma a sessão com esta mensagem. */
  followUp?: { content: string; model?: string; loadContext?: boolean };

  /** Resultado da sincronização com o checkout local na última rodada (aviso para o usuário). */
  syncNote?: string;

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
  planModel: string;
  execModel: string;
  planFirst: boolean;
}

export interface RunnerSettings {
  claude: { command: string; permissionMode: string; extraArgs: string[] };
  codex: { command: string; sandbox: string; extraArgs: string[] };
  worktreeRoot: string;
  setupCommand: string;
  autoCommit: boolean;
  /** Ao fim de cada rodada, traz a branch para o checkout original (se estiver limpo). */
  syncToLocal: boolean;
  promptPreamble: string;
  branchPrefix: string;
}

/** Campos editáveis de uma tarefa parada; branch, anexos e logs são preservados. */
export type TaskEdit = Pick<NewTaskInput, 'title' | 'prompt' | 'agent' | 'planModel' | 'execModel' | 'planFirst'>;
