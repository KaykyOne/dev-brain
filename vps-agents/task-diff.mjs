import { runContainer, runDocker, workspaceVolume } from "./docker.mjs";

async function compare() {
  const fs = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const { join } = await import("node:path");
  const { kind, taskId, project, folder, branch, legacyRoot, file, previousPath, baseSha, headSha } =
    JSON.parse(fs.readFileSync(0, "utf8"));
  const validSha = (sha) => /^[a-f0-9]{40}$/.test(sha);
  if (!/^[a-f0-9-]{36}$/.test(taskId) || branch !== `devbrain/${taskId}` ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(project) || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(folder)) throw new Error();
  const workspace = join("/workspace", project, folder);
  const cwd = legacyRoot || (folder === "repo" && !fs.existsSync(join(workspace, ".git"))) ? "/workspace/repo" : workspace;
  const metadata = join(cwd, ".git");
  if (fs.realpathSync(cwd) !== cwd || !fs.lstatSync(metadata).isDirectory()) throw new Error();
  const env = { PATH: process.env.PATH, HOME: "/tmp", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" };
  const git = (args, maxBuffer = 2 * 1024 * 1024) => execFileSync("git", [
    "--no-optional-locks", "--literal-pathspecs", "-C", cwd, "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false", ...args,
  ], { env, maxBuffer, stdio: ["ignore", "pipe", "pipe"] });
  const ref = `refs/heads/${branch}`;
  const base = baseSha ?? git(["reflog", "show", "--format=%H %gs", ref]).toString().trim().split("\n")
    .findLast((row) => row.includes(" branch: Created from "))?.split(" ")[0];
  const head = headSha ?? git(["rev-parse", "--verify", ref]).toString().trim();
  if (!validSha(base) || !validSha(head)) throw new Error();
  git(["merge-base", "--is-ancestor", base, head]);
  const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--find-renames", base, head];

  if (kind === "patch") {
    const paths = [...new Set([file, previousPath].filter(Boolean))];
    if (!paths.length || paths.some((value) => typeof value !== "string" || value.length > 4096
      || value.includes("\0") || value.split("/").some((part) => !part || /^\.{1,2}$|^\.git$/i.test(part)))) throw new Error();
    let output;
    let truncated = false;
    try {
      output = git([...args, "--patch", "--", ...paths], 256 * 1024);
    } catch (error) {
      if (error.code !== "ENOBUFS" || !error.stdout?.length) throw error;
      output = error.stdout;
      truncated = true;
    }
    const limit = 64 * 1024;
    truncated ||= output.length > limit;
    const prefix = output.subarray(0, limit);
    const end = truncated ? prefix.lastIndexOf(10) : prefix.length;
    return { type: "patch", text: prefix.subarray(0, Math.max(0, end)).toString(), truncated };
  }

  const status = new Map();
  const names = git([...args, "--name-status", "-z", "--"]).toString().split("\0");
  for (let i = 0; i < names.length && names[i];) {
    const code = names[i++][0];
    const first = names[i++];
    const renamed = code === "R" || code === "C";
    const path = renamed ? names[i++] : first;
    status.set(path, code === "A" ? "added" : code === "D" ? "deleted" : renamed ? "renamed" : "modified");
  }

  const data = git([...args, "--numstat", "-z", "--"]).toString().split("\0");
  const result = { type: "diff", files: [], count: 0, insertions: 0, deletions: 0, truncated: false };
  let fileBytes = 0;
  for (let i = 0; i < data.length && data[i];) {
    const row = data[i++];
    const first = row.indexOf("\t");
    const second = row.indexOf("\t", first + 1);
    const additions = row.slice(0, first);
    const removals = row.slice(first + 1, second);
    const previousPath = second === row.length - 1 ? data[i++] : undefined;
    const path = previousPath === undefined ? row.slice(second + 1) : data[i++];
    const insertions = Number(additions) || 0;
    const deletions = Number(removals) || 0;
    result.count++;
    result.insertions += insertions;
    result.deletions += deletions;
    if (result.files.length < 500 && path.length <= 4096 && (!previousPath || previousPath.length <= 4096)) {
      const entry = { path, previousPath, insertions, deletions, binary: additions === "-", status: status.get(path) ?? "modified" };
      fileBytes += Buffer.byteLength(JSON.stringify(entry));
      if (fileBytes <= 768 * 1024) result.files.push(entry);
    }
  }
  result.truncated = result.count > result.files.length;
  return result;
}

export async function readTaskDiff(work, config) {
  const { taskDiff, kind } = work;
  try {
    if (!/^[a-f0-9-]{36}$/.test(taskDiff.taskId)) throw new Error();
    const volume = workspaceVolume(taskDiff.taskId);
    const exists = await runDocker(["volume", "inspect", "--format", "{{.Name}}", volume]);
    if (exists.code !== 0) return { type: "error", error: "O checkout desta tarefa não está mais disponível na VPS." };
    const output = await runContainer(config, {
      volume, volumeReadOnly: true, offline: true, captureBytes: 2 * 1024 * 1024,
      command: ["timeout", "30s", "node", "--input-type=module", "-e", `console.log(JSON.stringify(await (${compare.toString()})()));`],
      input: JSON.stringify({ ...taskDiff, kind }),
    });
    if (output.code !== 0 || !output.captured) throw new Error();
    return JSON.parse(output.captured.toString());
  } catch {
    return { type: "error", error: "Não foi possível ler o diff da revisão salva na VPS." };
  }
}
