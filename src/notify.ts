import { execFile } from 'child_process';
import * as vscode from 'vscode';
import { AGENT_LABEL, Task } from './types';

function systemNotify(title: string, body: string, ok: boolean): void {
  if (!vscode.workspace.getConfiguration('agentTasks').get<boolean>('systemNotification', true)) {
    return;
  }
  const done = () => undefined;
  if (process.platform === 'linux') {
    execFile(
      'notify-send',
      ['-a', 'Agent Tasks', '-u', ok ? 'normal' : 'critical', '-i', ok ? 'dialog-information' : 'dialog-error', title, body],
      done,
    );
  } else if (process.platform === 'darwin') {
    const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    execFile('osascript', ['-e', `display notification "${esc(body)}" with title "${esc(title)}"`], done);
  }
}

function oneLine(text: string | undefined, max: number): string {
  const s = (text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

export async function notifyFinished(task: Task): Promise<void> {
  const ok = task.status === 'done';
  const who = AGENT_LABEL[task.agent];
  const head = ok ? `✅ ${who} concluiu "${task.title}"` : `❌ "${task.title}" falhou (${who})`;
  const detail = ok ? oneLine(task.summary, 180) : oneLine(task.error, 180);

  const branch = task.branch ?? task.requestedBranch ?? 'sem branch';
  const sync = ok && task.syncNote ? ` ${task.syncNote}` : '';
  systemNotify(head, `${branch}${detail ? ' — ' + detail : ''}${sync}`, ok);

  const actions = ['Abrir conversa', 'Ver alterações', 'Ver log'];
  if (task.worktreePath) {
    actions.push('Abrir worktree');
  }
  // As notificações do VS Code mostram no máximo 3 botões.
  actions.splice(3);
  const msg = `${head} na branch ${branch}.${detail ? ' ' + detail : ''}${sync}`;
  const pick = ok
    ? await vscode.window.showInformationMessage(msg, ...actions)
    : await vscode.window.showErrorMessage(msg, 'Abrir conversa', 'Editar tarefa', 'Ver log');

  const cmd: Record<string, string> = {
    'Abrir conversa': 'agentTasks.openChat',
    'Ver alterações': 'agentTasks.showDiff',
    'Ver log': 'agentTasks.openLog',
    'Abrir worktree': 'agentTasks.openWorktree',
    'Editar tarefa': 'agentTasks.editTask',
    'Rodar de novo': 'agentTasks.retry',
  };
  if (pick) {
    await vscode.commands.executeCommand(cmd[pick], task.id);
  }
}
