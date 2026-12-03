"use client";

import { useEffect, useId, useState, type FormEvent } from "react";

import { AgentUsage } from "@/components/agents/agent-usage";
import { CopyButton } from "@/components/mcp/copy-button";
import { AgentBadge } from "@/components/tasks/task-meta";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiUrl } from "@/lib/api-url";
import type { AgentUsageView } from "@/lib/validations/agent-usage";
import { TASK_AGENTS, type TaskAgentId } from "@/lib/validations/task";

type Connection = {
  id: string;
  agent: TaskAgentId;
  command: "login" | "logout";
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  url: string | null;
  deviceCode: string | null;
  inputSent: boolean;
};
type Snapshot = { online: boolean; agents: Record<TaskAgentId, boolean>; connections: Connection[]; usage: AgentUsageView[] };
type Command = { action: "login" | "logout" | "cancel"; agent: TaskAgentId } | { action: "submit"; id: string; code: string };

const endpoint = () => apiUrl("/api/agents/connections");

export function AgentConnections({ initial }: { initial: Snapshot }) {
  const [data, setData] = useState(initial);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response = await fetch(endpoint(), { cache: "no-store", signal: controller.signal });
        if (response.ok && !controller.signal.aborted) setData(await response.json());
      } catch {
        // The next poll can recover a temporarily unavailable connection.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 2000);
      }
    }
    timer = setTimeout(refresh, 1500);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  async function send(command: Command) {
    setPending(true);
    setError("");
    try {
      const response = await fetch(endpoint(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(command),
      });
      if (!response.ok) {
        const body = await response.json();
        setError(body.error || "O executor não aceitou a solicitação.");
        return false;
      }
      return true;
    } catch {
      setError("Não foi possível falar com o executor. Tente novamente.");
      return false;
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="grid gap-3" aria-label="Conexões dos agentes">
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="grid items-start gap-3 sm:grid-cols-2">
        {TASK_AGENTS.map((agent) => (
          <ConnectionCard
            key={agent}
            agent={agent}
            online={data.online}
            connected={data.online && data.agents[agent]}
            connection={data.connections.find((item) => item.agent === agent)}
            usage={data.usage.find((item) => item.agent === agent)}
            pending={pending}
            send={send}
          />
        ))}
      </div>
    </section>
  );
}

function ConnectionCard({ agent, online, connected, connection, usage, pending, send }: {
  agent: TaskAgentId;
  online: boolean;
  connected: boolean;
  connection?: Connection;
  usage?: AgentUsageView;
  pending: boolean;
  send: (command: Command) => Promise<boolean>;
}) {
  const codeId = useId();
  const active = connection?.status === "queued" || connection?.status === "running";
  const waitingForCode = active && agent === "claude" && connection.url && !connection.inputSent;
  const [sentId, setSentId] = useState<string>();
  let status = online ? connected ? "Conectado" : "Desconectado" : "Executor offline";
  if (active) {
    status = connection.status === "queued" ? "Aguardando executor" : connection.command === "logout" ? "Desconectando…" : "Aguardando autorização";
  }

  async function submitCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!connection) return;
    const form = event.currentTarget;
    const code = new FormData(form).get("code");
    if (typeof code === "string" && await send({ action: "submit", id: connection.id, code })) {
      form.reset();
      setSentId(connection.id);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle><AgentBadge agent={agent} /></CardTitle>
        <CardDescription aria-live="polite">{status}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 text-sm">
        {connection?.status === "failed" && <p className="text-destructive">A tentativa falhou ou expirou. Tente novamente.</p>}
        {connection?.status === "cancelled" && <p className="text-muted-foreground">Tentativa cancelada.</p>}
        {active && connection.url && (
          <div className="grid justify-items-start gap-2">
            {connection.deviceCode && (
              <>
                <p className="text-muted-foreground">Copie o código e informe-o na página da OpenAI.</p>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="rounded bg-muted px-2 py-1 font-semibold tracking-widest">{connection.deviceCode}</code>
                  <CopyButton value={connection.deviceCode} label="Copiar código" />
                </div>
              </>
            )}
            <Button nativeButton={false} render={<a href={connection.url} target="_blank" rel="noopener noreferrer" />}>
              {agent === "codex" ? "Autorizar na OpenAI" : "Abrir login na Anthropic"}
            </Button>
          </div>
        )}
        {waitingForCode && sentId !== connection.id && (
          <form className="grid gap-2 rounded-lg border border-input bg-muted/35 p-3" onSubmit={submitCode}>
            <Label htmlFor={codeId}>Prompt do Claude Code</Label>
            <p className="text-xs text-muted-foreground">Se a Anthropic mostrar um código, cole-o aqui para enviá-lo ao CLI.</p>
            <Input id={codeId} name="code" type="password" autoComplete="off" maxLength={4096} required />
            <Button type="submit" variant="secondary" disabled={pending} className="justify-self-start">Enviar código</Button>
          </form>
        )}
        {active && (connection.inputSent || sentId === connection.id) && (
          <p className="text-muted-foreground" role="status">Código enviado. Aguardando o Claude Code.</p>
        )}
        <div className="flex flex-wrap gap-2">
          {active ? (
            <Button variant="outline" disabled={pending} onClick={() => void send({ action: "cancel", agent })}>Cancelar</Button>
          ) : (
            <>
              <Button disabled={!online || pending} onClick={() => void send({ action: "login", agent })}>
                {connected ? "Reconectar" : "Conectar"}
              </Button>
              {connected && (
                <Button variant="outline" disabled={pending} onClick={() => void send({ action: "logout", agent })}>Desconectar</Button>
              )}
            </>
          )}
        </div>
        {connected && !active && <AgentUsage agent={agent} usage={usage} />}
      </CardContent>
    </Card>
  );
}
