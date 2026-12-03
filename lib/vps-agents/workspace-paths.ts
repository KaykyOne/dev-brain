import { normalizeRelativePath } from "@/lib/security/paths";

export const workspaceFolderPattern = /^[a-z0-9][a-z0-9._-]{0,79}$/;

export function workspaceFilePath(value: string) {
  const path = normalizeRelativePath(value);
  if (!path || path.length > 240 || /[\x00-\x1f\x7f:]/.test(path)) return null;
  if (path.split("/").some((piece) => piece !== piece.trim() || piece.length > 100 || piece.toLowerCase() === ".git")) return null;
  return path;
}

export function workspacePathsOverlap(a: string, b: string) {
  const first = a.toLowerCase();
  const second = b.toLowerCase();
  return first === second || first.startsWith(second + "/") || second.startsWith(first + "/");
}
