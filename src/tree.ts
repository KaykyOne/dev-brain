import * as path from 'path';
import * as vscode from 'vscode';
import { TaskQueue } from './queue';
import { AGENT_LABEL, Task, TaskStatus } from './types';

type Group = { kind: 'group'; status: TaskStatus; label: string };
type Node = Group | Task;

const GROUPS: Group[] = [
  { kind: 'group', status: 'running', label: 'Executando' },
  { kind: 'group', status: 'queued', label: 'Na fila' },
  { kind: 'group', status: 'failed', label: 'Com falha' },
  { kind: 'group', status: 'done', label: 'Concluídas' },
  { kind: 'group', status: 'cancelled', label: 'Canceladas' },
];

const ICONS: Record<TaskStatus, vscode.ThemeIcon> = {
  running: new vscode.ThemeIcon('sync~spin', new vscode.ThemeColor('charts.blue')),
  queued: new vscode.ThemeIcon('clock'),
  done: new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('testing.iconPassed')),
  failed: new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed')),
  cancelled: new vscode.ThemeIcon('circle-slash'),
};

function isGroup(n: Node): n is Group {
  return (n as Group).kind === 'group';
}

function elapsed(t: Task): string {
  if (!t.startedAt) {
    return '';
  }
  const s = Math.round(((t.finishedAt ?? Date.now()) - t.startedAt) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}min ${s % 60}s`;
}

export class TaskTreeProvider implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly queue: TaskQueue) {
    queue.onDidChange(() => this.refresh());
  }

  refresh(): void {
    this.emitter.fire(undefined);
  }

  getChildren(node?: Node): Node[] {
    if (!node) {
      return GROUPS.filter((g) => this.queue.all().some((t) => t.status === g.status));
    }
    if (isGroup(node)) {
      const list = this.queue.all().filter((t) => t.status === node.status);
      // Fila na ordem de execução; finalizadas da mais recente para a mais antiga.
      return node.status === 'queued' || node.status === 'running'
        ? list
        : [...list].sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
    }
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (isGroup(node)) {
      const count = this.queue.all().filter((t) => t.status === node.status).length;
      const item = new vscode.TreeItem(
        `${node.label} (${count})`,
        node.status === 'done' || node.status === 'cancelled'
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.Expanded,
      );
      item.id = `group:${node.status}`;
      if (node.status === 'queued' && this.queue.isPaused()) {
        item.description = 'pausada';
      }
      return item;
    }

    const t = node;
    const item = new vscode.TreeItem(t.title, vscode.TreeItemCollapsibleState.None);
    item.id = t.id;
    item.iconPath = ICONS[t.status];
    item.contextValue = `task.${t.status}`;
    const multiRepo = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
    item.description = [
      AGENT_LABEL[t.agent],
      t.branch,
      multiRepo ? path.basename(t.repoRoot) : '',
      t.status === 'running' || t.finishedAt ? elapsed(t) : '',
    ]
      .filter(Boolean)
      .join(' · ');

    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${t.title}**\n\n`);
    md.appendMarkdown(`$(hubot) ${AGENT_LABEL[t.agent]} · $(git-branch) \`${t.branch}\``);
    if (t.createBranch && t.baseRef) {
      md.appendMarkdown(` (de \`${t.baseRef}\`)`);
    }
    md.appendMarkdown(`\n\n$(repo) ${t.repoRoot}\n\n---\n\n`);
    md.appendText(t.prompt.length > 600 ? t.prompt.slice(0, 600) + '…' : t.prompt);
    if (t.summary) {
      md.appendMarkdown('\n\n---\n\n**Resumo do agente**\n\n');
      md.appendText(t.summary.length > 1200 ? t.summary.slice(0, 1200) + '…' : t.summary);
    }
    if (t.error && t.status !== 'done') {
      md.appendMarkdown('\n\n---\n\n$(error) ');
      md.appendText(t.error);
    }
    item.tooltip = md;
    item.command = { command: 'agentTasks.openLog', title: 'Ver log', arguments: [t.id] };
    return item;
  }
}
