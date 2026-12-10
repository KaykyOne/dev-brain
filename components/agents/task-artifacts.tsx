import { TaskBranchName } from "@/components/agents/task-branch-name";
import { TaskRepositoryDiff } from "@/components/agents/task-diff";
import { TaskPublication } from "@/components/agents/task-publication";
import { TaskOutputFiles } from "@/components/agents/task-output-files";
import type { TaskView } from "@/lib/tasks/service";
import type { listTaskPublications } from "@/lib/vps-agents/project-work";

export function TaskArtifacts({ task, publications, workerIssue, filesIssue, publishingBindings }: {
  task: TaskView; publications: Awaited<ReturnType<typeof listTaskPublications>>; workerIssue?: string;
  filesIssue?: string; publishingBindings: string[];
}) {
  const repositories = task.changedRepositories?.length ? task.changedRepositories
    : task.committed && task.resultBranch ? [{ path: "repo", branch: task.resultBranch }] : [];
  const revision = task.finishedAt ?? task.startedAt ?? task.resultBranch ?? "";
  const busy = task.status === "running" || task.status === "queued";
  const diffIssue = busy && !publications.some(({ status }) => status === "drafting") ? "O diff fica disponível após o encerramento da execução." : workerIssue;

  const folders = task.vpsWorkspace?.repositories.map(({ folder }) => folder) ?? (task.resultBranch ? ["repo"] : []);
  const locked = busy || publications.some(({ status }) => ["running", "pushQueued", "pushing", "pushFailed", "done"].includes(status));
  return (
    <div className="grid gap-3">
      {!!folders.length && <TaskOutputFiles taskId={task.id} folders={folders}
        issue={busy ? "Os arquivos ficam disponíveis após a execução." : filesIssue} />}
      {repositories.length > 0 ? <TaskBranchName taskId={task.id} branch={task.vpsBranchName} locked={locked} /> :
        <p className="text-sm text-muted-foreground">Nenhuma alteração salva nos repositórios desta tarefa.</p>}
      <ul className="grid min-w-0 gap-4">
      {repositories.map(({ path, branch, workspace }, index) => {
        const job = workspace && publications.find(({ bindingId, result }) => bindingId === workspace.bindingId
          && (result?.type !== "published" || !result.publishSha || result.publishSha === workspace.headSha));
        return (
          <li key={path} className="grid min-w-0 gap-3 rounded-lg border p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="grid min-w-0 gap-1">
                <h3 className="break-all text-sm font-semibold">{path}</h3>
                {branch && task.vpsBranchName && <code className="break-all text-xs text-muted-foreground">{task.vpsBranchName}</code>}
              </div>
              {workspace && (job?.result?.type === "published" || (publishingBindings.includes(workspace.bindingId)
                && (task.status === "done" || (busy && job?.status === "drafting")))) && (
                <TaskPublication taskId={task.id} bindingId={workspace.bindingId} workerIssue={workerIssue} branchName={task.vpsBranchName} job={job || undefined} />
              )}
              {!workspace && <p className="text-xs text-muted-foreground">A publicação exige um repositório GitHub vinculado ao checkout da tarefa.</p>}
            </div>
            <TaskRepositoryDiff key={`${task.id}:${path}:${revision}`} taskId={task.id} folder={path}
              revision={revision} issue={diffIssue} initiallyOpen={index === 0} />
          </li>
        );
      })}
      </ul>
    </div>
  );
}
