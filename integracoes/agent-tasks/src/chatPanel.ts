import * as fs from 'fs';
import * as vscode from 'vscode';
import { canGeneratePullRequests } from './pullRequestDrafts';
import { buildHandoffContext } from './handoff';
import { isValidModelName, modelCatalog, modelConfig, usageService } from './executor';
import { TaskQueueApi } from './queueApi';
import { AGENT_LABEL, AgentId, Task } from './types';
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
  private loading = false;
  private readonly offModels: () => void;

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
    // A lista de modelos do Claude chega em segundo plano: reenvia quando ela atualizar.
    this.offModels = modelCatalog.onChange(() => void this.panel.webview.postMessage({ type: 'models', models: modelConfig() }));
    this.panel.onDidDispose(() => {
      this.offModels();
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
    if (this.loading) return;
    this.loading = true;
    let task: Task | undefined;
    try { task = await queue.loadDetail(this.taskId); } finally { this.loading = false; }
    if (!task) {
      void this.panel.webview.postMessage({ type: 'gone' });
      return;
    }
    this.last = task;
    this.panel.title = task.title;
    const local = queue.isLocal(task);
    const hasSession = !!(task.sessionId || task.hasSession);
    const finished = task.status !== 'queued' && task.status !== 'running';
    void this.panel.webview.postMessage({
      type: 'state',
      task: {
        id: task.id,
        title: task.title,
        prompt: task.prompt,
        agent: task.agent,
        agentLabel: AGENT_LABEL[task.agent],
        status: task.status,
        branch: task.branch ?? task.requestedBranch ?? (task.branchMode === 'new' ? 'a IA cria' : ''),
        planModel: task.planModel ?? '',
        execModel: task.execModel ?? '',
        planFirst: !!task.planFirst,
        createdAt: task.createdAt,
        runner: task.runner ?? '',
        remote: !!task.remote,
        error: task.error ?? '',
        summary: task.summary ?? '',
        changedRepositories: task.repoStates?.filter(s => s.touched).map(s => ({ path: s.rel, branch: s.branch })) ?? task.changedRepositories,
        isFollowUp: !!(task.isFollowUp || task.followUp),
        attachments: task.attachments.map((a) => a.name),
        messages: task.messages ?? [],
        canGeneratePR: canGeneratePullRequests(task),
        activity: task.activity,
        pullRequests: task.pullRequests ?? [],
        prRequest: task.prRequest,
      },
      agentLabels: AGENT_LABEL,
      local,
      hasCopy: local && ownedCopies(task, queue.worktreeRoot).length > 0,
      canBring: local && !!task.branch && taskRepos(task).length > 0 && finished,
      // O chat de uma tarefa parada sempre aceita mensagem: com a mesma sessão, ou trocando de executor (sessão nova).
      canCompose: finished,
      hasSession,
      activity: local && (task.status === 'running' || task.status === 'queued') ? readLogTail(task.logPath) : '',
      models: modelConfig(),
    });
  }

  /** Consulta o uso dos dois agentes (o da tarefa primeiro) e vai enviando cada resposta assim que chega. */
  private async sendUsage(force: boolean): Promise<void> {
    const current = this.last?.agent ?? 'claude';
    const order: AgentId[] = [current, current === 'claude' ? 'codex' : 'claude'];
    await Promise.all(
      order.map(async (agent) => {
        void this.panel.webview.postMessage({ type: 'usageLoading', agent });
        const usage = await usageService.get(agent, force);
        void this.panel.webview.postMessage({ type: 'usage', usage });
      }),
    );
  }

  private async onMessage(m: {
    type: string;
    content?: string;
    model?: string;
    command?: string;
    agent?: string;
    loadContext?: boolean;
    force?: boolean;
    repository?: string;
  }): Promise<void> {
    if (m.type === 'ready') {
      await this.push();
    } else if (m.type === 'usage') {
      void this.sendUsage(!!m.force);
    } else if (m.type === 'loadContext') {
      // Mostra o contexto que seguirá com a mensagem (o mesmo que o executor monta ao iniciar).
      const task = this.last;
      if (task) {
        const to: AgentId = m.agent === 'codex' ? 'codex' : 'claude';
        const text = await buildHandoffContext({ ...task, agent: to });
        void this.panel.webview.postMessage({ type: 'context', text, partial: !this.getQueue().isLocal(task) });
      }
    } else if (m.type === 'send') {
      const content = (m.content ?? '').trim();
      const model = (m.model ?? '').trim();
      const agent: AgentId | undefined = m.agent === 'claude' || m.agent === 'codex' ? m.agent : undefined;
      try {
        if (!content || content.length > 50_000) {
          throw new Error('Escreva a mensagem.');
        }
        if (!isValidModelName(model)) {
          throw new Error('Nome de modelo inválido.');
        }
        await this.getQueue().followUp(this.taskId, content, model || undefined, { agent, loadContext: !!m.loadContext });
        void this.panel.webview.postMessage({ type: 'sent' });
        await this.push();
      } catch (e) {
        void this.panel.webview.postMessage({ type: 'error', message: (e as Error).message });
      }
    } else if (m.type === 'cmd' && m.command && /^agentTasks\.(openLog|showDiff|openWorktree|openInDevBrain|cancel|retry|editTask|bringLocal|removeCopy|generatePullRequests|githubAccount)$/.test(m.command)) {
      const repository = typeof m.repository === 'string' && m.repository.length <= 500 ? m.repository : undefined;
      await vscode.commands.executeCommand(m.command, this.taskId, m.command === 'agentTasks.generatePullRequests' ? repository : undefined);
    }
  }
}

const CSS = /* css */ `
  .progress-panel { max-width: 820px; margin: 0 auto; padding: 8px 24px 24px; font-size: 12px; }
  .progress-title { display:flex; align-items:center; gap:8px; font-weight:600; margin-bottom:8px; }
  .phase-list { display:flex; flex-wrap:wrap; gap:6px; margin:10px 0; }
  .phase-list span { padding:4px 8px; border:1px solid var(--border); border-radius:6px; font-variant-numeric:tabular-nums; }
  .event-list { list-style:none; padding:0; margin:12px 0; display:grid; gap:8px; }
  .event-list li { display:grid; grid-template-columns:55px 1fr; gap:8px; overflow-wrap:anywhere; }
  .event-list time { color:var(--muted-foreground); font-variant-numeric:tabular-nums; }
  .progress-panel details { margin:12px 0; }
  .progress-panel pre { white-space:pre-wrap; overflow-wrap:anywhere; max-height:300px; overflow:auto; }
  .pr-item { overflow-wrap:anywhere; border:1px solid var(--border); border-radius:8px; padding:10px; margin:8px 0; }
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
  .composer-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .composer-bar .select, .composer-bar .input { height: 26px; font-size: 12px; }
  .composer-bar .model-pick { width: 200px; }
  .composer-bar .model-pick .select { padding-right: 26px; }
  .agent-seg { display: inline-flex; padding: 2px; gap: 2px; border-radius: var(--radius-lg); background: var(--muted); }
  .agent-seg button { border: 1px solid transparent; background: transparent; color: var(--muted-foreground); font: inherit; font-size: 12px; font-weight: 500; padding: 2px 10px; height: 24px; border-radius: var(--radius-md); cursor: pointer; }
  .agent-seg button:hover { color: var(--foreground); }
  .agent-seg button[aria-checked=true] { background: var(--background); color: var(--foreground); box-shadow: 0 1px 2px rgb(0 0 0 / .08); }
  body.vscode-dark .agent-seg button[aria-checked=true] { background: var(--input-bg); border-color: var(--input); }
  .switch-note { font-size: 12px; line-height: 1.5; color: var(--foreground); border: 1px solid color-mix(in oklch, var(--warning) 40%, transparent); background: color-mix(in oklch, var(--warning) 9%, transparent); border-radius: var(--radius-md); padding: 7px 10px; }
  details.ctx { font-size: 12px; border: 1px solid var(--border); border-radius: var(--radius-md); }
  details.ctx summary { cursor: pointer; padding: 5px 10px; color: var(--muted-foreground); user-select: none; }
  details.ctx pre { margin: 0; padding: 8px 10px; max-height: 220px; overflow: auto; white-space: pre-wrap; font-family: var(--font-mono); font-size: 11.5px; line-height: 1.5; border-top: 1px solid var(--border); }
  details.ctx .partial { padding: 6px 10px 0; color: var(--muted-foreground); }
  li.switch { display: flex; align-items: center; gap: 10px; font-size: 11.5px; color: var(--muted-foreground); }
  li.switch::before, li.switch::after { content: ''; flex: 1; height: 1px; background: var(--border); }
  li.switch span { display: inline-flex; align-items: center; gap: 6px; }
  /* Uso (limites do plano) */
  .head { position: relative; }
  .usage-btn { gap: 6px; }
  .usage-btn[data-level=mid] { color: var(--warning); }
  .usage-btn[data-level=high] { color: var(--destructive); }
  .usage-pop { position: absolute; right: 24px; top: calc(100% - 4px); z-index: 20; width: min(380px, calc(100vw - 32px)); max-height: 70vh; overflow: auto; background: var(--card); color: var(--card-foreground); border-radius: var(--radius-xl); box-shadow: 0 0 0 1px color-mix(in oklch, var(--foreground) 12%, transparent), 0 10px 30px rgb(0 0 0 / .35); padding: 12px; display: grid; gap: 12px; }
  .usage-pop .uhead { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-weight: 600; font-size: 13px; }
  .ucard { display: grid; gap: 10px; padding: 10px; border: 1px solid var(--border); border-radius: var(--radius-lg); }
  .ucard header { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .uwin { display: grid; gap: 4px; }
  .urow { display: flex; justify-content: space-between; gap: 8px; font-size: 12.5px; }
  .ubar { height: 6px; border-radius: 999px; background: var(--muted); overflow: hidden; }
  .ubar i { display: block; height: 100%; border-radius: 999px; background: var(--info); }
  .ubar[data-level=mid] i { background: var(--warning); } .ubar[data-level=high] i { background: var(--destructive); }
  .muted { color: var(--muted-foreground); font-size: 12px; }
  .ureset, .unote { margin: 0; } .uerr { margin: 0; color: var(--destructive); font-size: 12.5px; }
  .ufoot { font-size: 11.5px; color: var(--muted-foreground); }
  .composer-bar .hint { font-size: 11.5px; color: var(--muted-foreground); flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .note { max-width: 820px; margin: 0 auto; font-size: 12px; color: var(--muted-foreground); text-align: center; }
  .err-line { max-width: 820px; margin: 6px auto 0; font-size: 12px; color: var(--destructive); }
`;

const BODY = /* html */ `
<header class="head">
  <div class="head-top">
    <span id="statusIcon"></span>
    <h1 id="title"></h1>
    <button class="btn outline sm usage-btn" id="usageBtn" aria-haspopup="true" aria-expanded="false" aria-controls="usagePop" title="Limites de uso do Claude Code e do Codex"></button>
    <div class="tools" id="tools"></div>
  </div>
  <div class="usage-pop" id="usagePop" role="dialog" aria-label="Limites de uso" hidden></div>
  <div class="meta" id="meta"></div>
</header>
<div class="scroll" id="scroll"><ol class="thread" id="thread" style="list-style:none"></ol><section class="progress-panel" id="progress" aria-label="Atividade da tarefa"></section></div>
<div class="composer-wrap">
  <div class="composer" id="composer" hidden>
    <div class="switch-note" id="switchNote" hidden></div>
    <textarea id="input" maxlength="50000" aria-label="Mensagem para o agente" placeholder="Continuar a conversa: peça ajustes, testes, explicações… (Enter envia, Shift+Enter quebra linha)"></textarea>
    <div class="composer-bar">
      <div class="agent-seg" id="agentSeg" role="radiogroup" aria-label="Executor desta mensagem"></div>
      <div class="model-pick">
        <div class="select-wrap"><select class="select" id="modelSel" aria-label="Modelo para esta mensagem"></select><span id="modelChev"></span></div>
        <input class="input mono" id="model" hidden placeholder="ID do modelo" autocomplete="off" spellcheck="false">
      </div>
      <button type="button" class="btn outline sm" id="ctxBtn" aria-pressed="true" hidden></button>
      <span class="hint" id="hint"></span>
      <button class="btn sm" id="send"></button>
    </div>
    <details class="ctx" id="ctxPreview" hidden>
      <summary>Ver o contexto que será enviado</summary>
      <div class="partial" id="ctxPartial" hidden>Pré-visualização parcial: o código é lido na máquina que executa a tarefa.</div>
      <pre id="ctxText"></pre>
    </details>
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

  let previousTranscript = '', cachedTranscript = '';
  const PHASES = { waiting:'Esperando repositórios', preparing:'Preparação', setup:'Configuração', planning:'Planejamento', executing:'Execução do agente', finalizing:'Finalização', syncing:'Sincronização', finished:'Encerrado' };
  const seconds = ms => Math.max(0, ms / 1000).toFixed(1) + 's';
  function renderProgress() {
    const t = state.task, a = t.activity, running = t.status === 'running';
    const el = $('progress');
    const rawOpen = el.querySelector && el.querySelector('#rawLog')?.open;
    let html = '';
    if (a) {
      html += '<div class="progress-title">' + (running ? icon('loader', 'sm spin') : icon('done','sm')) + esc(PHASES[a.phase] || a.phase) + '</div>';
      if (running) html += '<p>' + esc(a.detail) + '</p><p class="muted">Última atividade há ' + seconds(Date.now() - a.updatedAt) + '. O agente pode estar aguardando o modelo ou uma ferramenta.</p>';
      html += '<div class="phase-list">' + a.phases.filter(p => p.phase !== 'finished').map(p => '<span>' + esc(PHASES[p.phase] || p.phase) + ' · ' + seconds(p.durationMs ?? (running ? Date.now() - p.startedAt : 0)) + '</span>').join('') + '</div>';
      html += '<ol class="event-list">' + a.events.slice(-12).map(e => '<li><time>' + new Date(e.at).toLocaleTimeString('pt-BR', {hour12:false}) + '</time><span>' + (e.kind === 'tool' ? icon('terminal','xs') : '') + esc(e.text) + '</span></li>').join('') + '</ol>';
    } else if (t.status === 'queued') html += '<p>' + (t.isFollowUp ? 'Na fila para continuar a conversa' : 'Aguardando um executor disponível') + '</p>';
    else if (running) html += '<p>Executando. Aguardando informações de atividade do executor.</p>';
    if (state.activity) html += '<details id="rawLog"' + (rawOpen ? ' open' : '') + '><summary>Ver log completo da atividade</summary><pre>' + esc(state.activity) + '</pre></details>';
    if (t.pullRequests.length) {
      html += '<h3>Pull requests</h3>';
      if (t.canGeneratePR && state.local) html += '<button class="btn outline sm" data-cmd="agentTasks.generatePullRequests">' + icon('pullRequest','sm') + (t.prRequest?.status === 'failed' ? 'Tentar PRs novamente' : 'Gerar PRs') + '</button>';
      if (t.prRequest) html += '<p>' + esc(({pending:'Aguardando a extensão da máquina original', processing:'Gerando PRs na extensão', done:'PRs gerados', failed:'Alguns PRs precisam de atenção', cancelled:'Pedido cancelado'})[t.prRequest.status] || '') + '</p>';
      html += t.pullRequests.map(pr => '<div class="pr-item"><b>' + esc(pr.path) + '</b> · ' + esc(pr.branch) + (pr.base ? ' → ' + esc(pr.base) : ' → escolher destino') + '<details><summary>' + esc(pr.title) + '</summary><pre>' + esc(pr.body) + '</pre></details>' +
        (pr.url && /^https:[/][/]/.test(pr.url) ? '<a href="' + esc(pr.url) + '">Abrir PR</a>' : '<span class="muted">Texto preparado</span>') +
        (pr.error ? '<p class="err-line">' + esc(pr.error) + '</p>' : '') +
        (t.canGeneratePR && state.local && (pr.error || !pr.url) ? '<button class="btn outline sm" data-cmd="agentTasks.generatePullRequests" data-repository="' + esc(pr.path) + '">' + (pr.error ? 'Escolher destino e tentar novamente' : 'Escolher destino e gerar PR') + '</button>' : '') + '</div>').join('');
    }
    el.innerHTML = html;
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
    if (t.canGeneratePR) tools.push('<button class="btn outline sm" data-cmd="agentTasks.generatePullRequests" title="Preparar os textos e gerar os PRs da tarefa">' + icon('pullRequest', 'sm') + 'Gerar PRs</button>');
    if (state.local) tools.push(tool('user', 'agentTasks.githubAccount', 'Conta GitHub do projeto'));
    if (t.remote) tools.push(tool('external', 'agentTasks.openInDevBrain', 'Abrir no DevBrain'));
    if (t.status === 'running' || t.status === 'queued') tools.push(tool('stop', 'agentTasks.cancel', 'Interromper'));
    else tools.push(tool('retry', 'agentTasks.retry', 'Rodar de novo (conversa nova)'));
    if (t.status === 'failed' || t.status === 'cancelled') tools.push(tool('edit', 'agentTasks.editTask', 'Editar tarefa'));
    $('tools').innerHTML = tools.join('');
    const models = [t.planFirst ? 'planeja: ' + (t.planModel || 'padrão') : '', 'executa: ' + (t.execModel || 'padrão')].filter(Boolean).join(' · ');
    $('meta').innerHTML = '<span class="badge secondary">' + esc(t.agentLabel) + '</span>' +
      '<span class="badge outline mono">' + icon('branch', 'xs') + '<span>' + esc(t.branch) + '</span></span>' +
      '<span>' + esc(st[2]) + (t.runner && !state.local ? ' em ' + esc(t.runner) : '') + '</span><span>·</span><span>' + esc(models) + '</span>';

    const repoInfo = t.changedRepositories == null ? 'O executor ainda não informou os repositórios alterados.' :
      t.changedRepositories.length ? t.changedRepositories.map(r => r.path + (r.branch ? ' (' + r.branch + ')' : '')).join(', ') : 'Nenhum até agora.';
    let repoEl = $('changedRepos');
    if (!repoEl) { repoEl = document.createElement('p'); repoEl.id = 'changedRepos'; repoEl.className = 'muted'; $('meta').after(repoEl); }
    repoEl.textContent = 'Repositórios alterados pela IA: ' + repoInfo;

    const transcriptKey = JSON.stringify([t.prompt, t.messages, t.summary, t.error, t.status, t.attachments]);
    if (transcriptKey !== previousTranscript) {
      previousTranscript = transcriptKey;
    const items = [];
    const chips = t.attachments.length ? '<div class="chips">' + t.attachments.map((a) => '<span class="badge outline">' + icon('paperclip', 'xs') + '<span>' + esc(a) + '</span></span>').join('') + '</div>' : '';
    items.push(msg('user', 'Você', fmt(t.createdAt), '<div class="bubble">' + md(t.prompt) + '</div>', chips));
    const label = (a) => (state.agentLabels && state.agentLabels[a]) || t.agentLabel;
    let prevAgent = null;
    for (const m of t.messages) {
      // Pedido que trocou o executor: marca na conversa quem saiu, quem entrou e se levou o contexto.
      if (m.role === 'user' && m.agent && prevAgent && m.agent !== prevAgent) {
        items.push('<li class="switch" role="separator"><span>' + icon('retry', 'xs') + 'Executor trocado: ' + esc(label(prevAgent)) + ' → ' + esc(label(m.agent)) + (m.loadContext ? ' · contexto carregado' : ' · sem o contexto anterior') + '</span></li>');
      }
      if (m.agent) prevAgent = m.agent;
      if (m.role === 'plan') {
        items.push(msg('plan', 'Plano', m.model || t.planModel || '', '<details class="plan"><summary>Ver o plano</summary><div class="bubble">' + md(m.content) + '</div></details>'));
      } else {
        const err = m.role === 'agent' && /^Falhou:/.test(m.content);
        items.push(msg(m.role, m.role === 'user' ? 'Você' : label(m.agent), [m.model, fmt(m.at)].filter(Boolean).join(' · '), '<div class="bubble' + (err ? ' err' : '') + '">' + md(m.content) + '</div>'));
      }
    }
    if (!t.messages.length && (t.summary || (t.error && t.status !== 'done'))) {
      items.push(msg('agent', t.agentLabel, '', '<div class="bubble' + (t.status === 'failed' ? ' err' : '') + '">' + md(t.summary || t.error) + '</div>'));
    }
    cachedTranscript = items.join('');
    }
    const scroller = $('scroll');
    const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
    const html = cachedTranscript;
    if ($('thread').innerHTML !== html) $('thread').innerHTML = html;
    renderProgress();
    const act = $('activity'); if (act) act.scrollTop = act.scrollHeight;
    if (atBottom || stick) { scroller.scrollTop = scroller.scrollHeight; stick = false; }

    renderComposer();
    renderUsage();
  }

  // ---------- compositor: continuar na mesma sessão ou trocar de executor ----------
  const modelPick = modelPicker('model');
  $('modelChev').outerHTML = icon('chevronDown');
  let pickedAgent = null, composerKey = null, loadCtx = true, ctxText = '', ctxPartial = false;
  const switching = () => !!state && !!pickedAgent && pickedAgent !== state.task.agent;
  function requestContext() { if (switching() && loadCtx) vscode.postMessage({ type: 'loadContext', agent: pickedAgent }); }
  function pickAgent(a, byUser) {
    pickedAgent = a;
    const m = state.models[a];
    modelPick.setOptions(modelOptions(m));
    // Os modelos são de cada agente: ao trocar, vale o padrão do novo; ao voltar ao da tarefa, o que ela usa.
    modelPick.setValue(a === state.task.agent ? (state.task.execModel || '') : (m.exec || ''));
    if (byUser) { loadCtx = true; ctxText = ''; requestContext(); }
  }
  function renderComposer() {
    const t = state.task;
    $('composer').hidden = !state.canCompose;
    if (!state.canCompose) {
      $('note').textContent = 'Você poderá continuar a conversa, ou trocar de executor, quando esta execução terminar.';
      return;
    }
    const key = t.id + ':' + t.agent;
    if (composerKey !== key) { composerKey = key; pickAgent(t.agent, false); }
    else modelPick.setOptions(modelOptions(state.models[pickedAgent])); // a lista pode ter chegado depois
    const sw = switching();
    const labels = state.agentLabels;
    $('agentSeg').innerHTML = ['claude', 'codex'].map((a) => '<button type="button" role="radio" data-pick="' + a + '" aria-checked="' + (a === pickedAgent) + '">' + esc(labels[a]) + '</button>').join('');
    $('ctxBtn').hidden = !sw;
    $('ctxBtn').setAttribute('aria-pressed', String(loadCtx));
    $('ctxBtn').innerHTML = icon(loadCtx ? 'check' : 'download', 'xs') + (loadCtx ? 'Contexto carregado' : 'Carregar contexto');
    $('ctxBtn').title = loadCtx ? 'O novo executor recebe o pedido, o plano, a conversa e o que já mudou no código. Clique para não enviar.' : 'Leva o pedido, o plano, a conversa e o que já mudou no código para o novo executor.';
    $('switchNote').hidden = !sw;
    $('switchNote').innerHTML = sw ? 'Trocar para <b>' + esc(labels[pickedAgent]) + '</b> abre uma <b>sessão nova</b>: ele não tem a memória da conversa com ' + esc(labels[t.agent]) + '. ' +
      (loadCtx ? 'O contexto carregado leva o que ele precisa para continuar.' : 'Sem o contexto, ele só recebe a sua mensagem (o código já feito continua na branch).') : '';
    $('ctxPreview').hidden = !(sw && loadCtx && ctxText);
    $('ctxText').textContent = ctxText;
    $('ctxPartial').hidden = !ctxPartial;
    $('send').innerHTML = icon('check', 'xs') + 'Enviar';
    const blocked = !sw && !state.hasSession;
    $('send').disabled = sending || blocked;
    $('hint').textContent = sw ? 'Sessão nova no ' + labels[pickedAgent] + ', na branch ' + t.branch + '.' : 'Retoma a mesma sessão' + (t.runner && !state.local ? ' em ' + t.runner : '') + ', na branch ' + t.branch + '.';
    $('note').textContent = blocked ? 'Esta execução não deixou sessão do agente para continuar. Troque de executor ou use "Rodar de novo".' : '';
  }
  $('agentSeg').addEventListener('click', (e) => { const b = e.target.closest('[data-pick]'); if (b && state && b.dataset.pick !== pickedAgent) { pickAgent(b.dataset.pick, true); renderComposer(); } });
  $('ctxBtn').addEventListener('click', () => { loadCtx = !loadCtx; if (loadCtx) requestContext(); renderComposer(); });

  // ---------- limites de uso (Claude Code e Codex) ----------
  const usage = {}, usageLoading = new Set();
  let usageOpen = false;
  const level = (p) => (p >= 90 ? 'high' : p >= 70 ? 'mid' : 'low');
  function rel(ms) {
    if (ms <= 0) return 'agora';
    const min = Math.round(ms / 60000), h = Math.floor(min / 60), d = Math.floor(h / 24);
    return d >= 1 ? d + ' d ' + (h % 24) + ' h' : h >= 1 ? h + ' h ' + String(min % 60).padStart(2, '0') + ' min' : min + ' min';
  }
  function usageCard(agent) {
    const u = usage[agent], name = state.agentLabels[agent];
    let html = '<section class="ucard"><header><b>' + esc(name) + '</b>' + (u && u.plan ? '<span class="badge outline">' + esc(u.plan) + '</span>' : '') + (agent === state.task.agent ? '<span class="badge secondary">esta tarefa</span>' : '') + '</header>';
    if (!u) html += '<p class="muted">' + (usageLoading.has(agent) ? 'Consultando…' : 'Sem dados ainda.') + '</p>';
    else if (!u.ok) html += '<p class="uerr">' + esc(u.error || 'Não foi possível ler o uso.') + '</p>';
    else {
      for (const w of u.windows) {
        const used = Math.round(w.usedPercent * 10) / 10, left = Math.round((100 - w.usedPercent) * 10) / 10;
        const when = w.resetsAt ? 'reinicia em ' + rel(w.resetsAt - Date.now()) + ' · ' + new Date(w.resetsAt).toLocaleString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : (w.resetsText ? 'reinicia ' + esc(w.resetsText) : '');
        html += '<div class="uwin"><div class="urow"><span>' + esc(w.label) + '</span><span class="muted">' + used + '% usado · ' + left + '% disponível</span></div>' +
          '<div class="ubar" data-level="' + level(w.usedPercent) + '"><i style="width:' + Math.min(100, w.usedPercent) + '%"></i></div><p class="ureset muted">' + when + '</p></div>';
      }
      for (const n of u.notes) html += '<p class="unote muted">' + esc(n) + '</p>';
    }
    return html + '</section>';
  }
  function renderUsage() {
    if (!state) return;
    const cur = state.task.agent, u = usage[cur];
    let text = usageLoading.has(cur) && !u ? 'Uso…' : 'Uso', lvl = '';
    if (u && !u.ok) text = 'Uso indisponível';
    else if (u) { const worst = u.windows.reduce((m, w) => Math.max(m, w.usedPercent), 0); text = 'Uso ' + Math.round(worst) + '%'; lvl = level(worst); }
    $('usageBtn').innerHTML = icon('gauge', 'sm') + '<span>' + esc(text) + '</span>';
    $('usageBtn').dataset.level = lvl;
    $('usageBtn').setAttribute('aria-expanded', String(usageOpen));
    $('usagePop').hidden = !usageOpen;
    if (!usageOpen) return;
    const other = cur === 'claude' ? 'codex' : 'claude';
    const times = Object.values(usage).filter(Boolean).map((x) => x.fetchedAt);
    $('usagePop').innerHTML = '<div class="uhead"><span>Limites de uso</span><button class="btn ghost sm" id="usageRefresh" title="Atualizar agora">' + icon('retry', 'xs') + 'Atualizar</button></div>' +
      usageCard(cur) + usageCard(other) +
      '<div class="ufoot">Do seu plano em cada serviço' + (times.length ? ' · atualizado há ' + rel(Date.now() - Math.max(...times)).replace('agora', 'instantes') : '') + '</div>';
  }
  function requestUsage(force) { vscode.postMessage({ type: 'usage', force: !!force }); }
  $('usageBtn').addEventListener('click', (e) => { e.stopPropagation(); usageOpen = !usageOpen; renderUsage(); if (usageOpen) requestUsage(false); });
  document.addEventListener('click', (e) => {
    if (e.target.closest('#usageRefresh')) { requestUsage(true); return; }
    if (usageOpen && !e.target.closest('#usagePop')) { usageOpen = false; renderUsage(); }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && usageOpen) { usageOpen = false; renderUsage(); } });
  setInterval(() => { if (usageOpen && !document.hidden) requestUsage(false); }, 60000);
  setInterval(() => { if (usageOpen) renderUsage(); }, 30000);

  function send() {
    const content = $('input').value.trim();
    if (!content || sending) return;
    sending = true;
    $('send').disabled = true; $('err').textContent = '';
    stick = true;
    vscode.postMessage({ type: 'send', content, model: modelPick.value(), agent: pickedAgent, loadContext: switching() && loadCtx });
  }
  $('send').addEventListener('click', send);
  $('input').addEventListener('keydown', (e) => {
    // Enter envia; Shift+Enter quebra linha; não envia no meio de uma composição (acentos/IME).
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-cmd]'); if (b) vscode.postMessage({ type: 'cmd', command: b.dataset.cmd, repository: b.dataset.repository }); });

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'state') { state = data; render(); }
    else if (data.type === 'models') { if (state) { state.models = data.models; renderComposer(); } }
    else if (data.type === 'usageLoading') { usageLoading.add(data.agent); renderUsage(); }
    else if (data.type === 'usage') { usageLoading.delete(data.usage.agent); usage[data.usage.agent] = data.usage; renderUsage(); }
    else if (data.type === 'context') { ctxText = data.text; ctxPartial = !!data.partial; if (state) renderComposer(); }
    else if (data.type === 'sent') { $('input').value = ''; sending = false; ctxText = ''; composerKey = null; if (state) renderComposer(); }
    else if (data.type === 'error') { sending = false; $('err').textContent = data.message; if (state) renderComposer(); }
    else if (data.type === 'gone') { $('thread').innerHTML = ''; $('note').textContent = 'Esta tarefa foi excluída.'; $('composer').hidden = true; }
  });
  vscode.postMessage({ type: 'ready' });
`;
