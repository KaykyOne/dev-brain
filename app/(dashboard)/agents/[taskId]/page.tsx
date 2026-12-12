import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { ArrowLeftIcon } from "lucide-react";
import { z } from "zod";

import { TaskArtifacts } from "@/components/agents/task-artifacts";
import { InterruptVpsTask, RefreshVpsTasks, VpsTaskDuration } from "@/components/agents/task-controls";
import { TaskResources } from "@/components/agents/task-resources";
import { TaskRunHistory, TaskUsage } from "@/components/agents/task-history";
import { ActiveConversation, TaskSessions } from "@/components/agents/task-sessions";
import { MarkdownPreview } from "@/components/markdown/markdown-preview";
import { PageHeader } from "@/components/shared/page-header";
import { AgentBadge, BranchBadge, STATUS_META, StatusIcon } from "@/components/tasks/task-meta";
import { Skeleton } from "@/components/ui/skeleton";
import { getCurrentUser } from "@/lib/auth/dal";
import { formatDateTime } from "@/lib/format";
import { getTask, type TaskView } from "@/lib/tasks/service";
import { githubProjectBindings } from "@/lib/vps-agents/github";
import { listVpsRuns, listVpsSessions, readVpsRunLog, readVpsRunResources, readVpsSession, sumVpsUsage } from "@/lib/vps-agents/history";
import { listTaskPublications } from "@/lib/vps-agents/project-work";
import { getVpsTaskAvailability } from "@/lib/vps-agents/projects";
import { getVpsWorkerStatus } from "@/lib/vps-agents/worker";

const sections = {
  geral: "Visão geral",
  conversa: "Conversa",
  execucoes: "Execuções",
  sessoes: "Sessões",
  logs: "Logs",
  artefatos: "Alterações e PRs",
  consumo: "Consumo",
};
const keys = Object.keys(sections) as Array<keyof typeof sections>;
const selection = z.enum(keys);

export const metadata: Metadata = { title: "Tarefa da VPS" };

export default function VpsTaskPage(props: PageProps<"/agents/[taskId]">) {
  return (
    <Suspense fallback={<Skeleton className="h-40 w-full" />}>
      <TaskWorkspace {...props} />
    </Suspense>
  );
}

async function TaskWorkspace({ params, searchParams }: PageProps<"/agents/[taskId]">) {
  const [user, { taskId }, query] = await Promise.all([getCurrentUser(), params, searchParams]);
  if (!z.uuid().safeParse(taskId).success) notFound();
  const task = await getTask(user.id, taskId, "vps", false);
  if (!task) notFound();
  const section = selection.safeParse(query.section).data ?? "geral";
  const busy = task.status === "running" || task.status === "queued";

  return (
    <div className="grid min-w-0 gap-5">
      <RefreshVpsTasks active={busy} />
      <Link href="/agents" className="flex w-fit items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeftIcon className="size-4" /> Agentes
      </Link>
      <PageHeader title={task.title} description={task.projectName}
        actions={busy ? <InterruptVpsTask id={task.id} queued={task.status === "queued"} requested={task.cancelRequested} /> : undefined} />
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="flex items-center gap-1.5">
          <StatusIcon status={task.status} />
          {task.status === "failed" && task.error?.startsWith("Orçamento de tokens atingido") ? "Pausada por orçamento"
            : task.status === "done" && !task.committed ? "Concluída sem alterações" : STATUS_META[task.status].label}
          {task.status === "running" && task.startedAt && <VpsTaskDuration startedAt={task.startedAt} />}
        </span>
        <AgentBadge agent={task.agent} />
        {task.vpsBranchName && <BranchBadge task={{ ...task, resultBranch: task.vpsBranchName }} />}
      </div>
      <nav aria-label="Seções da tarefa" className="flex gap-1 overflow-x-auto border-b">
        {keys.map((key) => (
          <Link key={key} href={`/agents/${task.id}${key === "geral" ? "" : `?section=${key}`}`}
            aria-current={section === key ? "page" : undefined}
            className="border-b-2 border-transparent px-3 py-2 text-sm font-medium whitespace-nowrap text-muted-foreground hover:text-foreground aria-[current=page]:border-primary aria-[current=page]:text-foreground">
            {sections[key]}
          </Link>
        ))}
      </nav>
      <section className="grid min-w-0 gap-4" aria-labelledby="task-section">
        <h2 id="task-section" className="text-lg font-semibold">{sections[section]}</h2>
        <TaskSection ownerId={user.id} task={task} section={section} query={query} busy={busy} />
      </section>
    </div>
  );
}

async function TaskSection({ ownerId, task, section, query, busy }: {
  ownerId: string; task: TaskView; section: keyof typeof sections; query: Record<string, string | string[] | undefined>; busy: boolean;
}) {
  const taskId = task.id;
  if (section === "geral") return <TaskOverview task={task} />;
  if (section === "artefatos") {
    const [worker, publications, bindings] = await Promise.all([
      getVpsWorkerStatus(ownerId), listTaskPublications(ownerId, taskId), githubProjectBindings(ownerId, true),
    ]);
    const issue = !worker.online ? "Executor da VPS offline." : !worker.projectWork ? "Atualize o executor da VPS." : undefined;
    return <TaskArtifacts task={task} publications={publications} workerIssue={issue}
      filesIssue={issue ?? (!worker.repositoryFiles ? "Atualize o executor da VPS para baixar arquivos." : undefined)}
      publishingBindings={bindings.filter(({ profileId }) => profileId).map(({ id }) => id)} />;
  }
  if (section === "execucoes" || section === "logs") {
    const page = typeof query.page === "string" && /^[1-9]\d{0,8}$/.test(query.page) ? Number(query.page) : 1;
    const history = await listVpsRuns(ownerId, taskId, page);
    const requested = z.uuid().safeParse(query.run).data;
    const runId = requested ?? history.runs[0]?.id;
    const currentLog = section === "logs" && runId ? await readVpsRunLog(ownerId, taskId, runId) : undefined;
    return <TaskRunHistory taskId={taskId} result={history} logs={section === "logs"} currentLog={currentLog} />;
  }
  if (section === "consumo") {
    const [sessions, rows, history] = await Promise.all([listVpsSessions(ownerId, taskId), sumVpsUsage(ownerId, taskId), listVpsRuns(ownerId, taskId, 1)]);
    const runId = z.uuid().safeParse(query.run).data ?? history.runs[0]?.id;
    const resource = runId ? await readVpsRunResources(ownerId, taskId, runId) : undefined;
    return (
      <>
        <div className="grid gap-3 rounded-lg border p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-medium">CPU e memória da execução</h3>
            <Link className="text-sm underline underline-offset-4" href={`/agents/${taskId}?section=execucoes`}>Escolher execução</Link>
          </div>
          <TaskResources samples={resource?.samples ?? []} limits={resource?.limits ?? null} />
        </div>
        <TaskUsage rows={rows} sessions={sessions} />
      </>
    );
  }

  const [sessions, { worker, projects }] = await Promise.all([listVpsSessions(ownerId, taskId), getVpsTaskAvailability(ownerId)]);
  const source = sessions.find(({ status }) => status === "active") ?? sessions.find(({ status }) => status === "archived");
  const starting = sessions.find(({ status }) => status === "starting");
  const active = starting ?? source;
  const project = projects.find(({ slug }) => slug === task.project);
  const commonIssue = !worker.online ? "Executor da VPS offline."
    : !worker.followUps ? "Atualize o executor da VPS para continuar a conversa."
    : !project ? "Projeto indisponível na VPS." : project.issue ?? undefined;
  const compacting = sessions.some(({ status }) => status === "compacting");

  if (section === "sessoes") {
    const requested = sessions.find(({ id }) => id === query.session);
    const selected = requested ?? active ?? sessions[0];
    const detail = selected ? await readVpsSession(ownerId, taskId, selected.id) : null;
    const issue = commonIssue ?? (busy ? "Aguarde a execução atual terminar." : compacting ? "Já existe uma conversa sendo preparada."
      : !Object.values(worker.agents).some(Boolean) ? "Conecte um agente na aba Conexões." : undefined);
    return <TaskSessions task={task} sessions={sessions} selected={selected} detail={detail} source={source} issue={issue} connected={worker.agents} />;
  }

  const detail = active ? await readVpsSession(ownerId, taskId, active.id) : null;
  const issue = commonIssue ?? (compacting ? "O DeepSeek está preparando a próxima conversa."
    : !active?.nativeId && !(task.vpsSettings && task.status === "failed" && active?.status === "active") ? "Use Nova conversa com contexto na aba Sessões para retomar esta tarefa."
    : !worker.agents[active.agent] ? "Reconecte o agente na aba Conexões." : undefined);
  return <ActiveConversation task={task} session={active} detail={detail} connected={worker.agents} issue={issue} />;
}

function TaskOverview({ task }: { task: TaskView }) {
  const fields = [
    ["Criada em", formatDateTime(task.createdAt)],
    ["Modelo de execução", task.execModel ?? "Padrão da CLI"],
    ...(task.planFirst ? [["Modelo de raciocínio", task.planModel ?? "Padrão da CLI"]] : []),
    ["Branch base", task.baseBranch ?? "Padrão do repositório"],
    ["Última execução", task.startedAt ? formatDateTime(task.startedAt) : "Aguardando"],
  ];
  return (
    <>
      <dl className="grid gap-3 rounded-lg border p-4 sm:grid-cols-2 xl:grid-cols-4">
        {fields.map(([label, value]) => <div key={label}><dt className="text-xs text-muted-foreground">{label}</dt><dd className="break-all text-sm font-medium">{value}</dd></div>)}
      </dl>
      {task.error && <p className="rounded-lg border border-destructive/30 p-3 text-sm text-destructive">{task.error}</p>}
      {task.activity && (task.status === "running" || task.status === "queued") && <p role="status" className="text-sm text-muted-foreground">{task.activity.detail}</p>}
      <div className="grid min-w-0 gap-2 rounded-lg border p-4">
        <h3 className="text-sm font-medium">Pedido original</h3>
        <MarkdownPreview source={task.prompt} />
      </div>
    </>
  );
}
