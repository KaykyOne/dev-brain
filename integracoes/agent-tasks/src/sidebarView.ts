import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { canGeneratePullRequests } from './pullRequestDrafts';
import { TaskQueueApi } from './queueApi';
import { AGENT_LABEL } from './types';
import { mediaRoot, page } from './webviewHtml';
import { ownedCopies, taskRepos } from './worktree';

const ALLOWED_COMMANDS = new Set([
  'agentTasks.generatePullRequests',
  'agentTasks.githubAccount',
  'agentTasks.newTask',
  'agentTasks.pause',
  'agentTasks.resume',
  'agentTasks.clearFinished',
  'agentTasks.openLog',
  'agentTasks.showDiff',
  'agentTasks.openWorktree',
  'agentTasks.cancel',
  'agentTasks.retry',
  'agentTasks.delete',
  'agentTasks.moveUp',
  'agentTasks.moveDown',
  'agentTasks.openInDevBrain',
  'agentTasks.openChat',
  'agentTasks.bringLocal',
  'agentTasks.removeCopy',
  'agentTasks.editTask',
  'agentTasks.connect',
  'agentTasks.linkProject',
  'agentTasks.refresh',
]);

export class QueueViewProvider implements vscode.WebviewViewProvider {
  static readonly id = 'agentTasks.queue';
  private view?: vscode.WebviewView;
  private sub?: vscode.Disposable;
  private queue!: TaskQueueApi;

  constructor(
    private readonly extUri: vscode.Uri,
    queue: TaskQueueApi,
  ) {
    this.setQueue(queue);
  }

  /** Troca a fila (ao conectar/desconectar do DevBrain). */
  setQueue(queue: TaskQueueApi): void {
    this.sub?.dispose();
    this.queue = queue;
    this.sub = queue.onDidChange(() => this.push());
    this.push();
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot(this.extUri)] };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m: { type: string; command?: string; id?: string }) => {
      if (m.type === 'ready') {
        this.push();
      } else if (m.type === 'cmd' && m.command && ALLOWED_COMMANDS.has(m.command)) {
        void vscode.commands.executeCommand(m.command, m.id);
      }
    });
    view.onDidChangeVisibility(() => view.visible && this.push());
    this.updateBadge();
  }

  private updateBadge(): void {
    if (!this.view) {
      return;
    }
    const running = this.queue.all().filter((t) => t.status === 'running').length;
    const queued = this.queue.all().filter((t) => t.status === 'queued').length;
    this.view.badge =
      running + queued ? { value: running + queued, tooltip: `${running} executando, ${queued} na fila` } : undefined;
  }

  private push(): void {
    this.updateBadge();
    if (!this.view?.visible) {
      return;
    }
    const conn = this.queue.connection();
    const multiRepo = new Set(this.queue.all().map((t) => t.project ?? t.repoRoot)).size > 1;
    let pos = 0;
    const tasks = this.queue.all().map((t) => ({
      id: t.id,
      title: t.title,
      agent: AGENT_LABEL[t.agent],
      agentId: t.agent,
      branch: t.branch ?? t.requestedBranch ?? (t.branchMode === 'new' ? 'a IA cria' : '—'),
      repo: multiRepo ? t.projectName ?? path.basename(t.repoRoot) : '',
      local: this.queue.isLocal(t),
      remote: !!t.remote,
      runner: t.runner ?? '',
      attachments: t.attachments.length,
      hasSession: !!(t.sessionId || t.hasSession),
      isFollowUp: !!(t.isFollowUp || t.followUp),
      planFirst: !!t.planFirst,
      execModel: t.execModel ?? '',
      touchedRepos: (t.repoStates ?? []).filter((r) => r.rel !== '.' && r.touched).map((r) => r.rel),
      repoCount: (t.repoStates ?? []).filter((r) => r.rel !== '.').length,
      cancelRequested: !!t.cancelRequested,
      status: t.status,
      position: t.status === 'queued' ? ++pos : 0,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      createdAt: t.createdAt,
      canPR: canGeneratePullRequests(t),
      summary: t.summary ? t.summary.slice(0, 400) : '',
      error: t.status !== 'done' && t.error ? t.error.slice(0, 400) : '',
      committed: !!t.committed,
      hasWorktree: !!(t.cwd && fs.existsSync(t.cwd)),
      hasCopy: ownedCopies(t, this.queue.worktreeRoot).length > 0,
      canBring: this.queue.isLocal(t) && !!t.branch && taskRepos(t).length > 0,
    }));
    void this.view.webview.postMessage({ type: 'state', tasks, paused: this.queue.isPaused(), conn });
  }

  private html(webview: vscode.Webview): string {
    return page({
      webview,
      extUri: this.extUri,
      title: 'Agent Tasks',
      css: CSS,
      body: `
<div class="shell">
  <div class="toolbar">
    <button class="btn block" data-cmd="agentTasks.newTask"><span id="plusIcon"></span>Nova tarefa</button>
    <button class="btn outline icon-btn" id="pauseBtn"></button>
  </div>
  <div id="filters" class="filters" role="group" aria-label="Filtrar tarefas"></div>
  <div id="conn"></div>
  <div id="paused" class="alert paused" hidden></div>
  <div id="list"></div>
</div>`,
      script: SCRIPT,
    });
  }
}

const CSS = /* css */ `
  body { font-size: 13px; background: var(--background); }
  .shell { padding: 12px; display: grid; gap: 12px; }
  .toolbar { display: flex; gap: 6px; }
  .toolbar .btn.block { flex: 1; }
  .filters { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
  .chip { position: relative; display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 30px; padding: 0 6px; min-width: 0; border: 1px solid var(--border); border-radius: var(--radius-lg); background: transparent; color: var(--muted-foreground); font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap; transition: background-color .15s, color .15s, border-color .15s; }
  .chip:hover { background: var(--muted); color: var(--foreground); }
  .chip:focus-visible { outline: none; border-color: var(--ring); box-shadow: 0 0 0 3px color-mix(in oklch, var(--ring) 40%, transparent); }
  .chip[aria-pressed=true] { background: var(--secondary); border-color: var(--input); color: var(--foreground); }
  .chip .n { font-variant-numeric: tabular-nums; font-weight: 600; }
  .chip.running .n { color: var(--info); }
  .chip .alert-dot { position: absolute; top: 4px; right: 4px; width: 6px; height: 6px; border-radius: 999px; background: var(--destructive); }
  .no-match { text-align: center; font-size: 12px; color: var(--muted-foreground); padding: 24px 12px; border: 1px dashed var(--border); border-radius: var(--radius-xl); display: grid; gap: 8px; justify-items: center; }
  .alert.paused { align-items: center; justify-content: space-between; background: color-mix(in oklch, var(--warning) 10%, transparent); border-color: color-mix(in oklch, var(--warning) 35%, transparent); }
  .alert.paused .lead { display: flex; gap: 8px; align-items: center; font-weight: 500; }
  .alert.paused .lead .icon { margin: 0; color: var(--warning); }

  .section { display: grid; gap: 6px; }
  .section + .section { margin-top: 6px; }
  .section-head { display: flex; align-items: center; gap: 6px; padding: 0 2px; background: none; border: 0; color: var(--muted-foreground); font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; text-align: left; }
  .section-head:hover { color: var(--foreground); }
  .section-head .count { margin-left: auto; font-variant-numeric: tabular-nums; }
  .section-head .icon.chev { transition: transform .15s; }
  .section.collapsed .icon.chev { transform: rotate(-90deg); }
  .section.collapsed .items { display: none; }
  .items { display: grid; gap: 6px; }

  .task { position: relative; display: grid; gap: 8px; padding: 10px 12px; border-radius: var(--radius-lg); background: var(--card); box-shadow: 0 0 0 1px color-mix(in oklch, var(--foreground) 10%, transparent); cursor: pointer; transition: box-shadow .15s, background .15s; outline: none; }
  .task:hover { box-shadow: 0 0 0 1px color-mix(in oklch, var(--foreground) 20%, transparent); }
  .task:focus-visible { box-shadow: 0 0 0 1px var(--ring), 0 0 0 4px color-mix(in oklch, var(--ring) 40%, transparent); }
  .task.running { box-shadow: 0 0 0 1px color-mix(in oklch, var(--info) 45%, transparent); }
  .task.running::before { content: ''; position: absolute; left: 0; top: 10px; bottom: 10px; width: 2px; border-radius: 2px; background: var(--info); }
  .task-top { display: flex; gap: 8px; align-items: flex-start; }
  .task-top > .icon { margin-top: 1px; }
  .s-running { color: var(--info); } .s-done { color: var(--success); } .s-failed { color: var(--destructive); } .s-queued, .s-cancelled { color: var(--muted-foreground); }
  .pos { display: grid; place-content: center; min-width: 16px; height: 16px; margin-top: 1px; border-radius: 999px; background: var(--muted); color: var(--muted-foreground); font-size: 10px; font-weight: 600; }
  .task-title { flex: 1; min-width: 0; font-weight: 500; line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
  .time { font-size: 11px; color: var(--muted-foreground); font-variant-numeric: tabular-nums; white-space: nowrap; margin-top: 1px; }
  .meta { display: flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
  .meta .badge { font-size: 11px; height: 20px; padding: 0 7px; }
  .meta .badge.branch { font-family: var(--font-mono); font-size: 11px; max-width: 100%; }
  .snippet { font-size: 12px; color: var(--muted-foreground); line-height: 1.45; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }
  .snippet.err { color: var(--destructive); }
  .actions { display: flex; gap: 2px; margin: 0 -4px -4px; }
  .actions .spacer { flex: 1; }
  .actions .btn { color: var(--muted-foreground); }
  .actions .btn:hover { color: var(--foreground); }
  .actions .btn.danger:hover { color: var(--destructive); background: color-mix(in oklch, var(--destructive) 10%, transparent); }
  /* As ações ficam sempre abertas; o botão de cada card recolhe/expande (sem depender do hover, que fazia o card piscar). */
  .task .more { margin: -2px -4px 0 0; color: var(--muted-foreground); }
  .task .more .icon { transition: transform .15s; }
  .task.compact .actions { display: none; }
  .task.compact .more .icon { transform: rotate(-90deg); }

  .conn { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--muted-foreground); padding: 0 2px; min-width: 0; }
  .conn .dot { width: 7px; height: 7px; border-radius: 999px; background: var(--success); flex-shrink: 0; box-shadow: 0 0 0 3px color-mix(in oklch, var(--success) 20%, transparent); }
  .conn .host { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .conn .grow { flex: 1; }
  .conn .linkish { background: none; border: 0; padding: 0; font: inherit; color: var(--foreground); cursor: pointer; white-space: nowrap; }
  .conn .linkish:hover { text-decoration: underline; text-underline-offset: 3px; }
  .alert.conn-error { display: grid; gap: 8px; font-size: 12px; }
  .alert.conn-error .row { display: flex; gap: 8px; align-items: flex-start; }
  .alert.conn-error .actions-row { display: flex; gap: 6px; }
  .alert.warn { border-color: color-mix(in oklch, var(--warning) 40%, transparent); background: color-mix(in oklch, var(--warning) 8%, transparent); color: var(--foreground); }
  .alert.warn .icon { color: var(--warning); }
  .runner { font-size: 11px; color: var(--muted-foreground); align-self: center; }
  .empty { display: grid; justify-items: center; gap: 8px; text-align: center; padding: 32px 16px; border: 1px dashed var(--border); border-radius: var(--radius-xl); }
  .empty-icon { display: grid; place-content: center; width: 40px; height: 40px; border-radius: var(--radius-lg); background: var(--muted); margin-bottom: 4px; }
  .empty-title { font-size: 14px; font-weight: 500; }
  .empty-desc { font-size: 12px; color: var(--muted-foreground); max-width: 240px; margin-bottom: 8px; }
`;

const SCRIPT = /* js */ `
  let state = { tasks: [], paused: false };
  const saved = vscode.getState() || {};
  const collapsed = new Set(saved.collapsed ?? []);
  // Cards com as ações recolhidas (por padrão todas ficam abertas).
  const compact = new Set(saved.compact ?? []);
  // Filtro: 'queued' (pendentes), 'running' (ativas), 'finished' (concluídas, falhas e canceladas) ou null (tudo).
  let filter = saved.filter ?? null;
  const FILTERS = [
    ['queued', 'Pendentes', ['queued'], 'Tarefas na fila'],
    ['running', 'Ativas', ['running'], 'Tarefas em execução'],
    ['finished', 'Concluídas', ['done', 'failed', 'cancelled'], 'Tarefas que já terminaram (inclui falhas e canceladas)'],
  ];
  const saveState = () => vscode.setState({ collapsed: [...collapsed], compact: [...compact], filter });
  const SECTIONS = [
    ['running', 'Executando'], ['queued', 'Na fila'], ['failed', 'Com falha'], ['done', 'Concluídas'], ['cancelled', 'Canceladas'],
  ];
  const STATUS_ICON = { running: icon('loader', 'sm spin s-running'), done: icon('done', 'sm s-done'), failed: icon('failed', 'sm s-failed'), cancelled: icon('ban', 'sm s-cancelled'), queued: icon('clock', 'sm s-queued') };

  $('plusIcon').outerHTML = icon('plus');

  const cmd = (command, id) => vscode.postMessage({ type: 'cmd', command, id });

  function fmtDuration(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'min ' + String(s % 60).padStart(2, '0') + 's';
    return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'min';
  }
  function fmtAgo(ts) {
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 60) return 'agora';
    if (s < 3600) return 'há ' + Math.floor(s / 60) + 'min';
    if (s < 86400) return 'há ' + Math.floor(s / 3600) + 'h';
    return new Date(ts).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  }
  function timeText(t) {
    if (t.status === 'running') return fmtDuration(Date.now() - t.startedAt);
    if (t.status === 'queued') return fmtAgo(t.createdAt);
    if (t.startedAt && t.finishedAt) return fmtDuration(t.finishedAt - t.startedAt);
    return t.finishedAt ? fmtAgo(t.finishedAt) : '';
  }

  function action(name, command, title, extra = '') {
    return '<button class="btn ghost icon-btn xs ' + extra + '" data-cmd="' + command + '" title="' + title + '" aria-label="' + title + '">' + icon(name, 'sm') + '</button>';
  }
  function actionsFor(t) {
    const a = [];
    if (t.status === 'queued') {
      if (t.position > 1) a.push(action('up', 'agentTasks.moveUp', 'Subir na fila'));
      a.push(action('down', 'agentTasks.moveDown', 'Descer na fila'));
      a.push('<span class="spacer"></span>');
      a.push(action('log', 'agentTasks.openLog', 'Ver log'));
      a.push(action('ban', 'agentTasks.cancel', 'Cancelar', 'danger'));
      a.push(action('trash', 'agentTasks.delete', 'Excluir', 'danger'));
    } else if (t.status === 'running') {
      if (t.local) {
        a.push(action('log', 'agentTasks.openLog', 'Ver log ao vivo'));
        a.push(action('diff', 'agentTasks.showDiff', 'Ver alterações'));
        a.push(action('folder', 'agentTasks.openWorktree', 'Abrir worktree'));
      }
      if (t.remote) a.push(action('external', 'agentTasks.openInDevBrain', 'Abrir no DevBrain'));
      a.push('<span class="spacer"></span>');
      if (!t.cancelRequested) a.push(action('stop', 'agentTasks.cancel', 'Interromper', 'danger'));
    } else {
      if (t.canPR) a.push(action('pullRequest', 'agentTasks.generatePullRequests', 'Gerar PRs'));
      a.push(action('chat', 'agentTasks.openChat', t.hasSession ? 'Abrir a conversa (continuar)' : 'Abrir a conversa'));
      if (t.local) {
        a.push(action('diff', 'agentTasks.showDiff', 'Ver alterações'));
        a.push(action('log', 'agentTasks.openLog', 'Ver log'));
        if (t.hasWorktree) a.push(action('folder', 'agentTasks.openWorktree', 'Abrir a pasta em nova janela'));
        if (t.canBring) a.push(action('download', 'agentTasks.bringLocal', 'Trazer a branch para o meu checkout (testar)'));
        if (t.hasCopy) a.push(action('folderX', 'agentTasks.removeCopy', 'Apagar a cópia e manter só a branch (libera espaço)'));
      }
      if (t.remote) a.push(action('external', 'agentTasks.openInDevBrain', 'Abrir no DevBrain'));
      a.push('<span class="spacer"></span>');
      if (t.status === 'failed' || t.status === 'cancelled') a.push(action('edit', 'agentTasks.editTask', 'Editar tarefa'));
      a.push(action('retry', 'agentTasks.retry', 'Rodar de novo'));
      a.push(action('trash', 'agentTasks.delete', 'Excluir', 'danger'));
    }
    return a.join('');
  }

  function card(t) {
    const lead = t.status === 'queued' ? '<span class="pos">' + t.position + '</span>' : STATUS_ICON[t.status];
    const snippet = t.error
      ? '<div class="snippet err">' + esc(t.error) + '</div>'
      : t.summary ? '<div class="snippet">' + esc(t.summary) + '</div>' : '';
    const tip = 'Clique para abrir a conversa';
    const isCompact = compact.has(t.id);
    return '<div class="task ' + t.status + (isCompact ? ' compact' : '') + '" tabindex="0" data-id="' + t.id + '" data-local="' + (t.local ? '1' : '0') + '" title="' + tip + '">' +
      '<div class="task-top">' + lead + '<div class="task-title">' + esc(t.title) + '</div>' +
      '<span class="time" data-time="' + t.id + '">' + timeText(t) + '</span>' +
      '<button class="btn ghost icon-btn xs more" data-more="' + t.id + '" aria-expanded="' + !isCompact + '" title="Mostrar ou ocultar as ações" aria-label="Mostrar ou ocultar as ações">' + icon('chevronDown', 'sm') + '</button></div>' +
      '<div class="meta">' +
        '<span class="badge secondary">' + icon(t.agentId === 'codex' ? 'terminal' : 'sparkles', 'xs') + '<span>' + esc(t.agent) + '</span></span>' +
        '<span class="badge outline branch">' + icon('branch', 'xs') + '<span>' + esc(t.branch) + '</span></span>' +
        (t.repo ? '<span class="badge outline"><span>' + esc(t.repo) + '</span></span>' : '') +
        (t.touchedRepos && t.touchedRepos.length ? '<span class="badge outline" title="Repositórios alterados">' + icon('layers', 'xs') + '<span>' + esc(t.touchedRepos.join(', ')) + '</span></span>'
          : t.repoCount > 1 && t.status !== 'queued' ? '<span class="badge outline">' + icon('layers', 'xs') + '<span>' + t.repoCount + ' repos</span></span>' : '') +
        (t.attachments ? '<span class="badge outline">' + icon('paperclip', 'xs') + '<span>' + t.attachments + '</span></span>' : '') +
        (t.isFollowUp && t.status === 'queued' ? '<span class="badge secondary"><span>continuação</span></span>' : '') +
        (t.planFirst && t.status === 'queued' && !t.isFollowUp ? '<span class="badge outline"><span>planejar antes</span></span>' : '') +
        (t.cancelRequested && t.status === 'running' ? '<span class="badge destructive"><span>cancelando…</span></span>' : '') +
        (t.status === 'running' && !t.local && t.runner ? '<span class="runner">em ' + esc(t.runner) + '</span>' : '') +
        (t.status === 'done' && t.committed ? '<span class="badge success">' + icon('check', 'xs') + '<span>commitado</span></span>' : '') +
      '</div>' + snippet +
      '<div class="actions">' + actionsFor(t) + '</div>' +
    '</div>';
  }

  function renderConn(conn) {
    const el = $('conn');
    if (!conn) { el.innerHTML = ''; return; }
    if (conn.mode === 'local') {
      el.className = 'conn';
      el.innerHTML = icon('layers', 'xs') + '<span class="grow">Fila local</span><button class="linkish" data-cmd="agentTasks.connect">Conectar ao DevBrain</button>';
      return;
    }
    const host = (conn.url || '').replace(/^https?:[/][/]/, '');
    const noProject = !conn.ok && (!conn.projects || conn.projects.length === 0);
    if (conn.ok) {
      el.className = 'conn';
      el.innerHTML = '<span class="dot"></span><span class="host" title="' + esc(conn.url) + '">DevBrain · ' + esc(host) + '</span><span class="grow"></span>' +
        '<span title="Projetos atendidos por esta janela">' + esc((conn.projects || []).map((p) => p.slug).join(', ')) + '</span>';
      return;
    }
    el.className = 'alert conn-error ' + (noProject ? 'warn' : 'destructive');
    el.innerHTML = '<div class="row">' + icon('alert', 'sm') + '<span>' + esc(conn.message || 'Sem conexão com o DevBrain.') + '</span></div>' +
      '<div class="actions-row">' +
      (noProject ? '<button class="btn outline sm" data-cmd="agentTasks.linkProject">' + icon('link', 'xs') + 'Associar projeto</button>'
                 : '<button class="btn outline sm" data-cmd="agentTasks.refresh">' + icon('retry', 'xs') + 'Tentar de novo</button>' +
                   '<button class="btn ghost sm" data-cmd="agentTasks.connect">Reconfigurar</button>') +
      '</div>';
  }

  function render() {
    const { tasks, paused } = state;
    renderConn(state.conn);
    const inGroup = (statuses) => tasks.filter((t) => statuses.includes(t.status));

    $('pauseBtn').innerHTML = paused ? icon('play') : icon('pause');
    $('pauseBtn').title = paused ? 'Retomar fila' : 'Pausar fila';
    $('pauseBtn').dataset.cmd = paused ? 'agentTasks.resume' : 'agentTasks.pause';

    $('filters').hidden = tasks.length === 0;
    $('filters').innerHTML = FILTERS.map(([key, label, statuses, tip]) => {
      const failed = key === 'finished' ? tasks.filter((t) => t.status === 'failed').length : 0;
      return '<button class="chip ' + (key === 'running' ? 'running' : '') + '" data-filter="' + key + '" aria-pressed="' + (filter === key) + '" title="' + tip + '">' +
        label + '<span class="n">' + inGroup(statuses).length + '</span>' +
        (failed ? '<span class="alert-dot" title="' + failed + ' com falha"></span>' : '') + '</button>';
    }).join('');

    $('paused').hidden = !paused;
    $('paused').innerHTML = '<span class="lead">' + icon('pause', 'sm') + 'Fila pausada</span>' +
      '<button class="btn outline sm" data-cmd="agentTasks.resume">' + icon('play', 'xs') + 'Retomar</button>';

    if (tasks.length === 0) {
      $('list').innerHTML = '<div class="empty"><div class="empty-icon">' + icon('list') + '</div>' +
        '<div class="empty-title">Nenhuma tarefa</div>' +
        '<div class="empty-desc">' + (state.conn && state.conn.mode === 'devbrain'
          ? 'Cadastre aqui ou no painel do DevBrain. Esta janela pega a próxima da fila, executa numa branch própria e avisa quando terminar.'
          : 'Cadastre uma tarefa e o Claude Code ou o Codex executa numa branch própria. Você recebe uma notificação quando terminar.') + '</div>' +
        '<button class="btn sm" data-cmd="agentTasks.newTask">' + icon('plus', 'sm') + 'Nova tarefa</button></div>';
      return;
    }

    const active = FILTERS.find(([key]) => key === filter);
    if (active) {
      const list = inGroup(active[2]);
      if (!list.length) {
        $('list').innerHTML = '<div class="no-match">Nenhuma tarefa em "' + active[1].toLowerCase() + '".<button class="btn outline sm" data-filter="' + filter + '">Ver todas</button></div>';
        return;
      }
      // Fila na ordem de execução; terminadas da mais recente para a mais antiga.
      const sorted = filter === 'finished' ? [...list].sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
        : filter === 'running' ? [...list].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)) : list;
      $('list').innerHTML = '<div class="items">' + sorted.map(card).join('') + '</div>';
      return;
    }

    $('list').innerHTML = SECTIONS.map(([status, label]) => {
      let list = tasks.filter((t) => t.status === status);
      if (!list.length) return '';
      if (status !== 'queued' && status !== 'running') list = [...list].sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
      return '<div class="section' + (collapsed.has(status) ? ' collapsed' : '') + '" data-section="' + status + '">' +
        '<button class="section-head" data-toggle="' + status + '">' + icon('chevronDown', 'xs chev') + label +
        '<span class="count">' + list.length + '</span></button>' +
        '<div class="items">' + list.map(card).join('') + '</div></div>';
    }).join('');
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cmd]');
    if (btn) {
      e.stopPropagation();
      const task = btn.closest('.task');
      cmd(btn.dataset.cmd, task ? task.dataset.id : undefined);
      return;
    }
    const more = e.target.closest('[data-more]');
    if (more) {
      e.stopPropagation();
      const id = more.dataset.more;
      const card = more.closest('.task');
      const nowCompact = !compact.has(id);
      nowCompact ? compact.add(id) : compact.delete(id);
      card.classList.toggle('compact', nowCompact);
      more.setAttribute('aria-expanded', String(!nowCompact));
      saveState();
      return;
    }
    const chip = e.target.closest('[data-filter]');
    if (chip) {
      // Clicar no filtro ativo desmarca (volta a mostrar tudo).
      filter = filter === chip.dataset.filter ? null : chip.dataset.filter;
      saveState();
      render();
      return;
    }
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      const s = toggle.dataset.toggle;
      collapsed.has(s) ? collapsed.delete(s) : collapsed.add(s);
      saveState();
      toggle.parentElement.classList.toggle('collapsed');
      return;
    }
    const task = e.target.closest('.task');
    if (task) cmd('agentTasks.openChat', task.dataset.id);
  });
  document.addEventListener('keydown', (e) => {
    const task = e.target.closest && e.target.closest('.task');
    if (task && e.target === task && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); cmd('agentTasks.openChat', task.dataset.id); }
  });

  setInterval(() => {
    for (const t of state.tasks) {
      if (t.status !== 'running' && t.status !== 'queued') continue;
      const el = document.querySelector('[data-time="' + t.id + '"]');
      if (el) el.textContent = timeText(t);
    }
  }, 1000);

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'state') { state = data; render(); }
  });
  render();
  vscode.postMessage({ type: 'ready' });
`;
