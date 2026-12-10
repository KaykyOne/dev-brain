import { ChildProcess, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  branchExists,
  currentBranch,
  git,
  gitCommonDir,
  headCommit,
  isClean,
  isValidBranchName,
  listBranches,
  tryGit,
  worktrees,
} from './git';
import { formatAgentError } from './agentError';
import { AGENT_LABEL, RepoState, RunnerSettings, Task } from './types';
import { findRepos, repoLabel } from './workspace';
import { buildHandoffContext } from './handoff';
import { bringLocal, isInside } from './worktree';
import { ActivityReporter } from './activity';
import { PR_INSTRUCTIONS, extractPullRequestDrafts, matchDraft, isPullRequestPreparation } from './pullRequestDrafts';
import { acquireRepoLease } from './repoLease';

export interface RunResult {
  ok: boolean;
  cancelled: boolean;
  summary?: string;
  error?: string;
  exitCode?: number | null;
  committed: boolean;
  sessionId?: string;
  /** Plano gerado nesta execução (fase de planejamento). */
  plan?: string;
  /** Aviso sobre a sincronização com o checkout local ao fim da rodada. */
  syncNote?: string;
}

interface AgentCall {
  mode: 'plan' | 'exec' | 'pr';
  model?: string;
  /** Retoma esta sessão (continuação da conversa). */
  resume?: string;
}

interface AgentOutcome {
  ok: boolean;
  exitCode?: number | null;
  summary?: string;
  error?: string;
  sessionId?: string;
  /** Claude em modo plano: conteúdo do plano gravado em ~/.claude/plans. */
  planFile?: string;
}

/** Campos da tarefa que o runner atualiza durante a execução. */
export type TaskPatch = Partial<
  Pick<
    Task,
    'branch' | 'createBranch' | 'baseRef' | 'cwd' | 'worktreePath' | 'startCommit' | 'repoStates' | 'plan' | 'sessionId' | 'pullRequests' | 'activity'
  >
>;

export function slugify(text: string, max = 40): string {
  return (
    text
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, max)
      .replace(/-+$/g, '') || 'tarefa'
  );
}

function isExecutableOnPath(command: string): boolean {
  if (path.isAbsolute(command)) {
    return fs.existsSync(command);
  }
  const exts = process.platform === 'win32' ? ['', '.cmd', '.exe', '.bat'] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const ext of exts) {
      try {
        fs.accessSync(path.join(dir, command + ext), fs.constants.X_OK);
        return true;
      } catch {
        // continua procurando
      }
    }
  }
  return false;
}

/**
 * O VS Code aberto pelo menu do sistema nem sempre herda o PATH do terminal
 * (nvm/fnm/asdf). Se o executável não estiver no PATH, roda via shell de login
 * interativo para carregar o mesmo ambiente do terminal.
 */
export function resolveSpawn(command: string, args: string[]): { file: string; args: string[]; shell: boolean } {
  if (process.platform === 'win32') {
    return { file: command, args, shell: true };
  }
  if (isExecutableOnPath(command)) {
    return { file: command, args, shell: false };
  }
  const sh = process.env.SHELL || '/bin/bash';
  return { file: sh, args: ['-ilc', 'exec "$0" "$@"', command, ...args], shell: false };
}

function shortHash(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 6);
}

/** Um repositório do workspace na execução atual. */
interface Unit extends RepoState {
  /** Branch existe localmente neste repositório antes de começar. */
  hasBranch: boolean;
}

const MAX_COPY_BYTES = 2 * 1024 * 1024;

const shellQuote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";

export class TaskRun {
  private readonly activity: ActivityReporter;
  private child?: ChildProcess;
  private cancelled = false;
  private killTimer?: NodeJS.Timeout;
  private units: Unit[] = [];
  /** A IA cria a branch (a cópia nasce sem branch e a extensão descobre o nome no fim). */
  private aiBranch = false;
  /** Branches que já existiam em cada repositório antes da rodada (para saber quais a IA criou). */
  private readonly preBranches = new Map<Unit, Set<string>>();
  private readonly managedCopies = new Set<Unit>();

  constructor(
    private readonly task: Task,
    private readonly settings: RunnerSettings,
    private readonly log: (text: string) => void,
    private readonly patch: (p: TaskPatch) => void,
    /** Branches já usadas por outras tarefas ativas do mesmo workspace (para nomes automáticos únicos). */
    private readonly reserved: () => Set<string> = () => new Set(),
  ) { this.activity = new ActivityReporter(patch); }

  cancel(): void {
    this.cancelled = true;
    const child = this.child;
    if (!child || child.exitCode !== null || !child.pid) {
      return;
    }
    this.log('\n[agent-tasks] Cancelando...\n');
    this.signal('SIGTERM');
    this.killTimer = setTimeout(() => this.signal('SIGKILL'), 5000);
  }

  private signal(sig: NodeJS.Signals): void {
    const pid = this.child?.pid;
    if (!pid) {
      return;
    }
    try {
      if (process.platform === 'win32') {
        this.child?.kill(sig);
      } else {
        process.kill(-pid, sig); // grupo inteiro (agente + subprocessos)
      }
    } catch {
      // processo já saiu
    }
  }

  private get multi(): boolean {
    return this.units.length > 1 || (this.units[0] && this.units[0].rel !== '.');
  }

  private label(u: RepoState): string {
    return repoLabel(u.rel, this.task.repoRoot);
  }

  private publishUnits(extra: TaskPatch = {}): void {
    this.patch({ repoStates: this.units.map(({ hasBranch: _h, ...state }) => ({ ...state })), ...extra });
  }

  /** Inclui conteúdo de arquivos não rastreados para não atribuir à IA alterações que já eram do usuário. */
  private async pendingFingerprint(dir: string): Promise<string> {
    const hash = crypto.createHash('sha256');
    hash.update(await git(dir, ['diff', '--no-ext-diff', '--binary', 'HEAD', '--']));
    const untracked = await git(dir, ['ls-files', '--others', '--exclude-standard', '-z']);
    for (const file of untracked.split('\0').filter(Boolean).sort()) {
      hash.update(file + '\0');
      const full = path.join(dir, file);
      hash.update(fs.lstatSync(full).isSymbolicLink() ? fs.readlinkSync(full) : fs.readFileSync(full));
    }
    return hash.digest('hex');
  }

  async run(): Promise<RunResult> {
    const t = this.task;
    let release: (() => void) | undefined;
    try {
      this.activity.phase('preparing', 'Localizando repositórios e preparando a execução');
      const rels = await findRepos(t.repoRoot);
      if (!rels.length) throw new Error(`Nenhum repositório git encontrado em ${t.repoRoot}.`);
      release = await acquireRepoLease(rels.map(rel => path.resolve(t.repoRoot, rel)), this.settings.worktreeRoot,
        t.id, () => this.cancelled, () => { this.activity.phase('waiting', 'Aguardando outra tarefa liberar os repositórios'); this.log('[agent-tasks] Aguardando outra tarefa liberar os repositórios deste workspace.\n'); });
      if (!release) return { ok: false, cancelled: true, committed: false };
      this.log(
        `[agent-tasks] ${new Date().toLocaleString()} — ${AGENT_LABEL[t.agent]}\n` +
          `[agent-tasks] Tarefa: ${t.title}\n`,
      );
      this.activity.phase('preparing', 'Preparando branch e diretório de trabalho');
      if (isPullRequestPreparation(t.followUp?.content)) return await this.preparePullRequestTexts();

      // Continuação: volta ao mesmo workspace. Com sessão, retoma a conversa; sem (troca de executor), abre uma nova.
      const continuing = !!t.followUp;
      let cwd: string;
      if (continuing) {
        const restored = await this.restoreWorkspace();
        cwd = restored.cwd;
        this.publishUnits({ cwd, worktreePath: restored.worktreePath });
        this.log(
          t.sessionId
            ? `[agent-tasks] Continuando a conversa (sessão ${t.sessionId}).\n`
            : `[agent-tasks] Nova sessão com ${AGENT_LABEL[t.agent]} no mesmo workspace${t.followUp?.loadContext ? ' (com o contexto da tarefa carregado)' : ''}.\n`,
        );
      } else {
        this.units = rels.map((rel) => ({
          rel,
          root: path.resolve(t.repoRoot, rel),
          dir: path.resolve(t.repoRoot, rel),
          worktree: false,
          created: false,
          hasBranch: false,
        }));
        if (this.multi) {
          this.log(`[agent-tasks] Workspace com ${this.units.length} repositórios: ${rels.join(', ')}\n`);
        }
        await this.resolveBranch();
        const prepared = await this.prepareWorkspace();
        cwd = prepared.cwd;
        for (const u of this.units) {
          u.startCommit = (await headCommit(u.dir)) ?? u.startCommit;
        }
        const single = !this.multi ? this.units[0] : undefined;
        this.publishUnits({ cwd, worktreePath: prepared.worktreePath, startCommit: single?.startCommit });
      }
      // Início deste turno (o startCommit guardado é o do começo da tarefa, para o diff acumulado).
      const turnStart = new Map<Unit, string | undefined>();
      const pendingBefore = new Map<Unit, string>();
      await Promise.all(this.units.map(async (u) => {
        await this.trackManagedCopy(u);
        const [head, clean] = await Promise.all([continuing ? headCommit(u.dir) : Promise.resolve(u.startCommit), isClean(u.dir)]);
        turnStart.set(u, head);
        u.wasClean = clean;
        if (!u.wasClean) pendingBefore.set(u, await this.pendingFingerprint(u.dir));
      }));
      this.log(`[agent-tasks] Diretório: ${cwd}\n[agent-tasks] Branch: ${t.branch ?? '(a IA vai criar)'}\n`);

      if (this.settings.setupCommand.trim()) {
        this.activity.phase('setup', 'Executando configuração do worktree');
        for (const u of this.units.filter((u) => u.fresh)) {
          await this.runSetup(u.dir);
        }
      }
      if (this.cancelled) {
        return { ok: false, cancelled: true, committed: false };
      }

      // Fase de planejamento: o modelo de planejamento lê o código e escreve o plano, sem alterar nada.
      let plan = t.plan;
      let newPlan: string | undefined;
      let planningSession: string | undefined;
      if (!continuing && t.planFirst && !plan) {
        this.log(`\n[agent-tasks] ===== Planejamento${t.planModel ? ` (${t.planModel})` : ''} =====\n`);
        this.activity.phase('planning', 'Planejando a tarefa');
        const planned = await this.runAgent(cwd, this.buildPlanPrompt(cwd), { mode: 'plan', model: t.planModel });
        if (!planned.ok || this.cancelled) {
          return { ok: false, cancelled: this.cancelled, error: `Planejamento falhou: ${planned.error ?? 'sem resposta'}`, committed: false };
        }
        plan = (planned.planFile || planned.summary || '').trim();
        if (!plan) {
          return { ok: false, cancelled: false, error: 'O planejamento não produziu um plano.', committed: false };
        }
        // Ambas as CLIs aceitam retomar a sessão trocando --model. Preserva as leituras do planejamento.
        planningSession = planned.sessionId;
        newPlan = plan;
        this.patch({ plan });
        this.log(`\n[agent-tasks] ===== Execução${t.execModel ? ` (${t.execModel})` : ''} =====\n`);
      }

      const handoff = continuing && !t.sessionId && t.followUp?.loadContext ? await buildHandoffContext(t) : undefined;
      this.activity.phase('executing', 'Agente iniciado; aguardando atividade');
      const prompt = (continuing ? this.buildFollowUpPrompt(cwd, handoff) : this.buildPrompt(cwd, planningSession ? undefined : plan)) + (planningSession ? '\nExecute agora o plano que acabou de produzir nesta sessão. O planejamento já foi concluído.\n' : '') + PR_INSTRUCTIONS;
      const outcome = await this.runAgent(cwd, prompt, {
        mode: 'exec',
        model: continuing ? t.followUp!.model || t.execModel : t.execModel,
        resume: continuing ? t.sessionId : planningSession,
      });
      const sessionId = outcome.sessionId ?? t.sessionId;
      if (outcome.sessionId && outcome.sessionId !== t.sessionId) {
        this.patch({ sessionId: outcome.sessionId });
      }
      const extracted = extractPullRequestDrafts(outcome.summary);
      this.activity.phase('finalizing', 'Conferindo alterações e preparando os PRs');
      const agentResult = { ok: outcome.ok, exitCode: outcome.exitCode, summary: extracted.summary, error: outcome.error };

      // Com nome definido: a IA pode ter trocado de branch por conta própria (em todos os repositórios).
      if (!this.aiBranch) {
        for (const u of this.units) {
          u.branch = (await currentBranch(u.dir)) ?? u.branch;
        }
        const now = new Set(this.units.map(u => u.branch).filter(Boolean));
        if (now.size === 1 && !now.has(t.branch!)) {
          const renamed = [...now][0]!;
          this.log(`[agent-tasks] Branch alterada pela IA: ${t.branch} → ${renamed}\n`);
          for (const u of this.units) {
            u.branch = renamed;
          }
          this.patch({ branch: renamed });
        }
      }

      let committed = false;
      const changedThisRound = new Set<Unit>();
      for (const u of this.units) {
        let cleanAfter: boolean | undefined;
        if (!this.cancelled && this.settings.autoCommit && u.wasClean && !(cleanAfter = await isClean(u.dir))) {
          try {
            await git(u.dir, ['add', '-A']);
            const subject = continuing ? `${t.title} (continuação)` : t.title;
            const body = continuing
              ? `Pedido: ${t.followUp!.content.slice(0, 500)}\n\nTarefa executada por ${AGENT_LABEL[t.agent]} via Agent Tasks.`
              : `Tarefa executada por ${AGENT_LABEL[t.agent]} via Agent Tasks.`;
            await git(u.dir, ['commit', '-m', subject, '-m', body]);
            cleanAfter = true;
            this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': a' : 'A'}lterações commitadas automaticamente.\n`);
          } catch (e) {
            cleanAfter = undefined;
            this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': n' : 'N'}ão foi possível commitar: ${(e as Error).message}\n`);
          }
        } else if (!u.wasClean && this.settings.autoCommit) {
          this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': o' : 'O'} diretório já tinha alterações antes da tarefa; commit automático ignorado.\n`);
        }
        const end = await headCommit(u.dir);
        const start = turnStart.get(u);
        const changedNow = (!!start && !!end && end !== start) || (u.wasClean
          ? !(cleanAfter ?? await isClean(u.dir))
          : (await this.pendingFingerprint(u.dir)) !== pendingBefore.get(u));
        u.touched = !!u.touched || changedNow;
        if (changedNow) {
          changedThisRound.add(u);
        }
        committed = committed || (!!start && !!end && end !== start);
      }

      if (this.aiBranch) {
        await this.adoptAiBranches();
      }
      if (this.multi) {
        await this.dropEmptyBranches();
        const touched = this.units.filter((u) => u.touched).map((u) => this.label(u));
        this.log(`[agent-tasks] Repositórios alterados: ${touched.length ? touched.join(', ') : 'nenhum'}\n`);
      }
      const pullRequests: NonNullable<Task['pullRequests']> = [];
      for (const u of this.units.filter(u => u.touched && !u.dropped && u.branch)) {
        const draft = matchDraft(u, extracted.drafts);
        const headSha = (await tryGit(u.dir, ['rev-parse', `refs/heads/${u.branch}`]))?.trim();
        if (!draft?.title || !draft.body || !headSha) continue;
        const base = draft.base && await isValidBranchName(u.dir, draft.base) ? draft.base : undefined;
        const previous = t.pullRequests?.find(pr => pr.path === u.rel && pr.branch === u.branch);
        pullRequests.push({ path: u.rel, branch: u.branch!, headSha, title: draft.title, body: draft.body, base,
          ...(previous?.url ? { url: previous.url, account: previous.account, publishedHeadSha: previous.title === draft.title && previous.body === draft.body ? previous.publishedHeadSha : undefined } : {}), });
      }
      this.publishUnits({ pullRequests });
      if (agentResult.ok && this.units.some(u => u.touched) && !pullRequests.length) {
        this.log('[agent-tasks] O agente não forneceu textos válidos de PR. Peça os textos na continuação antes de gerar PRs.\n');
      }

      // Sincronização: ao fim de cada rodada, traz a branch para o checkout original (se estiver limpo).
      let syncNote: string | undefined;
      if (this.settings.syncToLocal && agentResult.ok && !this.cancelled && [...changedThisRound].some((u) => !u.dropped)) {
        this.activity.phase('syncing', 'Sincronizando a branch com seu checkout');
        syncNote = await this.syncToLocal();
      }

      return { ...agentResult, cancelled: this.cancelled, committed, sessionId, plan: newPlan, syncNote };
    } catch (e) {
      const msg = (e as Error).message;
      this.log(`\n[agent-tasks] ERRO: ${msg}\n`);
      if (this.units.length) {
        this.publishUnits();
      }
      return { ok: false, cancelled: this.cancelled, error: msg, committed: false, sessionId: t.sessionId, plan: t.plan };
    } finally {
      try {
        await this.releaseUntouchedCopies();
        if (this.units.length) this.publishUnits();
      } finally {
        this.activity.phase('finished', this.cancelled ? 'Execução cancelada' : 'Execução encerrada');
        if (this.killTimer) clearTimeout(this.killTimer);
        release?.();
      }
    }
  }

  /** Preparar texto não restaura cópias, não altera checkouts, não commita e não sincroniza arquivos. */
  private async preparePullRequestTexts(): Promise<RunResult> {
    const t = this.task;
    const repos = t.repoStates?.filter(s => s.touched && s.branch) ?? [];
    if (!repos.length) throw new Error('A tarefa não informou os repositórios alterados e suas branches.');
    const heads = new Map<string, string>();
    for (const repo of repos) {
      if (!(await branchExists(repo.root, repo.branch!))) throw new Error(`A branch ${repo.branch} não existe mais em ${repo.rel}.`);
      heads.set(repo.rel, (await git(repo.root, ['rev-parse', `refs/heads/${repo.branch}`])).trim());
    }
    this.activity.phase('executing', 'Preparando títulos e descrições dos PRs, somente leitura');
    const prompt = [
      this.settings.promptPreamble.trim(),
      '# Preparar textos dos PRs de uma tarefa já concluída',
      `Tarefa: ${t.title}`, t.prompt,
      'Repositórios e branches que contêm o trabalho a revisar:',
      ...repos.map(repo => JSON.stringify({ path: repo.rel, root: repo.root, branch: repo.branch, headSha: heads.get(repo.rel), startCommit: repo.startCommit })),
      'Os checkouts podem estar em OUTRAS branches. Leia os commits e arquivos da branch indicada usando git show, git log e git diff com referências explícitas.',
      'Não faça checkout, não crie worktrees, não altere arquivos, não faça commits, não rode testes, não faça push e não abra PR.',
      'Siga as skills e templates do projeto. Não invente validações; considere apenas as registradas no histórico abaixo.',
      ...((t.messages ?? []).filter(m => m.role !== 'user' || !isPullRequestPreparation(m.content)).slice(-10).map(m => `${m.role}: ${m.content}`)),
      PR_INSTRUCTIONS,
    ].join('\n');
    // Sessão própria e modo somente leitura: não muda o contexto da sessão de implementação.
    const outcome = await this.runAgent(t.repoRoot, prompt, { mode: 'pr', model: t.followUp?.model || t.execModel });
    if (!outcome.ok || this.cancelled) return { ok: false, cancelled: this.cancelled, committed: false, error: outcome.error, sessionId: t.sessionId };
    const extracted = extractPullRequestDrafts(outcome.summary);
    const drafts: NonNullable<Task['pullRequests']> = [];
    for (const repo of repos) {
      const draft = matchDraft(repo, extracted.drafts);
      if (!draft?.title || !draft.body) throw new Error(`O agente não forneceu o título e a descrição do PR para ${repo.rel}.`);
      const sha = (await git(repo.root, ['rev-parse', `refs/heads/${repo.branch}`])).trim();
      if (sha !== heads.get(repo.rel)) throw new Error(`A branch ${repo.branch} mudou durante a preparação. Tente novamente.`);
      const previous = t.pullRequests?.find(pr => pr.path === repo.rel && pr.branch === repo.branch);
      const base = draft.base && await isValidBranchName(repo.root, draft.base) ? draft.base : undefined;
      drafts.push({ path: repo.rel, branch: repo.branch!, headSha: sha, title: draft.title, body: draft.body, base,
        ...(previous?.url ? { url: previous.url, account: previous.account, publishedHeadSha: previous.title === draft.title && previous.body === draft.body ? previous.publishedHeadSha : undefined } : {}), });
    }
    this.patch({ pullRequests: drafts });
    return { ok: true, cancelled: false, committed: !!t.committed || repos.some(repo => !!repo.startCommit && heads.get(repo.rel) !== repo.startCommit), sessionId: t.sessionId,
      summary: extracted.summary || 'Textos dos PRs preparados. Clique em Gerar PRs para revisar a publicação.' };
  }

  /** Sem --force: arquivos pendentes e commits feitos na execução preservam a cópia, inclusive após falha/cancelamento. */
  private async releaseUntouchedCopies(): Promise<void> {
    for (const u of this.managedCopies) {
      if (u.touched || u.dropped || !fs.existsSync(u.dir)) continue;
      try {
        if (!u.startCommit || (await headCommit(u.dir)) !== u.startCommit || !(await isClean(u.dir))) continue;
        const branch = await currentBranch(u.dir);
        await git(u.root, ['worktree', 'remove', u.dir]);
        u.dropped = true;
        // Uma branch que já existia pertence ao usuário e continua disponível para retry.
        if (u.created && branch === u.branch && branch) await git(u.root, ['branch', '-D', branch]);
        this.log(`[agent-tasks] ${this.label(u)}: cópia sem alterações liberada (${u.dir}).\n`);
      } catch (e) {
        this.log(`[agent-tasks] ${this.label(u)}: cópia preservada: ${(e as Error).message}\n`);
      }
    }
  }

  /**
   * Continuação: volta para onde a tarefa está agora. A cópia (worktree) pode ter sido apagada para liberar espaço —
   * então é recriada a partir da branch — ou a branch pode ter sido trazida para o checkout local, e aí roda lá.
   */
  private async restoreWorkspace(): Promise<{ cwd: string; worktreePath?: string }> {
    const t = this.task;
    const states = t.repoStates ?? [];
    const branch = t.branch;
    const gone = new Error('A pasta da execução anterior não existe mais nesta máquina. Use "Rodar de novo".');
    if (!states.length) {
      throw gone;
    }
    this.units = states.map((s) => ({ ...s, hasBranch: !s.dropped, fresh: false }));

    // A IA não criou branch (nada foi alterado): só dá para continuar se a cópia ainda existe.
    if (!branch && !states.some((s) => s.branch)) {
      for (const u of this.units) {
        if (u.dropped && u.worktree && !fs.existsSync(u.dir)) {
          await this.addDetachedWorktree(u, u.dir);
          u.dropped = false;
        }
      }
      const live = this.units.filter((s) => !s.dropped);
      if (live.length === 1 && fs.existsSync(live[0].dir)) {
        return { cwd: live[0].dir, worktreePath: live[0].worktree ? live[0].dir : undefined };
      }
      if (live.length === this.units.length && this.multi) return this.workspaceForUnits(t.cwd!);
      throw gone;
    }

    const wtRoot = this.settings.worktreeRoot;
    const fallbackName = branch ?? `ia-${slugify(t.title, 36)}`;
    // Pasta da tarefa (pasta pai de vários repositórios): a original, se ainda for da extensão.
    const taskDir = t.cwd && isInside(t.cwd, wtRoot) ? t.cwd : this.taskDirFor(fallbackName);
    const copyPath = (u: Unit) =>
      this.multi ? path.join(taskDir, u.rel) : u.worktree && isInside(u.dir, wtRoot) ? u.dir : this.taskDirFor(fallbackName);

    // Metadados antigos podem guardar a cópia já removida dos repositórios sem alterações.
    // Decide pelo lugar real das branches ativas, inclusive quando "trazer para o local" foi feito à mão.
    const active = this.units.filter((u) => !u.dropped);
    const restoreInMain = (active.length > 0 && (await Promise.all(active.map(async (u) =>
      (await currentBranch(u.root)) === (u.branch ?? branch),
    ))).every(Boolean)) || path.resolve(t.cwd ?? '') === path.resolve(t.repoRoot);

    for (const u of this.units) {
      const ub = u.branch ?? branch;
      await tryGit(u.root, ['worktree', 'prune']);
      if (!ub) {
        continue; // repositório sem branch (nada alterado): segue como está
      }
      if (u.dropped) {
        // A branch vazia foi removida no fim do turno anterior: recria, caso a conversa agora precise deste repositório.
        u.created = !(await branchExists(u.root, ub));
        u.dropped = false;
        u.touched = false;
        if (u.worktree && !restoreInMain) {
          const open = (await worktrees(u.root)).find(w => w.branch === ub && fs.existsSync(w.path));
          if (open) {
            u.dir = open.path;
            u.worktree = path.resolve(u.dir) !== path.resolve(u.root);
          } else {
            const dir = copyPath(u);
            if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir);
            await this.addWorktree(u, dir, ub);
          }
          u.fresh = false;
        } else {
          u.dir = u.root;
          u.worktree = false;
          await this.checkoutInPlace(u, ub);
        }
        continue;
      }
      if (fs.existsSync(u.dir) && (await currentBranch(u.dir)) === ub) {
        continue;
      }
      if (!(await branchExists(u.root, ub))) {
        throw new Error(`A branch ${ub} não existe mais ${this.multi ? `em ${this.label(u)}` : 'neste repositório'}. Use "Rodar de novo".`);
      }
      // A branch já está aberta em outro lugar (ex.: trazida para o checkout local)?
      const open = (await worktrees(u.root)).find((w) => w.branch === ub);
      if (open && fs.existsSync(open.path)) {
        u.dir = open.path;
        u.worktree = path.resolve(open.path) !== path.resolve(u.root);
        continue;
      }
      // A cópia foi apagada: recria no mesmo lugar, a partir da branch.
      const dir = copyPath(u);
      this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': r' : 'R'}ecriando a cópia da tarefa em ${dir}\n`);
      const wasCreated = u.created;
      u.created = false;
      await this.addWorktree(u, dir, ub);
      u.created = wasCreated;
    }

    const inMain = this.units.filter((u) => path.resolve(u.dir) === path.resolve(u.root));
    if (!this.multi) {
      const u = this.units[0];
      return { cwd: u.dir, worktreePath: u.worktree ? u.dir : undefined };
    }
    if (inMain.length === this.units.length) {
      return { cwd: t.repoRoot };
    }
    if (inMain.length === 0 && this.units.every((u) => path.resolve(u.dir) === path.resolve(path.join(taskDir, u.rel)))) {
      if (!fs.existsSync(t.repoRoot)) {
        throw new Error(`A pasta ${t.repoRoot} não existe mais.`);
      }
      this.copyTopLevelFiles(t.repoRoot, taskDir);
      return { cwd: taskDir, worktreePath: taskDir };
    }
    return this.workspaceForUnits(taskDir);
  }

  private buildPlanPrompt(cwd: string): string {
    const t = this.task;
    const repos = this.multi ? ` (repositórios: ${this.units.map((u) => `${u.rel}/`).join(', ')})` : '';
    return [
      this.settings.promptPreamble.trim(),
      `# Planejamento da tarefa: ${t.title}`,
      '',
      t.prompt.trim(),
      ...this.attachmentLines(),
      '',
      '---',
      `Você está em ${cwd}${repos}${t.branch ? `, na branch ${t.branch}` : ' (a branch será criada na execução)'}.`,
      'NÃO altere nenhum arquivo nem rode comandos que modifiquem o projeto: só leia e investigue o código.',
      'Produza um plano de implementação para outro agente executar: arquivos a alterar, passos em ordem, decisões tomadas, riscos e como validar (testes/comandos).',
      'Sua mensagem final deve ser o plano completo, em português, em Markdown.',
    ]
      .filter((l, i) => i > 0 || l)
      .join('\n');
  }

  private buildFollowUpPrompt(cwd: string, handoff?: string): string {
    const t = this.task;
    const request = t.followUp!.content.trim();
    if (t.sessionId) {
      // Mesma sessão: o agente já tem o contexto.
      return [
        request,
        '',
        '---',
        `(Continuação da mesma tarefa. Diretório: ${cwd}. Branch: ${t.branch}; continue nela. ` +
          (this.settings.autoCommit ? 'O que ficar sem commit será commitado automaticamente. ' : '') +
          'Termine com um resumo curto, em português, do que fez agora.)',
      ].join('\n');
    }
    // Sessão nova (troca de executor): o prompt precisa se bastar.
    const rules = [
      this.multi
        ? `- Workspace com ${this.units.length} repositórios git: ${this.units.map((u) => `${u.rel}/`).join(', ')}. Diretório de trabalho (pasta pai): ${cwd}`
        : `- Diretório de trabalho: ${cwd}`,
      `- Branch: ${t.branch ?? 'a atual'} — continue nela e não troque de branch.`,
      this.settings.autoCommit
        ? '- Você pode fazer commits. O que ficar sem commit ao final será commitado automaticamente.'
        : '- Não faça commit: deixe as alterações no working tree para revisão.',
      '- Não faça push nem abra PR.',
      '- Você roda sem nenhum humano acompanhando: não faça perguntas, tome decisões razoáveis e registre-as no resumo.',
      '- Termine com um resumo curto, em português, do que foi feito agora e do que ficou pendente.',
    ];
    return [
      this.settings.promptPreamble.trim(),
      handoff ?? `# Tarefa: ${t.title}\n\n(O contexto anterior não foi carregado: o trabalho já feito está no repositório.)`,
      '',
      '## Novo pedido',
      '',
      request,
      '',
      '---',
      'Contexto da execução (gerado pela extensão Agent Tasks):',
      ...rules,
    ]
      .filter((l, i) => i > 0 || l)
      .join('\n');
  }

  private attachmentLines(): string[] {
    const files = this.task.attachments.filter((a) => a.path);
    return files.length
      ? [
          '',
          '## Anexos',
          'O usuário anexou estes arquivos às instruções. Leia todos antes de começar (imagens: abra e analise):',
          ...files.map((a) => `- ${a.path} (${a.mimeType.startsWith('image/') ? 'imagem' : a.mimeType})`),
        ]
      : [];
  }

  private async refExists(root: string, ref: string): Promise<boolean> {
    return (await tryGit(root, ['show-ref', '--verify', '--quiet', ref])) !== undefined;
  }

  private async anyHasBranch(name: string): Promise<boolean> {
    for (const u of this.units) {
      if (await branchExists(u.root, name)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Converte o pedido (branch nova/existente, nome opcional, base) na branch efetiva, em cada repositório.
   * Tarefas cadastradas no DevBrain não conhecem as branches locais, então isso acontece só na hora de executar.
   * Num workspace com vários repositórios, todos usam a mesma branch.
   */
  private async resolveBranch(): Promise<void> {
    const t = this.task;
    const requested = (t.requestedBranch ?? '').trim();

    if (t.branchMode === 'existing') {
      if (!requested) {
        throw new Error('Nenhuma branch informada.');
      }
      // "origin/x" → trabalha na local "x".
      let name = requested;
      for (const u of this.units) {
        if (!(await branchExists(u.root, requested)) && (await this.refExists(u.root, `refs/remotes/${requested}`))) {
          name = requested.replace(/^[^/]+\//, '');
          break;
        }
      }
      let foundSomewhere = false;
      for (const u of this.units) {
        u.hasBranch = await branchExists(u.root, name);
        if (u.hasBranch) {
          foundSomewhere = true;
          continue;
        }
        const remoteRef = (await this.refExists(u.root, `refs/remotes/origin/${name}`))
          ? `origin/${name}`
          : name !== requested && (await this.refExists(u.root, `refs/remotes/${requested}`))
            ? requested
            : undefined;
        if (remoteRef) {
          foundSomewhere = true;
          u.created = true;
          u.baseRef = remoteRef;
        } else {
          // Workspace com vários repositórios: cria a branch onde ela ainda não existe.
          u.created = true;
          u.baseRef = (await currentBranch(u.root)) || 'HEAD';
        }
      }
      if (!foundSomewhere) {
        throw new Error(
          `A branch "${requested}" não existe ${this.multi ? 'em nenhum dos repositórios' : 'neste repositório'} nem no remoto (tente git fetch).`,
        );
      }
      for (const u of this.units.filter((u) => u.created && !u.baseRef?.includes(name))) {
        this.log(`[agent-tasks] ${this.label(u)}: a branch ${name} não existe aqui; será criada a partir de ${u.baseRef}.\n`);
      }
      for (const u of this.units) {
        u.branch = name;
      }
      this.patch({ branch: name, createBranch: this.units.some((u) => u.created), baseRef: this.units[0].baseRef });
      return;
    }

    // Branch nova: resolve a base em cada repositório.
    const wanted = (t.baseBranch ?? '').trim();
    for (const u of this.units) {
      let base = wanted;
      if (base && !(await branchExists(u.root, base))) {
        if (await this.refExists(u.root, `refs/remotes/origin/${base}`)) {
          base = `origin/${base}`;
        } else if ((await tryGit(u.root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`])) === undefined) {
          if (!this.multi) {
            throw new Error(`A branch base "${base}" não existe neste repositório.`);
          }
          base = '';
        }
      }
      if (!base) {
        base = (await currentBranch(u.root)) || 'HEAD';
        if (wanted) {
          this.log(`[agent-tasks] ${this.label(u)}: a base ${wanted} não existe aqui; usando ${base}.\n`);
        }
      }
      u.baseRef = base;
    }

    if (!requested) {
      // A IA cria a branch (seguindo as skills e convenções do projeto): a cópia nasce sem branch.
      this.aiBranch = true;
      for (const u of this.units) {
        u.hasBranch = false;
        u.created = false;
        this.preBranches.set(u, new Set((await listBranches(u.root)).local));
      }
      this.patch({ branch: undefined, createBranch: false, baseRef: this.units[0].baseRef });
      return;
    }

    for (const u of this.units) {
      u.hasBranch = await branchExists(u.root, requested);
      u.created = !u.hasBranch;
      u.branch = requested;
      if (u.hasBranch) {
        this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': a' : 'A'} branch ${requested} já existe: a tarefa continua nela.\n`);
      }
    }
    this.patch({ branch: requested, createBranch: this.units.some((u) => u.created), baseRef: this.units[0].baseRef });
  }

  /** Num workspace com vários repositórios, remove a branch criada em repositórios que o agente não alterou. */
  private async dropEmptyBranches(): Promise<void> {
    for (const u of this.units.filter((u) => u.created && !u.touched && !u.dropped && u.branch)) {
      const branch = u.branch!;
      try {
        if (u.worktree) {
          await git(u.root, ['worktree', 'remove', '--force', u.dir]);
        } else if (u.previousBranch) {
          await git(u.root, ['checkout', u.previousBranch]);
        } else {
          continue;
        }
        await git(u.root, ['branch', '-D', branch]);
        u.dropped = true;
        this.log(`[agent-tasks] ${this.label(u)}: sem alterações, branch ${branch} removida.\n`);
      } catch (e) {
        this.log(`[agent-tasks] ${this.label(u)}: não foi possível remover a branch vazia: ${(e as Error).message}\n`);
      }
    }
  }

  /**
   * Modo "a IA cria a branch": descobre, em cada repositório, a branch em que o trabalho ficou.
   * Se a IA não criou nenhuma mas houve alterações, cria uma para o trabalho não se perder; sem alterações, a cópia some.
   */
  private async adoptAiBranches(): Promise<void> {
    const t = this.task;
    const found = new Map<Unit, string>();
    for (const u of this.units) {
      const cur = await currentBranch(u.dir);
      if (cur) {
        found.set(u, cur);
        u.branch = cur;
        // Só vale como "criada pela tarefa" (e removível se vazia) se não existia antes.
        u.created = !this.preBranches.get(u)?.has(cur);
      }
    }
    for (const u of this.units) {
      if (found.has(u)) {
        continue;
      }
      if (!u.worktree) {
        continue; // no seu checkout, sem branch: nada a fazer
      }
      if (!u.touched) {
        if (this.multi) {
          try {
            await git(u.root, ['worktree', 'remove', '--force', u.dir]);
            u.dropped = true;
            this.log(`[agent-tasks] ${this.label(u)}: sem alterações, a cópia foi removida.\n`);
          } catch (e) {
            this.log(`[agent-tasks] ${this.label(u)}: não foi possível remover a cópia vazia: ${(e as Error).message}\n`);
          }
        }
        continue;
      }
      // Houve trabalho em HEAD destacado: dá um nome para não perder os commits ao apagar a cópia.
      const name = await this.fallbackBranchName(found);
      try {
        await git(u.dir, ['switch', '-c', name]);
        u.branch = name;
        u.created = true;
        found.set(u, name);
        this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': a' : 'A'} IA não criou uma branch; criei ${name} para preservar o trabalho.\n`);
      } catch (e) {
        this.log(`[agent-tasks] ${this.label(u)}: não foi possível criar a branch ${name}: ${(e as Error).message}\n`);
      }
    }
    // Branch da tarefa: a mais comum entre os repositórios que ficaram.
    const counts = new Map<string, number>();
    for (const u of this.units.filter((u) => !u.dropped && u.branch)) {
      counts.set(u.branch!, (counts.get(u.branch!) ?? 0) + 1);
    }
    const main = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (main) {
      this.log(`[agent-tasks] Branch da tarefa: ${main}${counts.size > 1 ? ` (a IA usou ${counts.size} nomes diferentes: ${[...counts.keys()].join(', ')})` : ''}\n`);
      this.patch({ branch: main });
    } else {
      this.log('[agent-tasks] A IA não criou nenhuma branch e nada foi alterado.\n');
    }
  }

  private async fallbackBranchName(found: Map<Unit, string>): Promise<string> {
    const known = [...found.values()][0];
    if (known) {
      return known;
    }
    const reserved = this.reserved();
    const stem = `${this.settings.branchPrefix}${slugify(this.task.title)}`;
    let name = stem;
    for (let n = 2; (await this.anyHasBranch(name)) || reserved.has(name); n++) {
      name = `${stem}-${n}`;
    }
    return name;
  }

  /** Traz a branch da tarefa para o checkout original. Nunca lança: o resultado vira um aviso. */
  private async syncToLocal(): Promise<string | undefined> {
    const t = this.task;
    try {
      const result = await bringLocal(t, this.settings.worktreeRoot, { assumeFinished: true });
      this.patch(result.patch);
      if (result.patch.repoStates) this.units = result.patch.repoStates.map(s => ({ ...s, hasBranch: !s.dropped }));
      if (!result.checkedOut.length && !result.removed.length) {
        return undefined; // já estava tudo no seu checkout
      }
      const msg = `Branch ${t.branch} trazida para o seu checkout (${[...result.checkedOut, ...result.alreadyThere].join(', ')}).`;
      this.log(`[agent-tasks] ${msg}\n`);
      return msg;
    } catch (e) {
      const msg = `Não sincronizei com o seu checkout: ${(e as Error).message}`;
      this.log(`[agent-tasks] ${msg}\n`);
      return msg;
    }
  }

  private taskDirFor(branch: string): string {
    const root = this.task.repoRoot;
    return path.join(
      this.settings.worktreeRoot,
      `${path.basename(root)}-${shortHash(root)}`,
      `${slugify(branch, 50)}-${this.task.id.slice(-4)}`,
    );
  }

  /** Cria (ou reaproveita) onde o agente vai trabalhar. Retorna o diretório do agente. */
  private async prepareWorkspace(): Promise<{ cwd: string; worktreePath?: string }> {
    if (this.aiBranch) {
      return this.prepareAiWorkspace();
    }
    const t = this.task;
    const branch = t.branch!;

    // Re-execução: reaproveita a pasta da tarefa se todos os repositórios ainda estão na branch.
    const prev = t.repoStates?.filter((s) => !s.dropped);
    if (t.cwd && fs.existsSync(t.cwd) && prev?.length) {
      const ok = await Promise.all(prev.map(async (s) => fs.existsSync(s.dir) && (await currentBranch(s.dir)) === branch));
      if (ok.every(Boolean) && prev.length === this.units.length) {
        for (const u of this.units) {
          const s = prev.find((p) => p.rel === u.rel);
          if (s) {
            Object.assign(u, { dir: s.dir, worktree: s.worktree, fresh: false });
          }
        }
        this.log('[agent-tasks] Reaproveitando a pasta da execução anterior.\n');
        return { cwd: t.cwd, worktreePath: t.worktreePath };
      }
    }

    // Onde a branch já está aberta (checkout principal ou outro worktree), por repositório.
    const openAt = new Map<Unit, string>();
    for (const u of this.units) {
      await tryGit(u.root, ['worktree', 'prune']);
      const found = u.hasBranch ? (await worktrees(u.root)).find((w) => w.branch === branch) : undefined;
      if (found) {
        openAt.set(u, found.path);
      }
    }

    // Um repositório só: comportamento original.
    if (!this.multi) {
      const u = this.units[0];
      const found = openAt.get(u);
      if (found) {
        u.dir = found;
        u.worktree = path.resolve(found) !== path.resolve(u.root);
        await this.trackManagedCopy(u);
        return { cwd: found, worktreePath: u.worktree ? found : undefined };
      }
      if (t.useWorktree) {
        const p = this.taskDirFor(branch);
        await this.addWorktree(u, p, branch);
        return { cwd: p, worktreePath: p };
      }
      await this.checkoutInPlace(u, branch);
      return { cwd: u.root };
    }

    // Vários repositórios.
    const inMain = this.units.filter((u) => openAt.has(u) && path.resolve(openAt.get(u)!) === path.resolve(u.root));
    if (t.useWorktree && inMain.length === this.units.length) {
      // A branch é a atual em todos os checkouts: roda na própria pasta pai.
      this.log(`[agent-tasks] ${branch} já é a branch atual de todos os repositórios: rodando na própria pasta.\n`);
      return { cwd: t.repoRoot };
    }
    if (t.useWorktree) {
      const busy = this.units.filter((u) => openAt.has(u) &&
        path.resolve(openAt.get(u)!) !== path.resolve(u.root) && !isInside(openAt.get(u)!, this.settings.worktreeRoot));
      if (busy.length) {
        throw new Error(
          `A branch ${branch} está aberta em worktrees externos à extensão:\n` +
          busy.map(u => `${this.label(u)}: ${openAt.get(u)}\nPara liberar após salvar suas alterações: git -C ${shellQuote(u.root)} worktree remove ${shellQuote(openAt.get(u)!)}`).join('\n'),
        );
      }
      const taskDir = this.taskDirFor(branch);
      fs.mkdirSync(taskDir, { recursive: true });
      for (const u of this.units) {
        const found = openAt.get(u);
        if (found) {
          u.dir = found;
          u.worktree = path.resolve(found) !== path.resolve(u.root);
          u.created = false;
          await this.trackManagedCopy(u);
          this.log(`[agent-tasks] ${this.label(u)}: reaproveitando ${found}\n`);
        } else {
          const dir = path.join(taskDir, u.rel);
          if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir);
          await this.addWorktree(u, dir, branch);
        }
      }
      return this.workspaceForUnits(taskDir);
    }
    for (const u of this.units) {
      await this.checkoutInPlace(u, branch);
    }
    return { cwd: t.repoRoot };
  }

  /** Modo "a IA cria a branch": cópia isolada sem branch (HEAD destacado na base), ou o próprio checkout. */
  private async prepareAiWorkspace(): Promise<{ cwd: string; worktreePath?: string }> {
    const t = this.task;
    for (const u of this.units) {
      u.previousBranch = await currentBranch(u.root);
    }
    if (!t.useWorktree) {
      this.log('[agent-tasks] Sem worktree: a IA trabalha no seu checkout atual.\n');
      return { cwd: t.repoRoot };
    }
    const taskDir = this.taskDirFor(`ia-${slugify(t.title, 36)}`);
    if (!this.multi) {
      await this.addDetachedWorktree(this.units[0], taskDir);
      return { cwd: taskDir, worktreePath: taskDir };
    }
    fs.mkdirSync(taskDir, { recursive: true });
    for (const u of this.units) {
      await this.addDetachedWorktree(u, path.join(taskDir, u.rel));
    }
    this.copyTopLevelFiles(t.repoRoot, taskDir);
    return { cwd: taskDir, worktreePath: taskDir };
  }

  private async addDetachedWorktree(u: Unit, dir: string): Promise<void> {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': c' : 'C'}ópia isolada, ainda sem branch, a partir de ${u.baseRef}\n`);
    await git(u.root, ['worktree', 'add', '--detach', dir, u.baseRef || 'HEAD']);
    u.dir = dir;
    u.worktree = true;
    u.fresh = true;
    await this.trackManagedCopy(u);
  }

  private async addWorktree(u: Unit, dir: string, branch: string): Promise<void> {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    if (fs.existsSync(dir)) {
      const registered = (await worktrees(u.root)).find(w => path.resolve(w.path) === path.resolve(dir) && w.branch === branch);
      if (registered && (await currentBranch(dir)) === branch) {
        u.dir = dir;
        u.worktree = path.resolve(dir) !== path.resolve(u.root);
        u.fresh = false;
        await this.trackManagedCopy(u);
        return;
      }
      // A pasta pode ter sobras de volumes Docker, arquivos do usuário ou outro checkout. Preserva tudo.
      const existing = dir;
      dir = fs.mkdtempSync(dir + '-recovered-');
      this.log(`[agent-tasks] ${this.label(u)}: preservando a pasta existente ${existing}; nova cópia em ${dir}\n`);
    }
    if (u.created) {
      this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': c' : 'C'}riando branch ${branch} a partir de ${u.baseRef}\n`);
      await git(u.root, ['worktree', 'add', '-b', branch, dir, u.baseRef || 'HEAD']);
    } else {
      await git(u.root, ['worktree', 'add', dir, branch]);
    }
    u.dir = dir;
    u.worktree = true;
    u.fresh = true;
    await this.trackManagedCopy(u);
  }

  private async trackManagedCopy(u: Unit): Promise<void> {
    if (u.worktree && isInside(u.dir, this.settings.worktreeRoot)) {
      u.startCommit ??= await headCommit(u.dir);
      this.managedCopies.add(u);
    }
  }

  /** Uma vista da pasta pai preserva o lugar real de cada checkout, sem mover/remover o trabalho de outra task. */
  private workspaceForUnits(preferred: string): { cwd: string; worktreePath?: string } {
    if (this.units.every(u => path.resolve(u.dir) === path.resolve(u.root))) return { cwd: this.task.repoRoot };
    const together = this.units.every(u => path.resolve(u.dir) === path.resolve(preferred, u.rel));
    let dir = together ? preferred : this.taskDirFor(this.task.branch ?? 'workspace') + '-view';
    fs.mkdirSync(dir, { recursive: true });
    if (!together && this.units.some(u => {
      const dest = path.resolve(dir, u.rel);
      try { return fs.existsSync(dest) && !fs.lstatSync(dest).isSymbolicLink() && dest !== path.resolve(u.dir); }
      catch { return true; }
    })) dir = fs.mkdtempSync(dir + '-recovered-');
    if (!together) {
      for (const u of this.units) {
        const dest = path.resolve(dir, u.rel);
        if (dest === path.resolve(u.dir)) continue;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        let entry: fs.Stats | undefined;
        try { entry = fs.lstatSync(dest); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
        if (entry?.isSymbolicLink()) {
          if (path.resolve(path.dirname(dest), fs.readlinkSync(dest)) === path.resolve(u.dir)) continue;
          fs.unlinkSync(dest);
        } else if (entry) {
          throw new Error(`A pasta ${dest} já existe e não é um link da tarefa. Preserve os arquivos e libere esse caminho.`);
        }
        fs.symlinkSync(path.resolve(u.dir), dest, process.platform === 'win32' ? 'junction' : 'dir');
      }
    }
    this.copyTopLevelFiles(this.task.repoRoot, dir);
    return { cwd: dir, worktreePath: dir };
  }

  private async checkoutInPlace(u: Unit, branch: string): Promise<void> {
    u.previousBranch = await currentBranch(u.root);
    if (u.previousBranch === branch) {
      return;
    }
    if (!(await isClean(u.root))) {
      throw new Error(
        `${this.multi ? this.label(u) + ': o' : 'O'} checkout principal tem alterações não commitadas. Faça commit/stash ou ative "agentTasks.useWorktree".`,
      );
    }
    if (u.created) {
      this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': c' : 'C'}riando branch ${branch} a partir de ${u.baseRef}\n`);
      await git(u.root, ['checkout', '-b', branch, u.baseRef || 'HEAD']);
    } else {
      await git(u.root, ['checkout', branch]);
    }
  }

  /** Copia os arquivos soltos da pasta pai (AGENTS.md, CLAUDE.md...) para a pasta da tarefa. */
  private copyTopLevelFiles(from: string, to: string): void {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (!entry.isFile()) {
        continue;
      }
      const src = path.join(from, entry.name);
      const dest = path.join(to, entry.name);
      try {
        if (!fs.existsSync(dest) && fs.statSync(src).size <= MAX_COPY_BYTES) {
          fs.copyFileSync(src, dest);
        }
      } catch {
        // arquivo ilegível: ignora
      }
    }
  }

  private runSetup(cwd: string): Promise<void> {
    const cmd = this.settings.setupCommand;
    this.log(`[agent-tasks] Setup${this.multi ? ` (${path.basename(cwd)})` : ''}: ${cmd}\n`);
    return new Promise((resolve, reject) => {
      const sh = process.platform === 'win32' ? undefined : process.env.SHELL || '/bin/bash';
      const child = sh ? spawn(sh, ['-ilc', cmd], { cwd, detached: true }) : spawn(cmd, { cwd, shell: true });
      this.child = child;
      child.stdout?.on('data', (d) => this.log(d.toString()));
      child.stderr?.on('data', (d) => this.log(d.toString()));
      child.on('error', reject);
      child.on('close', (code) =>
        code === 0 || this.cancelled ? resolve() : reject(new Error(`Setup saiu com código ${code}`)),
      );
    });
  }

  private buildPrompt(cwd: string, plan?: string): string {
    const t = this.task;
    const s = this.settings;
    const ai = this.aiBranch;
    const base = this.units[0]?.baseRef;
    const inPlace = !this.units[0]?.worktree;
    const lines = this.multi
      ? [
          `- Workspace com ${this.units.length} repositórios git, cada um numa pasta: ${this.units.map((u) => `${u.rel}/`).join(', ')}`,
          `- Diretório de trabalho (pasta pai): ${cwd}`,
          ...(ai
            ? [
                inPlace
                  ? '- Você trabalha direto nos checkouts dos repositórios.'
                  : '- Cada repositório é uma cópia isolada, ainda sem branch.',
                '- Em cada repositório que for alterar, crie a branch ANTES de editar qualquer arquivo, seguindo as convenções e as skills do projeto (inclusive as do MCP devbrain, se estiver disponível), e use o MESMO nome em todos. Depois trabalhe só nela e não troque de branch.',
                '- Não crie branch nem altere nada nos repositórios que a tarefa não exigir.',
              ]
            : [`- Todos os repositórios estão na branch ${t.branch}. Trabalhe só nela e não troque de branch. Mexa apenas nos repositórios que a tarefa exigir.`]),
        ]
      : [
          `- Repositório: ${t.repoRoot}`,
          `- Diretório de trabalho: ${cwd}${ai && !inPlace ? ` (cópia isolada do repositório, ainda sem branch, a partir de ${base})` : ''}`,
          ...(ai
            ? [
                '- Crie a branch deste trabalho ANTES de editar qualquer arquivo, seguindo as convenções e as skills do projeto (inclusive as do MCP devbrain, se estiver disponível). Depois trabalhe só nela e não troque de branch.',
              ]
            : [`- Branch: ${t.branch} — trabalhe somente nela, não troque de branch.`]),
        ];
    lines.push(
      s.autoCommit
        ? `- Você pode fazer commits${this.multi ? ' (em cada repositório)' : ''}. O que ficar sem commit ao final será commitado automaticamente.`
        : '- Não faça commit: deixe as alterações no working tree para revisão.',
      '- Não faça push nem abra PR.',
      '- Você roda sem nenhum humano acompanhando: não faça perguntas, tome decisões razoáveis e registre-as no resumo.',
      `- Termine com um resumo curto, em português, do que foi feito${this.multi ? ' em cada repositório' : ''} e do que ficou pendente.`,
    );
    const attachmentLines = this.attachmentLines();
    const planLines = plan ? ['', '## Plano de implementação (siga-o)', '', plan] : [];
    return [
      s.promptPreamble.trim(),
      `# Tarefa: ${t.title}`,
      '',
      t.prompt.trim(),
      ...attachmentLines,
      ...planLines,
      '',
      '---',
      'Contexto da execução (gerado pela extensão Agent Tasks):',
      ...lines,
    ]
      .filter((l, i) => i > 0 || l)
      .join('\n');
  }

  /** Pastas .git (comuns) fora do diretório do agente: liberadas para o agente ler/escrever metadados. */
  private async gitDirsOutside(cwd: string): Promise<string[]> {
    const dirs = new Set<string>();
    for (const u of this.units) {
      if (!isInside(u.dir, cwd) && path.resolve(u.dir) !== path.resolve(cwd)) dirs.add(u.dir);
      const common = await gitCommonDir(u.dir);
      if (common && !common.startsWith(cwd)) {
        dirs.add(common);
      }
    }
    return [...dirs];
  }

  private async runAgent(cwd: string, prompt: string, call: AgentCall): Promise<AgentOutcome> {
    const t = this.task;
    const s = this.settings;
    const gitDirs = await this.gitDirsOutside(cwd);
    const attachmentDirs = [...new Set(t.attachments.filter((a) => a.path).map((a) => path.dirname(a.path!)))];
    const model = call.model?.trim();
    let cmd: string;
    let args: string[];
    let lastMessageFile: string | undefined;

    if (t.agent === 'claude') {
      cmd = s.claude.command;
      const mode = call.mode !== 'exec' ? 'plan' : s.claude.permissionMode;
      args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', mode];
      if (model) {
        args.push('--model', model);
      }
      if (call.resume) {
        args.push('--resume', call.resume);
      }
      for (const dir of [...gitDirs, ...attachmentDirs]) {
        args.push('--add-dir', dir);
      }
      args.push(...s.claude.extraArgs);
    } else {
      cmd = s.codex.command;
      lastMessageFile = `${t.logPath}.last.txt`;
      try {
        fs.unlinkSync(lastMessageFile);
      } catch {
        // não existia
      }
      const sandbox = call.mode !== 'exec' ? 'read-only' : s.codex.sandbox;
      // `codex exec resume` não aceita --sandbox/--add-dir: vão como configuração (-c).
      const sandboxArgs: string[] = [];
      if (sandbox === 'bypass') {
        sandboxArgs.push('--dangerously-bypass-approvals-and-sandbox');
      } else if (call.resume) {
        sandboxArgs.push('-c', `sandbox_mode="${sandbox}"`);
        if (sandbox === 'workspace-write' && gitDirs.length) {
          sandboxArgs.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(gitDirs)}`);
        }
      } else {
        sandboxArgs.push('--sandbox', sandbox);
        // Worktrees guardam o .git fora do diretório: libera escrita para commits/rename de branch.
        if (sandbox === 'workspace-write') {
          for (const dir of gitDirs) {
            sandboxArgs.push('--add-dir', dir);
          }
        }
      }
      args = call.resume ? ['exec', 'resume'] : ['exec', '--color', 'never'];
      // O workspace já foi validado por findRepos; a pasta pai pode não ter .git.
      args.push('--skip-git-repo-check', '--json', '-o', lastMessageFile, ...sandboxArgs);
      if (model) {
        args.push('-m', model);
      }
      args.push(...s.codex.extraArgs);
      if (call.resume) {
        // Sessão e prompt são posicionais: "-" lê o prompt do stdin.
        args.push(call.resume, '-');
      } else {
        // Cada imagem tem sua flag; "-" deixa explícito que o prompt vem do stdin.
        const images = t.attachments.filter((a) => a.path && /^image\/(png|jpeg|gif|webp)$/.test(a.mimeType));
        if (images.length) {
          for (const image of images) args.push('--image', image.path!);
          args.push('-');
        }
      }
    }

    const spawnSpec = resolveSpawn(cmd, args);
    this.log(`[agent-tasks] $ ${cmd} ${args.join(' ')}\n\n`);

    return new Promise((resolve) => {
      let summary: string | undefined;
      let sessionId: string | undefined;
      let planFile: string | undefined;
      let resultIsError = false;
      let buffer = '';
      let stderrTail = '';
      let stdoutTail = '';
      let agentError: string | undefined;

      const child = spawn(spawnSpec.file, spawnSpec.args, {
        cwd,
        shell: spawnSpec.shell,
        detached: process.platform !== 'win32',
        env: { ...process.env, AGENT_TASKS_TASK_ID: t.id, FORCE_COLOR: '0', NO_COLOR: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.child = child;

      const handleClaudeLine = (line: string) => {
        if (!line.trim()) {
          return;
        }
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          stdoutTail = (stdoutTail + line + '\n').slice(-8000);
          this.log(line + '\n');
          return;
        }
        const id = typeof ev.session_id === 'string' ? ev.session_id : ev.type === 'thread.started' ? ev.thread_id : undefined;
        if (typeof id === 'string') {
          const changed = sessionId !== id;
          sessionId = id;
          if (changed && call.mode === 'exec') this.patch({ sessionId });
        }
        if (t.agent === 'codex') {
          if (ev.type === 'error' || ev.type === 'turn.failed') {
            agentError = ev.message || ev.error?.message || 'Agente retornou erro';
            if (ev.type === 'turn.failed') resultIsError = true;
            this.activity.event('error', agentError || 'Erro do agente');
            this.log(`Erro: ${agentError}\n`);
          }
          if (ev.item?.type === 'command_execution' && ev.item.command) this.activity.event('tool', ev.item.command);
          if (ev.item?.type === 'file_change') this.activity.event('tool', 'Alterando: ' + (ev.item.changes || []).map((c: any) => c.path).join(', '));
          if (ev.item?.type === 'mcp_tool_call') this.activity.event('tool', 'MCP: ' + (ev.item.tool || ev.item.name || 'ferramenta'));
          if (ev.type === 'item.completed' && ev.item?.type === 'agent_message') {
            summary = ev.item.text;
            this.activity.event('message', extractPullRequestDrafts(ev.item.text).summary || 'Textos de PR preparados');
          }
          this.log((ev.item?.text || ev.item?.command || ev.item?.aggregated_output || ev.message || ev.type) + '\n');
          return;
        }
        if (ev.type === 'system' && ev.subtype === 'init' && ev.model) {
          this.log(`[agent-tasks] Modelo: ${ev.model}\n`);
        }
        if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
          for (const c of ev.message.content) {
            if (c.type === 'text' && c.text?.trim()) {
              this.activity.event('message', extractPullRequestDrafts(c.text).summary || 'Textos de PR preparados');
              this.log(`\n${c.text.trim()}\n`);
            } else if (c.type === 'tool_use') {
              this.activity.event('tool', `${c.name}${describeToolInput(c.input)}`);
              this.log(`  → ${c.name}${describeToolInput(c.input)}\n`);
              // Modo plano no -p: o Claude grava o plano em ~/.claude/plans/*.md (ou entrega via ExitPlanMode).
              if (call.mode === 'plan') {
                if (c.name === 'ExitPlanMode' && typeof c.input?.plan === 'string') {
                  planFile = c.input.plan;
                } else if (
                  (c.name === 'Write' || c.name === 'Edit') &&
                  typeof c.input?.file_path === 'string' &&
                  /[\\/]\.claude[\\/]plans[\\/]/.test(c.input.file_path) &&
                  typeof c.input?.content === 'string'
                ) {
                  planFile = c.input.content;
                }
              }
            }
          }
        } else if (ev.type === 'result') {
          summary = typeof ev.result === 'string' ? ev.result : undefined;
          resultIsError = !!ev.is_error;
          if (resultIsError) agentError = summary || ev.errors?.join('\n');
          const cost = typeof ev.total_cost_usd === 'number' ? ` · US$ ${ev.total_cost_usd.toFixed(2)}` : '';
          const dur = typeof ev.duration_ms === 'number' ? ` · ${Math.round(ev.duration_ms / 1000)}s` : '';
          this.log(`\n[agent-tasks] Resultado: ${ev.subtype ?? ''}${dur}${cost}\n`);
        }
      };

      child.stdout?.on('data', (d: Buffer) => {
        buffer += d.toString();
        const parts = buffer.split('\n');
        buffer = parts.pop() ?? '';
        parts.forEach(handleClaudeLine);
      });
      child.stderr?.on('data', (d: Buffer) => {
        const text = d.toString();
        // Codex imprime o cabeçalho (com o id da sessão) no stderr.
        stderrTail = (stderrTail + text).slice(-8000);
        const id = stderrTail.match(/session id:\s*([0-9a-f-]{36})(?=\s|$)/i)?.[1];
        if (id) {
          const changed = sessionId !== id;
          sessionId = id;
          if (changed && call.mode === 'exec') this.patch({ sessionId });
        }
        this.log(text);
      });

      child.on('error', (err) => {
        resolve({
          ok: false,
          error: `Não foi possível iniciar "${cmd}": ${err.message}. Confira a configuração agentTasks.${t.agent}.command.`,
        });
      });

      child.on('close', (code) => {
        if (buffer) {
          handleClaudeLine(buffer);
        }
        if (lastMessageFile) {
          try {
            summary = fs.readFileSync(lastMessageFile, 'utf8').trim() || summary;
          } catch {
            // codex não gravou mensagem final
          }
        }
        const ok = code === 0 && !resultIsError && !this.cancelled;
        this.child = undefined;
        this.log(`\n[agent-tasks] Processo terminou com código ${code}\n`);
        resolve({
          ok,
          exitCode: code,
          summary,
          sessionId,
          planFile,
          error: ok ? undefined : this.cancelled ? 'Cancelada' : formatAgentError(t.agent, code, child.signalCode, agentError || stderrTail || stdoutTail || summary),
        });
      });

      child.stdin?.on('error', () => {
        // processo saiu antes de ler o prompt; o erro aparece no close
      });
      child.stdin?.end(prompt);
    });
  }
}

function describeToolInput(input: any): string {
  if (!input || typeof input !== 'object') {
    return '';
  }
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.description;
  if (typeof v === 'string') {
    const one = v.replace(/\s+/g, ' ').trim();
    return ` ${one.length > 160 ? one.slice(0, 157) + '...' : one}`;
  }
  return '';
}
