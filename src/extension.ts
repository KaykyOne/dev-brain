import * as fs from 'fs';
import * as vscode from 'vscode';
import { git, tryGit, worktrees } from './git';
import { NewTaskPanel } from './newTaskPanel';
import { TaskQueue } from './queue';
import { TaskTreeProvider } from './tree';
import { Task } from './types';

export function activate(ctx: vscode.ExtensionContext): void {
  const queue = new TaskQueue(ctx);
  const tree = new TaskTreeProvider(queue);
  const view = vscode.window.createTreeView('agentTasks.queue', { treeDataProvider: tree });

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'agentTasks.queue.focus';
  const refreshStatus = () => {
    const running = queue.all().filter((t) => t.status === 'running').length;
    const queued = queue.all().filter((t) => t.status === 'queued').length;
    view.badge = running + queued ? { value: running + queued, tooltip: `${running} executando, ${queued} na fila` } : undefined;
    if (running + queued === 0) {
      status.hide();
      return;
    }
    status.text = `${running ? '$(sync~spin)' : '$(debug-pause)'} ${running} rodando · ${queued} na fila`;
    status.tooltip = queue.isPaused() ? 'Agent Tasks — fila pausada' : 'Agent Tasks';
    status.show();
  };
  queue.onDidChange(refreshStatus);
  refreshStatus();

  // Atualiza o tempo decorrido das tarefas em execução.
  const ticker = setInterval(() => {
    if (queue.all().some((t) => t.status === 'running')) {
      tree.refresh();
    }
  }, 5000);

  /** Comandos recebem o Task (árvore) ou o id (notificações). */
  const resolve = (arg: Task | string | undefined): Task | undefined => {
    const id = typeof arg === 'string' ? arg : arg?.id ?? view.selection.find((n) => 'id' in n)?.id;
    return id ? queue.get(id) : undefined;
  };

  const reg = (id: string, fn: (...args: any[]) => unknown) =>
    ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));

  reg('agentTasks.newTask', () => NewTaskPanel.show(ctx, queue));
  reg('agentTasks.pause', () => queue.setPaused(true));
  reg('agentTasks.resume', async () => {
    await queue.setPaused(false);
    queue.pump();
  });
  reg('agentTasks.clearFinished', () => queue.clearFinished());
  reg('agentTasks.moveUp', (a) => resolve(a) && queue.move(resolve(a)!.id, -1));
  reg('agentTasks.moveDown', (a) => resolve(a) && queue.move(resolve(a)!.id, 1));

  reg('agentTasks.cancel', async (a) => {
    const t = resolve(a);
    if (!t) {
      return;
    }
    if (t.status === 'running') {
      const ok = await vscode.window.showWarningMessage(`Interromper "${t.title}"?`, { modal: true }, 'Interromper');
      if (ok !== 'Interromper') {
        return;
      }
    }
    queue.cancel(t.id);
    queue.pump();
  });

  reg('agentTasks.retry', (a) => {
    const t = resolve(a);
    if (t) {
      queue.retry(t.id);
      queue.pump();
    }
  });

  reg('agentTasks.delete', async (a) => {
    const t = resolve(a);
    if (!t) {
      return;
    }
    const ownWorktree = t.worktreePath && fs.existsSync(t.worktreePath) && t.worktreePath.startsWith(queue.worktreeRoot);
    const choices = ownWorktree ? ['Excluir e remover worktree', 'Excluir só a tarefa'] : ['Excluir'];
    const pick = await vscode.window.showWarningMessage(
      `Excluir a tarefa "${t.title}"? A branch ${t.branch} é mantida.`,
      { modal: true },
      ...choices,
    );
    if (!pick) {
      return;
    }
    queue.remove(t.id);
    if (pick === 'Excluir e remover worktree' && t.worktreePath) {
      try {
        await git(t.repoRoot, ['worktree', 'remove', '--force', t.worktreePath]);
      } catch (e) {
        void vscode.window.showErrorMessage(`Não consegui remover o worktree: ${(e as Error).message}`);
      }
    }
  });

  reg('agentTasks.openLog', async (a) => {
    const t = resolve(a);
    if (!t) {
      return;
    }
    if (!fs.existsSync(t.logPath)) {
      fs.writeFileSync(t.logPath, t.status === 'queued' ? '[agent-tasks] Aguardando na fila...\n' : '');
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(t.logPath));
    const editor = await vscode.window.showTextDocument(doc, { preview: true });
    const end = doc.lineAt(doc.lineCount - 1).range.end;
    editor.revealRange(new vscode.Range(end, end));
  });

  reg('agentTasks.showDiff', async (a) => {
    const t = resolve(a);
    if (!t) {
      return;
    }
    const cwd = t.cwd && fs.existsSync(t.cwd) ? t.cwd : t.repoRoot;
    let diff: string;
    if (t.startCommit) {
      // Commits da tarefa + o que ficou sem commit no diretório dela.
      const committed = (await tryGit(cwd, ['diff', `${t.startCommit}..${t.branch}`])) ?? '';
      const pending = cwd !== t.repoRoot || t.status === 'running' ? (await tryGit(cwd, ['diff', 'HEAD'])) ?? '' : '';
      const log = (await tryGit(cwd, ['log', '--oneline', `${t.startCommit}..${t.branch}`])) ?? '';
      diff =
        `# ${t.title} — ${t.branch}\n# Commits:\n${log.replace(/^/gm, '#   ')}\n` +
        committed +
        (pending ? `\n# --- Alterações não commitadas ---\n${pending}` : '');
    } else {
      diff = '# A tarefa ainda não começou.\n';
    }
    if (!diff.trim()) {
      void vscode.window.showInformationMessage('Nenhuma alteração.');
      return;
    }
    const doc = await vscode.workspace.openTextDocument({ content: diff, language: 'diff' });
    await vscode.window.showTextDocument(doc, { preview: true });
  });

  reg('agentTasks.openWorktree', async (a) => {
    const t = resolve(a);
    if (!t) {
      return;
    }
    let dir = t.worktreePath ?? t.cwd;
    if (!dir || !fs.existsSync(dir)) {
      dir = (await worktrees(t.repoRoot)).find((w) => w.branch === t.branch)?.path;
    }
    if (!dir) {
      void vscode.window.showInformationMessage(`A branch ${t.branch} não está aberta em nenhum worktree.`);
      return;
    }
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(dir), { forceNewWindow: true });
  });

  ctx.subscriptions.push(queue, view, status, { dispose: () => clearInterval(ticker) });
  queue.pump();
}

export function deactivate(): void {}
