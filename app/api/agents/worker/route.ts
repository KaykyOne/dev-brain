import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { defaultVpsSettings } from "@/lib/validations/vps-execution";
import { z } from "zod";

import { db } from "@/db";
import { projects as projectTable } from "@/db/schema";
import { DEFAULT_VPS_PROMPT } from "@/lib/vps-agents/instructions";
import { env } from "@/lib/env";
import { SLUG_PATTERN } from "@/lib/slug";
import { jsonError, readJson } from "@/lib/tasks/auth";
import { claimNextTask, reportProgress } from "@/lib/tasks/service";
import { agentUsageWorkerAction } from "@/lib/validations/agent-usage";
import { TASK_AGENTS, taskProgressSchema } from "@/lib/validations/task";
import { projectWorkWorkerAction } from "@/lib/validations/vps-project-work";
import { claimConnection, exchangeConnection, workerConnectionAction } from "@/lib/vps-agents/connections";
import { taskContext, workerContextAction } from "@/lib/vps-agents/context";
import { claimGithubWork, githubProjectBindings, githubWorkerAction, groupGithubBindings, isReadyGithubProject, updateGithubWork } from "@/lib/vps-agents/github";
import { claimProjectWork, completeProjectWork } from "@/lib/vps-agents/project-work";
import { claimAgentUsage, completeAgentUsage } from "@/lib/vps-agents/usage";
import { readWorkspaceFiles, workspaceProjectsWithFiles } from "@/lib/vps-agents/workspace-files";
import { getVpsAllocation, recordVpsHostSample } from "@/lib/vps-agents/host";
import { vpsHostSampleSchema } from "@/lib/validations/vps-host";
import { authenticateVpsWorker, recordVpsWorkerStatus } from "@/lib/vps-agents/worker";

const schema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("poll"),
    runner: z.string().min(1).max(100),
    agents: z.object({ codex: z.boolean(), claude: z.boolean() }),
    projects: z.array(z.string().max(100).regex(SLUG_PATTERN)).max(50),
    claim: z.boolean(),
    connections: z.boolean().optional(),
    github: z.boolean().optional(),
    workspace: z.boolean().optional(),
    usage: z.boolean().optional(),
    projectWork: z.boolean().optional(),
    repositoryFiles: z.boolean().optional(),
    taskDiff: z.boolean().optional(),
    taskContext: z.boolean().optional(),
    nativeSessions: z.boolean().optional(),
    publicationDrafts: z.boolean().optional(),
    executionV2: z.boolean().optional(),
    hostMonitoring: z.boolean().optional(),
    namedBranches: z.boolean().optional(),
    staticReview: z.boolean().optional(),
    readProjectWork: z.boolean().optional(),
  }),
  z.object({ action: z.literal("progress"), id: z.uuid(), progress: taskProgressSchema }),
  workerConnectionAction,
  githubWorkerAction,
  agentUsageWorkerAction,
  projectWorkWorkerAction,
  workerContextAction,
  z.object({ action: z.literal("hostSample"), sample: vpsHostSampleSchema }),
]);

export async function POST(request: Request) {
  const owner = await authenticateVpsWorker(request);
  if (!owner) return jsonError(401, "Executor não autorizado.");

  const parsed = schema.safeParse(await readJson(request));
  if (!parsed.success) return jsonError(400, "Dados inválidos.");
  const input = parsed.data;
  if (input.action === "hostSample") {
    await recordVpsHostSample(owner.id, input.sample);
    return NextResponse.json({ ok: true });
  }
  if (input.action === "taskContext") {
    const context = await taskContext(owner.id, input);
    return context ? NextResponse.json(context) : jsonError(409, "Contexto da tarefa indisponível.");
  }
  if (input.action === "projectWorkResult") {
    await completeProjectWork(owner.id, input);
    return NextResponse.json({ ok: true });
  }
  if (input.action === "agentUsage") {
    await completeAgentUsage(owner.id, input.agent, input.id, input.sample);
    return NextResponse.json({ ok: true });
  }
  if (input.action === "githubProfile" || input.action === "githubRepository") {
    return NextResponse.json({ active: await updateGithubWork(owner.id, input) });
  }
  if (input.action === "connection") {
    return NextResponse.json(await exchangeConnection(owner.id, input), { headers: { "Cache-Control": "no-store" } });
  }

  if (input.action === "progress") {
    const result = await reportProgress(owner.id, input.id, input.progress, "vps");
    return result ? NextResponse.json(result) : jsonError(409, "Execução indisponível.");
  }

  const bindings = await githubProjectBindings(owner.id);
  const managed = new Set(bindings.map(({ slug }) => slug));
  const unsupported = new Set(input.workspace ? [] : (await workspaceProjectsWithFiles(owner.id)).map(({ slug }) => slug));
  const groups = groupGithubBindings(bindings);
  const github = input.github
    ? [...groups].filter(([slug, items]) => !unsupported.has(slug) && items.every((item) =>
      isReadyGithubProject(item) && (item.profileId || input.repositoryFiles))
      && (input.workspace || items.length === 1))
    : [];
  const projects = [...new Set([
    ...input.projects.filter((slug) => env.VPS_AGENT_PROJECTS.includes(slug) && !managed.has(slug) && !unsupported.has(slug)),
    ...github.map(([slug]) => slug),
  ])];
  const agents = TASK_AGENTS.filter((agent) => input.agents[agent]);
  await recordVpsWorkerStatus(owner.id, input.agents, projects, !!input.workspace, !!input.projectWork,
    !!input.nativeSessions, !!input.staticReview, !!input.repositoryFiles);
  if (input.claim && input.connections) {
    const connection = await claimConnection(owner.id, input.runner);
    if (connection) return NextResponse.json({ task: null, connection });
  }
  if (input.usage) {
    const usage = await claimAgentUsage(owner.id, agents);
    if (usage.length) return NextResponse.json({ task: null, usage });
  }
  if (input.claim && input.github) {
    const githubWork = await claimGithubWork(owner.id, input.runner, !!input.repositoryFiles);
    if (githubWork) return NextResponse.json({ task: null, githubWork });
  }
  if (input.projectWork && (input.claim || input.readProjectWork)) {
    const projectWork = await claimProjectWork(owner.id, input.runner, !input.claim, !!input.taskDiff, !!input.namedBranches, !!input.repositoryFiles);
    if (projectWork) return NextResponse.json({ task: null, projectWork });
  }
  if (!(input.claim && input.staticReview && input.nativeSessions && input.hostMonitoring && projects.length && agents.length)) {
    return NextResponse.json({ task: null });
  }
  const allocation = await getVpsAllocation(owner.id);
  const task = await claimNextTask(owner.id, projects, input.runner, "vps", agents, true, true, !!input.publicationDrafts, !!input.executionV2);
  if (!task) return NextResponse.json({ task: null });
  const { id, agent, project, nativeRun } = task;
  const resuming = !!nativeRun?.nativeId;
  const [settings] = await db.select({ prompt: projectTable.vpsPrompt, execution: projectTable.vpsSettings }).from(projectTable)
    .where(and(eq(projectTable.ownerId, owner.id), eq(projectTable.slug, project))).limit(1);
  const repos = github.find(([slug]) => slug === project)?.[1] ?? [];
  const workspace = input.workspace ? { repos, files: task.vpsWorkspace ? [] : await readWorkspaceFiles(owner.id, project) } : undefined;
  return NextResponse.json({ task: { id, agent, project, nativeRun, workspace, allocation, vpsSettings: input.executionV2 ? (task.vpsSettings ?? settings?.execution ?? defaultVpsSettings) : undefined, planningModel: task.planFirst ? task.planModel : undefined,
    plan: resuming ? undefined : task.plan, publicationDraft: task.publicationDraft, publicationRevision: task.publicationRevision,
    ...(resuming ? {} : { prompt: nativeRun?.context ? undefined : task.prompt, instructions: settings?.prompt || DEFAULT_VPS_PROMPT }),
    savedWorkspace: task.vpsWorkspace, vpsBranchName: task.vpsBranchName, resultBranch: task.resultBranch, changedRepositories: task.changedRepositories,
    context: input.taskContext === true, github: input.workspace ? undefined : repos[0] } });
}
