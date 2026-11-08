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
  tryGit,
  worktrees,
} from './git';
import { AGENT_LABEL, RepoState, RunnerSettings, Task } from './types';
import { findRepos, repoLabel } from './workspace';

export interface RunResult {
  ok: boolean;
  cancelled: boolean;
  summary?: string;
  error?: string;
  exitCode?: number | null;
  committed: boolean;
}

/** Campos da tarefa que o runner atualiza durante a execução. */
export type TaskPatch = Partial<
  Pick<Task, 'branch' | 'createBranch' | 'baseRef' | 'autoNamedBranch' | 'cwd' | 'worktreePath' | 'startCommit' | 'repoStates'>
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
function resolveSpawn(command: string, args: string[]): { file: string; args: string[]; shell: boolean } {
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

export class TaskRun {
  private child?: ChildProcess;
  private cancelled = false;
  private killTimer?: NodeJS.Timeout;
  private units: Unit[] = [];

  constructor(
    private readonly task: Task,
    private readonly settings: RunnerSettings,
    private readonly log: (text: string) => void,
    private readonly patch: (p: TaskPatch) => void,
    /** Branches já usadas por outras tarefas ativas do mesmo workspace (para nomes automáticos únicos). */
    private readonly reserved: () => Set<string> = () => new Set(),
  ) {}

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

  async run(): Promise<RunResult> {
    const t = this.task;
    try {
      this.log(
        `[agent-tasks] ${new Date().toLocaleString()} — ${AGENT_LABEL[t.agent]}\n` +
          `[agent-tasks] Tarefa: ${t.title}\n`,
      );
      const rels = await findRepos(t.repoRoot);
      if (!rels.length) {
        throw new Error(`Nenhum repositório git encontrado em ${t.repoRoot}.`);
      }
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
      const { cwd, worktreePath } = await this.prepareWorkspace();
      for (const u of this.units) {
        u.startCommit = (await headCommit(u.dir)) ?? u.startCommit;
        u.wasClean = await isClean(u.dir);
      }
      const single = !this.multi ? this.units[0] : undefined;
      this.publishUnits({ cwd, worktreePath, startCommit: single?.startCommit });
      this.log(`[agent-tasks] Diretório: ${cwd}\n[agent-tasks] Branch: ${t.branch}\n`);

      if (this.settings.setupCommand.trim()) {
        for (const u of this.units.filter((u) => u.fresh)) {
          await this.runSetup(u.dir);
        }
      }
      if (this.cancelled) {
        return { ok: false, cancelled: true, committed: false };
      }

      const prompt = this.buildPrompt(cwd);
      const agentResult = await this.runAgent(cwd, prompt);

      // Nome de branch sugerido pela IA (linha "BRANCH: ...").
      const suggestion = extractBranchSuggestion(agentResult.summary);
      if (suggestion) {
        agentResult.summary = suggestion.rest;
        if (t.autoNamedBranch && this.settings.letAgentRenameBranch && !this.cancelled) {
          await this.renameBranch(suggestion.name);
        }
      }
      // A IA também pode ter renomeado por conta própria (em todos os repositórios).
      const now = new Set((await Promise.all(this.units.map((u) => currentBranch(u.dir)))).filter(Boolean));
      if (now.size === 1 && !now.has(t.branch!)) {
        const renamed = [...now][0]!;
        this.log(`[agent-tasks] Branch renomeada: ${t.branch} → ${renamed}\n`);
        this.patch({ branch: renamed });
      }

      let committed = false;
      for (const u of this.units) {
        if (!this.cancelled && this.settings.autoCommit && u.wasClean && !(await isClean(u.dir))) {
          try {
            await git(u.dir, ['add', '-A']);
            await git(u.dir, ['commit', '-m', t.title, '-m', `Tarefa executada por ${AGENT_LABEL[t.agent]} via Agent Tasks.`]);
            this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': a' : 'A'}lterações commitadas automaticamente.\n`);
          } catch (e) {
            this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': n' : 'N'}ão foi possível commitar: ${(e as Error).message}\n`);
          }
        } else if (!u.wasClean && this.settings.autoCommit) {
          this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': o' : 'O'} diretório já tinha alterações antes da tarefa; commit automático ignorado.\n`);
        }
        const end = await headCommit(u.dir);
        u.touched = (!!u.startCommit && !!end && end !== u.startCommit) || !(await isClean(u.dir));
        committed = committed || (!!u.startCommit && !!end && end !== u.startCommit);
      }

      if (this.multi) {
        await this.dropEmptyBranches();
        const touched = this.units.filter((u) => u.touched).map((u) => this.label(u));
        this.log(`[agent-tasks] Repositórios alterados: ${touched.length ? touched.join(', ') : 'nenhum'}\n`);
      }
      this.publishUnits();

      return { ...agentResult, cancelled: this.cancelled, committed };
    } catch (e) {
      const msg = (e as Error).message;
      this.log(`\n[agent-tasks] ERRO: ${msg}\n`);
      if (this.units.length) {
        this.publishUnits();
      }
      return { ok: false, cancelled: this.cancelled, error: msg, committed: false };
    } finally {
      if (this.killTimer) {
        clearTimeout(this.killTimer);
      }
    }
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
      this.patch({ branch: name, createBranch: this.units.some((u) => u.created), baseRef: this.units[0].baseRef, autoNamedBranch: false });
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

    let name = requested;
    let autoNamed = false;
    if (!name) {
      autoNamed = true;
      const reserved = this.reserved();
      const stem = `${this.settings.branchPrefix}${slugify(t.title)}`;
      name = stem;
      for (let n = 2; (await this.anyHasBranch(name)) || reserved.has(name); n++) {
        name = `${stem}-${n}`;
      }
    }
    for (const u of this.units) {
      u.hasBranch = await branchExists(u.root, name);
      u.created = !u.hasBranch;
      if (u.hasBranch) {
        this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': a' : 'A'} branch ${name} já existe: a tarefa continua nela.\n`);
      }
    }
    this.patch({ branch: name, createBranch: this.units.some((u) => u.created), baseRef: this.units[0].baseRef, autoNamedBranch: autoNamed });
  }

  /** Renomeia a branch (em todos os repositórios) para o nome sugerido pela IA. */
  private async renameBranch(wanted: string): Promise<void> {
    const from = this.task.branch!;
    if (wanted === from) {
      return;
    }
    if (!(await isValidBranchName(this.units[0].root, wanted))) {
      this.log(`[agent-tasks] Nome sugerido inválido, mantendo ${from}: ${wanted}\n`);
      return;
    }
    let name = wanted;
    for (let n = 2; await this.anyHasBranch(name); n++) {
      name = `${wanted}-${n}`;
    }
    let renamed = false;
    for (const u of this.units) {
      if (!(await branchExists(u.root, from))) {
        continue;
      }
      try {
        await git(u.root, ['branch', '-m', from, name]);
        renamed = true;
      } catch (e) {
        this.log(`[agent-tasks] ${this.label(u)}: não foi possível renomear a branch: ${(e as Error).message}\n`);
      }
    }
    if (renamed) {
      this.log(`[agent-tasks] Branch renomeada: ${from} → ${name}\n`);
      this.patch({ branch: name });
    }
  }

  /** Num workspace com vários repositórios, remove a branch criada em repositórios que o agente não alterou. */
  private async dropEmptyBranches(): Promise<void> {
    const branch = this.task.branch!;
    for (const u of this.units.filter((u) => u.created && !u.touched)) {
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
      const busy = this.units.filter((u) => openAt.has(u));
      if (busy.length) {
        throw new Error(
          `A branch ${branch} já está aberta em ${busy.map((u) => this.label(u)).join(', ')} ` +
            '(no seu checkout ou em outro worktree). Troque de branch nesses repositórios ou use outro nome.',
        );
      }
      const taskDir = this.taskDirFor(branch);
      fs.mkdirSync(taskDir, { recursive: true });
      for (const u of this.units) {
        await this.addWorktree(u, path.join(taskDir, u.rel), branch);
      }
      this.copyTopLevelFiles(t.repoRoot, taskDir);
      return { cwd: taskDir, worktreePath: taskDir };
    }
    for (const u of this.units) {
      await this.checkoutInPlace(u, branch);
    }
    return { cwd: t.repoRoot };
  }

  private async addWorktree(u: Unit, dir: string, branch: string): Promise<void> {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    if (u.created) {
      this.log(`[agent-tasks] ${this.multi ? this.label(u) + ': c' : 'C'}riando branch ${branch} a partir de ${u.baseRef}\n`);
      await git(u.root, ['worktree', 'add', '-b', branch, dir, u.baseRef || 'HEAD']);
    } else {
      await git(u.root, ['worktree', 'add', dir, branch]);
    }
    u.dir = dir;
    u.worktree = true;
    u.fresh = true;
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

  private buildPrompt(cwd: string): string {
    const t = this.task;
    const s = this.settings;
    const lines = this.multi
      ? [
          `- Workspace com ${this.units.length} repositórios git, cada um numa pasta: ${this.units.map((u) => `${u.rel}/`).join(', ')}`,
          `- Diretório de trabalho (pasta pai): ${cwd}`,
          `- Todos os repositórios estão na branch ${t.branch}. Trabalhe só nela e não troque de branch. Mexa apenas nos repositórios que a tarefa exigir.`,
        ]
      : [
          `- Repositório: ${t.repoRoot}`,
          `- Diretório de trabalho: ${cwd}`,
          `- Branch: ${t.branch} — trabalhe somente nela, não troque de branch.`,
        ];
    if (t.autoNamedBranch && s.letAgentRenameBranch) {
      lines.push(
        `- O nome "${t.branch}" é provisório. Não renomeie a branch você mesmo: na ÚLTIMA linha da sua resposta escreva \`BRANCH: <nome>\` com um nome curto e descritivo seguindo as convenções do repositório (ex.: feat/..., fix/...). A extensão faz o rename${this.multi ? ' em todos os repositórios' : ''}.`,
      );
    }
    lines.push(
      s.autoCommit
        ? `- Você pode fazer commits${this.multi ? ' (em cada repositório)' : ''}. O que ficar sem commit ao final será commitado automaticamente.`
        : '- Não faça commit: deixe as alterações no working tree para revisão.',
      '- Não faça push nem abra PR.',
      '- Você roda sem nenhum humano acompanhando: não faça perguntas, tome decisões razoáveis e registre-as no resumo.',
      `- Termine com um resumo curto, em português, do que foi feito${this.multi ? ' em cada repositório' : ''} e do que ficou pendente.`,
    );
    const files = t.attachments.filter((a) => a.path);
    const attachmentLines = files.length
      ? [
          '',
          '## Anexos',
          'O usuário anexou estes arquivos às instruções. Leia todos antes de começar (imagens: abra e analise):',
          ...files.map((a) => `- ${a.path} (${a.mimeType.startsWith('image/') ? 'imagem' : a.mimeType})`),
        ]
      : [];
    return [
      s.promptPreamble.trim(),
      `# Tarefa: ${t.title}`,
      '',
      t.prompt.trim(),
      ...attachmentLines,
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
      const common = await gitCommonDir(u.dir);
      if (common && !common.startsWith(cwd)) {
        dirs.add(common);
      }
    }
    return [...dirs];
  }

  private async runAgent(cwd: string, prompt: string): Promise<Omit<RunResult, 'cancelled' | 'committed'>> {
    const t = this.task;
    const s = this.settings;
    const gitDirs = await this.gitDirsOutside(cwd);
    let cmd: string;
    let args: string[];
    let lastMessageFile: string | undefined;

    if (t.agent === 'claude') {
      cmd = s.claude.command;
      args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', s.claude.permissionMode];
      for (const dir of gitDirs) {
        args.push('--add-dir', dir);
      }
      for (const dir of new Set(t.attachments.filter((a) => a.path).map((a) => path.dirname(a.path!)))) {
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
      args = ['exec', '--color', 'never', '-o', lastMessageFile];
      if (s.codex.sandbox === 'bypass') {
        args.push('--dangerously-bypass-approvals-and-sandbox');
      } else {
        args.push('--sandbox', s.codex.sandbox);
        // Worktrees guardam o .git fora do diretório: libera escrita para commits/rename de branch.
        if (s.codex.sandbox === 'workspace-write') {
          for (const dir of gitDirs) {
            args.push('--add-dir', dir);
          }
        }
      }
      args.push(...s.codex.extraArgs);
      // Sem prompt posicional o codex lê do stdin. As imagens vão por último: --image aceita vários valores.
      const images = t.attachments.filter((a) => a.path && /^image\/(png|jpeg|gif|webp)$/.test(a.mimeType));
      if (images.length) {
        args.push('--image', ...images.map((a) => a.path!));
      }
    }

    const spawnSpec = resolveSpawn(cmd, args);
    this.log(`[agent-tasks] $ ${cmd} ${args.join(' ')}\n\n`);

    return new Promise((resolve) => {
      let summary: string | undefined;
      let resultIsError = false;
      let buffer = '';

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
          this.log(line + '\n');
          return;
        }
        if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
          for (const c of ev.message.content) {
            if (c.type === 'text' && c.text?.trim()) {
              this.log(`\n${c.text.trim()}\n`);
            } else if (c.type === 'tool_use') {
              this.log(`  → ${c.name}${describeToolInput(c.input)}\n`);
            }
          }
        } else if (ev.type === 'result') {
          summary = typeof ev.result === 'string' ? ev.result : undefined;
          resultIsError = !!ev.is_error;
          const cost = typeof ev.total_cost_usd === 'number' ? ` · US$ ${ev.total_cost_usd.toFixed(2)}` : '';
          const dur = typeof ev.duration_ms === 'number' ? ` · ${Math.round(ev.duration_ms / 1000)}s` : '';
          this.log(`\n[agent-tasks] Resultado: ${ev.subtype ?? ''}${dur}${cost}\n`);
        }
      };

      child.stdout?.on('data', (d: Buffer) => {
        if (t.agent !== 'claude') {
          this.log(d.toString());
          return;
        }
        buffer += d.toString();
        const parts = buffer.split('\n');
        buffer = parts.pop() ?? '';
        parts.forEach(handleClaudeLine);
      });
      child.stderr?.on('data', (d: Buffer) => this.log(d.toString()));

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
        this.log(`\n[agent-tasks] Processo terminou com código ${code}\n`);
        resolve({
          ok,
          exitCode: code,
          summary,
          error: ok ? undefined : this.cancelled ? 'Cancelada' : resultIsError ? summary || 'Agente retornou erro' : `Saiu com código ${code}`,
        });
      });

      child.stdin?.on('error', () => {
        // processo saiu antes de ler o prompt; o erro aparece no close
      });
      child.stdin?.end(prompt);
    });
  }
}

function extractBranchSuggestion(summary: string | undefined): { name: string; rest: string } | undefined {
  if (!summary) {
    return undefined;
  }
  const re = /^[ \t>*_-]*BRANCH:\s*[`"']?([^\s`"']+)[`"']?[ \t*_]*$/gim;
  let match: RegExpExecArray | null;
  let last: RegExpExecArray | undefined;
  while ((match = re.exec(summary))) {
    last = match;
  }
  if (!last) {
    return undefined;
  }
  const rest = (summary.slice(0, last.index) + summary.slice(last.index + last[0].length)).trim();
  return { name: last[1], rest };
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
