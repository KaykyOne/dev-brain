import { execFile } from 'child_process';

export function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`git ${args.join(' ')}: ${(stderr || err.message).trim()}`));
      } else {
        resolve(stdout);
      }
    });
  });
}

export async function tryGit(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    return await git(cwd, args);
  } catch {
    return undefined;
  }
}

export async function repoRoot(dir: string): Promise<string | undefined> {
  return (await tryGit(dir, ['rev-parse', '--show-toplevel']))?.trim() || undefined;
}

export async function currentBranch(cwd: string): Promise<string | undefined> {
  return (await tryGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']))?.trim() || undefined;
}

export async function headCommit(cwd: string): Promise<string | undefined> {
  return (await tryGit(cwd, ['rev-parse', 'HEAD']))?.trim() || undefined;
}

export async function listBranches(cwd: string): Promise<{ local: string[]; remote: string[] }> {
  const out = await git(cwd, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)',
    'refs/heads',
    'refs/remotes',
  ]);
  const local: string[] = [];
  const remote: string[] = [];
  for (const ref of out.split('\n').map((l) => l.trim()).filter(Boolean)) {
    if (ref.startsWith('refs/heads/')) {
      local.push(ref.slice('refs/heads/'.length));
    } else if (ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD')) {
      remote.push(ref.slice('refs/remotes/'.length));
    }
  }
  return { local, remote };
}

export async function branchExists(cwd: string, name: string): Promise<boolean> {
  return (await tryGit(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`])) !== undefined;
}

export async function isValidBranchName(cwd: string, name: string): Promise<boolean> {
  return (await tryGit(cwd, ['check-ref-format', '--branch', name])) !== undefined;
}

export async function worktrees(cwd: string): Promise<{ path: string; branch?: string }[]> {
  const out = await git(cwd, ['worktree', 'list', '--porcelain']);
  const list: { path: string; branch?: string }[] = [];
  let cur: { path: string; branch?: string } | undefined;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice('worktree '.length) };
      list.push(cur);
    } else if (line.startsWith('branch ') && cur) {
      cur.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    }
  }
  return list;
}

export async function isClean(cwd: string): Promise<boolean> {
  return (await git(cwd, ['status', '--porcelain'])).trim() === '';
}

export async function gitCommonDir(cwd: string): Promise<string | undefined> {
  return (
    (await tryGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']))?.trim() ||
    undefined
  );
}
