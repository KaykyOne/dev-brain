const folderPattern = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function githubCachePath(binding) {
  if (!slugPattern.test(binding.slug) || !folderPattern.test(binding.folder) || !uuid.test(binding.id)) {
    throw new Error("Caminho do repositório inválido.");
  }
  return `workspaces/${binding.slug}/repos/${binding.folder}/${binding.id}`;
}

const gitFunctions = `
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const [slug, branch] = process.argv.slice(1);
const root = path.join("/workspace", slug);
const git = (cwd, args, env) => execFileSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null",
  "-c", "commit.gpgSign=false", ...args], {env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]}).trim();
`;

export async function prepareWorkspace(task, source, branch, runStep, prepareRepo, isCancelled) {
  const { repos, files } = task.workspace;
  if (!slugPattern.test(task.project) || (!repos.length && !source)) throw new Error("Projeto indisponível.");
  const mounts = [];
  for (const repo of repos) {
    if (isCancelled()) return null;
    const cache = githubCachePath(repo);
    await prepareRepo(repo);
    mounts.push({ cache, folder: repo.folder });
  }
  if (isCancelled()) return null;
  const occupied = new Set(files.map(({ path }) => path.split("/")[0].toLowerCase()));
  let manualFolder = "repo";
  for (let index = 2; !repos.length && occupied.has(manualFolder); index++) manualFolder = `repo-${index}`;
  const folders = repos.length ? repos.map(({ folder }) => folder) : [manualFolder];
  const prepare = gitFunctions + `
const { folders, files, manual } = JSON.parse(fs.readFileSync(0, "utf8"));
fs.mkdirSync(root, {recursive: true});
const before = {};
for (const folder of folders) {
  const source = manual ? "/source" : path.join("/sources", folder);
  const config = "/tmp/devbrain-git";
  fs.writeFileSync(config, "[safe]\\n\\tdirectory = " + source + "\\n");
  const target = path.join(root, folder);
  git(root, ["clone", "--no-local", "--no-recurse-submodules", "--", source, target],
    {...process.env, GIT_CONFIG_GLOBAL: config});
  git(target, ["remote", "remove", "origin"]);
  git(target, ["switch", "-c", branch]);
  before[folder] = git(target, ["rev-parse", "HEAD"]);
}
for (const file of files) {
  const parts = file.path.split("/");
  if (!parts.every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git" && !/[\\\\:\\x00-\\x1f\\x7f]/.test(part))
    || folders.some(folder => folder.toLowerCase() === parts[0].toLowerCase())) throw new Error("Caminho de arquivo inválido.");
  const target = path.join(root, ...parts);
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, Buffer.from(file.base64, "base64"), {flag: "wx"});
}
console.log(JSON.stringify(before));`;

  const result = await runStep({
    offline: true, source: repos.length ? undefined : source, githubMounts: mounts,
    command: ["node", "-e", prepare, task.project, branch],
    input: JSON.stringify({ folders, files, manual: !repos.length }),
  });
  if (result.code !== 0) throw new Error("Falha ao preparar o espaço de trabalho.");
  const baseline = JSON.parse(result.stdout.trim());
  return { repositories: folders.map((folder) => ({
    folder, baseSha: baseline[folder], bindingId: repos.find((repo) => repo.folder === folder)?.id,
  })) };
}

export async function restoreWorkspace(task, branch, runStep) {
  const restore = gitFunctions + `
const { saved, bindings, previous } = JSON.parse(fs.readFileSync(0, "utf8"));
const legacyRoot = saved?.legacyRoot ?? (!fs.existsSync(root) && fs.existsSync("/workspace/repo/.git"));
const base = legacyRoot ? "/workspace" : root;
let repositories = saved?.repositories;
if (!repositories) {
  const checkout = fs.readdirSync(base, { withFileTypes: true })
    .filter((dir) => dir.isDirectory() && fs.existsSync(path.join(base, dir.name, ".git")));
  repositories = checkout.map(({name: folder}) => {
    const cwd = path.join(base, folder);
    const known = previous.find((repo) => repo.path === folder)?.workspace;
    const baseSha = known?.baseSha ?? git(cwd, ["reflog", "show", "--format=%H", "refs/heads/" + branch]).split("\\n").at(-1);
    // A execução antiga só registrava a origem dos repositórios que já tinham alterações.
    return { folder, baseSha, bindingId: known?.bindingId ?? bindings.find((repo) => repo.folder === folder)?.id };
  });
}
if (!repositories.length || repositories.length > 50) throw new Error("Checkout ausente.");
for (const { folder, baseSha } of repositories) {
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(folder) || !/^[a-f0-9]{40}$/.test(baseSha)) throw new Error("Checkout inválido.");
  const cwd = path.join(base, folder);
  if (fs.realpathSync(cwd) !== cwd || git(cwd, ["branch", "--show-current"]) !== branch) throw new Error("Branch indisponível.");
  git(cwd, ["merge-base", "--is-ancestor", baseSha, "HEAD"]);
}
console.log(JSON.stringify({ repositories, legacyRoot }));`;
  const result = await runStep({
    offline: true, command: ["node", "-e", restore, task.project, branch],
    input: JSON.stringify({ saved: task.savedWorkspace, bindings: task.workspace?.repos ?? [], previous: task.changedRepositories ?? [] }),
  });
  if (result.code !== 0) throw new Error("Checkout da tarefa indisponível.");
  return JSON.parse(result.stdout.trim());
}

export async function commitWorkspaceRepository(task, branch, workspace, runStep, folder, message, identity) {
  if (!folderPattern.test(folder) || !workspace.repositories.some((repository) => repository.folder === folder)) return null;
  const commit = gitFunctions + `
const { folder, legacyRoot, message, identity } = JSON.parse(fs.readFileSync(0, "utf8"));
const cwd = path.join(legacyRoot ? "/workspace" : root, folder);
if (fs.realpathSync(cwd) !== cwd || git(cwd, ["branch", "--show-current"]) !== branch) throw new Error("Checkout mudou.");
git(cwd, ["add", "-A", "--", "."]);
if (!git(cwd, ["diff", "--cached", "--name-only", "--"])) {
  console.log(JSON.stringify({ committed: false }));
} else {
  const gitIdentity = ["-c", "user.name=" + identity.name, "-c", "user.email=" + identity.email];
  git(cwd, [...gitIdentity, "commit", "--cleanup=verbatim", "-m", message], {
    ...process.env, GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email,
  });
  console.log(JSON.stringify({ committed: true, sha: git(cwd, ["rev-parse", "HEAD"]) }));
}`;
  const result = await runStep({ offline: true, command: ["node", "-e", commit, task.project, branch],
    input: JSON.stringify({ folder, legacyRoot: workspace.legacyRoot, message, identity }) });
  return result.code === 0 ? JSON.parse(result.stdout.trim()) : null;
}

export async function collectWorkspaceResults(task, branch, workspace, runStep, namedBranch) {
  const collect = gitFunctions + `
const { repositories, legacyRoot, namedBranch } = JSON.parse(fs.readFileSync(0, "utf8"));
const changed = [];
const pending = [];
for (const { folder, baseSha, bindingId } of repositories) {
  const cwd = path.join(legacyRoot ? "/workspace" : root, folder);
  if (fs.realpathSync(cwd) !== cwd || git(cwd, ["branch", "--show-current"]) !== branch) throw new Error("Branch alterada pelo agente.");
  if (git(cwd, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"])) pending.push(folder);
  const headSha = git(cwd, ["rev-parse", "HEAD"]);
  if (headSha !== baseSha) {
    if (namedBranch) git(cwd, ["update-ref", "refs/heads/" + namedBranch, headSha]);
    changed.push({path: folder, branch, ...(bindingId ? {workspace: {bindingId, baseSha, headSha}} : {})});
  }
}
console.log(JSON.stringify({ changed, pending }));`;
  const result = await runStep({
    offline: true, command: ["node", "-e", collect, task.project, branch], input: JSON.stringify({ ...workspace, namedBranch }),
  });
  return result.code === 0 ? JSON.parse(result.stdout.trim()) : null;
}

export async function nameWorkspaceBranches(task, branch, root, runStep, name) {
  const revisions = (task.changedRepositories ?? []).map(({ path, workspace }) => ({ path, headSha: workspace?.headSha }));
  if (!revisions.length) return true;
  const apply = gitFunctions + `
const { revisions, legacyRoot, name } = JSON.parse(fs.readFileSync(0, "utf8"));
const base = legacyRoot ? "/workspace" : root;
const targets = revisions.map(({ path: folder, headSha }) => {
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(folder)) throw new Error("Repositório inválido.");
  const cwd = path.join(base, folder);
  if (fs.realpathSync(cwd) !== cwd || git(cwd, ["branch", "--show-current"]) !== branch) throw new Error("Checkout mudou.");
  git(cwd, ["check-ref-format", "refs/heads/" + name]);
  const current = git(cwd, ["rev-parse", "HEAD"]);
  if (headSha && headSha !== current) throw new Error("Revisão mudou.");
  return { cwd, current };
});
for (const { cwd, current } of targets) git(cwd, ["update-ref", "refs/heads/" + name, current]);
`;
  const result = await runStep({ offline: true, command: ["node", "-e", apply, task.project, branch],
    input: JSON.stringify({ revisions, legacyRoot: root.legacyRoot, name }) });
  return result.code === 0;
}
