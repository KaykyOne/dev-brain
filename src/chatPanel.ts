import * as fs from 'fs';
import * as vscode from 'vscode';
import { isValidModelName, modelConfig } from './executor';
import { TaskQueueApi } from './queueApi';
import { AGENT_LABEL, Task } from './types';
import { mediaRoot, page } from './webviewHtml';
import { ownedCopies, taskRepos } from './worktree';

const LOG_LINES = 40;

/** Últimas linhas do log local (atividade ao vivo). */
function readLogTail(file: string): string {
  try {
    const stat = fs.statSync(file);
    const size = Math.min(stat.size, 64 * 1024);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, stat.size - size);
    fs.closeSync(fd);
    return buf.toString('utf8').split('\n').slice(-LOG_LINES).join('\n').trim();
  } catch {
    return '';
  }
}

/** Conversa com o agente de uma tarefa: histórico, atividade ao vivo e caixa para continuar na mesma sessão. */
export class ChatPanel {
  private static readonly panels = new Map<string, ChatPanel>();

  static show(ctx: vscode.ExtensionContext, getQueue: () => TaskQueueApi, taskId: string): void {
    const existing = ChatPanel.panels.get(taskId);
    if (existing) {
      existing.panel.reveal();
      void existing.push();
      return;
    }
    const task = getQueue().get(taskId);
    ChatPanel.panels.set(taskId, new ChatPanel(ctx, getQueue, taskId, task?.title ?? 'Conversa'));
  }

  /** Avisa os painéis abertos que a fila mudou (ou foi trocada). */
  static refreshAll(): void {
    for (const p of ChatPanel.panels.values()) {
      p.schedule();
    }
  }

  private readonly panel: vscode.WebviewPanel;
  private readonly timer: NodeJS.Timeout;
  private pending?: NodeJS.Timeout;
  private last?: Task;

  private constructor(
    ctx: vscode.ExtensionContext,
    private readonly getQueue: () => TaskQueueApi,
    private readonly taskId: string,
    title: string,
  ) {
    this.panel = vscode.window.createWebviewPanel('agentTasks.chat', title, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [mediaRoot(ctx.extensionUri)],
    });
    this.panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'icon.svg');
    this.panel.webview.html = page({
      webview: this.panel.webview,
      extUri: ctx.extensionUri,
      title,
      css: CSS,
      body: BODY,
      script: SCRIPT,
    });
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m), null, ctx.subscriptions);
    // Enquanto executa, atualiza a atividade (log) e a conversa.
    this.timer = setInterval(() => {
      if (this.panel.visible && (this.last?.status === 'running' || this.last?.status === 'queued')) {
        void this.push();
      }
    }, 2500);
    this.panel.onDidDispose(() => {
      clearInterval(this.timer);
      if (this.pending) {
        clearTimeout(this.pending);
      }
      ChatPanel.panels.delete(taskId);
    });
  }

  private schedule(): void {
    if (this.pending) {
      return;
    }
    this.pending = setTimeout(() => {
      this.pending = undefined;
      void this.push();
    }, 800);
  }

  private async push(): Promise<void> {
    const queue = this.getQueue();
    const task = await queue.loadDetail(this.taskId);
    if (!task) {
      void this.panel.webview.postMessage({ type: 'gone' });
      return;
    }
    this.last = task;
    this.panel.title = task.title;
    const local = queue.isLocal(task);
    const hasSession = !!(task.sessionId || task.hasSession);
    const models = modelConfig()[task.agent];
    void this.panel.webview.postMessage({
      type: 'state',
      task: {
        id: task.id,
        title: task.title,
        prompt: task.prompt,
        agent: AGENT_LABEL[task.agent],
        status: task.status,
        branch: task.branch ?? task.requestedBranch ?? (task.branchMode === 'new' ? 'nova branch' : ''),
        planModel: task.planModel ?? '',
        execModel: task.execModel ?? '',
        planFirst: !!task.planFirst,
        createdAt: task.createdAt,
        runner: task.runner ?? '',
        remote: !!task.remote,
        error: task.error ?? '',
        summary: task.summary ?? '',
        isFollowUp: !!(task.isFollowUp || task.followUp),
        attachments: task.attachments.map((a) => a.name),
        messages: task.messages ?? [],
      },
      local,
      hasCopy: local && ownedCopies(task, queue.worktreeRoot).length > 0,
      canBring: local && !!task.branch && taskRepos(task).length > 0 && task.status !== 'running' && task.status !== 'queued',
      canFollowUp: hasSession && task.status !== 'queued' && task.status !== 'running',
      hasSession,
      activity: local && (task.status === 'running' || task.status === 'queued') ? readLogTail(task.logPath) : '',
      suggestions: models.suggestions,
    });
  }

  private async onMessage(m: { type: string; content?: string; model?: string; command?: string }): Promise<void> {
    if (m.type === 'ready') {
      await this.push();
    } else if (m.type === 'send') {
      const content = (m.content ?? '').trim();
      const model = (m.model ?? '').trim();
      try {
        if (!content || content.length > 50_000) {
          throw new Error('Escreva a mensagem.');
        }
        if (!isValidModelName(model)) {
          throw new Error('Nome de modelo inválido.');
        }
        await this.getQueue().followUp(this.taskId, content, model || undefined);
        void this.panel.webview.postMessage({ type: 'sent' });
        await this.push();
      } catch (e) {
        void this.panel.webview.postMessage({ type: 'error', message: (e as Error).message });
      }
    } else if (m.type === 'cmd' && m.command && /^agentTasks\.(openLog|showDiff|openWorktree|openInDevBrain|cancel|retry|editTask|bringLocal|removeCopy)$/.test(m.command)) {
      await vscode.commands.executeCommand(m.command, this.taskId);
    }
  }
}

const CSS = /* css */ `
  body { display: flex; flex-direction: column; height: 100vh; }
  .head { padding: 16px 24px 12px; border-bottom: 1px solid var(--border); display: grid; gap: 8px; }
  .head-top { display: flex; align-items: flex-start; gap: 10px; }
  .head h1 { margin: 0; font-size: 17px; font-weight: 600; line-height: 1.35; flex: 1; min-width: 0; }
  .head .tools { display: flex; gap: 2px; }
  .meta { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; font-size: 12px; color: var(--muted-foreground); }
  .meta .badge { font-size: 11px; }
  .s-running { color: var(--info); } .s-done { color: var(--success); } .s-failed { color: var(--destructive); } .s-queued, .s-cancelled { color: var(--muted-foreground); }
  .scroll { flex: 1; overflow-y: auto; }
  .thread { max-width: 820px; margin: 0 auto; padding: 20px 24px 8px; display: grid; gap: 18px; }
  .msg { display: flex; gap: 12px; }
  .avatar { width: 28px; height: 28px; border-radius: 999px; display: grid; place-content: center; flex-shrink: 0; background: var(--muted); color: var(--muted-foreground); margin-top: 1px; }
  .msg.user .avatar { background: var(--primary); color: var(--primary-foreground); }
  .body { min-width: 0; flex: 1; }
  .who { font-size: 12px; margin-bottom: 4px; display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
  .who b { font-weight: 500; }
  .who span { color: var(--muted-foreground); }
  .bubble { font-size: 13.5px; line-height: 1.6; word-break: break-word; }
  .msg.agent .bubble { border: 1px solid var(--border); background: color-mix(in oklch, var(--muted) 35%, transparent); border-radius: var(--radius-lg); padding: 10px 14px; }
  .msg.agent .bubble.err { border-color: color-mix(in oklch, var(--destructive) 35%, transparent); color: var(--destructive); }
  details.plan { border: 1px solid var(--border); border-radius: var(--radius-lg); background: color-mix(in oklch, var(--muted) 25%, transparent); }
  details.plan summary { cursor: pointer; padding: 8px 12px; font-size: 13px; color: var(--muted-foreground); user-select: none; }
  details.plan[open] summary { border-bottom: 1px solid var(--border); }
  details.plan .bubble { padding: 10px 14px; }
  .bubble p { margin: 0 0 8px; } .bubble p:last-child { margin-bottom: 0; }
  .bubble h1, .bubble h2, .bubble h3, .bubble h4 { font-size: 14px; margin: 12px 0 6px; font-weight: 600; }
  .bubble ul, .bubble ol { margin: 4px 0 8px; padding-left: 20px; }
  .bubble li { margin: 2px 0; }
  .bubble code { font-family: var(--font-mono); font-size: 12px; background: var(--muted); padding: 1px 5px; border-radius: 4px; }
  .bubble pre { background: var(--muted); border-radius: var(--radius-md); padding: 10px 12px; overflow-x: auto; margin: 6px 0 10px; }
  .bubble pre code { background: none; padding: 0; font-size: 12px; line-height: 1.5; }
  .bubble a { color: var(--info); }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .working { display: flex; gap: 8px; align-items: center; font-size: 13px; color: var(--muted-foreground); }
  .activity { margin-top: 8px; max-height: 220px; overflow: auto; font-family: var(--font-mono); font-size: 11.5px; line-height: 1.5; color: var(--muted-foreground); background: color-mix(in oklch, var(--muted) 40%, transparent); border: 1px solid var(--border); border-radius: var(--radius-md); padding: 8px 10px; white-space: pre-wrap; }
  .composer-wrap { border-top: 1px solid var(--border); padding: 12px 24px 16px; }
  .composer { max-width: 820px; margin: 0 auto; border: 1px solid var(--input); border-radius: var(--radius-xl); background: var(--input-bg); padding: 8px 10px; display: grid; gap: 8px; transition: border-color .15s, box-shadow .15s; }
  .composer:focus-within { border-color: var(--ring); box-shadow: 0 0 0 3px color-mix(in oklch, var(--ring) 40%, transparent); }
  .composer textarea { border: 0; background: transparent; color: var(--foreground); font: inherit; font-size: 13.5px; resize: none; outline: none; min-height: 44px; max-height: 200px; field-sizing: content; padding: 2px; }
  .composer textarea::placeholder { color: var(--muted-foreground); }
  .composer-bar { display: flex; align-items: center; gap: 8px; }
  .composer-bar .input { height: 26px; width: 170px; font-size: 12px; }
  .composer-bar .hint { font-size: 11.5px; color: var(--muted-foreground); flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .note { max-width: 820px; margin: 0 auto; font-size: 12px; color: var(--muted-foreground); text-align: center; }
  .err-line { max-width: 820px; margin: 6px auto 0; font-size: 12px; color: var(--destructive); }
`;

const BODY = /* html */ `
<header class="head">
  <div class="head-top">
    <span id="statusIcon"></span>
    <h1 id="title"></h1>
    <div class="tools" id="tools"></div>
  </div>
  <div class="meta" id="meta"></div>
</header>
<div class="scroll" id="scroll"><ol class="thread" id="thread" style="list-style:none"></ol></div>
<div class="composer-wrap">
  <div class="composer" id="composer" hidden>
    <textarea id="input" maxlength="50000" aria-label="Mensagem para o agente" placeholder="Continuar a conversa: peça ajustes, testes, explicações… (Enter envia, Shift+Enter quebra linha)"></textarea>
    <div class="composer-bar">
      <input class="input mono" id="model" aria-label="Modelo para esta mensagem" list="models" autocomplete="off" spellcheck="false">
      <datalist id="models"></datalist>
      <span class="hint" id="hint"></span>
      <button class="btn sm" id="send"></button>
    </div>
  </div>
  <div class="note" id="note"></div>
  <div class="err-line" id="err"></div>
</div>
`;

const SCRIPT = /* js */ `
  let state = null, stick = true, sending = false;

  // Markdown simples e seguro: tudo é escapado antes; só gera tags conhecidas.
  function md(src) {
    const blocks = [];
    let text = esc(src || '').replace(/\`\`\`[\\w-]*\\n([\\s\\S]*?)\`\`\`/g, (_, code) => { blocks.push(code); return '\\u0000' + (blocks.length - 1) + '\\u0000'; });
    const inline = (s) => s
      .replace(/\`([^\`]+)\`/g, '<code>$1</code>')
      .replace(/\\*\\*([^*]+)\\*\\*/g, '<b>$1</b>')
      .replace(/(^|[^*])\\*([^*\\n]+)\\*/g, '$1<i>$2</i>')
      .replace(/\\[([^\\]]+)\\]\\((https?:[^)\\s]+)\\)/g, '<a href="$2">$1</a>');
    const out = [];
    let list = null;
    const close = () => { if (list) { out.push('</' + list + '>'); list = null; } };
    for (const raw of text.split('\\n')) {
      const line = raw.trimEnd();
      let m;
      if ((m = line.match(/^\\u0000(\\d+)\\u0000$/))) { close(); out.push('<pre><code>' + blocks[+m[1]] + '</code></pre>'); continue; }
      if ((m = line.match(/^(#{1,4})\\s+(.*)$/))) { close(); out.push('<h' + m[1].length + '>' + inline(m[2]) + '</h' + m[1].length + '>'); continue; }
      if ((m = line.match(/^\\s*[-*]\\s+(.*)$/))) { if (list !== 'ul') { close(); out.push('<ul>'); list = 'ul'; } out.push('<li>' + inline(m[1]) + '</li>'); continue; }
      if ((m = line.match(/^\\s*\\d+[.)]\\s+(.*)$/))) { if (list !== 'ol') { close(); out.push('<ol>'); list = 'ol'; } out.push('<li>' + inline(m[1]) + '</li>'); continue; }
      if (!line.trim()) { close(); out.push(''); continue; }
      close(); out.push('<p>' + inline(line) + '</p>');
    }
    close();
    return out.join('\\n').replace(/<\\/p>\\n<p>/g, '<br>');
  }

  const STATUS = { running: ['loader', 'spin s-running', 'Executando'], queued: ['clock', 's-queued', 'Na fila'], done: ['done', 's-done', 'Concluída'], failed: ['failed', 's-failed', 'Falhou'], cancelled: ['ban', 's-cancelled', 'Cancelada'] };
  const fmt = (ts) => new Date(ts).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const tool = (name, cmd, title) => '<button class="btn ghost icon-btn sm" data-cmd="' + cmd + '" title="' + title + '" aria-label="' + title + '">' + icon(name, 'sm') + '</button>';

  function msg(role, who, meta, html, extra = '') {
    const av = role === 'user' ? icon('list', 'xs') : role === 'plan' ? icon('log', 'xs') : icon('bot', 'xs');
    return '<li class="msg ' + role + '"><span class="avatar">' + av + '</span><div class="body"><div class="who"><b>' + esc(who) + '</b><span>' + esc(meta || '') + '</span></div>' + html + extra + '</div></li>';
  }

  function render() {
    if (!state) return;
    const t = state.task;
    const st = STATUS[t.status];
    $('statusIcon').innerHTML = icon(st[0], 'sm ' + st[1]);
    $('title').textContent = t.title;
    const tools = [];
    if (state.local) { tools.push(tool('log', 'agentTasks.openLog', 'Ver log'), tool('diff', 'agentTasks.showDiff', 'Ver alterações'), tool('folder', 'agentTasks.openWorktree', 'Abrir a pasta em nova janela'));
      if (state.canBring) tools.push(tool('download', 'agentTasks.bringLocal', 'Trazer a branch para o meu checkout (testar)'));
      if (state.hasCopy) tools.push(tool('folderX', 'agentTasks.removeCopy', 'Apagar a cópia e manter só a branch (libera espaço)'));
    }
    if (t.remote) tools.push(tool('external', 'agentTasks.openInDevBrain', 'Abrir no DevBrain'));
    if (t.status === 'running' || t.status === 'queued') tools.push(tool('stop', 'agentTasks.cancel', 'Interromper'));
    else tools.push(tool('retry', 'agentTasks.retry', 'Rodar de novo (conversa nova)'));
    if (t.status === 'failed' || t.status === 'cancelled') tools.push(tool('edit', 'agentTasks.editTask', 'Editar tarefa'));
    $('tools').innerHTML = tools.join('');
    const models = [t.planFirst ? 'planeja: ' + (t.planModel || 'padrão') : '', 'executa: ' + (t.execModel || 'padrão')].filter(Boolean).join(' · ');
    $('meta').innerHTML = '<span class="badge secondary">' + esc(t.agent) + '</span>' +
      '<span class="badge outline mono">' + icon('branch', 'xs') + '<span>' + esc(t.branch) + '</span></span>' +
      '<span>' + esc(st[2]) + (t.runner && !state.local ? ' em ' + esc(t.runner) : '') + '</span><span>·</span><span>' + esc(models) + '</span>';

    const items = [];
    const chips = t.attachments.length ? '<div class="chips">' + t.attachments.map((a) => '<span class="badge outline">' + icon('paperclip', 'xs') + '<span>' + esc(a) + '</span></span>').join('') + '</div>' : '';
    items.push(msg('user', 'Você', fmt(t.createdAt), '<div class="bubble">' + md(t.prompt) + '</div>', chips));
    for (const m of t.messages) {
      if (m.role === 'plan') {
        items.push(msg('plan', 'Plano', m.model || t.planModel || '', '<details class="plan"><summary>Ver o plano</summary><div class="bubble">' + md(m.content) + '</div></details>'));
      } else {
        const err = m.role === 'agent' && /^Falhou:/.test(m.content);
        items.push(msg(m.role, m.role === 'user' ? 'Você' : t.agent, [m.model, fmt(m.at)].filter(Boolean).join(' · '), '<div class="bubble' + (err ? ' err' : '') + '">' + md(m.content) + '</div>'));
      }
    }
    if (!t.messages.length && (t.summary || (t.error && t.status !== 'done'))) {
      items.push(msg('agent', t.agent, '', '<div class="bubble' + (t.status === 'failed' ? ' err' : '') + '">' + md(t.summary || t.error) + '</div>'));
    }
    if (t.status === 'running' || t.status === 'queued') {
      const text = t.status === 'running' ? 'Trabalhando…' : t.isFollowUp ? 'Na fila para continuar' + (t.runner && !state.local ? ' em ' + t.runner : '') + '…' : 'Na fila…';
      items.push(msg('agent', t.agent, '', '<div class="working">' + icon('loader', 'sm spin') + esc(text) + '</div>' +
        (state.activity ? '<div class="activity" id="activity">' + esc(state.activity) + '</div>' : '')));
    }
    const scroller = $('scroll');
    const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
    $('thread').innerHTML = items.join('');
    const act = $('activity'); if (act) act.scrollTop = act.scrollHeight;
    if (atBottom || stick) { scroller.scrollTop = scroller.scrollHeight; stick = false; }

    $('composer').hidden = !state.canFollowUp;
    $('models').innerHTML = state.suggestions.map((x) => '<option value="' + esc(x) + '">').join('');
    $('model').placeholder = 'modelo: ' + (t.execModel || 'padrão');
    $('send').innerHTML = icon('check', 'xs') + 'Enviar';
    $('hint').textContent = 'Retoma a mesma sessão' + (t.runner && !state.local ? ' em ' + t.runner : '') + ', na branch ' + t.branch + '.';
    $('note').textContent = state.canFollowUp ? '' :
      t.status === 'running' || t.status === 'queued' ? 'Você poderá continuar a conversa quando esta execução terminar.' :
      !state.hasSession ? 'Esta execução não deixou sessão do agente para continuar. Use "Rodar de novo".' : '';
  }

  function send() {
    const content = $('input').value.trim();
    if (!content || sending) return;
    sending = true;
    $('send').disabled = true; $('err').textContent = '';
    stick = true;
    vscode.postMessage({ type: 'send', content, model: $('model').value.trim() });
  }
  $('send').addEventListener('click', send);
  $('input').addEventListener('keydown', (e) => {
    // Enter envia; Shift+Enter quebra linha; não envia no meio de uma composição (acentos/IME).
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-cmd]'); if (b) vscode.postMessage({ type: 'cmd', command: b.dataset.cmd }); });

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'state') { state = data; render(); }
    else if (data.type === 'sent') { $('input').value = ''; $('send').disabled = false; sending = false; }
    else if (data.type === 'error') { $('send').disabled = false; sending = false; $('err').textContent = data.message; }
    else if (data.type === 'gone') { $('thread').innerHTML = ''; $('note').textContent = 'Esta tarefa foi excluída.'; $('composer').hidden = true; }
  });
  vscode.postMessage({ type: 'ready' });
`;
