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
import { AGENT_LABEL, RunnerSettings, Task } from './types';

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
  Pick<Task, 'branch' | 'createBranch' | 'baseRef' | 'autoNamedBranch' | 'cwd' | 'worktreePath' | 'startCommit'>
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

export class TaskRun {
  private child?: ChildProcess;
  private cancelled = false;
  private killTimer?: NodeJS.Timeout;

  constructor(
    private readonly task: Task,
    private readonly settings: RunnerSettings,
    private readonly log: (text: string) => void,
    private readonly patch: (p: TaskPatch) => void,
    /** Branches já usadas por outras tarefas ativas do mesmo repositório (para nomes automáticos únicos). */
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

  async run(): Promise<RunResult> {
    const t = this.task;
    try {
      this.log(
        `[agent-tasks] ${new Date().toLocaleString()} — ${AGENT_LABEL[t.agent]}\n` +
          `[agent-tasks] Tarefa: ${t.title}\n`,
      );
      await this.resolveBranch();
      const { cwd, worktreePath, fresh } = await this.prepareWorkspace();
      const startCommit = (await headCommit(cwd)) ?? t.startCommit;
      this.patch({ cwd, worktreePath, startCommit });
      this.log(`[agent-tasks] Diretório: ${cwd}\n[agent-tasks] Branch: ${t.branch}\n`);

      if (fresh && this.settings.setupCommand.trim()) {
        await this.runSetup(cwd);
      }
      if (this.cancelled) {
        return { ok: false, cancelled: true, committed: false };
      }

      const wasClean = await isClean(cwd);
      const prompt = this.buildPrompt(cwd);
      const agentResult = await this.runAgent(cwd, prompt);

      // Nome de branch sugerido pela IA (linha "BRANCH: ...").
      const suggestion = extractBranchSuggestion(agentResult.summary);
      if (suggestion) {
        agentResult.summary = suggestion.rest;
        if (t.autoNamedBranch && this.settings.letAgentRenameBranch && !this.cancelled) {
          await this.renameBranch(cwd, suggestion.name);
        }
      }
      // A IA também pode ter renomeado por conta própria.
      const branchNow = await currentBranch(cwd);
      if (branchNow && branchNow !== t.branch) {
        this.log(`[agent-tasks] Branch renomeada: ${t.branch} → ${branchNow}\n`);
        this.patch({ branch: branchNow });
      }

      let committed = false;
      if (!this.cancelled && this.settings.autoCommit && wasClean && !(await isClean(cwd))) {
        try {
          await git(cwd, ['add', '-A']);
          await git(cwd, [
            'commit',
            '-m',
            t.title,
            '-m',
            `Tarefa executada por ${AGENT_LABEL[t.agent]} via Agent Tasks.`,
          ]);
          committed = true;
          this.log('[agent-tasks] Alterações commitadas automaticamente.\n');
        } catch (e) {
          this.log(`[agent-tasks] Não foi possível commitar: ${(e as Error).message}\n`);
        }
      } else if (!wasClean && this.settings.autoCommit) {
        this.log('[agent-tasks] O diretório já tinha alterações antes da tarefa; commit automático ignorado.\n');
      }
      const startHead = startCommit;
      const endHead = await headCommit(cwd);
      committed = committed || (!!startHead && !!endHead && startHead !== endHead);

      return { ...agentResult, cancelled: this.cancelled, committed };
    } catch (e) {
      const msg = (e as Error).message;
      this.log(`\n[agent-tasks] ERRO: ${msg}\n`);
      return { ok: false, cancelled: this.cancelled, error: msg, committed: false };
    } finally {
      if (this.killTimer) {
        clearTimeout(this.killTimer);
      }
    }
  }

  private async refExists(ref: string): Promise<boolean> {
    return (await tryGit(this.task.repoRoot, ['show-ref', '--verify', '--quiet', ref])) !== undefined;
  }

  /**
   * Converte o pedido (branch nova/existente, nome opcional, base) na branch efetiva neste repositório.
   * Tarefas cadastradas no DevBrain não conhecem as branches locais, então isso acontece só na hora de executar.
   */
  private async resolveBranch(): Promise<void> {
    const t = this.task;
    const root = t.repoRoot;
    const requested = (t.requestedBranch ?? '').trim();

    if (t.branchMode === 'existing') {
      if (!requested) {
        throw new Error('Nenhuma branch informada.');
      }
      if (await branchExists(root, requested)) {
        this.patch({ branch: requested, createBranch: false, baseRef: undefined, autoNamedBranch: false });
        return;
      }
      // Só no remoto: cria a local rastreando a remota ("origin/x" ou "x" com origin/x).
      const remoteRef = (await this.refExists(`refs/remotes/${requested}`))
        ? requested
        : (await this.refExists(`refs/remotes/origin/${requested}`))
          ? `origin/${requested}`
          : undefined;
      if (!remoteRef) {
        throw new Error(`A branch "${requested}" não existe neste repositório nem no remoto (tente git fetch).`);
      }
      const local = remoteRef === requested ? requested.replace(/^[^/]+\//, '') : requested;
      const exists = await branchExists(root, local);
      this.patch({ branch: local, createBranch: !exists, baseRef: exists ? undefined : remoteRef, autoNamedBranch: false });
      return;
    }

    // Branch nova: resolve a base.
    let base = (t.baseBranch ?? '').trim();
    if (base) {
      if (!(await branchExists(root, base))) {
        if (await this.refExists(`refs/remotes/origin/${base}`)) {
          base = `origin/${base}`;
        } else if ((await tryGit(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`])) === undefined) {
          throw new Error(`A branch base "${base}" não existe neste repositório.`);
        }
      }
    } else {
      base = (await currentBranch(root)) || 'HEAD';
    }

    if (requested) {
      if (await branchExists(root, requested)) {
        this.log(`[agent-tasks] A branch ${requested} já existe: a tarefa continua nela.\n`);
        this.patch({ branch: requested, createBranch: false, baseRef: undefined, autoNamedBranch: false });
      } else {
        this.patch({ branch: requested, createBranch: true, baseRef: base, autoNamedBranch: false });
      }
      return;
    }

    const reserved = this.reserved();
    const stem = `${this.settings.branchPrefix}${slugify(t.title)}`;
    let name = stem;
    for (let n = 2; (await branchExists(root, name)) || reserved.has(name); n++) {
      name = `${stem}-${n}`;
    }
    this.patch({ branch: name, createBranch: true, baseRef: base, autoNamedBranch: true });
  }

  private async renameBranch(cwd: string, wanted: string): Promise<void> {
    const from = (await currentBranch(cwd)) ?? this.task.branch!;
    if (wanted === from) {
      return;
    }
    if (!(await isValidBranchName(cwd, wanted))) {
      this.log(`[agent-tasks] Nome sugerido inválido, mantendo ${from}: ${wanted}\n`);
      return;
    }
    let name = wanted;
    for (let n = 2; await branchExists(this.task.repoRoot, name); n++) {
      name = `${wanted}-${n}`;
    }
    try {
      await git(this.task.repoRoot, ['branch', '-m', from, name]);
    } catch (e) {
      this.log(`[agent-tasks] Não foi possível renomear a branch: ${(e as Error).message}\n`);
    }
  }

  private worktreePathFor(branch: string): string {
    const root = this.task.repoRoot;
    return path.join(
      this.settings.worktreeRoot,
      `${path.basename(root)}-${shortHash(root)}`,
      `${slugify(branch, 50)}-${this.task.id.slice(-4)}`,
    );
  }

  private async prepareWorkspace(): Promise<{ cwd: string; worktreePath?: string; fresh: boolean }> {
    const t = this.task;
    const root = t.repoRoot;
    const branch = t.branch!;

    // Re-execução: reaproveita o worktree se ainda estiver na branch.
    if (t.cwd && fs.existsSync(t.cwd) && (await currentBranch(t.cwd)) === branch) {
      return { cwd: t.cwd, worktreePath: t.worktreePath, fresh: false };
    }

    const exists = await branchExists(root, branch);
    if (!exists && !t.createBranch) {
      throw new Error(`A branch "${branch}" não existe mais.`);
    }

    if (!exists) {
      const base = t.baseRef || (await currentBranch(root)) || 'HEAD';
      this.log(`[agent-tasks] Criando branch ${branch} a partir de ${base}\n`);
      if (t.useWorktree) {
        const p = this.worktreePathFor(branch);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        await git(root, ['worktree', 'add', '-b', branch, p, base]);
        return { cwd: p, worktreePath: p, fresh: true };
      }
      await this.ensureCleanForCheckout(root);
      await git(root, ['checkout', '-b', branch, base]);
      return { cwd: root, fresh: false };
    }

    // Branch existente: se já está aberta em algum worktree (ou no checkout principal), usa lá.
    const found = (await worktrees(root)).find((w) => w.branch === branch);
    if (found) {
      const samePath = path.resolve(found.path) === path.resolve(root);
      return { cwd: found.path, worktreePath: samePath ? undefined : found.path, fresh: false };
    }
    if (t.useWorktree) {
      const p = this.worktreePathFor(branch);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      await git(root, ['worktree', 'add', p, branch]);
      return { cwd: p, worktreePath: p, fresh: true };
    }
    await this.ensureCleanForCheckout(root);
    await git(root, ['checkout', branch]);
    return { cwd: root, fresh: false };
  }

  private async ensureCleanForCheckout(root: string): Promise<void> {
    if (!(await isClean(root))) {
      throw new Error(
        'O checkout principal tem alterações não commitadas. Faça commit/stash ou ative "agentTasks.useWorktree".',
      );
    }
  }

  private runSetup(cwd: string): Promise<void> {
    const cmd = this.settings.setupCommand;
    this.log(`[agent-tasks] Setup: ${cmd}\n`);
    return new Promise((resolve, reject) => {
      const sh = process.platform === 'win32' ? undefined : process.env.SHELL || '/bin/bash';
      const child = sh
        ? spawn(sh, ['-ilc', cmd], { cwd, detached: true })
        : spawn(cmd, { cwd, shell: true });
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
    const lines = [
      `- Repositório: ${t.repoRoot}`,
      `- Diretório de trabalho: ${cwd}`,
      `- Branch: ${t.branch} — trabalhe somente nela, não troque de branch.`,
      s.autoCommit
        ? '- Você pode fazer commits. O que ficar sem commit ao final será commitado automaticamente.'
        : '- Não faça commit: deixe as alterações no working tree para revisão.',
      '- Não faça push nem abra PR.',
      '- Você roda sem nenhum humano acompanhando: não faça perguntas, tome decisões razoáveis e registre-as no resumo.',
      '- Termine com um resumo curto, em português, do que foi feito e do que ficou pendente.',
    ];
    if (t.autoNamedBranch && s.letAgentRenameBranch) {
      lines.splice(
        3,
        0,
        `- O nome "${t.branch}" é provisório. Não renomeie a branch você mesmo: na ÚLTIMA linha da sua resposta escreva \`BRANCH: <nome>\` com um nome curto e descritivo seguindo as convenções do repositório (ex.: feat/..., fix/...). A extensão faz o rename.`,
      );
    }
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

  private async runAgent(cwd: string, prompt: string): Promise<Omit<RunResult, 'cancelled' | 'committed'>> {
    const t = this.task;
    const s = this.settings;
    const commonDir = await gitCommonDir(cwd);
    let cmd: string;
    let args: string[];
    let lastMessageFile: string | undefined;

    if (t.agent === 'claude') {
      cmd = s.claude.command;
      args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', s.claude.permissionMode];
      if (commonDir && !commonDir.startsWith(cwd)) {
        args.push('--add-dir', commonDir);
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
        if (s.codex.sandbox === 'workspace-write' && commonDir && !commonDir.startsWith(cwd)) {
          args.push('--add-dir', commonDir);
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
