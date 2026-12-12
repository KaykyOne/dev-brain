import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { validVpsBranchName } from "./branch-name.mjs";
import { runContainer, workspaceVolume } from "./docker.mjs";
import { githubStateRoot, prepareGithubCheckout, profileEnv } from "./github.mjs";
import { readTaskDiff } from "./task-diff.mjs";
import { runTaskFiles } from "./task-files.mjs";
import { streamCommand } from "./stream-command.mjs";
import { githubCachePath } from "./workspace.mjs";

const noCredentials = {
  PATH: process.env.PATH, HOME: "/tmp", GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1",
};
const fileLimit = 256 * 1024;
const packLimit = 32 * 1024 * 1024;
const safeError = (message) => Object.assign(new Error(message), { projectWork: true });

function execute(program, args, { env = noCredentials, input, maxBuffer = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, { env, encoding: "buffer", timeout: 60_000, maxBuffer }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

function git(dir, args, options) {
  return execute("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", ...args], options);
}

async function cacheDirectory(binding, repair) {
  const cache = join(githubStateRoot, githubCachePath(binding));
  if (!await stat(join(cache, "HEAD")).then(() => true, () => false)) {
    if (!repair) throw safeError("Clone local indisponível.");
    try { await prepareGithubCheckout(binding); } catch { throw safeError("Não foi possível buscar o checkout no GitHub."); }
  }
  return cache;
}

export async function browseRepository(cache, branch, kind, path) {
  const ref = `refs/heads/${branch}`;
  const spec = path ? `${ref}:${path}` : ref;
  if (kind === "tree") {
    const output = await git(cache, ["ls-tree", "-z", "--", spec]).catch(() => null);
    if (!output) throw safeError("Pasta indisponível na branch configurada.");
    const entries = output.toString().split("\0").flatMap((row) => {
      const index = row.indexOf("\t");
      if (index === -1) return [];
      const name = row.slice(index + 1);
      const type = row.slice(0, index).split(" ")[1];
      if (!name || name.length > 1024 || /[\x00-\x1f\x7f]/.test(name) || !["tree", "blob"].includes(type)) return [];
      return [{ name, directory: type === "tree" }];
    });
    return { type: "tree", entries: entries.slice(0, 1000), truncated: entries.length > 1000 };
  }
  const size = Number((await git(cache, ["cat-file", "-s", spec])).toString());
  if (size > fileLimit) throw safeError("Arquivo acima de 256 KiB.");
  const blob = await git(cache, ["cat-file", "blob", spec], { maxBuffer: fileLimit }).catch(() => null);
  if (!blob) throw safeError("Arquivo indisponível na branch configurada.");
  try {
    if (blob.includes(0)) throw new Error();
    return { type: "file", text: new TextDecoder("utf-8", { fatal: true }).decode(blob) };
  } catch {
    throw safeError("Prévia disponível para arquivos de texto UTF-8.");
  }
}

async function draftPublication(work, cache, temp, config) {
  const { binding, publication: task } = work;
  const { taskId, baseSha, headSha } = task;
  const branch = `devbrain/${taskId}`;
  if (!/^[a-f0-9-]{36}$/.test(taskId) || ![baseSha, headSha].every((sha) => /^[a-f0-9]{40}$/.test(sha))
    || binding.branch === branch || binding.branch === task.remoteBranch
    || (task.namedBranch && !validVpsBranchName(task.namedBranch))) throw safeError("Dados da branch inválidos.");
  const pack = await runContainer(config, {
    volume: workspaceVolume(taskId), volumeReadOnly: !task.namedBranch, offline: true, captureBytes: packLimit,
    command: ["timeout", "60s", "sh", "-ec",
      'cd "/workspace/$1/$2"; export GIT_NO_REPLACE_OBJECTS=1; ' +
      'test "$(git rev-parse --verify "refs/heads/$3")" = "$5"; ' +
      'git merge-base --is-ancestor "$4" "$5"; ' +
      'if test -n "$6"; then git update-ref "refs/heads/$6" "$5"; fi; ' +
      'printf "%s\\n^%s\\n" "$5" "$4" | git pack-objects --revs --stdout',
      "publication", binding.slug, binding.folder, branch, baseSha, headSha, task.namedBranch ?? ""],
  });
  if (pack.code !== 0 || !pack.captured?.length) {
    throw safeError("A revisão local está indisponível ou excede o limite de 32 MiB de objetos Git.");
  }

  // Importa somente objetos Git. A configuração e o diretório .git da tarefa ficam no container offline.
  await execute("git", ["clone", "--bare", "--shared", "--", cache, temp]);
  await git(temp, ["index-pack", "--strict", "--stdin"], { input: pack.captured });
  await git(temp, ["merge-base", "--is-ancestor", baseSha, headSha]);
  const files = (await git(temp, ["diff", "--name-only", "-z", baseSha, headSha, "--"])).toString()
    .split("\0").filter(Boolean);
  if (!files.length) throw safeError("Nenhum arquivo alterado para publicar.");
  const diff = await git(temp, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", baseSha, headSha, "--"],
    { maxBuffer: 256 * 1024 }).catch(() => null);
  const title = task.title.replace(/\s+/g, " ").trim();
  return { type: "pr", files: files.slice(0, 100).map((name) => name.slice(0, 1024)), truncated: files.length > 100,
    diff: diff?.subarray(0, 24 * 1024).toString() ?? "", diffTruncated: !diff || diff.length > 24 * 1024,
    account: binding.login ?? "", branch: task.remoteBranch, base: binding.branch, repository: binding.repository,
    title, body: task.body, publishSha: headSha };
}

async function publish(temp, binding, draft, previousPublication) {
  const { repository, branch, base, title, body, publishSha } = draft;
  const env = await profileEnv(binding.profileId);
  const url = `https://github.com/${repository}.git`;
  const ref = `refs/heads/${branch}`;
  const remote = (await git(temp, ["-c", "http.followRedirects=false", "ls-remote", "--heads", url, ref], { env })).toString().trim();
  const remoteHead = remote.split("\t")[0];
  if (remoteHead && remoteHead !== publishSha) {
    if (previousPublication?.branch !== branch || previousPublication.sha !== remoteHead) {
      throw Object.assign(safeError("Já existe uma branch com esse nome no GitHub. Escolha outro nome antes de publicar."), { code: "branchTaken" });
    }
    if (!/^[a-f0-9]{40}$/.test(remoteHead)) throw safeError("A revisão remota é inválida.");
    await git(temp, ["merge-base", "--is-ancestor", remoteHead, publishSha])
      .catch(() => { throw safeError("A branch remota divergiu da revisão aprovada."); });
  }
  if (remoteHead !== publishSha) {
    const args = ["-c", "http.followRedirects=false", "push", `--force-with-lease=${ref}:${remoteHead}`, url, `${publishSha}:${ref}`];
    await git(temp, args, { env }).catch(() => { throw safeError("O GitHub recusou o push. Confira as permissões e regras do repositório."); });
  }
  const existing = await execute("gh", ["pr", "list", "--repo", repository, "--base", base, "--head", branch,
    "--state", "all", "--json", "url,headRefOid,state", "--limit", "20"], { env }).catch(() => null);
  if (!existing) throw safeError("Push efetuado. Não foi possível consultar o PR no GitHub. Confirme novamente para retomar.");
  const previous = JSON.parse(existing.toString()).find((item) => item.state === "OPEN" || item.headRefOid === publishSha);
  const result = previous?.url ?? (await execute("gh", ["pr", "create", "--repo", repository,
    "--base", base, "--head", branch, "--title", title, "--body", body], { env })
    .catch(() => { throw safeError("Push efetuado. O GitHub recusou a abertura do PR. Confirme novamente para retomar."); })).toString().trim();
  const prefix = `https://github.com/${repository.toLowerCase()}/pull/`;
  if (!result.toLowerCase().startsWith(prefix) || !/^\d+$/.test(result.slice(prefix.length))) {
    throw safeError("O GitHub não retornou o endereço do PR.");
  }
  return { type: "published", url: result };
}

export async function runProjectWork(work, config, sendDownload) {
  if (work.kind === "diff" || work.kind === "patch") return readTaskDiff(work, config);
  try {
    if (work.kind === "taskTree" || work.kind === "taskDownload") return await runTaskFiles(work, config, sendDownload);
    const cache = await cacheDirectory(work.binding, work.kind !== "size" && work.kind !== "download");
    if (work.kind === "size") {
      const usage = await execute("du", ["-sk", "--", cache]);
      const bytes = Number(usage.toString().split(/\s/, 1)[0]) * 1024;
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw safeError("Tamanho do clone indisponível.");
      return { type: "size", bytes };
    }
    if (work.kind === "download") {
      const spec = "refs/heads/" + work.binding.branch + ":" + work.path;
      const type = await git(cache, ["cat-file", "-t", spec]).catch(() => null);
      if (type?.toString().trim() !== "blob") throw safeError("Arquivo indisponível na branch configurada.");
      const size = Number((await git(cache, ["cat-file", "-s", spec])).toString().trim());
      if (!Number.isSafeInteger(size) || size < 0) throw safeError("Tamanho do arquivo indisponível.");
      const transfer = streamCommand("git", ["-C", cache, "cat-file", "blob", spec], { env: noCredentials });
      try {
        await sendDownload(work.id, transfer.stdout, size);
        if (!await transfer.finished) throw safeError("Leitura do arquivo interrompida.");
        return { type: "download" };
      } finally {
        transfer.stop();
      }
    }
    if (work.kind !== "pr") return await browseRepository(cache, work.binding.branch, work.kind, work.path);
    const temp = await mkdtemp("/tmp/devbrain-pr-");
    try {
      const draft = await draftPublication(work, cache, temp, config);
      if (!work.confirmation) return draft;
      if (["publishSha", "branch", "base", "repository", "account", "title", "body"].some((key) => work.confirmation[key] !== draft[key])) {
        throw safeError("A revisão mudou desde a preparação. Nenhuma alteração foi enviada.");
      }
      return await publish(temp, work.binding, draft, work.previousPublication);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  } catch (error) {
    return { type: "error", error: error.projectWork ? error.message : "O executor não conseguiu concluir a operação.",
      ...(error.code === "branchTaken" ? { code: error.code } : {}) };
  }
}
