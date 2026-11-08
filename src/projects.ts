import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { findRepos, workspaceRootFor } from './workspace';

const MAP_KEY = 'agentTasks.projectMap';

/** Arquivos onde o DevBrain manda colar as instruções com o slug do projeto. */
const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'AGENTS.override.md', '.claude/CLAUDE.md'];

/** Extrai o slug do bloco gerado pelo DevBrain ("Projeto no DevBrain: `slug`"). */
export function slugFromInstructions(text: string): string | undefined {
  return (
    text.match(/Projeto no DevBrain:\s*\**\s*`([a-z0-9][a-z0-9-]*)`/i)?.[1] ??
    text.match(/project:\s*"([a-z0-9][a-z0-9-]*)"/)?.[1]
  )?.toLowerCase();
}

function slugIn(dir: string): string | undefined {
  for (const file of INSTRUCTION_FILES) {
    try {
      const slug = slugFromInstructions(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (slug) {
        return slug;
      }
    } catch {
      // arquivo não existe
    }
  }
  return undefined;
}

/**
 * Slug do projeto: o AGENTS.md/CLAUDE.md da raiz do workspace; numa pasta pai sem ele, o slug que os
 * repositórios dentro dela indicam (se todos que indicam concordarem).
 */
export async function detectSlug(root: string): Promise<string | undefined> {
  const own = slugIn(root);
  if (own) {
    return own;
  }
  const repos = (await findRepos(root)).filter((rel) => rel !== '.');
  const slugs = new Set(repos.map((rel) => slugIn(path.join(root, rel))).filter((s): s is string => !!s));
  return slugs.size === 1 ? [...slugs][0] : undefined;
}

/** Raízes de workspace das pastas abertas: um repositório, ou uma pasta pai de vários. */
export async function workspaceRepoRoots(): Promise<string[]> {
  const roots = new Set<string>();
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    const r = await workspaceRootFor(f.uri.fsPath);
    if (r) {
      roots.add(r);
    }
  }
  return [...roots];
}

/** Associações feitas à mão (repositório → slug), por workspace. */
export function savedProjectMap(ctx: vscode.ExtensionContext): Record<string, string> {
  return ctx.workspaceState.get<Record<string, string>>(MAP_KEY, {});
}

export async function saveProjectLink(ctx: vscode.ExtensionContext, root: string, slug: string | undefined) {
  const map = { ...savedProjectMap(ctx) };
  if (slug) {
    map[root] = slug;
  } else {
    delete map[root];
  }
  await ctx.workspaceState.update(MAP_KEY, map);
}

/** slug → repositório local, para os repositórios abertos nesta janela. */
export async function resolveProjects(ctx: vscode.ExtensionContext): Promise<Map<string, string>> {
  const saved = savedProjectMap(ctx);
  const map = new Map<string, string>();
  for (const root of await workspaceRepoRoots()) {
    const slug = saved[root] ?? (await detectSlug(root));
    if (slug && !map.has(slug)) {
      map.set(slug, root);
    }
  }
  return map;
}
