"use client";

import { BotIcon, ClipboardListIcon, Loader2Icon, RepeatIcon, SendIcon, UserIcon } from "lucide-react";
import { Fragment, useState, useTransition } from "react";
import { toast } from "sonner";

import { MarkdownPreview } from "@/components/markdown/markdown-preview";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { formatDateTime } from "@/lib/format";
import { sendTaskMessage } from "@/lib/tasks/actions";
import type { TaskMessageView, TaskView } from "@/lib/tasks/service";
import { cn } from "@/lib/utils";
import { resolveVpsCodexModel } from "@/vps-agents/model-policy.mjs";
import { sendVpsTaskMessage } from "@/lib/vps-agents/actions";
import { TASK_AGENT_LABELS, TASK_AGENTS, type TaskAgentId } from "@/lib/validations/task";

import { ModelField } from "./model-field";

function Bubble({
  role,
  title,
  meta,
  children,
}: {
  role: "user" | "agent" | "plan";
  title: string;
  meta?: string;
  children: React.ReactNode;
}) {
  const Icon = role === "user" ? UserIcon : role === "plan" ? ClipboardListIcon : BotIcon;
  return (
    <li className="flex gap-3">
      <span
        className={cn(
          "mt-0.5 grid size-7 shrink-0 place-content-center rounded-full",
          role === "user" ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground",
        )}
      >
        <Icon className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex flex-wrap items-baseline gap-x-2 text-xs">
          <span className="font-medium">{title}</span>
          {meta && <span className="text-muted-foreground">{meta}</span>}
        </div>
        {children}
      </div>
    </li>
  );
}

/** Conversa da tarefa: pedido, plano, respostas do agente e continuações; com caixa para continuar. */
export function TaskConversation({ task, onSent, vps, readOnly, hidePrompt }: {
  task: TaskView;
  onSent: () => void;
  vps?: { sessionId?: string; issue?: string; connected: Record<TaskAgentId, boolean> };
  readOnly?: boolean;
  hidePrompt?: boolean;
}) {
  const [text, setText] = useState("");
  const [model, setModel] = useState("");
  // Executor escolhido para a próxima mensagem; nulo = o da tarefa. Trocar abre uma sessão nova no outro agente.
  const [picked, setPicked] = useState<TaskAgentId | null>(null);
  const [loadContext, setLoadContext] = useState(true);
  const [pending, startTransition] = useTransition();

  const agentName = TASK_AGENT_LABELS[task.agent];
  const messages: TaskMessageView[] = task.messages ?? [];
  // Tarefas antigas (antes da conversa ser guardada): mostra o resumo/erro como resposta.
  const legacy = !hidePrompt && messages.length === 0 && (task.summary || task.error);
  const unreportedError = !readOnly && vps && task.status === "failed" && task.error &&
    (messages.length === 0 || messages.at(-1)?.role === "user");
  const finished = task.status !== "queued" && task.status !== "running";
  const agent = picked ?? task.agent;
  const switching = agent !== task.agent;
  const issue = vps
    ? vps.issue ?? (!vps.connected[agent] ? "Conecte o agente selecionado na aba Conexões." : undefined)
    : !switching && !task.hasSession
      ? "Esta execução não deixou sessão do agente para continuar. Troque de executor ou use Rodar de novo."
      : undefined;

  function pickAgent(next: TaskAgentId) {
    if (next === agent) return;
    setPicked(next === task.agent ? null : next);
    setModel(""); // os modelos são de cada agente
    setLoadContext(true);
  }

  function send() {
    const content = text.trim();
    if (!content || issue || pending) return;
    startTransition(async () => {
      const result = vps
        ? await sendVpsTaskMessage(task.id, { content, model, agent, sessionId: vps.sessionId })
        : await sendTaskMessage(task.id, { content, model, agent, loadContext: switching && loadContext });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      setText("");
      setPicked(null);
      setModel("");
      toast.success(switching ? `Enviado para o ${TASK_AGENT_LABELS[agent]}` : "Mensagem enviada", {
        description: !vps && task.runner ? `${task.runner} continua a conversa.` : undefined,
      });
      onSent();
    });
  }

  return (
    <div className="grid gap-4">
      <ol className="grid gap-4">
        {!hidePrompt && <Bubble role="user" title="Você" meta={formatDateTime(task.createdAt)}>
          <MarkdownPreview source={task.prompt} />
        </Bubble>}

        {messages.map((m, i) => {
          const prev = vps ? undefined : messages.slice(0, i).reverse().find((x) => x.agent);
          const switched = m.role === "user" && m.agent && prev?.agent && m.agent !== prev.agent;
          const who = TASK_AGENT_LABELS[m.agent ?? task.agent];
          return (
            <Fragment key={m.id}>
              {switched && (
                <li role="separator" className="flex items-center gap-3 text-xs text-muted-foreground">
                  <span className="h-px flex-1 bg-border" />
                  <span className="inline-flex items-center gap-1.5">
                    <RepeatIcon className="size-3" />
                    Executor trocado: {TASK_AGENT_LABELS[prev!.agent!]} → {TASK_AGENT_LABELS[m.agent!]}
                    {m.loadContext ? " · contexto carregado" : " · sem o contexto anterior"}
                  </span>
                  <span className="h-px flex-1 bg-border" />
                </li>
              )}
              {m.role === "plan" ? (
                <Bubble role="plan" title="Plano" meta={m.model ?? task.planModel ?? undefined}>
                  <details className="group rounded-lg border bg-muted/30">
                    <summary className="cursor-pointer px-3 py-2 text-sm text-muted-foreground select-none group-open:border-b">
                      Ver o plano
                    </summary>
                    <MarkdownPreview source={m.content} className="p-3" />
                  </details>
                </Bubble>
              ) : (
                <Bubble role={m.role} title={m.role === "user" ? "Você" : who} meta={[m.model, formatDateTime(m.createdAt)].filter(Boolean).join(" · ")}>
                  <MarkdownPreview
                    source={m.content}
                    className={cn(m.role === "agent" && "rounded-lg border bg-muted/30 p-3", m.content.startsWith("Falhou:") && "border-destructive/30 text-destructive")}
                  />
                </Bubble>
              )}
            </Fragment>
          );
        })}

        {legacy && (
          <Bubble role="agent" title={agentName}>
            <MarkdownPreview source={task.summary ?? task.error ?? ""} className="rounded-lg border bg-muted/30 p-3" />
          </Bubble>
        )}

        {unreportedError && !legacy && (
          <Bubble role="agent" title={agentName}>
            <MarkdownPreview source={task.error ?? ""} className="rounded-lg border border-destructive/30 p-3 text-destructive" />
          </Bubble>
        )}

        {!readOnly && (task.status === "running" || task.isFollowUp) && (
          <Bubble role="agent" title={agentName}>
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2Icon className="size-4 animate-spin" />
              {task.status === "running"
                ? `Trabalhando${!vps && task.runner ? ` em ${task.runner}` : ""}…`
                : vps ? "Continuação na fila da VPS." : `Na fila: ${task.runner ?? "a mesma máquina"} continua quando estiver com o projeto aberto.`}
            </p>
          </Bubble>
        )}
      </ol>

      {finished && !readOnly && (
        <div className="grid gap-2 rounded-xl border p-3">
          {switching && (
            <p className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs leading-relaxed">
              Trocar para o <b>{TASK_AGENT_LABELS[agent]}</b> abre uma <b>sessão nova</b>: ele não tem a memória da conversa com {agentName}.{" "}
              {loadContext
                ? "O contexto carregado leva o pedido, o plano, a conversa e o que já mudou no código."
                : "Sem o contexto, ele só recebe a sua mensagem (o código já feito continua na branch)."}
            </p>
          )}
          <Textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              // Enter envia; Shift+Enter quebra linha; não envia no meio de uma composição (acentos/IME).
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
            rows={3}
            placeholder="Continuar a conversa: peça ajustes, testes, explicações… (Enter envia, Shift+Enter quebra linha)"
            className="max-h-60 border-0 bg-transparent p-1 shadow-none focus-visible:ring-0 dark:bg-transparent"
            aria-label="Mensagem para o agente"
          />
          <div className="flex flex-wrap items-center gap-2">
            {!vps && <div role="radiogroup" aria-label="Executor desta mensagem" className="inline-flex gap-0.5 rounded-lg bg-muted p-0.5">
              {TASK_AGENTS.map((a) => (
                <Button
                  key={a}
                  type="button"
                  size="xs"
                  role="radio"
                  aria-checked={a === agent}
                  variant={a === agent ? "outline" : "ghost"}
                  onClick={() => pickAgent(a)}
                >
                  {TASK_AGENT_LABELS[a]}
                </Button>
              ))}
            </div>}
            <ModelField key={agent} agent={agent} value={model} onChange={setModel} compact
              ariaLabel="Modelo para esta mensagem" className="w-44" vps={!!vps}
              defaultLabel={vps ? task.execModel || (agent === "codex" ? resolveVpsCodexModel("") : undefined) : undefined} />
            {switching && (
              <label className="flex cursor-pointer items-center gap-2 text-xs">
                <Checkbox checked={loadContext} onCheckedChange={(checked) => setLoadContext(checked === true)} />
                Carregar contexto
              </label>
            )}
            <span className="text-xs text-muted-foreground">
              {vps ? (switching && !loadContext ? "Continua no checkout da tarefa." : "Usa o checkout e o histórico da tarefa.") : switching
                ? `Sessão nova no ${TASK_AGENT_LABELS[agent]}${task.runner ? `, em ${task.runner}` : ""}, na mesma branch.`
                : `Retoma a mesma sessão${task.runner ? ` em ${task.runner}` : ""}, na mesma branch.`}
            </span>
            <Button size="sm" className="ml-auto" disabled={pending || !!issue || !text.trim()} onClick={send}>
              {pending ? <Loader2Icon className="animate-spin" /> : <SendIcon />}
              Enviar
            </Button>
          </div>
          {issue && <p className="text-xs text-muted-foreground">{issue}</p>}
        </div>
      )}
    </div>
  );
}
