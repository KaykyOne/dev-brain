import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdir, readdir, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const git = promisify(execFile);
const maxBytes = 256 * 1024;
const excluded = new Set([".git", ".codex", ".claude", ".agents", ".next", "node_modules", "vendor"]);
const protectedPart = (part) => excluded.has(part.toLowerCase());
const isText = (text) => typeof text === "string" && !text.includes("\0") && Buffer.byteLength(text) <= maxBytes;
const repoPath = { type: "string", description: "Caminho relativo à pasta da tarefa, incluindo a pasta do repositório." };
const integer = { type: "integer", minimum: 1 };

function tool(name, description, properties, required, readOnlyHint = true) {
  return { name: `workspace_${name}`, description, inputSchema: { type: "object", properties, required },
    annotations: { readOnlyHint } };
}

export const workspaceTools = [
  tool("list", "Lista arquivos e pastas do checkout. Use caminho vazio para a raiz.", { path: repoPath, offset: { type: "integer", minimum: 0 } }, []),
  tool("read", "Lê linhas de um arquivo de texto do checkout.", { path: repoPath, start: integer, end: integer }, ["path"]),
  tool("search", "Busca texto literal, sem executar comandos. Informe uma subpasta para restringir a busca.",
    { path: repoPath, query: { type: "string", minLength: 1 } }, ["query"]),
  tool("review", "Mostra os arquivos alterados e o diff local de um repositório para revisão por leitura.",
    { path: repoPath }, []),
  tool("create", "Cria um arquivo de texto e as subpastas necessárias. Arquivos existentes são preservados.",
    { path: repoPath, content: { type: "string" } }, ["path", "content"], false),
  tool("edit", "Substitui um trecho exato de texto em um arquivo. Inclua contexto suficiente para identificar uma única ocorrência.",
    { path: repoPath, before: { type: "string", minLength: 1 }, after: { type: "string" } }, ["path", "before", "after"], false),
  tool("remove", "Remove um arquivo do checkout.", { path: repoPath }, ["path"], false),
];

function partsFor(path, allowRoot) {
  if (typeof path !== "string" || path.length > 1024 || /[\\\x00-\x1f\x7f]/.test(path)) throw new Error("Caminho inválido.");
  if (!path && allowRoot) return [];
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || protectedPart(part))) throw new Error("Caminho indisponível no checkout.");
  return parts;
}

async function locate(root, path, { allowRoot = false, create = false } = {}) {
  const parts = partsFor(path, allowRoot);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const last = index === parts.length - 1;
    const stats = await lstat(current).catch((error) => {
      if (!create || error.code !== "ENOENT") throw error;
      return null;
    });
    if (stats?.isSymbolicLink()) throw new Error("Links simbólicos estão fora do escopo.");
    if (!stats && !last) await mkdir(current);
    if (stats && !last && !stats.isDirectory()) throw new Error("Caminho indisponível no checkout.");
  }
  return current;
}

async function textFile(path) {
  const stats = await lstat(path);
  if (!stats.isFile() || stats.size > maxBytes) throw new Error("Use um arquivo de texto de até 256 KiB.");
  const buffer = await readFile(path);
  if (buffer.includes(0)) throw new Error("Arquivo binário indisponível.");
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer); }
  catch { throw new Error("O arquivo não é texto UTF-8."); }
}

async function entries(path) {
  if (!(await lstat(path)).isDirectory()) throw new Error("Selecione uma pasta do checkout.");
  return (await readdir(path, { withFileTypes: true })).filter((entry) =>
    !protectedPart(entry.name) && (entry.isDirectory() || entry.isFile())).sort((a, b) => a.name.localeCompare(b.name));
}

async function search(path, prefix, query) {
  if (typeof query !== "string" || !query || query.length > 250 || query.includes("\n")) throw new Error("Informe um texto de busca válido.");
  const hits = [];
  const pending = [{ path, prefix }];
  let visited = 0;
  while (pending.length && hits.length < 60 && visited < 2500) {
    const current = pending.pop();
    visited += 1;
    const stats = await lstat(current.path);
    if (stats.isDirectory()) {
      const children = await entries(current.path);
      for (const child of children.reverse()) pending.push({
        path: join(current.path, child.name), prefix: current.prefix ? `${current.prefix}/${child.name}` : child.name,
      });
    } else if (stats.isFile()) {
      const text = await textFile(current.path).catch(() => "");
      for (const [index, line] of text.split("\n").entries()) {
        if (!line.includes(query)) continue;
        hits.push({ path: current.prefix, line: index + 1, text: line.slice(0, 300) });
        if (hits.length >= 60) return { hits, truncated: true };
      }
    }
  }
  return { hits, truncated: pending.length > 0 };
}

async function review(directory, revision) {
  const metadata = await lstat(join(directory, ".git")).catch(() => null);
  if (!metadata?.isDirectory()) throw new Error("Informe a pasta de um repositório Git.");
  const run = (args) => git("git", ["--no-optional-locks", "-C", directory, "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null", ...args], {
    timeout: 5000, maxBuffer: 512 * 1024, env: { PATH: process.env.PATH, HOME: "/tmp",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1" },
  });
  const refs = revision ? [revision.base, revision.head] : ["HEAD"];
  if (revision) {
    if (!refs.every((sha) => typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha))) throw new Error("Revisão inválida.");
    await run(["merge-base", "--is-ancestor", revision.base, revision.head]);
  }
  const status = revision ? await run(["diff", "--no-ext-diff", "--no-textconv", "--name-status", ...refs, "--"])
    : await run(["status", "--short", "--untracked-files=all"]);
  const diff = await run(["diff", "--no-ext-diff", "--no-textconv", "--no-color", ...refs, "--"])
    .catch((error) => {
      if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { stdout: error.stdout ?? "" };
      throw error;
    });
  return { status: status.stdout.slice(0, 12_000), diff: diff.stdout.slice(0, 24_000),
    truncated: status.stdout.length > 12_000 || diff.stdout.length > 24_000 };
}

export async function runWorkspaceTool(root, name, args = {}, publicationDiff) {
  if (typeof root !== "string" || !/^\/workspace\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(root) || await realpath(root) !== root) {
    throw new Error("Checkout indisponível.");
  }
  const path = name === "workspace_review" && publicationDiff ? publicationDiff.path : args.path ?? "";
  const resolved = await locate(root, path, {
    allowRoot: name === "workspace_list" || name === "workspace_search" || name === "workspace_review",
    create: name === "workspace_create",
  });
  if (name === "workspace_list") {
    const offset = Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 0;
    const files = await entries(resolved);
    return { entries: files.slice(offset, offset + 200).map((entry) => ({ name: entry.name, directory: entry.isDirectory() })),
      nextOffset: files.length > offset + 200 ? offset + 200 : null };
  }
  if (name === "workspace_review") return review(resolved, publicationDiff);
  if (name === "workspace_search") return search(resolved, path, args.query);
  if (name === "workspace_read") {
    const lines = (await textFile(resolved)).split("\n");
    const start = Number.isSafeInteger(args.start) && args.start > 0 ? args.start : 1;
    const end = Number.isSafeInteger(args.end) && args.end >= start ? Math.min(args.end, start + 399) : start + 399;
    return { path, start, lines: lines.slice(start - 1, end), total: lines.length };
  }
  if (name === "workspace_create") {
    if (!isText(args.content)) throw new Error("Informe texto de até 256 KiB.");
    await writeFile(resolved, args.content, { flag: "wx" });
    return { created: path };
  }
  if (name === "workspace_edit") {
    if (!isText(args.before) || !args.before || !isText(args.after)) throw new Error("Informe trechos de texto válidos.");
    const source = await textFile(resolved);
    const offset = source.indexOf(args.before);
    if (offset < 0) throw new Error("Trecho não encontrado. Leia o arquivo e copie o trecho exato.");
    if (source.indexOf(args.before, offset + 1) >= 0) throw new Error("O trecho ocorre mais de uma vez. Inclua mais contexto.");
    const next = source.slice(0, offset) + args.after + source.slice(offset + args.before.length);
    if (!isText(next)) throw new Error("O arquivo excede 256 KiB.");
    await writeFile(resolved, next);
    return { edited: path };
  }
  if (name === "workspace_remove") {
    if (!(await lstat(resolved)).isFile()) throw new Error("Use um arquivo do checkout.");
    await unlink(resolved);
    return { removed: path };
  }
  throw new Error("Ferramenta indisponível.");
}
