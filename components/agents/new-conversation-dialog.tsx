"use client";

import { GitForkIcon, Loader2Icon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { ModelField } from "@/components/tasks/model-field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { TASK_AGENTS, TASK_AGENT_LABELS, type TaskAgentId } from "@/lib/validations/task";
import { createVpsConversation } from "@/lib/vps-agents/actions";

export function NewConversationDialog({ taskId, sessionId, agent, connected, issue }: {
  taskId: string; sessionId: string; agent: TaskAgentId; connected: Record<TaskAgentId, boolean>; issue?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState(connected[agent] ? agent : TASK_AGENTS.find((id) => connected[id]) ?? agent);
  const [model, setModel] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    startTransition(async () => {
      try {
        const result = await createVpsConversation(taskId, { sessionId, agent: chosen, model, message });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        setOpen(false);
        router.push(`/agents/${taskId}?section=conversa`);
        router.refresh();
      } catch {
        setError("A resposta foi interrompida. Confira a aba Sessões antes de tentar novamente.");
      }
    });
  }

  return (
    <div className="grid justify-items-start gap-1">
      <Dialog open={open} onOpenChange={(next) => { if (!pending) setOpen(next); }}>
        <DialogTrigger render={<Button variant="outline" disabled={!!issue} />}>
          <GitForkIcon /> Nova conversa com contexto
        </DialogTrigger>
        <DialogContent className="sm:max-w-md" showCloseButton={!pending}>
          <DialogHeader>
            <DialogTitle>Nova conversa com contexto</DialogTitle>
            <DialogDescription>O DeepSeek recebe a conversa atual para criar o resumo. Quando o agente abrir a nova sessão, a anterior ficará disponível no histórico.</DialogDescription>
          </DialogHeader>
          <form onSubmit={submit} className="grid gap-4">
            <div className="grid gap-2">
              <Label htmlFor="session-agent">Agente</Label>
              <Select items={TASK_AGENT_LABELS} value={chosen} onValueChange={(value) => {
                if (value) { setChosen(value); setModel(""); }
              }}>
                <SelectTrigger id="session-agent"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {TASK_AGENTS.map((id) => <SelectItem key={id} value={id} disabled={!connected[id]}>{TASK_AGENT_LABELS[id]}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-2">
              <Label htmlFor="session-model">Modelo</Label>
              <ModelField key={chosen} id="session-model" agent={chosen} value={model} onChange={setModel} vps />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="session-message">Primeira mensagem (opcional)</Label>
              <Textarea id="session-message" rows={3} value={message} onChange={(event) => setMessage(event.target.value)} maxLength={50_000} />
            </div>
            {error && <p role="alert" className="text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="submit" disabled={pending || !connected[chosen]}>
                {pending && <Loader2Icon className="animate-spin" />}
                {pending ? "Compactando…" : "Compactar e abrir sessão"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {issue && <p className="text-xs text-muted-foreground">{issue}</p>}
    </div>
  );
}
