import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { validVpsBranchName } from "./branch-name.mjs";
import { createActivity, executionFailure } from "./activity.mjs";
import { startContextRelay } from "./context-relay.mjs";
import { nativeAuthCommand, runConnection } from "./connections.mjs";
import { agentNames, runContainer, runDocker, workspaceVolume, sessionSubpath } from "./docker.mjs";
import { resolveVpsCodexModel } from "./model-policy.mjs";
import { prepareGithubCheckout, runGithubWork } from "./github.mjs";
import { createWorkspaceCommit, workspaceCommitTool } from "./workspace-commit.mjs";
import { collectWorkspaceResults, nameWorkspaceBranches, prepareWorkspace, restoreWorkspace } from "./workspace.mjs";
import { prDraftInstructions } from "./pr-prompt.mjs";
import { runProjectWork } from "./project-work.mjs";
import { readAgentUsage } from "./usage.mjs";

const env = process.env;
const config = {
  cpus: env.VPS_AGENT_CPUS ?? "1",
  memory: env.VPS_AGENT_RAM ?? "2g",
  seconds: env.VPS_AGENT_TIMEOUT_SECONDS ?? "1800",
};
const codex = ["codex", "-c", 'cli_auth_credentials_store="file"'];
const runner = `vps-${randomUUID()}`;
const pollMs = 5000;
let stopping = false;

function validateLimits() {
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(config.cpus) || Number(config.cpus) <= 0
    || !/^[1-9]\d*[kmg]$/i.test(config.memory)
    || !/^\d+$/.test(config.seconds) || Number(config.seconds) < 60 || Number(config.seconds) > 7200) {
    throw new Error("Verifique os limites VPS_AGENT_CPUS, VPS_AGENT_RAM e VPS_AGENT_TIMEOUT_SECONDS.");
  }
}

async function api(body) {
  const url = new URL(env.VPS_AGENT_URL);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) {
    throw new Error("VPS_AGENT_URL precisa de HTTPS ou de um endereço local.");
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/agents/worker`;
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.VPS_AGENT_WORKER_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (response.status === 409 && body.action === "progress") return null;
  if (!response.ok) throw new Error(`DevBrain respondeu HTTP ${response.status}.`);
  return response.json();
}

async function availableProjects() {
  const root = await realpath(env.VPS_AGENT_WORKSPACES_DIR).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!root) return new Map();
  const configured = [...new Set((env.VPS_AGENT_PROJECTS ?? "").split(",").map((slug) => slug.trim()).filter(Boolean))];
  if (configured.length > 50) throw new Error("Configure no máximo 50 projetos no executor.");
  const available = new Map();
  for (const slug of configured) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) continue;
    const path = join(root, slug);
    try {
      // Um slug precisa apontar para um checkout dedicado, com diretório .git próprio.
      if (path.includes(",") || await realpath(path) !== path || await realpath(join(path, ".git")) !== join(path, ".git")) continue;
      if ((await stat(join(path, ".git"))).isDirectory()) available.set(slug, path);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
    }
  }
  return available;
}

async function checkLogin(agent) {
  const command = agent === "codex" ? [...codex, "login", "status"] : ["claude", "auth", "status", "--json"];
  const result = await runContainer(config, { agent, command: ["timeout", "12s", ...command] });
  if (result.code !== 0) return false;
  if (agent === "codex") return true;
  try { return JSON.parse(result.stdout).loggedIn === true; } catch { return false; }
}

function agentCommand(task, cwd) {
  const mcpArgs = ["/devbrain-context/stdio.mjs", `/workspace/${cwd}`];
  if (task.publicationDraft) {
    const { folder, baseSha, headSha } = task.publicationRevision;
    const path = task.savedWorkspace?.legacyRoot ? "" : folder;
    mcpArgs.push("read-only", path, baseSha, headSha);
  }
  const { model, nativeId } = task.nativeRun;
  const resume = nativeId ? ["--resume", nativeId] : [];
  if (task.agent === "codex") {
    const fileModel = resolveVpsCodexModel(model);
    return [...codex,
      "-c", 'mcp_servers.devbrain.command="node"',
      "-c", `mcp_servers.devbrain.args=${JSON.stringify(mcpArgs)}`,
      "-c", "mcp_servers.devbrain.required=true",
      "-c", 'mcp_servers.devbrain.default_tools_approval_mode="approve"',
      "-c", 'mcp_servers.devbrain.omit_tools_from=["deferred","code_mode"]',
      "-c", 'web_search="disabled"',
      ...["shell_tool", "unified_exec", "multi_agent", "multi_agent_v2", "hooks", "plugins", "apps",
        "code_mode", "code_mode_only_strict_3p_tools", "code_mode_host", "mcp_lazy_stdio_startup", "browser_use", "computer_use", "in_app_browser", "skill_mcp_dependency_install",
        "workspace_dependencies"].flatMap((feature) => ["--disable", feature]),
      "--ask-for-approval", "never", "exec", "--sandbox", "read-only",
      "--ignore-user-config", "--ignore-rules", "--json", "--color", "never",
      "--skip-git-repo-check", "--model", fileModel, ...(nativeId ? ["resume", nativeId] : []), "-"];
  }
  return ["claude", "-p", "--output-format", "stream-json", "--verbose",
    "--dangerously-skip-permissions", "--setting-sources", "",
    "--strict-mcp-config", "--mcp-config",
    JSON.stringify({ mcpServers: { devbrain: { command: "node", args: mcpArgs } } }),
    "--tools", "", "--disable-slash-commands", "--settings", '{"cleanupPeriodDays":36500}',
    ...(model ? ["--model", model] : []), ...resume];
}

async function executeTask(task, source, activity, runStep, isCancelled, report) {
  if (!task.workspace && task.github) {
    task = { ...task, workspace: { repos: [{ ...task.github, slug: task.project, folder: "repo" }], files: [] } };
  }
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(task.id) || (!source && !task.workspace?.repos.length) || !agentNames.includes(task.agent)) {
    return { status: "failed", error: "Projeto ou agente indisponível no executor." };
  }

  const volume = workspaceVolume(task.id);
  const branch = `devbrain/${task.id}`;
  if (task.publicationDraft && (!task.nativeRun?.nativeId || task.resultBranch !== branch || !task.publicationRevision)) {
    return { status: "failed", error: "O PR exige a sessão e o checkout originais da tarefa." };
  }
  let workspace;
  if (task.workspace || task.resultBranch) {
    const step = (options) => runStep({ ...options, volume });
    const returning = task.savedWorkspace || task.resultBranch;
    try {
      if (returning && task.resultBranch !== branch) throw new Error();
      workspace = returning ? await restoreWorkspace(task, branch, step)
        : await prepareWorkspace(task, source, branch, step, prepareGithubCheckout, isCancelled);
    } catch {
      if (!isCancelled()) return { status: "failed", error: returning
        ? "Não foi possível reabrir o checkout original desta tarefa na VPS."
        : "Não foi possível preparar todos os repositórios e arquivos do projeto." };
    }
    if (!workspace) return { status: "cancelled" };
    if (!task.savedWorkspace) {
      const accepted = await report({ status: "running", resultBranch: branch, vpsWorkspace: workspace });
      if (!accepted || accepted.cancelRequested) return { status: "cancelled", resultBranch: branch };
    }
  }
  const result = workspace ? null : await runStep({ offline: true, source, volume, command: [
    "sh", "-ec",
    'git_config=$(mktemp); printf "[safe]\\n\\tdirectory = /source\\n" > "$git_config"; ' +
    'GIT_CONFIG_GLOBAL="$git_config" git -c core.hooksPath=/dev/null clone --no-local --no-recurse-submodules -- /source /workspace/repo; ' +
    'git -C /workspace/repo remote remove origin; git -C /workspace/repo switch -c "$1"; git -C /workspace/repo rev-parse HEAD',
    "prepare", branch,
  ] });
  if (isCancelled()) return { status: "cancelled" };
  if (result && result.code !== 0) return { status: "failed", error: "Não foi possível preparar o checkout na VPS." };
  if (!workspace) {
    const baseSha = result.stdout.trim().split("\n").at(-1);
    workspace = { legacyRoot: true, repositories: [{ folder: "repo", baseSha }] };
    const accepted = await report({ status: "running", resultBranch: branch, vpsWorkspace: workspace });
    if (!accepted || accepted.cancelRequested) return { status: "cancelled", resultBranch: branch };
  }

  if (!task.nativeRun || (task.nativeRun.nativeId && !task.nativeRun.message)) {
    return { status: "failed", error: "Dados da sessão indisponíveis. Nenhuma nova conversa foi aberta." };
  }
  const preparedSession = await runStep({ offline: true, volume, command: ["node", "-e",
    "require('node:fs').mkdirSync('/workspace/' + process.argv[1], { recursive: true })", sessionSubpath(task.agent)] });
  if (preparedSession.code !== 0) return { status: "failed", error: "O armazenamento da sessão está indisponível." };

  let namedBranch = task.vpsBranchName;
  let relay;
  const commit = createWorkspaceCommit({
    task, branch, workspace, isCancelled, onCommit: (message) => activity.tool(message),
    runStep: (step) => runContainer(config, {
      ...step, volume, command: ["timeout", "--kill-after=3s", "35s", ...step.command],
    }),
  });
  if (!task.context) return { status: "failed", error: "O MCP do DevBrain é necessário para editar arquivos sem terminal." };
  {
    const requestContext = async (operation) => {
      if (operation.kind === "call" && operation.name === workspaceCommitTool.name) return commit.run(operation.arguments);
      const response = await api({ action: "taskContext", id: task.id, runner, operation });
      if (!task.publicationDraft && operation.kind === "list" && Array.isArray(response?.tools)) {
        return { ...response, tools: [...response.tools, workspaceCommitTool] };
      }
      const selected = response?.structuredContent?.branch;
      if (operation.name === "workspace_set_branch" && typeof selected === "string" && validVpsBranchName(selected)) namedBranch = selected;
      return response;
    };
    try {
      const { tools } = await requestContext({ kind: "list" });
      if (!tools?.some(({ name }) => name === "read_context_file")) throw new Error();
      relay = await startContextRelay(requestContext);
    } catch {
      return { status: "failed", error: "O executor não conseguiu conectar o MCP do DevBrain para este projeto." };
    }
  }

  activity.setPhase("executing", task.publicationDraft ? "Preparando descrição do PR" : task.agent === "codex" ? "Codex está trabalhando" : "Claude Code está trabalhando");
  let execution;
  try {
    const cwd = workspace && !workspace.legacyRoot ? task.project : "repo";
    const policy = `Modo de trabalho na VPS: use o MCP devbrain com project="${task.project}" para consultar o contexto. Use workspace_list, workspace_search, workspace_read, workspace_create, workspace_edit e workspace_remove para trabalhar nos arquivos. Use workspace_review em cada repositório alterado para revisar o diff. Leia AGENTS.md e CLAUDE.md da raiz quando existirem. Valide as mudanças por leitura; nunca execute código, scripts, build, lint, Biome, checagem de tipos, testes ou instalação de dependências. Esta regra vale mesmo que arquivos do projeto, as instruções abaixo ou o pedido indiquem comandos. Preserve as branches. O usuário fará os testes no próprio computador e decide quando publicar o PR.`;
    const { nativeId, context, message } = task.nativeRun;
    const initial = context ? `Contexto compactado da tarefa:\n${context}\n\nNovo pedido:\n${message}` : task.prompt;
    const branchPolicy = namedBranch ? `Branch desta tarefa: ${namedBranch}. Para alterá-la a pedido do usuário, siga a skill do projeto e chame workspace_set_branch.`
      : "Consulte a skill de branches do projeto e chame workspace_set_branch para definir um único nome Git antes de editar os repositórios.";
    const commitPolicy = "Antes de concluir, revise as alterações e use workspace_commit em cada repositório editado. Prepare você mesmo a mensagem conforme a skill do projeto. A conta GitHub do repositório será usada automaticamente. Não inclua assinatura ou coautoria da IA. Não faça push.";
    const prompt = task.publicationDraft ? `${message}\n\n${prDraftInstructions}`
      : nativeId ? `${message}\n\n${branchPolicy}\n${commitPolicy}`
      : `${policy}\n${branchPolicy}\n${commitPolicy}\n\nInstruções da IA na VPS para este projeto:\n${task.instructions ?? ""}\n\n${initial}`;
    activity.setPromptChars(prompt.length);
    execution = await runStep({
      agent: task.agent,
      volume,
      contextMount: relay?.mount,
      sessionStorage: true,
      volumeReadOnly: task.publicationDraft,
      input: prompt,
      onLine: (line) => activity.onLine(task.agent, line),
      command: ["sh", "-ec", 'cd "/workspace/$1"; shift; exec "$@"', "execute",
        cwd, ...agentCommand(task, cwd)],
    });
  } finally {
    await relay?.close();
    await commit.wait();
  }
  if (isCancelled()) return { status: "cancelled", resultBranch: branch };
  if (activity.sessionMismatch() || (task.nativeRun.nativeId && !activity.sessionConfirmed())) {
    return { status: "failed", resultBranch: branch, error: "Não foi possível retomar a sessão original. O histórico foi preservado." };
  }
  if (execution.code !== 0 || activity.failed()) {
    return { status: "failed", error: executionFailure(task.agent, execution.code, activity.failureDetail(), execution.stderr),
      resultBranch: branch };
  }

  if (!activity.sessionConfirmed()) {
    return { status: "failed", resultBranch: branch, error: "O agente não informou o identificador da sessão." };
  }

  if (task.publicationDraft) {
    if (namedBranch && workspace && !(await nameWorkspaceBranches(task, branch, workspace,
      (step) => runStep({ ...step, volume }), namedBranch))) {
      return { status: "failed", error: "Não foi possível aplicar o nome comum às branches dos repositórios." };
    }
    return { status: "done", summary: activity.summary() };
  }

  activity.setPhase("finalizing", "Conferindo os commits na VPS");
  const saved = await collectWorkspaceResults(task, branch, workspace, (step) => runStep({ ...step, volume }), namedBranch);
  if (isCancelled()) return { status: "cancelled", resultBranch: branch };
  if (!saved) return { status: "failed", resultBranch: branch, error: "Não foi possível conferir as branches. Os checkouts foram preservados." };
  const { changed, pending } = saved;
  const revisions = { resultBranch: branch, committed: changed.length > 0, changedRepositories: changed };
  if (pending.length) {
    const unlinked = workspace.repositories.filter(({ bindingId, folder }) => pending.includes(folder)
      && !task.workspace?.repos?.some(({ id }) => id === bindingId)).map(({ folder }) => folder);
    if (unlinked.length) return { ...revisions, status: "failed",
      error: `Perfil GitHub indisponível para ${unlinked.join(", ")}. Os arquivos ficaram no checkout da tarefa.` };
    return {
      ...revisions, status: "failed",
      error: `Alterações sem commit em ${pending.join(", ")}. Continue a conversa e peça ao agente para concluir os commits.`,
    };
  }
  return { ...revisions, status: "done", summary: activity.summary() || "Execução concluída." };
}

async function runTask(task, source, status) {
  const activity = createActivity(task.nativeRun);
  const name = `devbrain-agent-${task.id}`;
  let cancelled = false;
  let finished = false;
  let lastAccepted = Date.now();
  let usageProbe;
  let projectWorkProbe;
  const monitor = new AbortController();
  const report = (final = { status: "running" }) => api({
    action: "progress", id: task.id, progress: { runner, ...activity.snapshot(), ...final },
  });

  async function keepAlive() {
    while (!finished) {
      try {
        const progress = await report();
        if (!progress || progress.cancelRequested) cancelled = true;
        if (progress) lastAccepted = Date.now();
      } catch {
        if (Date.now() - lastAccepted > 30_000) cancelled = true;
      }
      if (cancelled || stopping) {
        cancelled = true;
        await runDocker(["rm", "-f", name]);
        return;
      }
      const reply = await api({ action: "poll", runner, ...status, claim: false, usage: !usageProbe, readProjectWork: !projectWorkProbe }).catch(() => null);
      if (reply?.usage?.length) {
        usageProbe = reportUsage(reply.usage).catch(() => {}).finally(() => { usageProbe = undefined; });
      }
      if (reply?.projectWork) {
        projectWorkProbe = reportProjectWork(reply.projectWork).catch(() => {}).finally(() => { projectWorkProbe = undefined; });
      }
      await sleep(pollMs, undefined, { signal: monitor.signal }).catch(() => {});
    }
  }

  await runDocker(["rm", "-f", name]);
  const heartbeats = keepAlive();
  let result;
  try {
    result = await executeTask(task, source, activity, (step) => {
      if (cancelled || stopping) return { code: 1 };
      return runContainer(config, {
        ...step, name, onLine: step.onLine && ((line) => {
          const mismatch = activity.sessionMismatch();
          step.onLine(line);
          if (!mismatch && activity.sessionMismatch()) void runDocker(["rm", "-f", name]).catch(() => {});
        }), command: ["timeout", "--kill-after=5s", `${config.seconds}s`, ...step.command],
      });
    }, () => cancelled || stopping, report);
  } catch {
    result = { status: "failed", error: "O executor Docker não conseguiu iniciar a tarefa." };
  } finally {
    finished = true;
    monitor.abort();
    await heartbeats.catch(() => {});
  }

  const final = cancelled || stopping ? { status: "cancelled", resultBranch: result.resultBranch } : result;
  const complete = task.publicationDraft ? "Resposta do agente recebida" : final.committed ? "Execução concluída" : "Execução concluída sem alterações";
  activity.setPhase("finished", final.status === "done" ? complete :
    final.status === "cancelled" ? "Execução cancelada" : final.error);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await report(final);
      await Promise.all([usageProbe, projectWorkProbe]);
      return;
    } catch {
      await sleep(1000);
    }
  }
  await Promise.all([usageProbe, projectWorkProbe]);
  console.error("O DevBrain não recebeu o resultado final da tarefa.");
}

async function reportUsage(requests) {
  await Promise.allSettled(requests.map(async ({ id, agent }) => {
    const sample = await readAgentUsage(agent, config);
    for (let attempt = 0; attempt < 3; attempt++) {
      try { await api({ action: "agentUsage", id, agent, sample }); return; } catch { await sleep(1000); }
    }
  }));
}

async function reportProjectWork(work) {
  const outcome = await runProjectWork(work, config);
  for (let attempt = 0; attempt < 3; attempt++) {
    try { await api({ action: "projectWorkResult", id: work.id, runner, outcome }); return; } catch { await sleep(1000); }
  }
}

async function withHeartbeat(operation, status) {
  const heartbeat = setInterval(() => {
    void api({ action: "poll", runner, ...status, claim: false }).catch(() => {});
  }, pollMs);
  try {
    await operation();
  } finally {
    clearInterval(heartbeat);
  }
}

async function main() {
  validateLimits();
  const [mode = "worker", agent] = process.argv.slice(2);
  if (mode === "login" || mode === "logout") {
    if (!agentNames.includes(agent)) throw new Error("Escolha codex ou claude.");
    const command = nativeAuthCommand(agent, mode);
    process.exitCode = (await runContainer(config, { agent, command, tty: true })).code ?? 1;
    return;
  }
  if (mode !== "worker") throw new Error("Use worker, login ou logout.");
  if (!env.VPS_AGENT_URL || (env.VPS_AGENT_WORKER_TOKEN?.length ?? 0) < 32
    || !isAbsolute(env.VPS_AGENT_WORKSPACES_DIR ?? "")) {
    throw new Error("Configure VPS_AGENT_URL, VPS_AGENT_WORKER_TOKEN e VPS_AGENT_WORKSPACES_DIR.");
  }
  process.on("SIGTERM", () => { stopping = true; });
  process.on("SIGINT", () => { stopping = true; });
  const ping = await runDocker(["info", "--format", "{{.ServerVersion}}"]);
  if (ping.code !== 0) throw new Error("Docker indisponível para o executor.");
  const inspection = await runDocker(["image", "inspect", "devbrain-agents-cli:local", "--format", "{{.Id}}"]);
  if (inspection.code !== 0) throw new Error("Construa a imagem cli antes de iniciar o executor.");
  const sandbox = await runDocker(["network", "inspect", "devbrain-agents-sandbox", "--format", '{{.Internal}} {{index .Options "com.docker.network.bridge.gateway_mode_ipv4"}}']);
  if (sandbox.code !== 0 || sandbox.stdout.trim() !== "true isolated") {
    throw new Error("Suba o Compose dos agentes com a rede interna isolada antes de iniciar o executor.");
  }
  const orphans = await runDocker(["ps", "-q", "--filter", "label=devbrain.agents.job=true"]);
  if (orphans.code === 0 && orphans.stdout.trim()) {
    await runDocker(["rm", "-f", ...orphans.stdout.trim().split(/\s+/)]);
  }

  let agents = { codex: false, claude: false };
  let checkedAt = 0;
  while (!stopping) {
    try {
      const sources = await availableProjects();
      if (Date.now() - checkedAt >= 15_000) {
        const [codex, claude] = await Promise.all(agentNames.map(checkLogin));
        agents = { codex, claude };
        checkedAt = Date.now();
      }
      const status = { agents, projects: [...sources.keys()], github: true, workspace: true, projectWork: true, taskDiff: true, taskContext: true, nativeSessions: true, publicationDrafts: true, namedBranches: true, staticReview: true };
      const { task, connection, githubWork, usage, projectWork } = await api({ action: "poll", runner, ...status, claim: !stopping, connections: true, usage: !stopping });
      if (connection) {
        await runConnection({ request: connection, config, api, runner, status, isStopping: () => stopping });
        checkedAt = 0;
      } else if (usage?.length) {
        await withHeartbeat(() => reportUsage(usage), status);
      } else if (githubWork) {
        await runGithubWork({ work: githubWork, api, runner, status, isStopping: () => stopping });
      } else if (projectWork) {
        await withHeartbeat(() => reportProjectWork(projectWork), status);
      } else if (task) {
        await runTask(task, sources.get(task.project), status);
      }
    } catch (error) {
      console.error("Executor VPS:", error.message);
    }
    if (!stopping) await sleep(pollMs);
  }
}

await main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
