"use client";

import { FileDiff } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { taskDiffSchema, taskPatchSchema, type TaskDiff, type TaskPatch } from "@/lib/validations/vps-project-work";
import { pollProjectWork } from "@/lib/vps-agents/project-work-client";

function usePreview<T>(read: (signal: AbortSignal) => Promise<T>) {
  const request = useRef<AbortController | null>(null);
  const [state, setState] = useState<{ value?: T; error?: string }>({});
  useEffect(() => () => request.current?.abort(), []);

  function load() {
    if (request.current || state.value) return;
    const controller = new AbortController();
    request.current = controller;
    setState({});
    void read(controller.signal).then((value) => {
      if (!controller.signal.aborted) setState({ value });
    }).catch((error) => {
      if (!controller.signal.aborted) setState({ error: error instanceof Error ? error.message : "Prévia indisponível." });
    }).finally(() => {
      if (request.current === controller) request.current = null;
    });
  }
  return { ...state, load };
}

function Counts({ insertions, deletions }: { insertions: number; deletions: number }) {
  return (
    <span className="inline-flex shrink-0 gap-2 font-mono text-xs tabular-nums" aria-label={`${insertions} inserções, ${deletions} exclusões`}>
      <span className="text-emerald-700 dark:text-emerald-400">+{insertions}</span>
      <span className="text-red-700 dark:text-red-400">−{deletions}</span>
    </span>
  );
}

const statusLabels = { added: "Adicionado", deleted: "Excluído", modified: "Modificado", renamed: "Renomeado" } as const;

function PreviewError({ error, retry }: { error: string; retry: () => void }) {
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 p-3 text-xs text-muted-foreground">
      <span>{error}</span>
      <Button variant="outline" size="xs" onClick={retry}>Tentar novamente</Button>
    </div>
  );
}

type PatchLine = {
  index: number; line: string; oldLine?: number; newLine?: number;
  kind: "hunk" | "meta" | "add" | "remove" | "context";
};

function patchLines(text: string) {
  let oldLine: number | undefined;
  let newLine: number | undefined;
  return text.split("\n").flatMap<PatchLine>((line, index, lines) => {
    if (index === lines.length - 1 && !line) return [];
    if (line.startsWith("diff --git ")) {
      oldLine = newLine = undefined;
      return [];
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      return [{ index, line, kind: "hunk" as const }];
    }
    if (oldLine === undefined || newLine === undefined || line.startsWith("\\")) {
      return /^(index |--- |\+\+\+ )/.test(line) ? [] : [{ index, line, kind: "meta" as const }];
    }
    if (line.startsWith("+")) return [{ index, line, newLine: newLine++, kind: "add" as const }];
    if (line.startsWith("-")) return [{ index, line, oldLine: oldLine++, kind: "remove" as const }];
    return [{ index, line, oldLine: oldLine++, newLine: newLine++, kind: "context" as const }];
  });
}

function Patch({ patch }: { patch: TaskPatch }) {
  const lines = patchLines(patch.text);
  if (!lines.length) return (
    <p className="p-3 text-xs text-muted-foreground">{patch.truncated ? "Diff grande demais para a prévia." : "Sem linhas de texto alteradas."}</p>
  );
  return (
    <>
      <div className="max-h-[28rem] overflow-auto bg-background" tabIndex={0} aria-label="Diff com números de linha">
        <table className="w-full border-collapse font-mono text-xs leading-5">
          <tbody>
            {lines.map(({ index, line, oldLine, newLine, kind }) => (
              <tr key={index} className={cn(
                kind === "hunk" && "bg-sky-500/10 text-sky-800 dark:text-sky-300",
                kind === "add" && "bg-emerald-500/10",
                kind === "remove" && "bg-red-500/10",
                kind === "meta" && "text-muted-foreground",
              )}>
                <td className="w-10 min-w-10 select-none border-r px-2 text-right text-muted-foreground">{oldLine}</td>
                <td className="w-10 min-w-10 select-none border-r px-2 text-right text-muted-foreground">{newLine}</td>
                <td className="px-2 whitespace-pre">{line}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {patch.truncated && <p className="p-3 text-xs text-muted-foreground">O diff foi cortado no limite de 64 KiB.</p>}
    </>
  );
}

function FileChanges({ taskId, folder, revision, file }: { taskId: string; folder: string; revision: string; file: TaskDiff["files"][number] }) {
  const preview = usePreview(async (signal) => {
    const result = await pollProjectWork({ action: "patch", taskId, folder, revision, file: file.path,
      ...(file.previousPath ? { previousPath: file.previousPath } : {}) }, signal);
    return taskPatchSchema.parse(result);
  });

  return (
    <details className="min-w-0 rounded-lg border bg-muted/20" onToggle={(event) => {
      if (event.currentTarget.open && !file.binary && !preview.error) preview.load();
    }}>
      <summary className="cursor-pointer px-3 py-2 text-xs marker:text-muted-foreground">
        <span className="inline-flex w-[calc(100%-1rem)] flex-wrap items-start justify-between gap-x-2 gap-y-0.5 align-middle">
          <span className="min-w-0 flex-1 break-all font-mono">{file.previousPath ? `${file.previousPath} → ` : ""}{file.path}</span>
          <span title={statusLabels[file.status]} className="text-muted-foreground">{statusLabels[file.status]}</span>
          {file.binary ? <span className="text-muted-foreground">Binário</span> : <Counts {...file} />}
        </span>
      </summary>
      <div className="border-t">
        {file.binary ? <p className="p-3 text-xs text-muted-foreground">Arquivo binário, sem diff de texto.</p>
          : preview.value ? <Patch patch={preview.value} />
            : preview.error ? <PreviewError error={preview.error} retry={preview.load} />
              : <p role="status" className="p-3 text-xs text-muted-foreground">Carregando diff…</p>}
      </div>
    </details>
  );
}

export function TaskRepositoryDiff({ taskId, folder, revision, issue, initiallyOpen }: {
  taskId: string; folder: string; revision: string; issue?: string; initiallyOpen?: boolean;
}) {
  const preview = usePreview(async (signal) => taskDiffSchema.parse(await pollProjectWork({ action: "diff", taskId, folder, revision }, signal)));
  const loadInitial = useEffectEvent(() => preview.load());
  useEffect(() => {
    if (initiallyOpen && !issue) loadInitial();
  }, [initiallyOpen, issue]);
  if (issue && !preview.value) return <p className="text-xs text-muted-foreground">{issue}</p>;

  return (
    <details open={initiallyOpen || undefined} className="min-w-0 rounded-lg border" onToggle={(event) => {
      if (event.currentTarget.open && !preview.error) preview.load();
    }}>
      <summary className="cursor-pointer px-3 py-2 text-sm marker:text-muted-foreground">
        <span className="inline-flex flex-wrap items-center gap-2 align-middle">
          <FileDiff className="size-3.5 text-muted-foreground" />
          {preview.value ? <>{preview.value.count} {preview.value.count === 1 ? "arquivo alterado" : "arquivos alterados"} <Counts {...preview.value} /></> : "Ver alterações"}
        </span>
      </summary>
      <div className="min-w-0 border-t">
        {preview.error ? <PreviewError error={preview.error} retry={preview.load} />
          : preview.value ? (
            <div className="grid gap-2 p-2">
              {preview.value.files.map((file) => <FileChanges key={file.path} taskId={taskId} folder={folder} revision={revision} file={file} />)}
              {preview.value.truncated && <p className="px-1 text-xs text-muted-foreground">A lista foi limitada para a prévia. Os totais incluem todos os arquivos.</p>}
              {preview.value.count === 0 && <p className="px-1 text-xs text-muted-foreground">Nenhuma alteração nesta revisão.</p>}
            </div>
          ) : <p role="status" className="p-3 text-xs text-muted-foreground">Carregando arquivos alterados…</p>}
      </div>
    </details>
  );
}
