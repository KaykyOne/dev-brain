"use client";

import { RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { apiUrl } from "@/lib/api-url";
import { cn } from "@/lib/utils";
import type { AgentUsageView } from "@/lib/validations/agent-usage";
import type { TaskAgentId } from "@/lib/validations/task";

const percentage = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });

function requestUsage(agent: TaskAgentId, force: boolean, signal?: AbortSignal) {
  return fetch(apiUrl("/api/agents/connections"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "usage", agent, force }),
    signal,
  });
}

function LocalDate({ at }: { at: number }) {
  const date = new Date(at);
  return (
    <time dateTime={date.toISOString()} suppressHydrationWarning>
      {date.toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
    </time>
  );
}

export function AgentUsage({ agent, usage }: { agent: TaskAgentId; usage?: AgentUsageView }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const busy = usage?.status === "queued" || usage?.status === "running";
  const sample = usage?.sample;

  useEffect(() => {
    const controller = new AbortController();
    const refresh = () => {
      if (!document.hidden) void requestUsage(agent, false, controller.signal).catch(() => {});
    };
    refresh();
    const interval = setInterval(refresh, 60_000);
    return () => {
      controller.abort();
      clearInterval(interval);
    };
  }, [agent]);

  async function refresh() {
    setPending(true);
    setError(false);
    try {
      const response = await requestUsage(agent, true);
      setError(!response.ok);
    } catch {
      setError(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="grid gap-3 border-t pt-3" aria-label="Limites de uso">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-medium">Limites de uso</h3>
          {sample?.plan && <Badge variant="outline">{sample.plan}</Badge>}
        </div>
        <Button size="sm" variant="ghost" disabled={busy || pending} onClick={() => void refresh()}>
          <RefreshCwIcon className={cn((busy || pending) && "motion-safe:animate-spin")} />
          Atualizar
        </Button>
      </div>
      {busy && <p className="text-muted-foreground" role="status">{usage.status === "queued" ? "Aguardando o executor…" : "Consultando o provedor…"}</p>}
      {!sample && !busy && usage?.status !== "failed" && <p className="text-muted-foreground">Aguardando a primeira leitura.</p>}
      {(error || usage?.status === "failed") && (
        <p className="text-muted-foreground" role="status">
          {sample ? "Falha na atualização. Exibindo a última leitura." : "Não foi possível consultar o uso desta conta."}
        </p>
      )}
      {sample?.windows.map((window, index) => {
        const used = window.usedPercent;
        return (
          <div key={`${window.label}-${index}`} className="grid gap-1">
            <div className="flex flex-wrap justify-between gap-x-2">
              <span>{window.label}</span>
              <span className="text-xs text-muted-foreground">
                {percentage.format(used)}% usado · {percentage.format(100 - used)}% disponível
              </span>
            </div>
            <progress
              aria-label={window.label}
              max={100}
              value={used}
              className={cn(
                "h-1.5 w-full appearance-none overflow-hidden rounded-full bg-muted [&::-webkit-progress-bar]:bg-muted",
                used >= 90
                  ? "[&::-moz-progress-bar]:bg-destructive [&::-webkit-progress-value]:bg-destructive"
                  : used >= 70
                    ? "[&::-moz-progress-bar]:bg-amber-500 [&::-webkit-progress-value]:bg-amber-500"
                    : "[&::-moz-progress-bar]:bg-primary [&::-webkit-progress-value]:bg-primary",
              )}
            />
            {(window.resetsAt !== undefined || window.resetsText) && (
              <p className="text-xs text-muted-foreground">
                Reinicia {window.resetsAt !== undefined ? <>em <LocalDate at={window.resetsAt} /></> : window.resetsText}
              </p>
            )}
          </div>
        );
      })}
      {sample?.notes.map((note) => <p className="text-xs text-muted-foreground" key={note}>{note}</p>)}
      {sample && <p className="text-xs text-muted-foreground">Última leitura <LocalDate at={sample.fetchedAt} /></p>}
    </section>
  );
}
