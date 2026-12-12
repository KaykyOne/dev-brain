"use client";

import { useTransition, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { VpsAllocation } from "@/lib/validations/vps-host";
import { updateVpsAllocation } from "@/lib/vps-agents/host-actions";

export function VpsHostSettings({ allocation, capacity, online }: {
  allocation: VpsAllocation;
  capacity: VpsAllocation;
  online: boolean;
}) {
  const [pending, startTransition] = useTransition();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    startTransition(async () => {
      try {
        const result = await updateVpsAllocation({ cpus: data.get("cpus"), memoryMiB: data.get("memoryMiB") });
        if (result.ok) toast.success("Limite global salvo.");
        else toast.error(result.error);
      } catch {
        toast.error("Não foi possível salvar o limite global.");
      }
    });
  }

  return (
    <form className="grid gap-4 rounded-xl border p-4" onSubmit={submit}>
      <div className="space-y-1">
        <h2 className="font-semibold">Limite global da IA</h2>
        <p className="text-sm text-muted-foreground">Codex, Claude e seus processos auxiliares usam este teto em todos os projetos. Alterações valem a partir da próxima execução.</p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div className="grid gap-1">
          <Label htmlFor="vps-cpus">CPU (vCPUs)</Label>
          <Input id="vps-cpus" name="cpus" type="number" step="any" min={0.25} max={capacity.cpus} defaultValue={allocation.cpus} required />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="vps-memory">RAM (MiB)</Label>
          <Input id="vps-memory" name="memoryMiB" type="number" min={128} max={capacity.memoryMiB} defaultValue={allocation.memoryMiB} required />
          <p className="text-xs text-muted-foreground">1 GiB = 1.024 MiB</p>
        </div>
      </div>
      <Button className="w-fit" disabled={!online || pending}>{pending ? "Salvando…" : "Salvar limite"}</Button>
    </form>
  );
}
