import * as fs from 'fs';
import * as path from 'path';
import { repoRoot } from './git';

const SKIP_DIRS = new Set(['node_modules', 'vendor', 'dist', 'build', 'out', 'target', '.venv', 'venv']);
const MAX_DEPTH = 2;

const isRepoDir = (dir: string) => fs.existsSync(path.join(dir, '.git'));

/**
 * Repositórios git de um workspace, como caminhos relativos à raiz.
 * - A raiz é um repositório: ['.'].
 * - A raiz é uma pasta pai (ex.: front/ e back/): os repositórios encontrados até 2 níveis abaixo.
 */
export async function findRepos(root: string): Promise<string[]> {
  const top = await repoRoot(root);
  if (top && path.resolve(top) === path.resolve(root)) {
    return ['.'];
  }
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (isRepoDir(full)) {
        found.push(path.relative(root, full));
      } else if (depth < MAX_DEPTH) {
        walk(full, depth + 1);
      }
    }
  };
  walk(root, 1);
  return found.sort();
}

/**
 * Raiz de workspace para uma pasta aberta no VS Code: o repositório que a contém,
 * ou a própria pasta quando ela é pai de repositórios.
 */
export async function workspaceRootFor(folder: string): Promise<string | undefined> {
  const top = await repoRoot(folder);
  if (top) {
    return top;
  }
  return (await findRepos(folder)).length ? folder : undefined;
}

export const repoLabel = (rel: string, root: string) => (rel === '.' ? path.basename(root) : rel);
