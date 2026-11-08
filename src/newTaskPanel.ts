import * as path from 'path';
import * as vscode from 'vscode';
import { branchExists, currentBranch, isValidBranchName, listBranches, repoRoot } from './git';
import { TaskQueue } from './queue';
import { slugify } from './runner';
import { AgentId, Task } from './types';
import { mediaRoot, page } from './webviewHtml';

interface RepoInfo {
  root: string;
  name: string;
  current?: string;
  local: string[];
  remote: string[];
}

interface SubmitMsg {
  type: 'submit';
  keepOpen: boolean;
  title: string;
  prompt: string;
  agent: AgentId;
  repo: string;
  branchMode: 'new' | 'existing';
  newBranch: string;
  base: string;
  existing: string;
  useWorktree: boolean;
}

async function workspaceRepos(): Promise<RepoInfo[]> {
  const roots = new Set<string>();
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    const r = await repoRoot(f.uri.fsPath);
    if (r) {
      roots.add(r);
    }
  }
  const repos: RepoInfo[] = [];
  for (const root of roots) {
    const { local, remote } = await listBranches(root);
    repos.push({ root, name: path.basename(root), current: await currentBranch(root), local, remote });
  }
  return repos;
}

export class NewTaskPanel {
  private static current?: NewTaskPanel;

  static async show(ctx: vscode.ExtensionContext, queue: TaskQueue): Promise<void> {
    if (NewTaskPanel.current) {
      NewTaskPanel.current.panel.reveal();
      return;
    }
    const repos = await workspaceRepos();
    if (repos.length === 0) {
      void vscode.window.showWarningMessage('Agent Tasks: abra uma pasta que seja um repositório git.');
      return;
    }
    NewTaskPanel.current = new NewTaskPanel(ctx, queue, repos);
  }

  private readonly panel: vscode.WebviewPanel;
  private readonly extUri: vscode.Uri;

  private constructor(
    ctx: vscode.ExtensionContext,
    private readonly queue: TaskQueue,
    private repos: RepoInfo[],
  ) {
    this.extUri = ctx.extensionUri;
    this.panel = vscode.window.createWebviewPanel('agentTasks.new', 'Nova tarefa', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [mediaRoot(ctx.extensionUri)],
    });
    this.panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'icon.svg');
    this.panel.webview.html = this.html();
    this.panel.onDidDispose(() => (NewTaskPanel.current = undefined), null, ctx.subscriptions);
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m), null, ctx.subscriptions);
  }

  private post(msg: unknown): void {
    void this.panel.webview.postMessage(msg);
  }

  private async onMessage(m: { type: string }): Promise<void> {
    if (m.type === 'ready') {
      const cfg = vscode.workspace.getConfiguration('agentTasks');
      this.post({
        type: 'init',
        repos: this.repos,
        defaults: {
          agent: cfg.get('defaultAgent', 'claude'),
          useWorktree: cfg.get('useWorktree', true),
          prefix: cfg.get('branchPrefix', 'ai/'),
        },
      });
    } else if (m.type === 'refresh') {
      this.repos = await workspaceRepos();
      this.post({ type: 'repos', repos: this.repos });
    } else if (m.type === 'submit') {
      try {
        const task = await this.buildTask(m as SubmitMsg);
        this.queue.add(task);
        this.queue.pump();
        const pos = this.queue.all().filter((t) => t.status === 'queued').indexOf(task) + 1;
        void vscode.window.showInformationMessage(
          pos > 0
            ? `Tarefa "${task.title}" adicionada à fila (posição ${pos}) na branch ${task.branch}.`
            : `Tarefa "${task.title}" iniciada na branch ${task.branch}.`,
        );
        if ((m as SubmitMsg).keepOpen) {
          this.post({ type: 'reset' });
        } else {
          this.panel.dispose();
        }
      } catch (e) {
        this.post({ type: 'error', message: (e as Error).message });
      }
    }
  }

  private async buildTask(m: SubmitMsg): Promise<Task> {
    const title = m.title.trim();
    const prompt = m.prompt.trim();
    if (!title) {
      throw new Error('Dê um título para a tarefa.');
    }
    if (!prompt) {
      throw new Error('Descreva o que o agente deve fazer.');
    }
    const repo = this.repos.find((r) => r.root === m.repo);
    if (!repo) {
      throw new Error('Repositório inválido.');
    }
    const id = this.queue.newId();
    const prefix = vscode.workspace.getConfiguration('agentTasks').get('branchPrefix', 'ai/');
    let branch: string;
    let createBranch = false;
    let baseRef: string | undefined;
    let autoNamedBranch = false;

    if (m.branchMode === 'existing') {
      if (!m.existing) {
        throw new Error('Escolha uma branch.');
      }
      if (repo.remote.includes(m.existing) && !repo.local.includes(m.existing)) {
        // Branch remota: trabalha numa local com o mesmo nome, rastreando a remota.
        branch = m.existing.replace(/^[^/]+\//, '');
        if (!(await branchExists(repo.root, branch))) {
          createBranch = true;
          baseRef = m.existing;
        }
      } else {
        branch = m.existing;
      }
    } else {
      createBranch = true;
      baseRef = m.base || repo.current || 'HEAD';
      const reserved = this.queue.reservedBranches(repo.root);
      if (m.newBranch.trim()) {
        branch = m.newBranch.trim();
        if (!(await isValidBranchName(repo.root, branch))) {
          throw new Error(`"${branch}" não é um nome de branch válido.`);
        }
        if ((await branchExists(repo.root, branch)) || reserved.has(branch)) {
          throw new Error(`A branch "${branch}" já existe. Use "Branch existente" ou escolha outro nome.`);
        }
      } else {
        autoNamedBranch = true;
        const stem = `${prefix}${slugify(title)}`;
        branch = stem;
        for (let n = 2; (await branchExists(repo.root, branch)) || reserved.has(branch); n++) {
          branch = `${stem}-${n}`;
        }
      }
    }

    return {
      id,
      title,
      prompt,
      agent: m.agent === 'codex' ? 'codex' : 'claude',
      repoRoot: repo.root,
      branch,
      createBranch,
      baseRef,
      autoNamedBranch,
      useWorktree: !!m.useWorktree,
      status: 'queued',
      createdAt: Date.now(),
      logPath: this.queue.logPathFor(id),
    };
  }

  private html(): string {
    return page({
      webview: this.panel.webview,
      extUri: this.extUri,
      title: 'Nova tarefa',
      css: FORM_CSS,
      body: FORM_BODY,
      script: FORM_SCRIPT,
    });
  }
}

const FORM_CSS = /* css */ `
  .page { max-width: 720px; margin: 0 auto; padding: 32px 24px 48px; display: grid; gap: 24px; }
  .page-head { display: flex; gap: 12px; align-items: flex-start; }
  .page-head .head-icon { display: grid; place-content: center; width: 36px; height: 36px; border-radius: var(--radius-lg); background: var(--muted); flex-shrink: 0; }
  h1 { margin: 0; font-size: 20px; font-weight: 600; letter-spacing: -0.01em; line-height: 1.3; }
  .page-head p { margin: 2px 0 0; color: var(--muted-foreground); font-size: 14px; }
  .card { gap: 20px; }
  .section-title { font-size: 14px; font-weight: 500; margin: 0; }
  .label-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
  .label-row .counter { font-size: 12px; color: var(--muted-foreground); font-variant-numeric: tabular-nums; }
  .optional { font-weight: 400; color: var(--muted-foreground); font-size: 13px; }
  .branch-panel { display: grid; gap: 12px; }
  .branch-preview { font-size: 12px; line-height: 1.8; color: var(--muted-foreground); }
  .branch-preview .icon { vertical-align: -2px; margin-right: 4px; }
  .branch-preview code { font-family: var(--font-mono); color: var(--foreground); background: var(--muted); padding: 1px 6px; border-radius: 4px; word-break: break-all; }
  .footer-hint { display: flex; align-items: center; gap: 4px; font-size: 12px; color: var(--muted-foreground); margin-right: auto; }
  @media (max-width: 560px) { .field-row, .choice-grid { grid-template-columns: 1fr; } .footer-hint { display: none; } }
`;

const FORM_BODY = /* html */ `
<form class="page" id="f" novalidate>
  <div class="page-head">
    <div class="head-icon" id="headIcon"></div>
    <div>
      <h1>Nova tarefa</h1>
      <p>O agente executa em segundo plano, numa branch própria, e você recebe uma notificação ao terminar.</p>
    </div>
  </div>

  <div class="card">
    <div class="field" id="repoBox" hidden>
      <label class="label" for="repo">Repositório</label>
      <div class="select-wrap"><select class="select" id="repo"></select><span data-icon="chevronDown"></span></div>
    </div>

    <div class="field">
      <label class="label" for="title">Título</label>
      <input class="input" id="title" placeholder="Ex.: Adicionar paginação na lista de pedidos" autocomplete="off" autofocus>
    </div>

    <div class="field">
      <div class="label-row">
        <label class="label" for="prompt">Instruções</label>
        <span class="counter" id="counter"></span>
      </div>
      <textarea class="textarea" id="prompt" placeholder="Descreva o que precisa ser feito: arquivos envolvidos, critérios de pronto, como testar..."></textarea>
      <p class="field-description">Seja específico. O agente roda sem ninguém acompanhando e não pode fazer perguntas.</p>
    </div>

    <hr class="separator">

    <div class="field">
      <span class="label">Agente</span>
      <div class="choice-grid" role="radiogroup" aria-label="Agente">
        <button type="button" class="choice" role="radio" data-agent="claude">
          <span class="choice-icon"><span data-icon="sparkles"></span></span>
          <span><div class="choice-title">Claude Code</div><div class="choice-desc">Anthropic · claude -p</div></span>
        </button>
        <button type="button" class="choice" role="radio" data-agent="codex">
          <span class="choice-icon"><span data-icon="terminal"></span></span>
          <span><div class="choice-title">Codex</div><div class="choice-desc">OpenAI · codex exec</div></span>
        </button>
      </div>
    </div>

    <div class="field">
      <span class="label">Branch</span>
      <div><div class="tabs-list" role="tablist">
        <button type="button" class="tabs-trigger" role="tab" data-mode="new"><span data-icon="plus" data-cls="sm"></span>Nova branch</button>
        <button type="button" class="tabs-trigger" role="tab" data-mode="existing"><span data-icon="branch" data-cls="sm"></span>Branch existente</button>
      </div></div>

      <div class="branch-panel" id="newBox">
        <div class="field-row">
          <div class="field">
            <label class="label" for="newBranch">Nome <span class="optional">(opcional)</span></label>
            <input class="input mono" id="newBranch" autocomplete="off" spellcheck="false">
          </div>
          <div class="field">
            <label class="label" for="base">A partir de</label>
            <div class="select-wrap"><select class="select" id="base"></select><span data-icon="chevronDown"></span></div>
          </div>
        </div>
        <div class="branch-preview" id="preview"></div>
      </div>

      <div class="branch-panel" id="existingBox" hidden>
        <div class="field">
          <label class="label" for="existing">Trabalhar na branch</label>
          <div class="select-wrap"><select class="select" id="existing"></select><span data-icon="chevronDown"></span></div>
        </div>
      </div>
    </div>

    <label class="check-field">
      <span class="checkbox"><input type="checkbox" id="useWorktree"><span data-icon="check"></span></span>
      <span>
        <div class="label">Rodar em worktree isolado</div>
        <p class="field-description">Não mexe no seu checkout atual, então você pode continuar trabalhando enquanto o agente executa.</p>
      </span>
    </label>

    <div class="alert destructive" id="err" hidden></div>

    <div class="card-footer">
      <span class="footer-hint"><span class="kbd">Ctrl</span><span class="kbd">Enter</span> adiciona</span>
      <button class="btn outline" type="button" id="addMore">Adicionar e criar outra</button>
      <button class="btn" type="submit"><span data-icon="plus"></span>Adicionar à fila</button>
    </div>
  </div>
</form>
`;

const FORM_SCRIPT = /* js */ `
  let repos = [], defaults = {}, agent = 'claude', mode = 'new';

  document.querySelectorAll('[data-icon]').forEach((el) => { el.outerHTML = icon(el.dataset.icon, el.dataset.cls || ''); });
  $('headIcon').innerHTML = icon('bot');

  function setAgent(v) {
    agent = v;
    document.querySelectorAll('[data-agent]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.agent === v)));
  }
  function setMode(v) {
    mode = v;
    document.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.mode === v)));
    $('newBox').hidden = v !== 'new';
    $('existingBox').hidden = v !== 'existing';
  }
  document.querySelectorAll('[data-agent]').forEach((b) => b.addEventListener('click', () => setAgent(b.dataset.agent)));
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

  function opt(value, label) { const o = document.createElement('option'); o.value = value; o.textContent = label; return o; }
  function currentRepo() { return repos.find((x) => x.root === $('repo').value) || repos[0]; }
  function fillBranches() {
    const r = currentRepo();
    if (!r) return;
    for (const id of ['base', 'existing']) {
      const sel = $(id); const prev = sel.value; sel.innerHTML = '';
      const gl = document.createElement('optgroup'); gl.label = 'Locais';
      r.local.forEach((b) => gl.appendChild(opt(b, b + (b === r.current ? '  (atual)' : ''))));
      sel.appendChild(gl);
      if (r.remote.length) {
        const gr = document.createElement('optgroup'); gr.label = 'Remotas';
        r.remote.forEach((b) => gr.appendChild(opt(b, b)));
        sel.appendChild(gr);
      }
      sel.value = prev && [...r.local, ...r.remote].includes(prev) ? prev : (r.current || r.local[0] || '');
    }
    updatePreview();
  }
  function slug(t) {
    return t.normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'tarefa';
  }
  function updatePreview() {
    const auto = (defaults.prefix || 'ai/') + slug($('title').value || 'tarefa');
    $('newBranch').placeholder = auto;
    const typed = $('newBranch').value.trim();
    $('preview').innerHTML = icon('branch', 'xs') + (typed
      ? 'Cria <code>' + esc(typed) + '</code> a partir de <code>' + esc($('base').value) + '</code>'
      : 'Nome provisório <code>' + esc(auto) + '</code>. A IA sugere um nome descritivo ao terminar.');
  }
  function updateCounter() {
    const n = $('prompt').value.trim().length;
    $('counter').textContent = n ? n + ' caracteres' : '';
  }

  function showError(msg) {
    $('err').hidden = !msg;
    $('err').innerHTML = msg ? icon('alert', 'sm') + '<span>' + esc(msg) + '</span>' : '';
  }
  function submit(keepOpen) {
    let bad = null;
    for (const id of ['title', 'prompt']) {
      const empty = !$(id).value.trim();
      $(id).setAttribute('aria-invalid', String(empty));
      if (empty && !bad) bad = id;
    }
    if (bad) { showError(bad === 'title' ? 'Dê um título para a tarefa.' : 'Descreva o que o agente deve fazer.'); $(bad).focus(); return; }
    showError('');
    vscode.postMessage({
      type: 'submit', keepOpen,
      title: $('title').value, prompt: $('prompt').value, agent,
      repo: $('repo').value || (repos[0] && repos[0].root),
      branchMode: mode, newBranch: $('newBranch').value, base: $('base').value, existing: $('existing').value,
      useWorktree: $('useWorktree').checked,
    });
  }

  $('f').addEventListener('submit', (e) => { e.preventDefault(); submit(false); });
  $('addMore').addEventListener('click', () => submit(true));
  document.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); submit(false); } });
  $('repo').addEventListener('change', fillBranches);
  $('base').addEventListener('change', updatePreview);
  $('newBranch').addEventListener('input', updatePreview);
  $('title').addEventListener('input', () => { updatePreview(); $('title').removeAttribute('aria-invalid'); });
  $('prompt').addEventListener('input', () => { updateCounter(); $('prompt').removeAttribute('aria-invalid'); });

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'init') {
      repos = data.repos; defaults = data.defaults;
      $('repo').innerHTML = '';
      repos.forEach((r) => $('repo').appendChild(opt(r.root, r.name + ' — ' + r.root)));
      $('repoBox').hidden = repos.length < 2;
      fillBranches();
      setAgent(defaults.agent);
      setMode('new');
      $('useWorktree').checked = !!defaults.useWorktree;
      updatePreview();
    } else if (data.type === 'repos') {
      repos = data.repos; fillBranches();
    } else if (data.type === 'error') {
      showError(data.message);
    } else if (data.type === 'reset') {
      $('title').value = ''; $('prompt').value = ''; $('newBranch').value = '';
      updatePreview(); updateCounter(); vscode.postMessage({ type: 'refresh' }); $('title').focus();
    }
  });
  vscode.postMessage({ type: 'ready' });
`;
