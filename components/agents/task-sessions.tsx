import Link from "next/link";

import { MarkdownPreview } from "@/components/markdown/markdown-preview";
import { AgentBadge } from "@/components/tasks/task-meta";
import { formatDateTime } from "@/lib/format";
import type { TaskView } from "@/lib/tasks/service";
import type { readVpsSession, VpsSession } from "@/lib/vps-agents/history";
import type { TaskAgentId } from "@/lib/validations/task";

import { NewConversationDialog } from "./new-conversation-dialog";
import { SessionBadge } from "./task-history";
import { VpsTaskConversation } from "./vps-task-conversation";

type Connected = Record<TaskAgentId, boolean>;
type SessionDetail = Awaited<ReturnType<typeof readVpsSession>>;

function SessionTranscript({ task, session, detail, connected, issue, readOnly }: {
  task: TaskView; session: VpsSession; detail: NonNullable<SessionDetail>; connected: Connected; issue?: string; readOnly?: boolean;
}) {
  return (
    <div className="grid min-w-0 gap-4">
      {detail.compactedContext && (
        <details className="rounded-lg border bg-muted/30 p-3">
          <summary className="cursor-pointer text-sm font-medium">Contexto compactado</summary>
          <MarkdownPreview source={detail.compactedContext} className="mt-3 border-t pt-3" />
        </details>
      )}
      <VpsTaskConversation task={{ ...task, agent: session.agent, execModel: session.model,
        messages: detail.messages, error: task.agent === session.agent ? task.error : null, summary: null }}
        sessionId={session.id} connected={connected} issue={issue} hidePrompt={!!detail.compactedContext || session.status === "compacting"}
        readOnly={readOnly} />
    </div>
  );
}

export function ActiveConversation({ task, session, detail, connected, issue }: {
  task: TaskView; session?: VpsSession; detail: SessionDetail; connected: Connected; issue?: string;
}) {
  if (!session || !detail) return <VpsTaskConversation task={task} connected={connected} issue={issue} readOnly />;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <AgentBadge agent={session.agent} />
        <SessionBadge status={session.status} />
        {session.model && <span className="text-xs text-muted-foreground">{session.model}</span>}
        {session.legacy && <Link href={`/agents/${task.id}?section=sessoes`} className="text-sm underline underline-offset-4">Abrir Sessões para continuar</Link>}
      </div>
      <SessionTranscript task={task} session={session} detail={detail} connected={connected} issue={issue} readOnly={session.legacy} />
      {issue && session.legacy && <p className="text-sm text-muted-foreground">{issue}</p>}
    </>
  );
}

export function TaskSessions({ task, sessions, selected, detail, source, issue, connected }: {
  task: TaskView; sessions: VpsSession[]; selected?: VpsSession; detail: SessionDetail; source?: VpsSession; issue?: string; connected: Connected;
}) {
  if (!sessions.length) return <p className="text-sm text-muted-foreground">A primeira execução abrirá uma sessão para esta tarefa.</p>;
  return (
    <div className="grid min-w-0 gap-4">
      {source && <NewConversationDialog key={source.id} taskId={task.id} sessionId={source.id} agent={source.agent} connected={connected} issue={issue} />}
      <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(16rem,24rem)_minmax(0,1fr)]">
        <ul className="grid content-start divide-y overflow-hidden rounded-lg border">
          {sessions.map((session) => (
            <li key={session.id}>
              <Link href={`/agents/${task.id}?section=sessoes&session=${session.id}`} aria-current={selected?.id === session.id ? "page" : undefined}
                className="grid gap-2 p-3 text-sm hover:bg-muted/60 aria-[current=page]:bg-muted">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <AgentBadge agent={session.agent} />
                  <SessionBadge status={session.status} />
                </div>
                <span>{formatDateTime(session.createdAt)} · {session.model ?? "Modelo não informado"}</span>
                {session.legacy && <span className="text-xs text-muted-foreground">Histórico anterior à persistência</span>}
              </Link>
            </li>
          ))}
        </ul>
        {selected && detail && (
          <section className="grid min-w-0 content-start gap-4 rounded-lg border p-4">
            <div className="grid gap-1 text-sm">
              <h3 className="font-medium">Sessão de {formatDateTime(selected.createdAt)}</h3>
              <p className="break-all text-muted-foreground">Identificador <code>{selected.nativeId ?? selected.id}</code>{!selected.nativeId && " (DevBrain)"}</p>
              {selected.lastInteractionAt && <p className="text-muted-foreground">Última interação em {formatDateTime(selected.lastInteractionAt)}</p>}
              {selected.error && <p role="status" className="text-destructive">{selected.error}</p>}
              {selected.status === "active" && <Link href={`/agents/${task.id}?section=conversa`} className="w-fit underline underline-offset-4">Abrir conversa ativa</Link>}
            </div>
            {selected.status !== "compacting" && (!selected.error || detail.messages.length > 0) && (
              <SessionTranscript task={task} session={selected} detail={detail} connected={connected} readOnly />
            )}
          </section>
        )}
      </div>
    </div>
  );
}
