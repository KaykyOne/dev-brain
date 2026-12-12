"use client";

import { PlusIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition, type FormEvent } from "react";

import Link from "next/link";
import { ResourceFields, readResourceFields } from "@/components/agents/vps-settings-form";
import { defaultVpsSettings, type VpsSettings } from "@/lib/validations/vps-execution";
import { ModelField } from "@/components/tasks/model-field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { TASK_AGENT_LABELS, TASK_AGENTS, type TaskAgentId } from "@/lib/validations/task";
import { queueVpsTask } from "@/lib/vps-agents/actions";

const selectClass = "h-8 w-full rounded-lg border border-input bg-background px-2.5 text-sm focus-visible:outline-2 focus-visible:outline-ring";

export function NewVpsTaskDialog({ projects, connected, reason, presets }: {
  projects: { slug: string; name: string; issue: string | null; repos: { folder: string; repository: string }[] }[];
  reason?: string;
  presets: Record<string, VpsSettings | null>;
  connected: Record<TaskAgentId, boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string>();
  const [pending, startTransition] = useTransition();
  const prefix = useId();
  const router = useRouter();
  const [selectedSlug, setSelectedSlug] = useState("");
  const project = projects.find(({ slug }) => slug === selectedSlug) ?? projects.find(({ issue }) => !issue);
  const agents = TASK_AGENTS.filter((agent) => connected[agent]);
  const [selectedAgent, setSelectedAgent] = useState<TaskAgentId>();
  const [modelChoice, setModelChoice] = useState<{ agent: TaskAgentId; value: string }>();
  const [planner, setPlanner] = useState("");
  const [planFirst, setPlanFirst] = useState(false);
  const agent = selectedAgent && connected[selectedAgent] ? selectedAgent : agents[0] ?? "claude";
  const model = modelChoice?.agent === agent ? modelChoice.value : "";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const limits = readResourceFields(form);
    if (!limits.success) { setError("Confira os limites da tarefa."); return; }
    const fields = Object.fromEntries(form);
    setError(undefined);
    startTransition(async () => {
      try {
        const result = await queueVpsTask({ ...fields, execModel: model, planFirst, planModel: planner, limits: limits.data });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        setOpen(false);
        router.replace(`/agents/${result.data.id}`);
      } catch {
        setError("Não foi possível salvar a tarefa. Tente novamente.");
      }
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (pending) return;
        setError(undefined);
        setOpen(value);
      }}
    >
      <DialogTrigger render={<Button disabled={!!reason} aria-describedby={reason ? "vps-new-task-status" : undefined} title={reason} />}>
        <PlusIcon /> Nova tarefa
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Nova tarefa na VPS</DialogTitle>
          <DialogDescription>Escolha o projeto, o agente e o modelo que vai executar a tarefa.</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="grid gap-4">
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor={`${prefix}-project`}>Projeto</Label>
              <select id={`${prefix}-project`} name="project" className={selectClass} value={project?.slug ?? ""} onChange={(event) => setSelectedSlug(event.target.value)} required>
                {projects.map((project) => <option key={project.slug} value={project.slug}>{project.name}{project.issue ? " (indisponível)" : ""}</option>)}
              </select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`${prefix}-agent`}>Agente</Label>
              <select id={`${prefix}-agent`} name="agent" className={selectClass} value={agent} required
                onChange={(event) => {
                  setSelectedAgent(event.target.value as TaskAgentId);
                  setModelChoice(undefined);
                  setPlanner("");
                }}>
                {agents.map((agent) => <option key={agent} value={agent}>{TASK_AGENT_LABELS[agent]}</option>)}
              </select>
            </div>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${prefix}-model`}>Modelo de execução</Label>
            <ModelField key={agent} id={`${prefix}-model`} agent={agent} value={model}
              onChange={(value) => setModelChoice({ agent, value })} className="w-full" vps
              defaultLabel={planFirst ? (agent === "codex" ? "GPT-5.6 Luna" : "Haiku") : undefined} />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={planFirst} onChange={(event) => setPlanFirst(event.target.checked)} />
            Usar um modelo separado para planejar
          </label>
          {planFirst && (
            <div className="grid gap-1.5">
              <Label htmlFor={`${prefix}-planner`}>Modelo de raciocínio</Label>
              <ModelField key={`plan-${agent}`} id={`${prefix}-planner`} agent={agent} value={planner} onChange={setPlanner}
                defaultLabel="Selecione o modelo" vps />
            </div>
          )}
          <details key={project?.slug} className="grid rounded-lg border p-3">
            <summary className="cursor-pointer text-sm font-medium">Limites e Python</summary>
            <div className="mt-3 grid gap-2">
              <ResourceFields prefix={prefix} initial={(project && presets[project.slug]) || defaultVpsSettings} />
              {project && <Link href={`/projects/${project.slug}?tab=settings`} className="text-xs underline underline-offset-4">Configurar prompts do projeto</Link>}
            </div>
          </details>
          {project?.issue && <p role="status" className="text-sm text-destructive">{project.issue}</p>}
          {!!project?.repos.length && !project.issue && (
            <div className="grid gap-1.5">
              <Label htmlFor={`${prefix}-target`}>Repositório alvo</Label>
              <select key={project.slug} id={`${prefix}-target`} name="target" className={selectClass}>
                <option value="">Projeto inteiro</option>
                {project.repos.map(({ folder, repository }) => <option key={folder} value={folder}>{folder} · {repository}</option>)}
              </select>
            </div>
          )}
          <div className="grid gap-1.5">
            <Label htmlFor={`${prefix}-title`}>Título</Label>
            <Input id={`${prefix}-title`} name="title" maxLength={200} required />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${prefix}-prompt`}>O que o agente deve fazer?</Label>
            <Textarea id={`${prefix}-prompt`} name="prompt" rows={5} maxLength={50_000} required />
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="submit" disabled={pending || !!project?.issue || (planFirst && !planner)}>{pending ? "Salvando…" : "Adicionar à fila"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
