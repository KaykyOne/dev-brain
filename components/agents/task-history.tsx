import Link from "next/link";

import { AgentBadge, formatDuration, STATUS_META, StatusIcon } from "@/components/tasks/task-meta";
import { Badge } from "@/components/ui/badge";
import { formatDateTime } from "@/lib/format";
import type { listVpsRuns, readVpsRunLog, sumVpsUsage, VpsSession } from "@/lib/vps-agents/history";
import type { TokenUsage } from "@/lib/validations/vps-session";

const number = new Intl.NumberFormat("pt-BR");
export const sessionStatus = {
  active: "Ativa", archived: "Arquivada", compacting: "Compactando", starting: "Aguardando o agente", failed: "Falhou",
};

export function SessionBadge({ status }: { status: VpsSession["status"] }) {
  return <Badge variant={status === "active" ? "default" : "outline"}>{sessionStatus[status]}</Badge>;
}

export function TaskRunHistory({ taskId, result, logs, currentLog }: {
  taskId: string;
  result: Awaited<ReturnType<typeof listVpsRuns>>;
  logs: boolean;
  currentLog?: Awaited<ReturnType<typeof readVpsRunLog>>;
}) {
  const section = logs ? "logs" : "execucoes";
  const url = (page: number, run?: string) => `/agents/${taskId}?section=${section}&page=${page}${run ? `&run=${run}` : ""}`;
  if (!result.total) return <p className="text-sm text-muted-foreground">Nenhuma execução registrada.</p>;

  return (
    <div className="grid gap-4">
      {currentLog && (
        <section className="grid gap-2 rounded-lg border p-4">
          <h3 className="font-medium">Log da execução de {formatDateTime(currentLog.startedAt)}</h3>
          <p className="break-all text-xs text-muted-foreground">Executor {currentLog.runner} · Execução {currentLog.id}</p>
          {currentLog.error && <p className="text-sm text-destructive">{currentLog.error}</p>}
          {currentLog.log ? (
            <pre className="max-h-[65vh] overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 text-xs">{currentLog.log}</pre>
          ) : <p className="text-sm text-muted-foreground">Nenhum log registrado para esta execução.</p>}
        </section>
      )}
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-left text-sm">
          <thead className="bg-muted/40 text-muted-foreground">
            <tr>{["Início", "Status", "Agente / modelo", "Duração", "Entrada / saída", "Diagnóstico"].map((label) => (
              <th key={label} scope="col" className="px-3 py-2 font-medium">{label}</th>
            ))}</tr>
          </thead>
          <tbody className="divide-y">
            {result.runs.map((run) => (
              <tr key={run.id} className={run.id === currentLog?.id ? "bg-muted/40" : undefined}>
                <td className="px-3 py-3 whitespace-nowrap">{formatDateTime(run.startedAt)}</td>
                <td className="px-3 py-3">
                  <span className="flex items-center gap-1.5"><StatusIcon status={run.status} />{STATUS_META[run.status].label}</span>
                  {run.error && !logs && <p className="mt-1 text-xs text-muted-foreground">{run.error}</p>}
                </td>
                <td className="px-3 py-3">
                  <AgentBadge agent={run.agent} />
                  <span className="mt-1 block text-xs text-muted-foreground">{run.model ?? "Modelo não informado"}</span>
                </td>
                <td className="px-3 py-3 whitespace-nowrap">{run.finishedAt ? formatDuration(run.finishedAt.getTime() - run.startedAt.getTime()) : "Em execução"}</td>
                <td className="px-3 py-3 whitespace-nowrap">
                  {run.usage ? `${number.format(run.usage.input)} / ${number.format(run.usage.output)}` : "—"}
                  {run.planningUsage && <span className="block text-xs text-muted-foreground">
                    Plano: {number.format(run.planningUsage.input)} / {number.format(run.planningUsage.output)}
                  </span>}
                  {run.promptChars != null && <span className="block text-xs text-muted-foreground">{number.format(run.promptChars)} caracteres enviados</span>}
                </td>
                <td className="px-3 py-3">
                  <Link className="whitespace-nowrap underline underline-offset-4"
                    href={`/agents/${taskId}?section=logs&page=${result.page}&run=${run.id}`}>Ver log</Link>
                  <Link className="ml-3 whitespace-nowrap underline underline-offset-4"
                    href={`/agents/${taskId}?section=consumo&run=${run.id}`}>Consumo</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <nav aria-label="Páginas de execuções" className="flex flex-wrap items-center gap-4 text-sm">
        <span className="text-muted-foreground">Página {result.page} de {result.pages} · {result.total} execuções</span>
        {result.page > 1 && <Link href={url(result.page - 1)} className="underline underline-offset-4">Anterior</Link>}
        {result.page < result.pages && <Link href={url(result.page + 1)} className="underline underline-offset-4">Próxima</Link>}
      </nav>
    </div>
  );
}

const usageFields = [
  ["input", "Tokens de entrada"], ["output", "Tokens de saída"], ["cachedInput", "Entrada lida do cache"],
  ["cacheWrite", "Entrada gravada no cache"], ["reasoningOutput", "Tokens de raciocínio"],
] as const satisfies ReadonlyArray<[keyof TokenUsage, string]>;

export function TaskUsage({ rows, sessions }: {
  rows: Awaited<ReturnType<typeof sumVpsUsage>>;
  sessions: VpsSession[];
}) {
  if (!rows.length) return <p className="text-sm text-muted-foreground">O provedor ainda não informou tokens para as execuções desta tarefa.</p>;
  const format = (value: number) => number.format(value);
  return (
    <div className="grid gap-4">
      <p className="text-sm text-muted-foreground">Totais das execuções que informaram tokens. As leituras da cota da conta estão em <Link href="/agents/connections" className="underline underline-offset-4">Conexões</Link>.</p>
      <dl className="grid gap-2 sm:grid-cols-3 xl:grid-cols-5">
        {usageFields.map(([field, title]) => (
          <div key={field} className="rounded-lg border p-3">
            <dt className="text-sm text-muted-foreground">{title}</dt>
            <dd className="text-xl font-semibold tabular-nums">
              {rows.some((row) => row[field] !== null) ? format(rows.reduce((sum, row) => sum + Number(row[field] ?? 0), 0)) : "—"}
            </dd>
          </div>
        ))}
      </dl>
      <div className="grid divide-y rounded-lg border">
        {rows.map((row) => {
          const session = sessions.find(({ id }) => id === row.sessionId);
          if (!session) return null;
          return (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 p-3 text-sm" key={row.sessionId}>
              <AgentBadge agent={session.agent} />
              <Link href={`/agents/${session.taskId}?section=sessoes&session=${session.id}`} className="underline underline-offset-4">
                Sessão de {formatDateTime(session.createdAt)}
              </Link>
              <span className="text-muted-foreground">{row.runs} execuções com métricas · {format(Number(row.input))} entrada · {format(Number(row.output))} saída</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
