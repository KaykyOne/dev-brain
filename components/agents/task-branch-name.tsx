"use client";

import { GitBranchIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { projectWorkRequest } from "@/lib/vps-agents/project-work-client";
import { validVpsBranchName } from "@/vps-agents/branch-name.mjs";

export function TaskBranchName({ taskId, branch, locked }: { taskId: string; branch?: string | null; locked: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();
  const value = name.trim();

  function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    startTransition(async () => {
      try {
        await projectWorkRequest({ action: "renameBranch", taskId, branch: value });
        setOpen(false);
        router.refresh();
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : "Não foi possível salvar o nome da branch.");
      }
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">
      <GitBranchIcon className="size-4" />
      <span className="min-w-0 break-all">{branch ? <code>{branch}</code> : "Nome da branch pendente"}</span>
      <Dialog open={open} onOpenChange={(next) => {
        if (pending) return;
        if (next) { setName(branch ?? ""); setError(""); }
        setOpen(next);
      }}>
        <DialogTrigger render={<Button size="sm" variant="outline" disabled={locked} className="ml-auto" />}>
          {branch ? "Alterar nome" : "Definir nome"}
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Nome da branch da tarefa</DialogTitle>
            <DialogDescription>Use o mesmo nome em todos os repositórios alterados. Os PRs precisarão de confirmação para publicar.</DialogDescription>
          </DialogHeader>
          <form className="grid gap-3" onSubmit={save}>
            <Label htmlFor="vps-task-branch">Branch</Label>
            <Input id="vps-task-branch" value={name} maxLength={180} onChange={(event) => setName(event.target.value)} />
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="submit" disabled={locked || pending || value === branch || !validVpsBranchName(value)}>
                {pending ? "Salvando…" : "Salvar nome"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
