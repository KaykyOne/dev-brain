"use client";

import { ChevronRight, Download, File, Folder } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { formatStorageSize } from "@/lib/format";
import type { ProjectWorkResult } from "@/lib/validations/vps-project-work";
import { pollProjectWork, projectDownloadUrl } from "@/lib/vps-agents/project-work-client";

type Tree = Extract<ProjectWorkResult, { type: "taskTree" }>;

export function TaskOutputFiles({ taskId, folders, issue }: { taskId: string; folders: string[]; issue?: string }) {
  const [location, setLocation] = useState<{ folder: string; path: string }>();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ tree?: Tree; error?: string }>();

  useEffect(() => {
    if (!location || issue) return;
    const request = new AbortController();
    void pollProjectWork({ action: "taskTree", taskId, ...location }, request.signal).then((result) => {
      if (result.type !== "taskTree") throw new Error("Pasta indisponível.");
      if (!request.signal.aborted) setState({ tree: result });
    }).catch((error) => {
      if (!request.signal.aborted) setState({ error: error instanceof Error ? error.message : "Pasta indisponível." });
    });
    return () => request.abort();
  }, [taskId, location, issue, attempt]);

  function open(folder: string, path: string) {
    setState(undefined);
    setLocation({ folder, path });
  }

  const parts = location?.path.split("/").filter(Boolean) ?? [];
  return (
    <div className="grid min-w-0 gap-3 rounded-lg border p-4">
      <h3 className="text-sm font-semibold">Arquivos da tarefa</h3>
      {issue ? <p className="text-sm text-muted-foreground">{issue}</p> : !location ? (
        <div className="flex flex-wrap gap-2">
          {folders.map((folder) => <Button key={folder} variant="outline" size="sm" onClick={() => open(folder, "")}>
            <Folder /> {folder}
          </Button>)}
        </div>
      ) : (
        <>
          <nav className="flex flex-wrap items-center gap-1 text-sm" aria-label="Caminho do arquivo">
            <button type="button" className="underline underline-offset-4" onClick={() => { setLocation(undefined); setState(undefined); }}>
              Repositórios
            </button>
            {[location.folder, ...parts].map((part, index) => (
              <span key={index} className="inline-flex min-w-0 items-center gap-1">
                <ChevronRight className="size-3 shrink-0" />
                {index === parts.length ? <span className="break-all" aria-current="location">{part}</span> :
                  <button type="button" className="break-all underline underline-offset-4"
                    onClick={() => open(location.folder, parts.slice(0, index).join("/"))}>{part}</button>}
              </span>
            ))}
          </nav>
          {!state && <p role="status" className="text-sm text-muted-foreground">Carregando pasta…</p>}
          {state?.error && <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="text-sm text-destructive">{state.error}</p>
            <Button size="sm" variant="outline" onClick={() => { setState(undefined); setAttempt((value) => value + 1); }}>Tentar novamente</Button>
          </div>}
          {state?.tree && (
            <>
              <ul className="max-h-96 divide-y overflow-y-auto">
                {state.tree.entries.map(({ name, directory, size }) => {
                  const path = [...parts, name].join("/");
                  return (
                    <li key={name} className="flex min-w-0 items-center justify-between gap-2 py-1.5 text-sm">
                      {directory ? <button type="button" className="flex min-w-0 items-center gap-2 text-left hover:underline"
                        onClick={() => open(location.folder, path)}><Folder className="size-4 shrink-0" /><span className="break-all">{name}</span></button> :
                        <>
                          <span className="flex min-w-0 items-center gap-2"><File className="size-4 shrink-0" /><span className="break-all">{name}</span></span>
                          <span className="flex shrink-0 items-center gap-3">
                            {size !== undefined && <span className="text-xs text-muted-foreground">{formatStorageSize(size)}</span>}
                            <Button variant="ghost" size="sm" nativeButton={false} render={<a
                              href={projectDownloadUrl({ taskId, folder: location.folder, path })} download aria-label={"Baixar " + name} />}>
                              <Download /> Baixar
                            </Button>
                          </span>
                        </>}
                    </li>
                  );
                })}
              </ul>
              {!state.tree.entries.length && <p className="text-sm text-muted-foreground">Pasta vazia.</p>}
              {state.tree.truncated && <p className="text-xs text-muted-foreground">Mostrando até 1.000 itens.</p>}
            </>
          )}
        </>
      )}
    </div>
  );
}
