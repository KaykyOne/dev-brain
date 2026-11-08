import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { repoRoot } from './git';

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

export function detectSlug(root: string): string | undefined {
  for (const file of INSTRUCTION_FILES) {
    try {
      const slug = slugFromInstructions(fs.readFileSync(path.join(root, file), 'utf8'));
      if (slug) {
        return slug;
      }
    } catch {
      // arquivo não existe
    }
  }
  return undefined;
}

export async function workspaceRepoRoots(): Promise<string[]> {
  const roots = new Set<string>();
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    const r = await repoRoot(f.uri.fsPath);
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
    const slug = saved[root] ?? detectSlug(root);
    if (slug && !map.has(slug)) {
      map.set(slug, root);
    }
  }
  return map;
}
