import { spawn } from "node:child_process";
import { mkdir, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { githubCachePath } from "./workspace.mjs";
import { setTimeout as sleep } from "node:timers/promises";

export const githubStateRoot = "/var/lib/devbrain-github";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const githubRepo = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;

function command(program, args, env, { output, signal, timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { env, signal, timeout, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (part) => {
      stdout = (stdout + part).slice(0, 256_000);
      output?.(part);
    });
    child.stderr.on("data", (part) => output?.(part));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout }));
  });
}

export async function profileEnv(id) {
  if (!uuid.test(id)) throw new Error("Perfil inválido.");
  const config = join(githubStateRoot, "profiles", id);
  await mkdir(config, { recursive: true, mode: 0o700 });
  return {
    PATH: process.env.PATH,
    HOME: config,
    GH_CONFIG_DIR: config,
    GH_HOST: "github.com",
    GH_BROWSER: "true",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_TELEMETRY: "false",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "!gh auth git-credential",
    GIT_CONFIG_KEY_1: "core.hooksPath",
    GIT_CONFIG_VALUE_1: "/dev/null",
  };
}

export function githubDeviceCode(output) {
  const clean = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  return clean.match(/(?:one-time\s+code|device\s+code)\s*:\s*([A-Z0-9]{4}-[A-Z0-9]{4})(?=\s)/i)?.[1];
}

export async function githubCommitIdentity(binding) {
  const { profileId, login: expectedLogin } = binding;
  const env = await profileEnv(profileId);
  const response = await command("gh", ["api", "user", "--jq", "{id, login, name}"], env, { timeout: 15_000 });
  if (response.code !== 0 || !expectedLogin) throw new Error("Confira o perfil GitHub vinculado.");
  const account = JSON.parse(response.stdout);
  const { id, login, name } = account;
  if (!Number.isSafeInteger(id) || id < 1 || typeof login !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(login)
    || expectedLogin.toLowerCase() !== login.toLowerCase()) {
    throw new Error("A conta autenticada não corresponde ao perfil vinculado.");
  }
  const cleanName = typeof name === "string" ? name.replace(/[<>\x00-\x1f\x7f]/g, "").trim().slice(0, 120) : "";
  return { name: cleanName || login, email: `${id}+${login}@users.noreply.github.com`, login };
}

async function fetchAccount(env, expectedLogin) {
  const user = await command("gh", ["api", "user", "--jq", ".login"], env);
  const login = user.stdout.trim();
  if (user.code !== 0 || !login || (expectedLogin && expectedLogin.toLowerCase() !== login.toLowerCase())) {
    throw new Error("A conta autenticada não corresponde ao perfil.");
  }
  const listing = await command("gh", ["api", "user/repos?per_page=100&sort=updated", "--paginate", "--jq",
    '.[] | select(.default_branch != null) | {name: .full_name, branch: .default_branch, private: .private} | @json'], env);
  if (listing.code !== 0) throw new Error("Não foi possível listar os repositórios.");
  const repositories = listing.stdout.split("\n").slice(0, 500).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  return { login, repositories };
}

export async function prepareGithubCheckout(binding) {
  const { id, profileId, repository } = binding;
  let { branch } = binding;
  if (!uuid.test(id) || !githubRepo.test(repository) || repository.endsWith("/.") || repository.endsWith("/..")
    || typeof branch !== "string" || branch.startsWith("-")) throw new Error("Repositório inválido.");
  const env = profileId ? await profileEnv(profileId) : {
    PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  };
  const url = "https://github.com/" + repository + ".git";
  const publicGit = ["-c", "http.followRedirects=false", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always"];
  if (!branch && !profileId) {
    const head = await command("git", [...publicGit, "ls-remote", "--symref", "--", url, "HEAD"], env);
    branch = head.stdout.match(/^ref: refs\/heads\/([^\t\r\n]+)\tHEAD$/m)?.[1];
    if (head.code !== 0 || !branch || branch.length > 200) throw new Error("Branch padrão indisponível.");
  }
  const branchCheck = await command("git", ["check-ref-format", `refs/heads/${branch}`], env);
  if (branchCheck.code !== 0) throw new Error("Branch inválida.");
  const cache = binding.slug && binding.folder ? githubCachePath(binding) : join("checkouts", id);
  const path = join(githubStateRoot, cache);
  await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  const exists = await stat(join(path, "HEAD")).then(() => true, () => false);
  if (exists) {
    const ref = `refs/heads/${branch}`;
    const result = await command("git", [...(profileId ? [] : publicGit), "-C", path, "fetch", "--no-tags", "--depth=1", url, `+${ref}:${ref}`], env);
    if (result.code !== 0) throw new Error("Não foi possível atualizar a branch.");
    return branch;
  }

  const temporary = `${path}.preparing`;
  await rm(temporary, { recursive: true, force: true });
  try {
    const flags = ["--bare", "--single-branch", "--depth", "1", "--branch", branch];
    const clone = profileId
      ? await command("gh", ["repo", "clone", url, temporary, "--", ...flags], env)
      : await command("git", [...publicGit, "clone", ...flags, "--", url, temporary], env);
    if (clone.code !== 0) throw new Error("Não foi possível clonar o repositório.");
    await rename(temporary, path);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  return branch;
}

async function deleteGithubCheckout(binding) {
  const path = join(githubStateRoot, githubCachePath(binding));
  const parent = dirname(path);
  const resolved = await realpath(parent).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!resolved) return;
  if (resolved !== parent) throw new Error("Pasta inválida.");
  await rm(path, { recursive: true, force: true });
  await rm(path + ".preparing", { recursive: true, force: true });
}

export async function runGithubWork({ work, api, runner, status, isStopping }) {
  const { id, action } = work;
  const deleting = action === "deleteRepository";
  const auth = action !== "clone" && !deleting;
  const update = (payload) => api({ action: auth ? "githubProfile" : "githubRepository", runner, id, ...payload });
  const controller = new AbortController();
  let terminal = false;
  let output = "";
  const execute = async () => {
    if (deleting) {
      await deleteGithubCheckout(work);
      return { result: "deleted" };
    }
    if (!auth) {
      return { result: "ready", branch: await prepareGithubCheckout(work) };
    }
    const env = await profileEnv(id);
    if (action === "logout") {
      const result = await command("gh", ["auth", "logout", "--hostname", "github.com", ...(work.login ? ["--user", work.login] : [])], env);
      if (result.code !== 0) throw new Error("Não foi possível desconectar.");
      await rm(env.GH_CONFIG_DIR, { recursive: true, force: true });
      return { result: "disconnected" };
    }
    if (action === "login") {
      const auth = await command("gh", ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--skip-ssh-key", "--web"], env, {
        timeout: 10 * 60_000,
        signal: controller.signal,
        output: (part) => { output = (output + part).slice(-4096); },
      });
      if (auth.code !== 0) throw new Error("Login indisponível.");
    }
    return { result: "connected", ...await fetchAccount(env, work.login) };
  };

  const result = execute().catch(() => ({ result: deleting ? "deleteFailed" : "failed" })).finally(() => { terminal = true; });
  let lastHeartbeat = 0;
  let lastContact = Date.now();
  while (!terminal) {
    try {
      if (action === "login") {
        const { active } = await update({ deviceCode: githubDeviceCode(output) });
        if (!active) {
          controller.abort();
          await result;
          return;
        }
      }
      lastContact = Date.now();
      if (Date.now() - lastHeartbeat >= 5000) {
        await api({ action: "poll", runner, ...status, claim: false });
        lastHeartbeat = Date.now();
      }
    } catch {
      if (Date.now() - lastContact > 30_000) controller.abort();
    }
    if (isStopping()) controller.abort();
    if (!terminal) await sleep(1200);
  }
  const payload = await result;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { await update(payload); return; } catch { await sleep(1000); }
  }
}
