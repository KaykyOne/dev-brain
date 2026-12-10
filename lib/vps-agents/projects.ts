import "server-only";

import { env } from "@/lib/env";
import { listTaskProjects } from "@/lib/tasks/service";
import { githubProjectBindings, groupGithubBindings, isReadyGithubProject } from "./github";
import { getVpsWorkerStatus } from "./worker";
import { workspaceProjectsWithFiles } from "./workspace-files";

export function githubBindingIssue(binding: Awaited<ReturnType<typeof githubProjectBindings>>[number]) {
  if (isReadyGithubProject(binding)) return null;
  if (binding.status === "deleting") return "Aguardando exclusão na VPS.";
  if (binding.status === "deleteFailed") return "Falha ao excluir o clone na VPS.";
  if (binding.profileId && binding.profileStatus !== "connected" && binding.profileStatus !== "refresh") return "Reconecte o perfil GitHub deste repositório.";
  if (binding.status === "failed") return "Falha ao clonar. Confira o perfil e a branch em Vínculos GitHub.";
  return binding.status === "preparing" ? "Clonando na VPS…" : "Aguardando clonagem na VPS.";
}

export async function getVpsTaskAvailability(ownerId: string) {
  const [projects, github, worker, shared] = await Promise.all([
    listTaskProjects(ownerId), githubProjectBindings(ownerId), getVpsWorkerStatus(ownerId), workspaceProjectsWithFiles(ownerId),
  ]);
  const bindings = groupGithubBindings(github);
  const workspaceSlugs = new Set(shared.map(({ slug }) => slug));
  return { worker, projects: projects.filter(({ active }) => active).map(({ name, slug }) => {
    const repos = bindings.get(slug) ?? [];
    const blocked = repos.flatMap((repo) => {
      const issue = githubBindingIssue(repo);
      return issue ? [{ folder: repo.folder, issue }] : [];
    });
    let issue: string | null = null;
    if (!worker.online) issue = "Executor da VPS offline.";
    else if (!worker.staticReview) issue = "Atualize o executor da VPS para usar o modo de revisão sem comandos.";
    else if (!repos.length && !env.VPS_AGENT_PROJECTS.includes(slug)) issue = "Vincule um repositório GitHub ao projeto.";
    else if (blocked.length) issue = blocked.map((repo) => `${repo.folder} · ${repo.issue}`).join(" ");
    else if (!worker.workspace && (repos.length > 1 || workspaceSlugs.has(slug))) {
      issue = "Atualize o executor da VPS para usar o espaço de trabalho deste projeto.";
    } else if (!worker.projects.includes(slug)) {
      issue = repos.length ? "Aguardando o executor liberar o projeto." : "Checkout local indisponível no executor.";
    }
    return { slug, name, issue, repos: repos.map(({ folder, repository }) => ({ folder, repository })) };
  }) };
}
