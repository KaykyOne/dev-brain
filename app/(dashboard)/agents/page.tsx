import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { z } from "zod";

import { AgentsIndexHeader } from "@/components/agents/agents-index-header";
import { NewVpsTaskDialog } from "@/components/agents/new-vps-task-dialog";
import { RefreshVpsTasks, VpsTaskDuration } from "@/components/agents/task-controls";
import { AgentBadge, STATUS_META, StatusIcon } from "@/components/tasks/task-meta";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { db } from "@/db";
import { projects as projectTable } from "@/db/schema";
import { eq } from "drizzle-orm";
import { getCurrentUser } from "@/lib/auth/dal";
import { hasActiveTasks, listTasks, type TaskView } from "@/lib/tasks/service";
import { getVpsTaskAvailability } from "@/lib/vps-agents/projects";

function taskStatusLabel(task: TaskView) {
  if (task.status === "failed" && task.error?.startsWith("Orçamento de tokens atingido")) return "Pausada por orçamento";
  return task.status === "done" && !task.committed ? "Concluída sem alterações" : STATUS_META[task.status].label;
}

export const metadata: Metadata = { title: "Agentes" };

export default function AgentsPage({ searchParams }: PageProps<"/agents">) {
  return (
    <>
      <AgentsIndexHeader />
      <Suspense fallback={<Skeleton className="h-40 w-full" />}>
        <AgentTasks searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function AgentTasks({ searchParams }: Pick<PageProps<"/agents">, "searchParams">) {
  const user = await getCurrentUser();
  const params = await searchParams;
  const id = z.uuid().safeParse(params.task);
  if (id.success) redirect(`/agents/${id.data}`);
  const [tasks, { projects, worker }, presets] = await Promise.all([
    listTasks(user.id, { destination: "vps" }),
    getVpsTaskAvailability(user.id),
    db.select({ slug: projectTable.slug, settings: projectTable.vpsSettings }).from(projectTable).where(eq(projectTable.ownerId, user.id)),
  ]);
  const running = tasks.find(({ status }) => status === "running");
  const hasProject = projects.some(({ issue }) => !issue);
  const reason = !worker.online ? "Executor da VPS offline."
    : !worker.agents.codex && !worker.agents.claude ? "Conecte um agente na aba Conexões."
    : !projects.length ? "Cadastre ou ative um projeto."
    : !hasProject ? "Nenhum projeto disponível na VPS. Confira os motivos abaixo." : undefined;
  return (
    <section className="grid gap-4" aria-label="Tarefas da VPS">
      <RefreshVpsTasks active={hasActiveTasks(tasks) || !!reason} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p id="vps-new-task-status" className="text-sm text-muted-foreground">
          {reason ?? (running ? `${STATUS_META.running.label} · ${running.title}` : "Executor da VPS online.")}{" "}
          {worker.online && !worker.agents.codex && !worker.agents.claude && (
            <Link href="/agents/connections" className="underline underline-offset-4">Abrir Conexões</Link>
          )}
          {!projects.length && <Link href="/projects" className="underline underline-offset-4">Abrir Projetos</Link>}
        </p>
        <NewVpsTaskDialog presets={Object.fromEntries(presets.map(({ slug, settings }) => [slug, settings]))} projects={projects} connected={worker.agents} reason={reason} />
      </div>
      {worker.online && !hasProject && !!projects.length && (
        <ul className="grid gap-2 rounded-lg border p-3 text-sm">
          {projects.map(({ name, slug, issue }) => (
            <li key={slug}>
              <Link href={`/settings/github?project=${slug}`} className="font-medium underline underline-offset-4">{name}</Link>
              <span className="text-muted-foreground"> · {issue}</span>
            </li>
          ))}
        </ul>
      )}

      <Card size="sm">
        <CardHeader>
          <CardTitle>Fila da VPS</CardTitle>
        </CardHeader>
        <CardContent>
          {tasks.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhuma tarefa na fila da VPS.</p>
          ) : (
            <ul className="divide-y">
              {tasks.map((task) => (
                <li key={task.id}>
                  <Link
                    href={`/agents/${task.id}`}
                    className="flex gap-3 rounded-lg p-2.5 hover:bg-muted"
                  >
                    <StatusIcon status={task.status} className="mt-0.5" />
                    <div className="grid min-w-0 gap-1">
                      <span className="truncate text-sm font-medium">{task.title}</span>
                      <span className="text-xs text-muted-foreground">
                        {task.projectName} · {taskStatusLabel(task)}
                        {task.status === "running" && task.startedAt && <VpsTaskDuration startedAt={task.startedAt} />}
                      </span>
                      <div><AgentBadge agent={task.agent} /></div>
                      {task.status === "running" && task.activity && (
                        <span className="truncate text-xs text-muted-foreground">{task.activity.detail}</span>
                      )}
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

    </section>
  );
}

