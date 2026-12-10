import { spawn } from "node:child_process";
import { streamCommand } from "./stream-command.mjs";

const image = "devbrain-agents-cli:local";
const network = "devbrain-agents-sandbox";
const proxy = "http://agent-egress:8888";

export const agentNames = ["codex", "claude"];
export const agentHome = (agent) => `devbrain-agents-${agent}-home`;
export const sessionSubpath = (agent) => `.devbrain-sessions/${agent}`;
export const workspaceVolume = (id) => `devbrain-agents-task-${id}`;

export function runDocker(args, { tty = false, input, onLine, onInput, onOutput, captureBytes } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: tty ? "inherit" : ["pipe", "pipe", "pipe"] });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr, captured: captureBytes && !tooLarge ? Buffer.concat(chunks) : undefined }));
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    let stdout = "";
    let stderr = "";
    let pending = "";
    if (tty) return;
    if (captureBytes) {
      child.stdout.on("data", (chunk) => {
        size += chunk.length;
        if (size <= captureBytes) chunks.push(chunk);
        else if (!tooLarge) {
          tooLarge = true;
          chunks.length = 0;
          child.stdout.destroy();
        }
      });
    } else child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (captureBytes) return;
      onOutput?.(chunk);
      stdout = (stdout + chunk).slice(-8192);
      if (!onLine) return;
      const lines = (pending + chunk).split("\n");
      pending = lines.pop().slice(-262_144);
      for (const line of lines) onLine(line);
    });
    child.stdout.once("end", () => { if (pending && onLine) onLine(pending); });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      onOutput?.(chunk);
      stderr = (stderr + chunk).slice(-4096);
    });
    child.stdin.on("error", () => {});
    if (onInput) onInput((value) => child.stdin.write(value), () => child.stdin.end());
    else child.stdin.end(input);
  });
}

export function runContainer(config, {
  agent, name, volume, volumeReadOnly = false, source, contextMount, sessionStorage = false, repositoryMount, githubMounts = [], offline = false, tty = false, command, input, onLine, onInput, onOutput, captureBytes, streamOutput = false,
}) {
  const args = [
    "run", "--rm", "--init", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--pids-limit=256",
    "--cpus", config.cpus, "--memory", config.memory, "--memory-swap", config.memory,
    "--tmpfs", "/tmp:rw,nosuid,nodev,mode=1777,size=256m",
    "--network", offline ? "none" : network,
    "--log-driver=none",
  ];
  if (tty) args.push("-it");
  else if (input !== undefined || onInput) args.push("-i");
  if (!offline) {
    args.push("--dns", "127.0.0.1", "-e", `HTTP_PROXY=${proxy}`, "-e", `HTTPS_PROXY=${proxy}`,
      "-e", `http_proxy=${proxy}`, "-e", `https_proxy=${proxy}`);
  }
  if (name) args.push("--name", name, "--label", "devbrain.agents.job=true");
  if (agent) args.push("--mount", `type=volume,src=${agentHome(agent)},dst=/agent-home`);
  if (repositoryMount) {
    if (!volume || !offline || agent || contextMount || !/^(?:[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(repositoryMount)
      || repositoryMount.split("/").some((part) => part === "." || part === "..")) throw new Error("Repositório inválido.");
    args.push("--mount", `type=volume,src=${volume},dst=/workspace/project,volume-subpath=${repositoryMount}`,
      "--tmpfs", "/workspace/project/.git:ro,nosuid,nodev,noexec", "--workdir", "/workspace/project");
  }
  if (volume && !repositoryMount) args.push("--mount", `type=volume,src=${volume},dst=/workspace${volumeReadOnly ? ",readonly" : ""}`);
  if (sessionStorage) {
    const target = agent === "codex" ? ".codex/sessions" : ".claude/projects";
    args.push("--mount", `type=volume,src=${volume},dst=/agent-home/${target},volume-subpath=${sessionSubpath(agent)}`);
    if (agent === "codex") args.push("-e", "CODEX_SQLITE_HOME=/tmp");
  }
  if (source) args.push("--mount", `type=bind,src=${source},dst=/source,readonly,bind-recursive=disabled`);
  if (contextMount) {
    args.push("--mount", `type=volume,src=devbrain-agents-github-state,dst=/devbrain-context,volume-subpath=${contextMount},readonly`);
  }
  for (const { cache, folder } of githubMounts) {
    args.push("--mount", `type=volume,src=devbrain-agents-github-state,dst=/sources/${folder},volume-subpath=${cache},readonly`);
  }
  args.push(image);
  if (agent) {
    const configDir = agent === "codex" ? "/agent-home/.codex" : "/agent-home/.claude";
    args.push("sh", "-ec", 'mkdir -p "$1"; shift; exec "$@"', "agent-home", configDir);
  }
  args.push(...command);
  if (streamOutput) return streamCommand("docker", args);
  return runDocker(args, { tty, input, onLine, onInput, onOutput, captureBytes });
}
