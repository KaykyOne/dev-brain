import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { branchExists, currentBranch, isValidBranchName, listBranches, repoRoot } from './git';
import { TaskQueue } from './queue';
import { slugify } from './runner';
import { AgentId, Task } from './types';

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

  private constructor(
    ctx: vscode.ExtensionContext,
    private readonly queue: TaskQueue,
    private repos: RepoInfo[],
  ) {
    this.panel = vscode.window.createWebviewPanel('agentTasks.new', 'Nova tarefa', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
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
    const nonce = crypto.randomBytes(16).toString('hex');
    return /* html */ `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 16px 24px; max-width: 760px; }
  h1 { font-size: 1.4em; font-weight: 600; margin: 0 0 16px; }
  label { display: block; font-weight: 600; margin: 14px 0 4px; }
  .hint { font-weight: normal; opacity: .7; font-size: .92em; }
  input[type=text], textarea, select {
    width: 100%; box-sizing: border-box; padding: 6px 8px; font: inherit;
    color: var(--vscode-input-foreground); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent); border-radius: 2px;
  }
  select { color: var(--vscode-dropdown-foreground); background: var(--vscode-dropdown-background); border-color: var(--vscode-dropdown-border, transparent); }
  textarea { min-height: 180px; resize: vertical; font-family: var(--vscode-editor-font-family); }
  input:focus, textarea:focus, select:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .seg { display: inline-flex; border: 1px solid var(--vscode-button-secondaryBackground, #555); border-radius: 3px; overflow: hidden; }
  .seg button { background: transparent; color: var(--vscode-foreground); border: 0; padding: 6px 14px; cursor: pointer; font: inherit; }
  .seg button[aria-pressed=true] { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  .row { display: flex; gap: 12px; } .row > div { flex: 1; }
  .check { display: flex; align-items: center; gap: 6px; font-weight: normal; margin-top: 14px; }
  .actions { margin-top: 22px; display: flex; gap: 8px; align-items: center; }
  .btn { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 0; padding: 7px 16px; border-radius: 2px; cursor: pointer; font: inherit; }
  .btn:hover { background: var(--vscode-button-hoverBackground); }
  .btn.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  .error { color: var(--vscode-errorForeground); margin-top: 12px; min-height: 1.2em; }
  .muted { opacity: .7; font-size: .9em; margin-left: auto; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<h1>Nova tarefa</h1>
<form id="f">
  <div id="repoBox" hidden>
    <label for="repo">Repositório</label>
    <select id="repo"></select>
  </div>

  <label for="title">Título</label>
  <input type="text" id="title" placeholder="Ex.: Adicionar paginação na lista de pedidos" autofocus>

  <label for="prompt">O que o agente deve fazer <span class="hint">— seja específico: arquivos, critérios de pronto, como testar</span></label>
  <textarea id="prompt" placeholder="Descreva a tarefa..."></textarea>

  <label>Agente</label>
  <div class="seg" id="agent">
    <button type="button" data-v="claude">Claude Code</button>
    <button type="button" data-v="codex">Codex</button>
  </div>

  <label>Branch</label>
  <div class="seg" id="mode">
    <button type="button" data-v="new">Nova branch</button>
    <button type="button" data-v="existing">Branch existente</button>
  </div>

  <div id="newBox" class="row">
    <div>
      <label for="newBranch">Nome <span class="hint">— vazio: a IA escolhe</span></label>
      <input type="text" id="newBranch" placeholder="">
    </div>
    <div>
      <label for="base">A partir de</label>
      <select id="base"></select>
    </div>
  </div>
  <div id="existingBox" hidden>
    <label for="existing">Trabalhar na branch</label>
    <select id="existing"></select>
  </div>

  <label class="check"><input type="checkbox" id="useWorktree"> Rodar em worktree isolado (não mexe no seu checkout atual)</label>

  <div class="error" id="err"></div>
  <div class="actions">
    <button class="btn" type="submit">Adicionar à fila</button>
    <button class="btn secondary" type="button" id="addMore">Adicionar e criar outra</button>
    <span class="muted">Ctrl+Enter adiciona</span>
  </div>
</form>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  let repos = [], defaults = {}, agent = 'claude', mode = 'new';

  function seg(id, value, onChange) {
    const el = $(id);
    const set = (v) => { el.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === v))); onChange(v); };
    el.addEventListener('click', e => { if (e.target.dataset.v) set(e.target.dataset.v); });
    set(value);
    return set;
  }
  let setAgent, setMode;

  function opt(value, label, group) {
    const o = document.createElement('option'); o.value = value; o.textContent = label; return o;
  }
  function fillBranches() {
    const r = repos.find(x => x.root === $('repo').value) || repos[0];
    if (!r) return;
    for (const id of ['base', 'existing']) {
      const sel = $(id); const prev = sel.value; sel.innerHTML = '';
      const gl = document.createElement('optgroup'); gl.label = 'Locais';
      r.local.forEach(b => gl.appendChild(opt(b, b + (b === r.current ? '  (atual)' : ''))));
      sel.appendChild(gl);
      if (r.remote.length) {
        const gr = document.createElement('optgroup'); gr.label = 'Remotas';
        r.remote.forEach(b => gr.appendChild(opt(b, b)));
        sel.appendChild(gr);
      }
      sel.value = prev && [...r.local, ...r.remote].includes(prev) ? prev : (r.current || r.local[0] || '');
    }
  }
  function slug(t) {
    return t.normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/,'') || 'tarefa';
  }
  function updatePlaceholder() {
    $('newBranch').placeholder = (defaults.prefix || 'ai/') + slug($('title').value || 'tarefa') + '  (provisório)';
  }

  function submit(keepOpen) {
    $('err').textContent = '';
    vscode.postMessage({
      type: 'submit', keepOpen,
      title: $('title').value, prompt: $('prompt').value, agent,
      repo: $('repo').value || (repos[0] && repos[0].root),
      branchMode: mode, newBranch: $('newBranch').value, base: $('base').value, existing: $('existing').value,
      useWorktree: $('useWorktree').checked,
    });
  }

  $('f').addEventListener('submit', e => { e.preventDefault(); submit(false); });
  $('addMore').addEventListener('click', () => submit(true));
  document.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); submit(false); } });
  $('repo').addEventListener('change', fillBranches);
  $('title').addEventListener('input', updatePlaceholder);

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'init') {
      repos = data.repos; defaults = data.defaults;
      $('repo').innerHTML = '';
      repos.forEach(r => $('repo').appendChild(opt(r.root, r.name + ' — ' + r.root)));
      $('repoBox').hidden = repos.length < 2;
      fillBranches();
      setAgent = seg('agent', defaults.agent, v => agent = v);
      setMode = seg('mode', 'new', v => { mode = v; $('newBox').hidden = v !== 'new'; $('existingBox').hidden = v !== 'existing'; });
      $('useWorktree').checked = !!defaults.useWorktree;
      updatePlaceholder();
    } else if (data.type === 'repos') {
      repos = data.repos; fillBranches();
    } else if (data.type === 'error') {
      $('err').textContent = data.message;
    } else if (data.type === 'reset') {
      $('title').value = ''; $('prompt').value = ''; $('newBranch').value = '';
      updatePlaceholder(); vscode.postMessage({ type: 'refresh' }); $('title').focus();
    }
  });
  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
  }
}
