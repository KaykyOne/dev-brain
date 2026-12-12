import type { Metadata } from "next";
import { Suspense } from "react";
import Link from "next/link";

import { VpsSettingsForm } from "@/components/agents/vps-settings-form";
import { defaultVpsSettings } from "@/lib/validations/vps-execution";
import { WorkspaceExplorer } from "@/components/projects/workspace-explorer";
import { ProjectActiveToggle } from "@/components/projects/project-active-toggle";
import { DeleteProjectDialog } from "@/components/projects/delete-project-dialog";
import { CommitList } from "@/components/projects/commit-list";
import { RepoFiles } from "@/components/projects/repo-files";
import { ProjectForm } from "@/components/projects/project-form";
import { AddLibrarySkillsDialog } from "@/components/skills/add-library-skills-dialog";
import { ImportSkillsDialog } from "@/components/skills/import-skills-dialog";
import { SkillDialog } from "@/components/skills/skill-dialog";
import { SkillList } from "@/components/skills/skill-list";
import { ProposalTable } from "@/components/projects/proposal-table";
import { ContextSavings, ContextSavingsFallback } from "@/components/usage/context-savings";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { contextRepos } from "@/lib/context-repo";
import { getCurrentUser } from "@/lib/auth/dal";
import { formatDateTime, shortSha } from "@/lib/format";
import { getProjectDetail, listProjects, listProposals } from "@/lib/projects/queries";
import { getCommitHistory, getRepoInfo } from "@/lib/projects/repo-info";
import { countProjectSkills, listLibrarySkills, listLinkedLibrarySkills, listProjectSkills, listUniversalSkills } from "@/lib/skills/queries";

import { githubProjectBindings } from "@/lib/vps-agents/github";
import { githubBindingIssue } from "@/lib/vps-agents/projects";
import { getVpsWorkerStatus, isVpsWorkerOwner } from "@/lib/vps-agents/worker";
import { workspaceFileList } from "@/lib/vps-agents/workspace-files";

export async function generateMetadata({ params }: PageProps<"/projects/[slug]">): Promise<Metadata> {
  const { slug } = await params;
  return { title: slug };
}

const TABS = ["overview", "explorer", "files", "commits", "skills", "changes", "settings"];

export default async function ProjectPage({ params, searchParams }: PageProps<"/projects/[slug]">) {
  const { slug } = await params;
  const { tab } = await searchParams;
  const user = await getCurrentUser();
  const { project, pendingCount } = await getProjectDetail(user.id, slug);
  const showExplorer = isVpsWorkerOwner(user.email);
  const validTab = typeof tab === "string" && TABS.includes(tab) && (tab !== "explorer" || showExplorer);
  // Caminho crítico: só o que a aba aberta por padrão precisa. Skills e propostas carregam em streaming.
  const [repo, history, skillCounts] = await Promise.all([
    getRepoInfo(project),
    getCommitHistory(project),
    countProjectSkills(user.id, project.id),
  ]);

  const overview = [
    ["Repositório git", repo ? "Local, sem remoto (sem push)" : "Indisponível"],
    ["Branch principal", project.defaultBranch],
    ["Commits", repo ? String(repo.commits) : "—"],
    ["Último commit", repo?.head ? `${shortSha(repo.head.sha)} · ${formatDateTime(repo.head.date)}` : "—"],
    ["Arquivos versionados", repo ? String(repo.files.length) : "—"],
    ["Skills", `${skillCounts.universal} universais · ${skillCounts.linked} da biblioteca · ${skillCounts.project} do projeto`],
    ["Status", project.active ? "Ativo" : "Desativado"],
    ["Alterações pendentes", String(pendingCount)],
  ];

  return (
    <>
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-semibold tracking-tight">{project.name}</h1>
          {!project.active && <Badge variant="outline">Desativado</Badge>}
        </div>
        <p className="font-mono text-xs text-muted-foreground">{project.slug}</p>
        {project.description && <p className="max-w-2xl text-sm text-muted-foreground">{project.description}</p>}
      </div>

      <Tabs defaultValue={validTab ? tab : "overview"}>
        {/* Rolagem horizontal: 7 abas não cabem em telas estreitas. */}
        <div className="-mx-4 overflow-x-auto px-4 pb-1 sm:mx-0 sm:px-0">
          <TabsList className="w-max">
            <TabsTrigger value="overview">Visão geral</TabsTrigger>
            {showExplorer && <TabsTrigger value="explorer">Explorador</TabsTrigger>}
            <TabsTrigger value="files">Arquivos</TabsTrigger>
            <TabsTrigger value="commits">Commits{repo ? ` (${repo.commits})` : ""}</TabsTrigger>
            <TabsTrigger value="skills">Skills</TabsTrigger>
            <TabsTrigger value="changes">Alterações</TabsTrigger>
            <TabsTrigger value="settings">Configurações</TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="overview" className="pt-4">
          <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {overview.map(([label, value]) => (
              <div key={label} className="rounded-lg border p-4">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="mt-1 truncate font-medium">{value}</dd>
              </div>
            ))}
          </dl>
          {!repo && (
            <p className="mt-4 text-sm text-destructive">
              Não foi possível acessar o repositório git deste projeto. Verifique o volume em CONTEXT_REPOS_DIR.
            </p>
          )}
          <div className="mt-4">
            <Suspense fallback={<ContextSavingsFallback />}>
              <ContextSavings ownerId={user.id} projectId={project.id} />
            </Suspense>
          </div>
        </TabsContent>

        {showExplorer && (
          <TabsContent value="explorer" className="pt-4">
            <Suspense fallback={<TabFallback />}>
              <ExplorerTab ownerId={user.id} projectId={project.id} slug={project.slug} />
            </Suspense>
          </TabsContent>
        )}
        <TabsContent value="files" className="pt-4">
          <RepoFiles slug={project.slug} files={repo?.files ?? []} />
        </TabsContent>
        <TabsContent value="commits" className="pt-4">
          <CommitList commits={history} branch={project.defaultBranch} />
        </TabsContent>
        <TabsContent value="skills" className="space-y-8 pt-4">
          <Suspense fallback={<TabFallback />}>
            <SkillsTab userId={user.id} project={project} />
          </Suspense>
        </TabsContent>
        <TabsContent value="changes" className="pt-4">
          <Suspense fallback={<TabFallback />}>
            <ChangesTab projectId={project.id} slug={project.slug} />
          </Suspense>
        </TabsContent>

        <TabsContent value="settings" className="space-y-8 pt-4">
          {showExplorer && <VpsSettingsForm slug={slug} initial={project.vpsSettings ?? defaultVpsSettings} />}
          <Link href={`/settings/github?project=${project.slug}`} className="text-sm font-medium underline underline-offset-4">Gerenciar espaço de trabalho dos agentes</Link>
          <ProjectForm
            project={{
              id: project.id,
              name: project.name,
              slug: project.slug,
              description: project.description,
              repositoryPath: project.repositoryPath ?? "",
              defaultBranch: project.defaultBranch,
            }}
          />
          <div className="max-w-xl space-y-3 rounded-lg border p-4">
            <div>
              <p className="font-medium">Status do projeto</p>
              <p className="text-sm text-muted-foreground">
                Projetos desativados ficam indisponíveis no MCP: o agente é avisado para pedir a reativação. Também dá para ligar e desligar na página MCP.
              </p>
            </div>
            <ProjectActiveToggle id={project.id} active={project.active} />
          </div>
          <div className="max-w-xl space-y-3 rounded-lg border border-destructive/30 p-4">
            <div>
              <p className="font-medium">Zona de perigo</p>
              <p className="text-sm text-muted-foreground">Remove o projeto do DevBrain. O repositório git é preservado em .trash/ no volume de repositórios.</p>
            </div>
            <DeleteProjectDialog id={project.id} name={project.name} />
          </div>
        </TabsContent>
      </Tabs>
    </>
  );
}

function TabFallback() {
  return <Skeleton className="h-48 w-full" />;
}

type ProjectRow = Awaited<ReturnType<typeof getProjectDetail>>["project"];

async function SkillsTab({ userId, project }: { userId: string; project: ProjectRow }) {
  const [universalSkills, projectSkills, linkedSkills, librarySkills, allProjects] = await Promise.all([
    listUniversalSkills(userId),
    listProjectSkills(project.id),
    listLinkedLibrarySkills(project.id),
    listLibrarySkills(userId),
    listProjects(userId),
  ]);

  const projectRefs = allProjects.map(({ id, name }) => ({ id, name }));
  const linkedIds = new Set(linkedSkills.map((skill) => skill.id));
  const availableLibrary = librarySkills.filter((skill) => !linkedIds.has(skill.id));

  return (
    <>
          <section className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2 className="font-semibold">Deste projeto</h2>
            <p className="text-sm text-muted-foreground">Valem só para {project.name}.</p>
          </div>
          <div className="flex flex-wrap gap-2 sm:shrink-0">
            <ImportSkillsDialog target={project.id} />
            <SkillDialog mode="create" target={project.id} />
          </div>
        </div>
        <SkillList
          skills={projectSkills}
          project={project}
          allProjects={projectRefs}
          emptyTitle="Nenhuma skill específica"
          emptyDescription="Crie skills para procedimentos próprios deste projeto."
        />
      </section>
      <section className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2 className="font-semibold">Da biblioteca</h2>
            <p className="text-sm text-muted-foreground">
              Skills genéricas aplicadas a este projeto. Edite-as em <Link href="/skills" className="underline">Skills</Link>.
            </p>
          </div>
          <div className="sm:shrink-0">
            <AddLibrarySkillsDialog projectId={project.id} projectName={project.name} available={availableLibrary} />
          </div>
        </div>
        <SkillList
          skills={linkedSkills}
          unlinkFrom={{ id: project.id }}
          emptyTitle="Nenhuma skill da biblioteca neste projeto"
          emptyDescription="Aplique skills genéricas da biblioteca, como o fluxo de autodeploy, sem copiar o conteúdo."
        />
      </section>
      <section className="space-y-3">
        <div>
          <h2 className="font-semibold">Universais</h2>
          <p className="text-sm text-muted-foreground">
            Aplicadas a todos os projetos. Gerencie em <Link href="/skills" className="underline">Skills</Link>.
          </p>
        </div>
        <SkillList
          skills={universalSkills}
          readOnly
          emptyTitle="Nenhuma skill universal"
          emptyDescription="Skills universais criadas em Skills aparecem aqui automaticamente."
        />
      </section>
    </>
  );
}

async function ChangesTab({ projectId, slug }: { projectId: string; slug: string }) {
  const proposals = await listProposals(projectId);

  const currentContents: Record<string, string> = {};
  await Promise.all(
    proposals
      .filter((proposal) => proposal.status === "pending")
      .map(async ({ filePath }) => {
        const file = await contextRepos.read(slug, filePath).catch(() => null);
        if (file) currentContents[filePath] = file.content;
      }),
  );

  return <ProposalTable proposals={proposals} currentContents={currentContents} />;
}

async function ExplorerTab({ ownerId, projectId, slug }: { ownerId: string; projectId: string; slug: string }) {
  const [bindings, files, worker] = await Promise.all([
    githubProjectBindings(ownerId, true), workspaceFileList(projectId), getVpsWorkerStatus(ownerId),
  ]);
  const repos = bindings.filter((binding) => binding.projectId === projectId).map((binding) => ({
    id: binding.id, folder: binding.folder, repository: binding.repository, branch: binding.branch,
    issue: githubBindingIssue(binding),
  }));
  const workerIssue = !worker.online ? "O executor da VPS está offline."
    : !worker.projectWork ? "Atualize o executor da VPS para abrir os arquivos dos repositórios." : null;
  return <WorkspaceExplorer projectId={projectId} slug={slug} repos={repos} files={files.map(({ path }) => path)}
    workerIssue={workerIssue} repositoryFiles={worker.online && worker.repositoryFiles} />;
}
