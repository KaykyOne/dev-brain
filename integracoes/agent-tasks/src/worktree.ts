import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { branchExists, currentBranch, git, isClean, tryGit, worktrees } from './git';
import { RepoState, Task } from './types';
import { repoLabel } from './workspace';
import { acquireRepoLease } from './repoLease';

/** Há alterações não commitadas em cópias da tarefa: só segue com `force` (descarta as alterações). */
export class DirtyCopyError extends Error {
  constructor(readonly labels: string[]) {
    super(`Alterações não commitadas em: ${labels.join(', ')}`);
  }
}

export const isInside = (dir: string, parent: string): boolean => {
  const rel = path.relative(path.resolve(parent), path.resolve(dir));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/** Repositórios da tarefa. Tarefas antigas, sem estado por repositório, têm um só. */
export function taskRepos(task: Task): RepoState[] {
  if (task.repoStates?.length) {
    return task.repoStates.filter((s) => !s.dropped);
  }
  if (!task.branch || !task.repoRoot) {
    return [];
  }
  return [
    {
      rel: '.',
      root: task.repoRoot,
      dir: task.cwd ?? task.repoRoot,
      worktree: !!task.worktreePath,
      created: !!task.createBranch,
      startCommit: task.startCommit,
    },
  ];
}

const isMulti = (repos: RepoState[]) => repos.length > 1 || (repos[0] !== undefined && repos[0].rel !== '.');

export interface Copy {
  label: string;
  root: string;
  dir: string;
}

/**
 * Cópias (worktrees) da tarefa que existem no disco e foram criadas pela extensão.
 * Worktrees fora da pasta da extensão são do usuário: nunca são tocados.
 */
export function ownedCopies(task: Task, worktreeRoot: string): Copy[] {
  const repos = taskRepos(task);
  return repos
    .filter((r) => r.worktree && fs.existsSync(r.dir) && isInside(r.dir, worktreeRoot))
    .map((r) => ({ label: repoLabel(r.rel, task.repoRoot), root: r.root, dir: r.dir }));
}

/** Pasta da tarefa: contém as cópias de todos os repositórios (pasta pai) ou é a própria cópia (repositório único). */
function taskDirOf(task: Task, copies: Copy[], worktreeRoot: string): string | undefined {
  const repos = taskRepos(task);
  if (isMulti(repos)) {
    return task.cwd && isInside(task.cwd, worktreeRoot) && fs.existsSync(task.cwd) ? task.cwd : undefined;
  }
  return copies[0]?.dir;
}

/** Tamanho aproximado de uma pasta em bytes (du). Indefinido onde não houver `du` ou se demorar demais. */
export function dirSize(dir: string): Promise<number | undefined> {
  if (process.platform === 'win32' || !fs.existsSync(dir)) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    execFile('du', ['-sk', dir], { timeout: 15_000 }, (err, stdout) => {
      const kb = Number.parseInt(String(stdout).trim().split(/\s+/)[0], 10);
      resolve(err || Number.isNaN(kb) ? undefined : kb * 1024);
    });
  });
}

export async function copiesSize(copies: Copy[]): Promise<number | undefined> {
  const sizes = await Promise.all(copies.map((c) => dirSize(c.dir)));
  return sizes.every((s) => s === undefined) ? undefined : sizes.reduce<number>((sum, s) => sum + (s ?? 0), 0);
}

export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return bytes < 1024 ** 3 ? `${Math.round(bytes / 1024 / 1024)} MB` : `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

async function assertNoDirty(copies: Copy[]): Promise<void> {
  const dirty: string[] = [];
  for (const c of copies) {
    if (!(await isClean(c.dir))) {
      dirty.push(c.label);
    }
  }
  if (dirty.length) {
    throw new DirtyCopyError(dirty);
  }
}

export interface RemoveResult {
  removed: string[];
  freedBytes?: number;
}

/**
 * Apaga a cópia da tarefa (as pastas de trabalho) e mantém a branch (e os commits) no repositório.
 * Não mexe em tarefa em execução. Com alterações não commitadas, falha com DirtyCopyError, a menos que `force`.
 */
async function removeCopiesUnlocked(
  task: Task,
  worktreeRoot: string,
  opts: { force?: boolean; assumeFinished?: boolean } = {},
): Promise<RemoveResult> {
  if (!opts.assumeFinished && (task.status === 'running' || task.status === 'queued')) {
    throw new Error('A tarefa está na fila ou em execução. Espere terminar.');
  }
  const copies = ownedCopies(task, worktreeRoot);
  const taskDir = taskDirOf(task, copies, worktreeRoot);
  if (!copies.length && !(taskDir && fs.existsSync(taskDir))) {
    return { removed: [] };
  }
  if (!opts.force) {
    await assertNoDirty(copies);
  }
  const freedBytes = await copiesSize(copies);
  for (const c of copies) {
    await git(c.root, ['worktree', 'remove', ...(opts.force ? ['--force'] : []), c.dir]);
  }
  // Sobras da pasta da tarefa (ex.: arquivos soltos copiados da pasta pai). Só dentro da pasta da extensão.
  if (taskDir && isInside(taskDir, worktreeRoot) && fs.existsSync(taskDir)) {
    fs.rmSync(taskDir, { recursive: true, force: true });
  }
  for (const root of new Set(copies.map((c) => c.root))) {
    await tryGit(root, ['worktree', 'prune']);
  }
  return { removed: copies.map((c) => c.label), freedBytes };
}

export interface BringResult extends RemoveResult {
  /** Repositórios em que a branch foi aberta agora. */
  checkedOut: string[];
  /** Repositórios em que a branch já era a atual. */
  alreadyThere: string[];
  /** Alterações no estado da tarefa para o chamador gravar. */
  patch: Pick<Task, 'cwd' | 'worktreePath' | 'repoStates'>;
}

/**
 * Traz a branch da tarefa para o checkout original de cada repositório, para testar localmente.
 * Como uma branch não pode estar aberta em dois lugares, a cópia da tarefa é apagada antes
 * (a branch e os commits ficam). Se o checkout tiver alterações não commitadas, não faz nada.
 */
async function bringLocalUnlocked(
  task: Task,
  worktreeRoot: string,
  /** `assumeFinished`: usado pelo próprio runner no fim da rodada, quando a tarefa ainda consta como em execução. */
  opts: { force?: boolean; assumeFinished?: boolean } = {},
): Promise<BringResult> {
  if (!opts.assumeFinished && (task.status === 'running' || task.status === 'queued')) {
    throw new Error('A tarefa está na fila ou em execução. Espere terminar.');
  }
  // Cada repositório tem a sua branch (a IA pode nomeá-las diferente); sem branch, não há o que trazer.
  const repos = taskRepos(task).filter((r) => r.branch ?? task.branch);
  if (!repos.length) {
    throw new Error('A tarefa ainda não tem branch nesta máquina.');
  }
  const branchOf = (r: RepoState) => (r.branch ?? task.branch)!;
  const multi = isMulti(repos);
  const label = (r: RepoState) => repoLabel(r.rel, task.repoRoot);

  // Registros de worktree cuja pasta sumiu do disco impediriam abrir a branch ("já está aberta em ...").
  for (const r of repos) {
    await tryGit(r.root, ['worktree', 'prune']);
  }

  // Confere tudo antes de mexer em qualquer coisa.
  const problems: string[] = [];
  const toCheckout: RepoState[] = [];
  const alreadyThere: string[] = [];
  for (const r of repos) {
    const branch = branchOf(r);
    if (!(await branchExists(r.root, branch))) {
      problems.push(`${label(r)}: a branch ${branch} não existe mais.`);
      continue;
    }
    if ((await currentBranch(r.root)) === branch) {
      alreadyThere.push(label(r));
      continue;
    }
    const open = (await worktrees(r.root)).find((w) => w.branch === branch);
    const ours = open && isInside(open.path, worktreeRoot);
    if (open && !ours && path.resolve(open.path) !== path.resolve(r.root)) {
      problems.push(`${label(r)}: a branch ${branch} está aberta em ${open.path}. Feche ou remova esse worktree antes.`);
      continue;
    }
    if (!(await isClean(r.root))) {
      problems.push(`${label(r)}: o seu checkout tem alterações não commitadas. Faça commit ou stash e tente de novo.`);
      continue;
    }
    toCheckout.push(r);
  }
  if (problems.length) {
    throw new Error(problems.join('\n'));
  }

  const removed = await removeCopiesUnlocked(task, worktreeRoot, opts);
  const checkedOut: string[] = [];
  for (const r of toCheckout) {
    const branch = branchOf(r);
    try {
      await git(r.root, ['checkout', branch]);
      checkedOut.push(label(r));
    } catch (e) {
      throw new Error(
        `${label(r)}: não foi possível abrir ${branch}: ${(e as Error).message}` +
          (checkedOut.length ? ` (já abertos: ${checkedOut.join(', ')})` : ''),
      );
    }
  }

  // Inclusive os repositórios descartados passam a apontar para o local na próxima continuação.
  const moved = (r: RepoState): RepoState => ({ ...r, worktree: false, dir: r.root });
  const states: RepoState[] = task.repoStates?.length ? task.repoStates.map(moved) : repos.map(moved);
  return {
    ...removed,
    checkedOut,
    alreadyThere,
    patch: { cwd: multi ? task.repoRoot : repos[0].root, worktreePath: undefined, repoStates: states },
  };
}

/** Ações manuais também respeitam a execução que possa ter reaproveitado cópias de uma tarefa antiga. */
async function withIdleRepos<T>(task: Task, storage: string, assumeFinished: boolean | undefined, action: () => Promise<T>): Promise<T> {
  if (assumeFinished) return action(); // O runner já detém o lease durante a sincronização.
  if (task.status === 'running' || task.status === 'queued') throw new Error('A tarefa está na fila ou em execução. Espere terminar.');
  const roots = [...new Set(taskRepos(task).map(r => r.root))];
  if (!roots.length) return action();
  const release = await acquireRepoLease(roots, storage, task.id, () => false, () => {
    throw new Error('Há outra tarefa usando estes repositórios. Aguarde ela terminar antes de mover ou apagar cópias.');
  });
  try { return await action(); } finally { release?.(); }
}

export function removeCopies(task: Task, root: string, opts: { force?: boolean; assumeFinished?: boolean } = {}): Promise<RemoveResult> {
  return withIdleRepos(task, root, opts.assumeFinished, () => removeCopiesUnlocked(task, root, opts));
}

export function bringLocal(task: Task, root: string, opts: { force?: boolean; assumeFinished?: boolean } = {}): Promise<BringResult> {
  return withIdleRepos(task, root, opts.assumeFinished, () => bringLocalUnlocked(task, root, opts));
}
