"use client";

import { ChevronDown, ChevronRight, Download, FileCode2, Folder, FolderGit2, FolderOpen, LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { apiUrl } from "@/lib/api-url";
import { formatStorageSize } from "@/lib/format";
import { cn } from "@/lib/utils";
import { pollProjectWork, projectDownloadUrl } from "@/lib/vps-agents/project-work-client";

type Repository = { id: string; folder: string; repository: string; branch: string; issue: string | null };
type Entry = { name: string; directory: boolean };
type DirectoryState = { entries?: Entry[]; loading?: boolean; truncated?: boolean; error?: string };
type Preview = { path: string; download: string; text?: string; error?: string };

function readRepository(bindingId: string, path: string, action: "file" | "tree", signal: AbortSignal) {
  return pollProjectWork({ action, bindingId, path }, signal);
}

function sharedFolders(files: string[]) {
  const folders: Record<string, Entry[]> = Object.create(null);
  for (const path of files) {
    const parts = path.split("/");
    for (const [index, name] of parts.entries()) {
      const parent = parts.slice(0, index).join("/");
      const children = folders[parent] ??= [];
      if (!children.some((entry) => entry.name === name)) children.push({ name, directory: index < parts.length - 1 });
    }
  }
  return folders;
}

export function WorkspaceExplorer({ projectId, slug, repos, files, workerIssue, repositoryFiles }: {
  projectId: string; slug: string; repos: Repository[]; files: string[]; workerIssue: string | null; repositoryFiles: boolean;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [directories, setDirectories] = useState<Record<string, DirectoryState>>({});
  const [preview, setPreview] = useState<Preview>();
  const activeFile = useRef<AbortController | null>(null);
  const directoryRequests = useRef(new Map<string, AbortController>());
  const shared = sharedFolders(files);

  useEffect(() => {
    const requests = directoryRequests.current;
    return () => {
      activeFile.current?.abort();
      for (const controller of requests.values()) controller.abort();
      requests.clear();
    };
  }, []);

  function toggle(key: string, path: string, repo?: Repository) {
    setExpanded((current) => ({ ...current, [key]: !current[key] }));
    if (expanded[key] || !repo || repo.issue || directories[key]?.entries || directoryRequests.current.has(key)) return;
    const controller = new AbortController();
    directoryRequests.current.set(key, controller);
    setDirectories((current) => ({ ...current, [key]: { loading: true } }));
    void readRepository(repo.id, path, "tree", controller.signal).then((result) => {
      if (result.type !== "tree") throw new Error("Pasta indisponível.");
      if (!controller.signal.aborted) setDirectories((current) => ({ ...current, [key]: result }));
    }).catch((error) => {
      if (!controller.signal.aborted) setDirectories((current) => ({ ...current, [key]: { error: error.message } }));
    }).finally(() => directoryRequests.current.delete(key));
  }

  async function select(path: string, repo?: Repository) {
    activeFile.current?.abort();
    const controller = new AbortController();
    activeFile.current = controller;
    const full = repo ? `${repo.folder}/${path}` : path;
    const sharedUrl = apiUrl("/api/agents/workspace-files?" + new URLSearchParams({ projectId, path }));
    const selected = { path: full, download: repo ? (repositoryFiles ? projectDownloadUrl({ bindingId: repo.id, path }) : "") : sharedUrl };
    setPreview(selected);
    try {
      let value: string;
      if (repo) {
        const result = await readRepository(repo.id, path, "file", controller.signal);
        if (result.type !== "file") throw new Error("Arquivo indisponível.");
        value = result.text;
      } else {
        const response = await fetch(sharedUrl, { signal: controller.signal });
        if (!response.ok) throw new Error("Arquivo compartilhado indisponível.");
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength > 256 * 1024) throw new Error("Arquivo acima de 256 KiB.");
        try {
          if (new Uint8Array(bytes).includes(0)) throw new Error();
          value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch { throw new Error("Prévia disponível para arquivos de texto UTF-8."); }
      }
      if (!controller.signal.aborted) setPreview({ ...selected, text: value });
    } catch (error) {
      if (!controller.signal.aborted) setPreview({ ...selected, error: error instanceof Error ? error.message : "Arquivo indisponível." });
    }
  }

  const row = "flex w-full min-w-0 items-center gap-1.5 rounded-sm py-1 pr-2 text-left hover:bg-accent";
  function tree(entries: Entry[], prefix: string, level: number, repo?: Repository) {
    return (
      <ul>
        {[...entries].sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name)).map((entry) => {
          const path = prefix ? `${prefix}/${entry.name}` : entry.name;
          const key = `${repo?.id ?? "shared"}:${path}`;
          const selected = preview?.path === (repo ? `${repo.folder}/${path}` : path);
          const Chevron = expanded[key] ? ChevronDown : ChevronRight;
          const FileIcon = entry.directory ? (expanded[key] ? FolderOpen : Folder) : FileCode2;
          return (
            <li key={key}>
              <button type="button" className={cn(row, selected && "bg-accent font-medium")}
                style={{ paddingLeft: 12 + level * 15 }} title={entry.name}
                aria-expanded={entry.directory ? !!expanded[key] : undefined}
                aria-current={!entry.directory && selected ? "true" : undefined}
                onClick={() => entry.directory ? toggle(key, path, repo) : void select(path, repo)}>
                {entry.directory ? <Chevron className="size-3 shrink-0 text-muted-foreground" /> : <span className="w-3 shrink-0" />}
                <FileIcon className={cn("size-3.5 shrink-0", entry.directory ? "text-sky-500" : "text-muted-foreground")} />
                <span className="truncate">{entry.name}</span>
              </button>
              {entry.directory && expanded[key] && contents(key, path, level + 1, repo)}
            </li>
          );
        })}
      </ul>
    );
  }

  function contents(key: string, path: string, level: number, repo?: Repository) {
    const state = repo ? directories[key] : { entries: shared[path] ?? [] };
    const message = repo?.issue ?? state?.error ?? (state?.loading ? "Carregando…" : state?.entries?.length === 0 ? "Pasta vazia" : null);
    return (
      <>
        {message && <p className="py-1 pr-2 text-xs text-muted-foreground" style={{ paddingLeft: 12 + level * 15 }}>{message}</p>}
        {state?.entries && tree(state.entries, path, level, repo)}
        {state?.truncated && <p className="px-3 py-1 text-xs text-muted-foreground">Mostrando até 1.000 itens.</p>}
      </>
    );
  }

  return (
    <div className="overflow-hidden rounded-lg border bg-card">
      <div className="grid md:grid-cols-[minmax(13rem,27%)_minmax(0,1fr)]">
        <aside className="min-w-0 border-b bg-muted/30 md:border-r md:border-b-0" aria-label="Pastas e repositórios">
          <div className="flex justify-between gap-2 border-b px-3 py-2.5 text-xs">
            <h2 className="font-semibold">Explorador</h2>
            <Link href={`/settings/github?project=${encodeURIComponent(slug)}`} className="text-muted-foreground underline-offset-4 hover:underline">Gerenciar repositórios</Link>
          </div>
          <div className="max-h-72 overflow-y-auto py-2 text-sm md:h-[60vh] md:max-h-none">
            {workerIssue && repos.length > 0 && <p className="px-3 pb-2 text-xs text-muted-foreground">{workerIssue}</p>}
            {repos.map((repository) => {
              const repo = { ...repository, issue: repository.issue ?? workerIssue };
              const key = `${repo.id}:`;
              const Chevron = expanded[key] ? ChevronDown : ChevronRight;
              return (
                <div key={repo.id}>
                  <button type="button" className={cn(row, "px-3")} aria-expanded={!!expanded[key]} onClick={() => toggle(key, "", repo)}
                    title={`${repo.repository} · ${repo.branch}`}>
                    <Chevron className="size-3 shrink-0 text-muted-foreground" />
                    <FolderGit2 className="size-4 shrink-0 text-sky-500" />
                    <span className="truncate font-medium">{repo.folder}</span>
                  </button>
                  <p className="truncate pr-2 pl-10 text-xs text-muted-foreground">{repo.repository}{repo.branch && " · " + repo.branch}</p>
                  {!repo.issue && repositoryFiles && <RepositorySize bindingId={repo.id} />}
                  {expanded[key] && contents(key, "", 1, repo)}
                </div>
              );
            })}
            {tree(shared[""] ?? [], "", 0)}
            {!repos.length && !files.length && <p className="px-3 text-xs text-muted-foreground">Vincule um repositório para navegar pelo projeto.</p>}
          </div>
        </aside>
        <section className="min-w-0" aria-label="Prévia de arquivo">
          <div className="flex min-h-9 min-w-0 items-center justify-between gap-3 border-b px-3 py-2 text-xs">
            <span className="truncate font-mono" title={preview?.path}>{preview?.path ?? "Prévia"}</span>
            {preview?.download && <a href={preview.download} download className="inline-flex shrink-0 items-center gap-1 font-medium underline-offset-4 hover:underline">
              <Download className="size-3.5" /> Baixar arquivo
            </a>}
          </div>
          {preview?.text !== undefined ? (
            <pre className="h-[60vh] overflow-auto py-3 text-sm leading-6" tabIndex={0} aria-label={preview.path}>
              <span className="flex min-w-max pr-4">
                <span aria-hidden="true" className="sticky left-0 w-14 shrink-0 select-none bg-card pr-3 text-right text-muted-foreground">
                  {Array.from({ length: preview.text.split("\n").length }, (_, index) => index + 1).join("\n")}
                </span>
                <code>{preview.text}</code>
              </span>
            </pre>
          ) : (
            <div aria-live="polite" className="grid min-h-56 place-content-center p-4 text-center text-sm text-muted-foreground md:h-[60vh]">
              {preview ? preview.error ?? <span className="flex items-center gap-2"><LoaderCircle className="size-4 animate-spin" /> Abrindo arquivo…</span>
                : "Selecione um arquivo na árvore do projeto."}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function RepositorySize({ bindingId }: { bindingId: string }) {
  const [size, setSize] = useState<number | null>();
  useEffect(() => {
    const request = new AbortController();
    void pollProjectWork({ action: "size", bindingId, path: "" }, request.signal).then((result) => {
      if (!request.signal.aborted) setSize(result.type === "size" ? result.bytes : null);
    }).catch(() => { if (!request.signal.aborted) setSize(null); });
    return () => request.abort();
  }, [bindingId]);
  return <p className="pr-2 pl-10 pb-1 text-xs text-muted-foreground">
    {size === undefined ? "Medindo tamanho…" : size === null ? "Tamanho indisponível" : formatStorageSize(size) + " na VPS"}
  </p>;
}
