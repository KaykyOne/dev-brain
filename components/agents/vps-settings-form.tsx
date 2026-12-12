"use client";

import Link from "next/link";
import { useTransition, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { resourceLimitsSchema, type VpsSettings } from "@/lib/validations/vps-execution";
import { saveVpsExecutionSettings } from "@/lib/vps-agents/actions";

export function readResourceFields(form: FormData) {
  return resourceLimitsSchema.safeParse({
    timeoutSeconds: form.get("timeoutSeconds"),
    tokenBudget: form.get("tokenBudget"), python: form.has("python"),
  });
}

export function ResourceFields({ initial, prefix }: { initial: VpsSettings; prefix: string }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="grid gap-1">
        <Label htmlFor={`${prefix}-timeout`}>Tempo (segundos)</Label>
        <Input id={`${prefix}-timeout`} name="timeoutSeconds" type="number" min="60" max="7200" defaultValue={initial.timeoutSeconds} required />
      </div>
      <div className="grid gap-1">
        <Label htmlFor={`${prefix}-budget`}>Orçamento de tokens por execução</Label>
        <Input id={`${prefix}-budget`} name="tokenBudget" type="number" min="0" max="100000000" defaultValue={initial.tokenBudget} required />
        <p className="text-xs text-muted-foreground">Inclui entrada em cache. Use 0 para desativar.</p>
      </div>
      <p className="text-xs text-muted-foreground sm:col-span-2">CPU e RAM são compartilhadas entre tarefas. <Link href="/agents/vps" className="underline">Ver limite da VPS</Link>.</p>
      <label className="flex items-center gap-2 text-sm sm:col-span-2">
        <input type="checkbox" name="python" defaultChecked={initial.python} /> Permitir Python offline no repositório
      </label>
    </div>
  );
}

export function VpsSettingsForm({ slug, initial }: { slug: string; initial: VpsSettings }) {
  const [pending, startTransition] = useTransition();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const limits = readResourceFields(fields);
    if (!limits.success) { toast.error("Confira os limites de execução."); return; }
    startTransition(async () => {
      try {
        const result = await saveVpsExecutionSettings(slug, { ...limits.data, planningPrompt: fields.get("planningPrompt"),
          executionPrompt: fields.get("executionPrompt") });
        if (result.ok) toast.success("Configuração de agentes salva.");
        else toast.error(result.error);
      } catch { toast.error("A configuração não pôde ser salva."); }
    });
  }
  return (
    <form className="grid max-w-3xl gap-4 rounded-lg border p-4" onSubmit={submit}>
      <h2 className="text-base font-semibold">Agentes na VPS</h2>
      <ResourceFields initial={initial} prefix="project-vps" />
      <div className="grid gap-2">
        <Label htmlFor="planning-preset">Prompt de planejamento</Label>
        <Textarea id="planning-preset" name="planningPrompt" rows={4} maxLength={8000} defaultValue={initial.planningPrompt} />
        <Label htmlFor="execution-preset">Prompt de execução</Label>
        <Textarea id="execution-preset" name="executionPrompt" rows={4} maxLength={8000} defaultValue={initial.executionPrompt} />
      </div>
      <Button type="submit" disabled={pending} className="w-fit">{pending ? "Salvando…" : "Salvar configuração"}</Button>
    </form>
  );
}
