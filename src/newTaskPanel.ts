import * as path from 'path';
import * as vscode from 'vscode';
import { currentBranch, isValidBranchName, listBranches } from './git';
import { workspaceRepoRoots } from './projects';
import { findRepos } from './workspace';
import { TaskQueueApi } from './queueApi';
import { AgentId } from './types';
import { isValidModelName, modelConfig, readRunnerSettings } from './executor';
import { refineInstructions } from './refine';
import { mediaRoot, page } from './webviewHtml';

const LIMITS = { maxFiles: 10, maxFileBytes: 10 * 1024 * 1024, maxTotalBytes: 25 * 1024 * 1024 };

interface RepoInfo {
  root: string;
  name: string;
  current?: string;
  local: string[];
  remote: string[];
  /** Projeto do DevBrain associado (modo DevBrain). */
  project?: string;
  /** Repositórios dentro da pasta (vazio quando a pasta é o próprio repositório). */
  repos: string[];
  /** Branches que existem só em alguns repositórios: nome → em quantos. */
  coverage: Record<string, number>;
}

interface SubmitMsg {
  type: 'submit';
  keepOpen: boolean;
  title: string;
  prompt: string;
  agent: AgentId;
  repo: string;
  /** ai: a IA cria a branch · new: nome definido por você · existing: branch que já existe. */
  branchMode: 'ai' | 'new' | 'existing';
  newBranch: string;
  base: string;
  existing: string;
  useWorktree: boolean;
  attachments: { name: string; mimeType: string; data: string }[];
  planModel: string;
  execModel: string;
  planFirst: boolean;
}

interface RefineMsg {
  type: 'refine';
  agent: AgentId;
  model: string;
  title: string;
  prompt: string;
  repo: string;
  attachmentNames: string[];
}

/** Workspaces abertos (um repositório, ou uma pasta pai de vários) com a união das branches. */
async function workspaceRepos(queue: TaskQueueApi): Promise<RepoInfo[]> {
  const projectOf = new Map((queue.connection().projects ?? []).map((p) => [p.repoRoot, p.slug]));
  const result: RepoInfo[] = [];
  for (const root of await workspaceRepoRoots()) {
    const rels = await findRepos(root);
    const local = new Map<string, number>();
    const remote = new Set<string>();
    const currents = new Map<string, number>();
    for (const rel of rels) {
      const dir = path.resolve(root, rel);
      const b = await listBranches(dir);
      b.local.forEach((name) => local.set(name, (local.get(name) ?? 0) + 1));
      b.remote.forEach((name) => remote.add(name));
      const cur = await currentBranch(dir);
      if (cur) {
        currents.set(cur, (currents.get(cur) ?? 0) + 1);
      }
    }
    // Branch atual mais comum entre os repositórios.
    const current = [...currents].sort((a, b) => b[1] - a[1])[0]?.[0];
    result.push({
      root,
      name: path.basename(root),
      current,
      local: [...local.keys()],
      remote: [...remote],
      project: projectOf.get(root),
      repos: rels.filter((r) => r !== '.'),
      coverage: Object.fromEntries([...local].filter(([, n]) => n < rels.length)),
    });
  }
  return result;
}

export class NewTaskPanel {
  private static current?: NewTaskPanel;

  static async show(ctx: vscode.ExtensionContext, queue: TaskQueueApi): Promise<void> {
    if (NewTaskPanel.current) {
      NewTaskPanel.current.panel.reveal();
      return;
    }
    await queue.refresh();
    const repos = await workspaceRepos(queue);
    if (repos.length === 0) {
      void vscode.window.showWarningMessage('Agent Tasks: abra uma pasta que seja um repositório git.');
      return;
    }
    NewTaskPanel.current = new NewTaskPanel(ctx, queue, repos);
  }

  private readonly panel: vscode.WebviewPanel;
  private readonly extUri: vscode.Uri;
  private refining?: AbortController;

  private constructor(
    ctx: vscode.ExtensionContext,
    private readonly queue: TaskQueueApi,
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
    this.panel.onDidDispose(
      () => {
        NewTaskPanel.current = undefined;
        this.refining?.abort();
      },
      null,
      ctx.subscriptions,
    );
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m), null, ctx.subscriptions);
  }

  private post(msg: unknown): void {
    void this.panel.webview.postMessage(msg);
  }

  private async onMessage(m: { type: string }): Promise<void> {
    if (m.type === 'ready') {
      const cfg = vscode.workspace.getConfiguration('agentTasks');
      const conn = this.queue.connection();
      this.post({
        type: 'init',
        repos: this.repos,
        mode: conn.mode,
        devbrainUrl: conn.url,
        limits: LIMITS,
        defaults: {
          agent: cfg.get('defaultAgent', 'claude'),
          useWorktree: cfg.get('useWorktree', true),
          prefix: cfg.get('branchPrefix', 'ai/'),
        },
        models: modelConfig(),
      });
    } else if (m.type === 'refine') {
      await this.refine(m as RefineMsg);
    } else if (m.type === 'cancelRefine') {
      this.refining?.abort();
    } else if (m.type === 'refresh') {
      this.repos = await workspaceRepos(this.queue);
      this.post({ type: 'repos', repos: this.repos });
    } else if (m.type === 'linkProject') {
      await vscode.commands.executeCommand('agentTasks.linkProject');
      await this.queue.refresh();
      this.repos = await workspaceRepos(this.queue);
      this.post({ type: 'repos', repos: this.repos });
    } else if (m.type === 'submit') {
      const msg = m as SubmitMsg;
      try {
        const input = await this.buildInput(msg);
        this.post({ type: 'busy', busy: true });
        const task = await this.queue.create(input);
        const where = task.remote ? ' no DevBrain' : '';
        void vscode.window.showInformationMessage(`Tarefa "${task.title}" adicionada à fila${where}.`);
        if (msg.keepOpen) {
          this.post({ type: 'reset' });
        } else {
          this.panel.dispose();
        }
      } catch (e) {
        this.post({ type: 'error', message: (e as Error).message });
      }
    }
  }

  private async refine(m: RefineMsg): Promise<void> {
    if (!m.prompt.trim()) {
      this.post({ type: 'refineError', message: 'Escreva algo nas instruções para refinar.' });
      return;
    }
    if (!isValidModelName(m.model ?? '')) {
      this.post({ type: 'refineError', message: 'Nome de modelo inválido.' });
      return;
    }
    const repo = this.repos.find((r) => r.root === m.repo) ?? this.repos[0];
    this.refining?.abort();
    const controller = new AbortController();
    this.refining = controller;
    try {
      const text = await refineInstructions({
        agent: m.agent === 'codex' ? 'codex' : 'claude',
        model: m.model,
        cwd: repo.root,
        title: m.title,
        prompt: m.prompt,
        attachmentNames: m.attachmentNames ?? [],
        settings: readRunnerSettings(''),
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        this.post({ type: 'refined', text });
      }
    } catch (e) {
      if (!controller.signal.aborted || (e as Error).message !== 'Cancelado.') {
        this.post({ type: 'refineError', message: (e as Error).message });
      }
    } finally {
      if (this.refining === controller) {
        this.refining = undefined;
      }
    }
  }

  private async buildInput(m: SubmitMsg) {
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
    if (this.queue.connection().mode === 'devbrain' && !repo.project) {
      throw new Error(`A pasta ${repo.name} não está associada a um projeto do DevBrain.`);
    }

    const branch = (m.branchMode === 'existing' ? m.existing : m.branchMode === 'new' ? m.newBranch : '').trim();
    if (m.branchMode === 'existing' && !branch) {
      throw new Error('Escolha uma branch.');
    }
    if (m.branchMode === 'new' && !branch) {
      throw new Error('Informe o nome da branch, ou escolha "A IA cria".');
    }
    if (m.branchMode === 'new') {
      if (!(await isValidBranchName(path.resolve(repo.root, repo.repos[0] ?? '.'), branch))) {
        throw new Error(`"${branch}" não é um nome de branch válido.`);
      }
      if (repo.local.includes(branch)) {
        throw new Error(`A branch "${branch}" já existe${repo.repos.length ? ' em algum dos repositórios' : ''}. Use "Branch existente" ou escolha outro nome.`);
      }
    }

    const planModel = (m.planModel ?? '').trim();
    const execModel = (m.execModel ?? '').trim();
    if (!isValidModelName(planModel) || !isValidModelName(execModel)) {
      throw new Error('Nome de modelo inválido: use o alias ou id que a CLI aceita (ex.: opus, sonnet, haiku).');
    }

    const attachments = (m.attachments ?? []).map((a) => ({
      name: a.name,
      mimeType: a.mimeType || 'application/octet-stream',
      data: Buffer.from(a.data, 'base64'),
    }));
    const total = attachments.reduce((sum, a) => sum + a.data.length, 0);
    if (attachments.length > LIMITS.maxFiles) {
      throw new Error(`Máximo de ${LIMITS.maxFiles} anexos.`);
    }
    const big = attachments.find((a) => a.data.length > LIMITS.maxFileBytes);
    if (big) {
      throw new Error(`"${big.name}" passa de 10 MB.`);
    }
    if (total > LIMITS.maxTotalBytes) {
      throw new Error('Os anexos somam mais de 25 MB.');
    }

    return {
      title,
      prompt,
      agent: (m.agent === 'codex' ? 'codex' : 'claude') as AgentId,
      repoRoot: repo.root,
      project: repo.project,
      // Nome vazio em "new" significa que a IA cria a branch.
      branchMode: m.branchMode === 'existing' ? ('existing' as const) : ('new' as const),
      branch,
      baseBranch: m.branchMode === 'existing' ? '' : m.base,
      useWorktree: !!m.useWorktree,
      attachments,
      planModel,
      execModel,
      planFirst: !!m.planFirst,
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
  .label-actions { display: inline-flex; align-items: center; gap: 8px; }
  .link-btn { background: none; border: 0; padding: 0; font: inherit; font-size: 12px; color: var(--muted-foreground); cursor: pointer; text-decoration: underline; text-underline-offset: 3px; }
  .link-btn:hover { color: var(--foreground); }
  #refineBtn[aria-busy=true] .icon { animation: spin 1s linear infinite; }
  .label-row .counter { font-size: 12px; color: var(--muted-foreground); font-variant-numeric: tabular-nums; }
  .optional { font-weight: 400; color: var(--muted-foreground); font-size: 13px; }
  .branch-panel { display: grid; gap: 12px; }
  .branch-preview { font-size: 12px; line-height: 1.8; color: var(--muted-foreground); }
  .branch-preview .icon { vertical-align: -2px; margin-right: 4px; }
  .branch-preview code { font-family: var(--font-mono); color: var(--foreground); background: var(--muted); padding: 1px 6px; border-radius: 4px; word-break: break-all; }
  .footer-hint { display: flex; align-items: center; gap: 4px; font-size: 12px; color: var(--muted-foreground); margin-right: auto; }
  .drop { display: grid; justify-items: center; gap: 4px; padding: 18px 16px; text-align: center; border: 1px dashed var(--border); border-radius: var(--radius-lg); background: color-mix(in oklch, var(--muted) 25%, transparent); color: var(--muted-foreground); font-size: 13px; transition: border-color .15s, background .15s; }
  .drop.over { border-color: var(--ring); background: color-mix(in oklch, var(--muted) 70%, transparent); }
  .drop .link { background: none; border: 0; padding: 0; font: inherit; color: var(--foreground); font-weight: 500; cursor: pointer; }
  .drop .link:hover { text-decoration: underline; text-underline-offset: 4px; }
  .drop .small { font-size: 12px; }
  .files { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin: 0; padding: 0; list-style: none; }
  .file { display: flex; align-items: center; gap: 10px; padding: 6px 4px 6px 6px; border: 1px solid var(--border); border-radius: var(--radius-lg); min-width: 0; }
  .file img, .file .ph { width: 36px; height: 36px; border-radius: var(--radius-md); object-fit: cover; flex-shrink: 0; }
  .file .ph { display: grid; place-content: center; background: var(--muted); color: var(--muted-foreground); }
  .file .meta { min-width: 0; flex: 1; }
  .file .name { font-size: 13px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .file .size { font-size: 12px; color: var(--muted-foreground); }
  .project-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; color: var(--muted-foreground); }
  .project-row .badge { font-size: 12px; }
  .project-row .btn { margin-left: auto; }
  .repos-row { gap: 6px; }
  .repos-row .hint-inline { flex-basis: 100%; font-size: 12px; padding-left: 22px; }
  .alert.warn { border-color: color-mix(in oklch, var(--warning) 40%, transparent); background: color-mix(in oklch, var(--warning) 8%, transparent); }
  .alert.warn .icon { color: var(--warning); }
  @media (max-width: 560px) { .field-row, .choice-grid, .files { grid-template-columns: 1fr; } .footer-hint { display: none; } }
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

    <div class="project-row" id="projectRow" hidden></div>
    <div class="project-row repos-row" id="reposRow" hidden></div>

    <div class="field">
      <label class="label" for="title">Título</label>
      <input class="input" id="title" placeholder="Ex.: Adicionar paginação na lista de pedidos" autocomplete="off" autofocus>
    </div>

    <div class="field">
      <div class="label-row">
        <label class="label" for="prompt">Instruções</label>
        <span class="label-actions">
          <span class="counter" id="counter"></span>
          <button type="button" class="link-btn" id="undoRefine" hidden>Desfazer</button>
          <button type="button" class="btn outline sm" id="refineBtn" title="Reescreve as instruções com o modelo de planejamento, lendo o código do repositório">
            <span data-icon="sparkles" data-cls="xs"></span><span id="refineLabel">Refinar com IA</span>
          </button>
        </span>
      </div>
      <textarea class="textarea" id="prompt" placeholder="Descreva o que precisa ser feito: arquivos envolvidos, critérios de pronto, como testar..."></textarea>
      <p class="field-description">Seja específico. O agente roda sem ninguém acompanhando e não pode fazer perguntas.</p>
    </div>

    <div class="field">
      <span class="label">Anexos <span class="optional">(opcional)</span></span>
      <div class="drop" id="drop">
        <span data-icon="paperclip"></span>
        <div>Arraste arquivos, cole um print nas instruções (Ctrl+V) ou <button type="button" class="link" id="pick">escolha do computador</button></div>
        <div class="small">Até 10 arquivos, 10 MB cada. O agente lê todos antes de começar.</div>
        <input type="file" id="fileInput" multiple hidden>
      </div>
      <ul class="files" id="files"></ul>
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

    <div class="field-row">
      <div class="field">
        <label class="label" for="planModelSel">Modelo de planejamento</label>
        <div class="model-pick">
          <div class="select-wrap"><select class="select" id="planModelSel"></select><span data-icon="chevronDown"></span></div>
          <input class="input mono" id="planModel" hidden placeholder="ID do modelo" autocomplete="off" spellcheck="false">
        </div>
      </div>
      <div class="field">
        <label class="label" for="execModelSel">Modelo de execução</label>
        <div class="model-pick">
          <div class="select-wrap"><select class="select" id="execModelSel"></select><span data-icon="chevronDown"></span></div>
          <input class="input mono" id="execModel" hidden placeholder="ID do modelo" autocomplete="off" spellcheck="false">
        </div>
      </div>
    </div>

    <label class="check-field">
      <span class="checkbox"><input type="checkbox" id="planFirst"><span data-icon="check"></span></span>
      <span>
        <div class="label">Planejar antes de executar</div>
        <p class="field-description">O modelo de planejamento lê o código e escreve um plano, sem alterar arquivos. Depois o de execução implementa seguindo o plano. Use um modelo forte para planejar e um mais barato para executar.</p>
      </span>
    </label>

    <div class="field">
      <span class="label">Branch</span>
      <div><div class="tabs-list" role="tablist">
        <button type="button" class="tabs-trigger" role="tab" data-mode="ai"><span data-icon="sparkles" data-cls="sm"></span>A IA cria</button>
        <button type="button" class="tabs-trigger" role="tab" data-mode="new"><span data-icon="plus" data-cls="sm"></span>Nome manual</button>
        <button type="button" class="tabs-trigger" role="tab" data-mode="existing"><span data-icon="branch" data-cls="sm"></span>Existente</button>
      </div></div>

      <div class="branch-panel" id="newBox">
        <div class="field-row">
          <div class="field" id="nameField" hidden>
            <label class="label" for="newBranch">Nome da branch</label>
            <input class="input mono" id="newBranch" autocomplete="off" spellcheck="false" placeholder="feat/minha-tarefa">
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
      <button class="btn" type="submit" id="submitBtn"><span data-icon="plus"></span>Adicionar à fila</button>
    </div>
  </div>
</form>
`;

const FORM_SCRIPT = /* js */ `
  let repos = [], defaults = {}, agent = 'claude', mode = 'ai', queueMode = 'local', limits = {}, files = [];

  document.querySelectorAll('[data-icon]').forEach((el) => { el.outerHTML = icon(el.dataset.icon, el.dataset.cls || ''); });
  $('headIcon').innerHTML = icon('bot');

  let models = null, prevPrompt = null, refining = false;
  const modelDrafts = {};
  const saveDraft = () => { modelDrafts[agent] = { plan: $('planModel').value, exec: $('execModel').value }; };
  ['planModel', 'execModel'].forEach((id) => $(id).addEventListener('input', saveDraft));
  const pickers = { planModel: modelPicker('planModel'), execModel: modelPicker('execModel') };
  // Escolher no seletor também conta como "você mexeu": trocar de agente guarda e restaura a sua escolha.
  pickers.planModel.onChange = saveDraft;
  pickers.execModel.onChange = saveDraft;
  function applyModels() {
    if (!models) return;
    const m = models[agent];
    pickers.planModel.setOptions(modelOptions(m));
    pickers.execModel.setOptions(modelOptions(m));
    const draft = modelDrafts[agent] || m;
    pickers.planModel.setValue(draft.plan || '');
    pickers.execModel.setValue(draft.exec || '');
  }
  function setRefining(on) {
    refining = on;
    $('refineBtn').setAttribute('aria-busy', String(on));
    $('refineLabel').textContent = on ? 'Refinando… (clique p/ cancelar)' : 'Refinar com IA';
    $('prompt').readOnly = on;
    setBusy(on);
  }
  $('refineBtn').addEventListener('click', () => {
    if (refining) { vscode.postMessage({ type: 'cancelRefine' }); setRefining(false); return; }
    showError('');
    setRefining(true);
    vscode.postMessage({ type: 'refine', agent, model: $('planModel').value.trim(), title: $('title').value, prompt: $('prompt').value,
      repo: $('repo').value || (repos[0] && repos[0].root), attachmentNames: files.map((f) => f.name) });
  });
  $('undoRefine').addEventListener('click', () => {
    if (prevPrompt === null) return;
    $('prompt').value = prevPrompt; prevPrompt = null; $('undoRefine').hidden = true; updateCounter();
  });

  function setAgent(v) {
    agent = v;
    applyModels();
    document.querySelectorAll('[data-agent]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.agent === v)));
  }
  function setMode(v) {
    mode = v;
    document.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.mode === v)));
    $('newBox').hidden = v === 'existing';
    $('nameField').hidden = v !== 'new';
    $('existingBox').hidden = v !== 'existing';
    updatePreview();
  }
  document.querySelectorAll('[data-agent]').forEach((b) => b.addEventListener('click', () => setAgent(b.dataset.agent)));
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

  function fmtBytes(n) { return n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
  function renderFiles() {
    $('files').innerHTML = files.map((f, i) =>
      '<li class="file">' + (f.preview ? '<img src="' + f.preview + '" alt="">' : '<span class="ph">' + icon('log', 'sm') + '</span>') +
      '<div class="meta"><div class="name" title="' + esc(f.name) + '">' + esc(f.name) + '</div><div class="size">' + fmtBytes(f.size) + '</div></div>' +
      '<button type="button" class="btn ghost icon-btn sm" data-remove="' + i + '" aria-label="Remover ' + esc(f.name) + '">' + icon('failed', 'sm') + '</button></li>').join('');
  }
  function readFile(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] || '');
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
  }
  async function addFiles(list) {
    const incoming = [...list];
    if (!incoming.length) return;
    if (files.length + incoming.length > limits.maxFiles) return showError('Máximo de ' + limits.maxFiles + ' anexos.');
    for (const file of incoming) {
      if (file.size > limits.maxFileBytes) return showError('"' + file.name + '" passa de 10 MB.');
    }
    if ([...files, ...incoming].reduce((s, f) => s + f.size, 0) > limits.maxTotalBytes) return showError('Os anexos somam mais de 25 MB.');
    showError('');
    for (const file of incoming) {
      let name = file.name;
      if (!name || name === 'image.png') {
        const ext = (file.type.split('/')[1] || 'png');
        name = 'print-' + new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '') + '.' + ext;
      }
      const data = await readFile(file);
      const isImg = /^image[/](png|jpeg|gif|webp)$/.test(file.type);
      files.push({ name, mimeType: file.type || 'application/octet-stream', size: file.size, data, preview: isImg ? 'data:' + file.type + ';base64,' + data : '' });
    }
    renderFiles();
  }
  $('pick').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
  $('drop').addEventListener('dragover', (e) => { e.preventDefault(); $('drop').classList.add('over'); });
  $('drop').addEventListener('dragleave', () => $('drop').classList.remove('over'));
  $('drop').addEventListener('drop', (e) => { e.preventDefault(); $('drop').classList.remove('over'); addFiles(e.dataTransfer.files); });
  $('prompt').addEventListener('paste', (e) => {
    const list = [...(e.clipboardData?.files || [])];
    if (list.length) { e.preventDefault(); addFiles(list); }
  });
  $('files').addEventListener('click', (e) => {
    const b = e.target.closest('[data-remove]');
    if (b) { files.splice(Number(b.dataset.remove), 1); renderFiles(); showError(''); }
  });

  function updateRepos() {
    const r = currentRepo();
    const el = $('reposRow');
    if (!r || !r.repos.length) { el.hidden = true; return; }
    el.hidden = false;
    el.innerHTML = icon('layers', 'sm') + '<span>' + r.repos.length + ' repositórios nesta pasta:</span>' +
      r.repos.map((x) => '<span class="badge outline mono">' + esc(x) + '</span>').join('') +
      '<span class="hint-inline">a mesma branch é usada em todos; os que o agente não alterar ficam sem branch nova</span>';
  }

  function updateProject() {
    updateRepos();
    const row = $('projectRow');
    if (queueMode !== 'devbrain') { row.hidden = true; return; }
    const r = currentRepo();
    row.hidden = false;
    row.className = r && r.project ? 'project-row' : 'alert warn';
    row.innerHTML = r && r.project
      ? icon('layers', 'sm') + 'Projeto no DevBrain <span class="badge outline mono">' + esc(r.project) + '</span><span>· a tarefa fica salva no servidor</span>'
      : icon('alert', 'sm') + '<span style="flex:1">Este repositório não está associado a um projeto do DevBrain.</span><button type="button" class="btn outline sm" id="linkBtn">Associar projeto</button>';
    const link = $('linkBtn');
    if (link) link.addEventListener('click', () => vscode.postMessage({ type: 'linkProject' }));
  }

  function opt(value, label) { const o = document.createElement('option'); o.value = value; o.textContent = label; return o; }
  function currentRepo() { return repos.find((x) => x.root === $('repo').value) || repos[0]; }
  function fillBranches() {
    const r = currentRepo();
    if (!r) return;
    for (const id of ['base', 'existing']) {
      const sel = $(id); const prev = sel.value; sel.innerHTML = '';
      const gl = document.createElement('optgroup'); gl.label = 'Locais';
      const total = r.repos.length;
      r.local.forEach((b) => gl.appendChild(opt(b, b + (b === r.current ? '  (atual)' : '') + (total && r.coverage[b] ? '  (em ' + r.coverage[b] + ' de ' + total + ' repos)' : ''))));
      sel.appendChild(gl);
      if (r.remote.length) {
        const gr = document.createElement('optgroup'); gr.label = 'Remotas';
        r.remote.forEach((b) => gr.appendChild(opt(b, b)));
        sel.appendChild(gr);
      }
      sel.value = prev && [...r.local, ...r.remote].includes(prev) ? prev : (r.current || r.local[0] || '');
    }
    updatePreview();
    updateProject();
  }
  function slug(t) {
    return t.normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'tarefa';
  }
  function updatePreview() {
    const typed = $('newBranch').value.trim();
    const base = esc($('base').value);
    $('preview').innerHTML = icon('branch', 'xs') + (mode === 'ai'
      ? 'A IA cria a branch seguindo as skills e convenções do projeto (como a do MCP). A cópia isolada parte de <code>' + base + '</code>.'
      : typed
        ? 'Cria <code>' + esc(typed) + '</code> a partir de <code>' + base + '</code>'
        : 'Informe o nome da branch a criar a partir de <code>' + base + '</code>.');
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
    if (refining) return;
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
      planModel: $('planModel').value.trim(),
      execModel: $('execModel').value.trim(),
      planFirst: $('planFirst').checked,
      attachments: files.map((f) => ({ name: f.name, mimeType: f.mimeType, data: f.data })),
    });
  }
  function setBusy(busy) {
    $('submitBtn').disabled = busy; $('addMore').disabled = busy;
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
      repos = data.repos; defaults = data.defaults; queueMode = data.mode; limits = data.limits; models = data.models;
      $('planFirst').checked = !!(models && models.planFirst);
      $('repo').innerHTML = '';
      repos.forEach((r) => $('repo').appendChild(opt(r.root, r.name + ' — ' + r.root)));
      $('repoBox').hidden = repos.length < 2;
      fillBranches();
      setAgent(defaults.agent);
      setMode('ai');
      $('useWorktree').checked = !!defaults.useWorktree;
      updatePreview();
    } else if (data.type === 'repos') {
      repos = data.repos; fillBranches();
    } else if (data.type === 'models') {
      models = data.models; applyModels(); // a lista foi atualizada em segundo plano
    } else if (data.type === 'refined') {
      prevPrompt = $('prompt').value;
      $('prompt').value = data.text;
      $('undoRefine').hidden = false;
      setRefining(false); updateCounter();
    } else if (data.type === 'refineError') {
      setRefining(false);
      showError('Refinar: ' + data.message);
    } else if (data.type === 'busy') {
      setBusy(data.busy);
    } else if (data.type === 'error') {
      setBusy(false);
      showError(data.message);
    } else if (data.type === 'reset') {
      setBusy(false);
      files = []; renderFiles();
      prevPrompt = null; $('undoRefine').hidden = true;
      $('title').value = ''; $('prompt').value = ''; $('newBranch').value = '';
      updatePreview(); updateCounter(); vscode.postMessage({ type: 'refresh' }); $('title').focus();
    }
  });
  vscode.postMessage({ type: 'ready' });
`;
