import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { DevBrainClient, detectFromClaudeConfig, normalizeBaseUrl } from './devbrain';
import { git, tryGit, worktrees } from './git';
import { NewTaskPanel } from './newTaskPanel';
import { detectSlug, saveProjectLink, workspaceRepoRoots } from './projects';
import { LocalTaskQueue } from './queue';
import { TaskQueueApi } from './queueApi';
import { RemoteTaskQueue } from './remoteQueue';
import { QueueViewProvider } from './sidebarView';
import { RepoState, Task } from './types';

const TOKEN_SECRET = 'agentTasks.devbrain.token';

async function createQueue(ctx: vscode.ExtensionContext): Promise<TaskQueueApi> {
  const url = vscode.workspace.getConfiguration('agentTasks').get<string>('devbrain.url', '').trim();
  const token = await ctx.secrets.get(TOKEN_SECRET);
  return url && token ? new RemoteTaskQueue(ctx, new DevBrainClient(url, token)) : new LocalTaskQueue(ctx);
}

export async function activate(ctx: vscode.ExtensionContext): Promise<void> {
  let queue = await createQueue(ctx);
  const view = new QueueViewProvider(ctx.extensionUri, queue);
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider(QueueViewProvider.id, view, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'agentTasks.queue.focus';
  const refreshStatus = () => {
    const running = queue.all().filter((t) => t.status === 'running' && queue.isLocal(t)).length;
    const queued = queue.all().filter((t) => t.status === 'queued').length;
    if (running + queued === 0) {
      status.hide();
      return;
    }
    status.text = `${running ? '$(sync~spin)' : '$(debug-pause)'} ${running} rodando · ${queued} na fila`;
    status.tooltip = queue.isPaused() ? 'Agent Tasks — fila pausada nesta máquina' : 'Agent Tasks';
    status.show();
  };
  let queueSub = queue.onDidChange(refreshStatus);
  refreshStatus();

  /** Troca a fila (conectar/desconectar). Não troca com tarefa rodando nesta janela. */
  async function swapQueue(): Promise<boolean> {
    if (queue.all().some((t) => t.status === 'running' && queue.isLocal(t))) {
      void vscode.window.showWarningMessage(
        'Há uma tarefa executando nesta janela. A mudança vale depois que ela terminar e a janela for recarregada.',
      );
      return false;
    }
    queueSub.dispose();
    queue.dispose();
    queue = await createQueue(ctx);
    queueSub = queue.onDidChange(refreshStatus);
    view.setQueue(queue);
    refreshStatus();
    queue.pump();
    return true;
  }

  /** Comandos recebem o id da tarefa (sidebar e notificações). */
  const resolve = (arg: Task | string | undefined): Task | undefined => {
    const id = typeof arg === 'string' ? arg : arg?.id;
    return id ? queue.get(id) : undefined;
  };

  const reg = (id: string, fn: (...args: any[]) => unknown) =>
    ctx.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: any[]) => {
        try {
          return await fn(...args);
        } catch (e) {
          void vscode.window.showErrorMessage(`Agent Tasks: ${(e as Error).message}`);
        }
      }),
    );

  reg('agentTasks.newTask', () => NewTaskPanel.show(ctx, queue));
  reg('agentTasks.pause', () => queue.setPaused(true));
  reg('agentTasks.resume', () => queue.setPaused(false));
  reg('agentTasks.refresh', async () => {
    await queue.refresh();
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
    await queue.cancel(t.id);
  });

  reg('agentTasks.retry', (a) => {
    const t = resolve(a);
    return t && queue.retry(t.id);
  });

  reg('agentTasks.delete', async (a) => {
    const t = resolve(a);
    if (!t) {
      return;
    }
    const ownWorktree =
      t.worktreePath && fs.existsSync(t.worktreePath) && t.worktreePath.startsWith(queue.worktreeRoot);
    const choices = ownWorktree ? ['Excluir e remover worktree', 'Excluir só a tarefa'] : ['Excluir'];
    const where = t.remote ? ' Ela também sai do DevBrain.' : '';
    const pick = await vscode.window.showWarningMessage(
      `Excluir a tarefa "${t.title}"?${where} A branch${t.branch ? ` ${t.branch}` : ''} é mantida.`,
      { modal: true },
      ...choices,
    );
    if (!pick) {
      return;
    }
    await queue.remove(t.id);
    if (pick === 'Excluir e remover worktree' && t.worktreePath) {
      // Um worktree por repositório (pasta pai) ou um só (repositório único).
      const trees = t.repoStates?.filter((s) => s.worktree && !s.dropped) ?? [];
      const targets = trees.length ? trees.map((s) => ({ root: s.root, dir: s.dir })) : [{ root: t.repoRoot, dir: t.worktreePath }];
      for (const { root, dir } of targets) {
        try {
          await git(root, ['worktree', 'remove', '--force', dir]);
        } catch (e) {
          void vscode.window.showErrorMessage(`Não consegui remover o worktree ${dir}: ${(e as Error).message}`);
        }
      }
      if (trees.length) {
        fs.rmSync(t.worktreePath, { recursive: true, force: true });
      }
    }
  });

  reg('agentTasks.openLog', async (a) => {
    const t = resolve(a);
    if (!t) {
      return;
    }
    if (!fs.existsSync(t.logPath)) {
      fs.mkdirSync(path.dirname(t.logPath), { recursive: true });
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
    // Workspaces com vários repositórios guardam o estado de cada um; tarefas antigas, só cwd/startCommit.
    const states: RepoState[] = t.repoStates?.length
      ? t.repoStates
      : t.startCommit
        ? [{ rel: '.', root: t.repoRoot, dir: t.cwd ?? t.repoRoot, worktree: !!t.worktreePath, created: !!t.createBranch, startCommit: t.startCommit }]
        : [];
    if (!states.length || !t.branch) {
      void vscode.window.showInformationMessage('A tarefa ainda não começou nesta máquina.');
      return;
    }
    const multi = states.length > 1 || states[0].rel !== '.';
    const parts: string[] = [`# ${t.title} — ${t.branch}`];
    for (const st of states) {
      if (st.dropped || !st.startCommit) {
        continue;
      }
      const dir = fs.existsSync(st.dir) ? st.dir : st.root;
      const committed = (await tryGit(dir, ['diff', `${st.startCommit}..${t.branch}`])) ?? '';
      const pending = st.worktree || t.status === 'running' ? (await tryGit(dir, ['diff', 'HEAD'])) ?? '' : '';
      if (!committed && !pending && multi) {
        continue;
      }
      const log = (await tryGit(dir, ['log', '--oneline', `${st.startCommit}..${t.branch}`])) ?? '';
      if (multi) {
        parts.push(`\n# ===== ${st.rel} =====`);
      }
      parts.push(`# Commits:\n${log.replace(/^/gm, '#   ')}`, committed);
      if (pending) {
        parts.push(`# --- Alterações não commitadas ---\n${pending}`);
      }
    }
    const diff = parts.join('\n');
    if (parts.length === 1 || !diff.replace(/^#.*$/gm, '').trim()) {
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
    if ((!dir || !fs.existsSync(dir)) && t.branch && t.repoRoot) {
      dir = (await worktrees(t.repoRoot)).find((w) => w.branch === t.branch)?.path;
    }
    if (!dir) {
      void vscode.window.showInformationMessage(`A branch ${t.branch ?? ''} não está aberta em nenhum worktree.`);
      return;
    }
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(dir), { forceNewWindow: true });
  });

  // ---------- DevBrain ----------

  reg('agentTasks.openInDevBrain', async (a) => {
    const t = resolve(a);
    const url = queue.connection().url;
    if (!url) {
      return;
    }
    const target = t?.remote ? `${url}/tasks?task=${t.id}` : `${url}/tasks`;
    await vscode.env.openExternal(vscode.Uri.parse(target));
  });

  reg('agentTasks.connect', async () => {
    const cfg = vscode.workspace.getConfiguration('agentTasks');
    const detected = detectFromClaudeConfig();
    const current = cfg.get<string>('devbrain.url', '');

    const url = await vscode.window.showInputBox({
      title: 'Conectar ao DevBrain (1/2)',
      prompt: 'URL do DevBrain (a mesma do painel; a URL do MCP também serve)',
      placeHolder: 'https://seu-servidor/devbrain',
      value: current || detected.url || '',
      ignoreFocusOut: true,
      validateInput: (v) => (/^https?:\/\/\S+$/.test(v.trim()) ? undefined : 'Informe uma URL http(s)'),
    });
    if (!url) {
      return;
    }

    let token = await ctx.secrets.get(TOKEN_SECRET);
    const sources: vscode.QuickPickItem[] = [];
    if (detected.token) {
      sources.push({ label: '$(key) Usar a chave do Claude Code', description: `${detected.token.slice(0, 8)}… (~/.claude.json)` });
    }
    if (token) {
      sources.push({ label: '$(lock) Manter a chave salva', description: `${token.slice(0, 8)}…` });
    }
    sources.push({ label: '$(edit) Colar outra chave', description: 'Gere em /mcp no painel do DevBrain' });

    const pick =
      sources.length === 1
        ? sources[0]
        : await vscode.window.showQuickPick(sources, { title: 'Conectar ao DevBrain (2/2)', placeHolder: 'Chave de acesso' });
    if (!pick) {
      return;
    }
    if (pick === sources.find((s) => s.label.includes('Claude Code'))) {
      token = detected.token;
    } else if (pick.label.includes('Colar')) {
      token = await vscode.window.showInputBox({
        title: 'Conectar ao DevBrain (2/2)',
        prompt: 'Chave de acesso da conta (começa com dvb_). Fica guardada no cofre de segredos do VS Code.',
        password: true,
        ignoreFocusOut: true,
        validateInput: (v) => (v.trim().startsWith('dvb_') ? undefined : 'A chave começa com dvb_'),
      });
    }
    if (!token) {
      return;
    }
    token = token.trim();

    const client = new DevBrainClient(normalizeBaseUrl(url), token);
    const projects = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Testando conexão com o DevBrain…' },
      () => client.projects(),
    );

    await ctx.secrets.store(TOKEN_SECRET, token);
    await cfg.update('devbrain.url', client.baseUrl, vscode.ConfigurationTarget.Global);
    await swapQueue();
    void vscode.window.showInformationMessage(
      `Conectado ao DevBrain (${projects.length} projeto${projects.length === 1 ? '' : 's'}). As tarefas agora ficam no servidor.`,
    );
  });

  reg('agentTasks.disconnect', async () => {
    const ok = await vscode.window.showWarningMessage(
      'Desconectar do DevBrain? As tarefas continuam no servidor; esta janela volta a usar a fila local.',
      { modal: true },
      'Desconectar',
    );
    if (ok !== 'Desconectar') {
      return;
    }
    await ctx.secrets.delete(TOKEN_SECRET);
    await vscode.workspace.getConfiguration('agentTasks').update('devbrain.url', undefined, vscode.ConfigurationTarget.Global);
    await swapQueue();
  });

  reg('agentTasks.linkProject', async () => {
    const url = vscode.workspace.getConfiguration('agentTasks').get<string>('devbrain.url', '');
    const token = await ctx.secrets.get(TOKEN_SECRET);
    if (!url || !token) {
      await vscode.commands.executeCommand('agentTasks.connect');
      return;
    }
    const roots = await workspaceRepoRoots();
    if (!roots.length) {
      void vscode.window.showWarningMessage('Abra uma pasta que seja um repositório git (ou que contenha repositórios).');
      return;
    }
    const root =
      roots.length === 1
        ? roots[0]
        : (
            await vscode.window.showQuickPick(
              roots.map((r) => ({ label: path.basename(r), description: r, root: r })),
              { title: 'Qual pasta?' },
            )
          )?.root;
    if (!root) {
      return;
    }
    const projects = await new DevBrainClient(url, token).projects();
    const detected = await detectSlug(root);
    const pick = await vscode.window.showQuickPick(
      [
        ...projects.map((p) => ({
          label: p.name,
          description: p.slug + (p.slug === detected ? ' · indicado no AGENTS.md' : '') + (p.active ? '' : ' · desativado'),
          slug: p.slug as string | undefined,
        })),
        ...(detected ? [{ label: '$(close) Usar o do AGENTS.md', description: detected, slug: undefined }] : []),
      ],
      { title: `Projeto do DevBrain para ${path.basename(root)}`, placeHolder: 'As tarefas deste projeto serão executadas neste repositório' },
    );
    if (!pick) {
      return;
    }
    await saveProjectLink(ctx, root, pick.slug);
    await queue.refresh();
    queue.pump();
  });

  ctx.subscriptions.push(status, { dispose: () => (queueSub.dispose(), queue.dispose()) });
  ctx.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => void queue.refresh()),
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (e.affectsConfiguration('agentTasks.devbrain.url')) {
        const url = vscode.workspace.getConfiguration('agentTasks').get<string>('devbrain.url', '');
        if ((queue.connection().url ?? '') !== url) {
          await swapQueue();
        }
      }
    }),
  );
  queue.pump();
}

export function deactivate(): void {}
