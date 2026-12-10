"use client";

import { Download, GitPullRequest, Upload } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { MarkdownPreview } from "@/components/markdown/markdown-preview";
import { CopyButton } from "@/components/mcp/copy-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import type { ProjectWorkResult, ProjectWorkStatus } from "@/lib/validations/vps-project-work";
import { projectWorkRequest } from "@/lib/vps-agents/project-work-client";

type Publication = { id: string; bindingId: string; status: ProjectWorkStatus; result: ProjectWorkResult | null; previousBranch?: string; error: string | null };

export function TaskPublication({ taskId, bindingId, job, workerIssue, branchName }: {
  taskId: string; bindingId: string; job?: Publication; workerIssue?: string; branchName?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string>();
  const router = useRouter();
  const draft = job?.result?.type === "pr" ? job.result : undefined;
  const publicationBranch = branchName || job?.previousBranch;

  function request(input: Record<string, string>) {
    setError(undefined);
    startTransition(async () => {
      try {
        await projectWorkRequest(input);
        setOpen(false);
        router.refresh();
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : "A solicitação falhou.");
      }
    });
  }

  if (job?.status === "done" && job.result?.type === "published") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <a className="inline-flex items-center gap-1.5 underline underline-offset-4" href={job.result.url} target="_blank" rel="noreferrer">
          <GitPullRequest className="size-3.5" /> Ver PR no GitHub
        </a>
        <CopyButton value={job.result.url} label="Copiar link" />
      </div>
    );
  }
  if (job?.status === "drafting") {
    return <p role="status" className="text-xs text-muted-foreground">Gerando a descrição na conversa da tarefa…</p>;
  }
  if (job && ["queued", "running", "pushQueued", "pushing"].includes(job.status)) {
    return <p role="status" className="text-xs text-muted-foreground">{job.status === "running" || job.status === "queued"
      ? "Preparando PR na VPS…" : "Publicando branch e PR…"}</p>;
  }
  return (
    <div className="grid justify-items-start gap-1.5">
      {job?.error && <p className="text-xs text-destructive">{job.error}</p>}
      {draft && job && (job.status === "prepared" || job.status === "pushFailed") ? (
        <Dialog open={open} onOpenChange={(value) => { if (!pending) { setError(undefined); setOpen(value); } }}>
          <DialogTrigger render={<Button size="sm" variant="outline" />}>
            <GitPullRequest /> Revisar PR
          </DialogTrigger>
          <DialogContent className="sm:max-w-xl">
            <DialogHeader>
              <DialogTitle>Revisar e publicar PR</DialogTitle>
              <DialogDescription>Ao confirmar, o DevBrain envia a branch ao GitHub e abre o PR.</DialogDescription>
            </DialogHeader>
            <div className="grid gap-3">
              <p className="break-all font-mono text-xs text-muted-foreground">{draft.repository} · {publicationBranch || "Nome da branch pendente"} → {draft.base}</p>
              {draft.account && <p className="text-xs text-muted-foreground">Perfil GitHub <code>@{draft.account}</code></p>}
              <div>
                <p className="font-medium">{draft.title}</p>
                <MarkdownPreview source={draft.body} className="mt-2 max-h-64 overflow-auto rounded-md border p-3" />
              </div>
              <div>
                <p className="mb-1 font-medium">Arquivos alterados</p>
                <ul className="max-h-44 overflow-auto rounded-md border p-2 font-mono text-xs">
                  {draft.files.map((file, index) => <li key={index} className="break-all py-0.5">{file}</li>)}
                </ul>
                {draft.truncated && <p className="mt-1 text-xs text-muted-foreground">Mostrando os primeiros 100 arquivos.</p>}
              </div>
              {draft.diff && (
                <details>
                  <summary className="cursor-pointer font-medium">Ver diferenças</summary>
                  <pre tabIndex={0} className="mt-2 max-h-60 overflow-auto rounded-md border bg-muted p-2 text-xs">{draft.diff}</pre>
                </details>
              )}
              {draft.diffTruncated && <p className="text-xs text-muted-foreground">As diferenças excedem o limite da prévia.</p>}
              <p className="text-xs text-muted-foreground">Revisão <code>{draft.publishSha.slice(0, 12)}</code></p>
              {!publicationBranch && (
                <div className="grid gap-2">
                  <p className="text-xs text-muted-foreground">Defina o nome da branch na seção Alterações e PRs ou peça ao agente para usar a skill do projeto.</p>
                  <Button className="w-fit" size="sm" variant="outline" disabled={pending || !!workerIssue}
                    onClick={() => request({ action: "prepare", taskId, bindingId })}>Pedir nome ao agente</Button>
                </div>
              )}
              {error && <p role="alert" className="text-destructive">{error}</p>}
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={() => {
                const url = URL.createObjectURL(new Blob([`# ${draft.title}\n\n${draft.body}\n`], { type: "text/markdown;charset=utf-8" }));
                const link = document.createElement("a");
                link.href = url;
                link.download = "pull-request.md";
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
              }}><Download /> Baixar .md</Button>
              <DialogClose render={<Button variant="outline" disabled={pending} />}>Voltar</DialogClose>
              <Button disabled={pending || !!workerIssue || publicationBranch !== draft.branch} onClick={() => request({ action: "confirm", id: job.id, sha: draft.publishSha, branch: draft.branch })}>
                <Upload /> {pending ? "Confirmando…" : "Confirmar push e abrir PR"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : (
        <Button size="sm" variant="outline" disabled={pending || !!workerIssue} title={workerIssue}
          onClick={() => request({ action: "prepare", taskId, bindingId })}>
          <GitPullRequest /> {pending ? "Solicitando…" : "Gerar PR"}
        </Button>
      )}
      {workerIssue && <p className="text-xs text-muted-foreground">{workerIssue}</p>}
      {error && !open && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
