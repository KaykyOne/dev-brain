import * as vscode from 'vscode';
import { modelConfig } from './executor';
import { TaskQueueApi } from './queueApi';
import { validateTaskEdit } from './taskEdit';
import { Task, TaskEdit } from './types';
import { mediaRoot, page } from './webviewHtml';

export class EditTaskPanel {
  static async show(ctx: vscode.ExtensionContext, getQueue: () => TaskQueueApi, id: string): Promise<void> {
    const task = await getQueue().loadDetail(id);
    if (!task) throw new Error('Tarefa não encontrada.');
    if (task.status !== 'failed' && task.status !== 'cancelled') throw new Error('Interrompa a execução e aguarde ela terminar antes de editar.');
    new EditTaskPanel(ctx, getQueue, task);
  }

  private readonly panel: vscode.WebviewPanel;
  constructor(ctx: vscode.ExtensionContext, private readonly getQueue: () => TaskQueueApi, private readonly task: Task) {
    this.panel = vscode.window.createWebviewPanel('agentTasks.edit', 'Editar tarefa', vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [mediaRoot(ctx.extensionUri)],
    });
    this.panel.webview.html = page({ webview: this.panel.webview, extUri: ctx.extensionUri,
      title: 'Editar tarefa', css: CSS, body: BODY, script: SCRIPT });
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m), null, ctx.subscriptions);
  }

  private async onMessage(m: { type: string; values?: TaskEdit }): Promise<void> {
    if (m.type === 'ready') {
      void this.panel.webview.postMessage({ type: 'init', values: { title: this.task.title, prompt: this.task.prompt,
        agent: this.task.agent, planModel: this.task.planModel ?? '', execModel: this.task.execModel ?? '',
        planFirst: !!this.task.planFirst }, models: modelConfig() });
    } else if (m.type === 'cancel') this.panel.dispose();
    else if (m.type === 'save' && m.values) {
      try {
        await this.getQueue().edit(this.task.id, validateTaskEdit(m.values));
        void vscode.window.showInformationMessage('Tarefa salva. Use Rodar de novo para executar com as alterações.');
        this.panel.dispose();
      } catch (e) { void this.panel.webview.postMessage({ type: 'error', message: (e as Error).message }); }
    }
  }
}

const CSS = `
  .page { max-width: 720px; margin: 0 auto; padding: 28px 24px; display: grid; gap: 20px; }
  h1 { font-size: 20px; margin: 0; } p { margin: 6px 0; color: var(--muted-foreground); font-size: 13px; }
  .card { display: grid; gap: 18px; padding: 20px; } textarea { min-height: 220px; resize: vertical; }
  .models { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .buttons { display: flex; justify-content: flex-end; gap: 8px; }
  .error { color: var(--destructive); white-space: pre-wrap; } label.check { display: flex; align-items: center; gap: 8px; font-size: 13px; }
  @media(max-width: 560px) { .models { grid-template-columns: 1fr; } }
`;
const BODY = `
<form id="form" class="page">
  <header><h1>Editar tarefa</h1><p>A branch e os anexos serão mantidos. Salvar mantém a tarefa parada; Rodar de novo inicia uma nova sessão com as alterações.</p></header>
  <fieldset id="fields" class="card">
    <div class="field"><label class="label" for="title">Título</label><input id="title" class="input" required maxlength="200"></div>
    <div class="field"><label class="label" for="prompt">Instruções</label><textarea id="prompt" class="textarea" required maxlength="50000"></textarea></div>
    <div class="field"><label class="label" for="agent">Agente</label><select id="agent" class="select"><option value="claude">Claude Code</option><option value="codex">Codex</option></select></div>
    <div class="models">
      <div class="field"><label class="label" for="planModelSel">Modelo de planejamento</label><div class="model-pick"><div class="select-wrap"><select id="planModelSel" class="select"></select><span data-icon="chevronDown"></span></div><input id="planModel" class="input mono" hidden placeholder="ID do modelo"></div></div>
      <div class="field"><label class="label" for="execModelSel">Modelo de execução</label><div class="model-pick"><div class="select-wrap"><select id="execModelSel" class="select"></select><span data-icon="chevronDown"></span></div><input id="execModel" class="input mono" hidden placeholder="ID do modelo"></div></div>
    </div>
    <label class="check"><input id="planFirst" type="checkbox">Planejar antes de executar</label>
  </fieldset>
  <p id="error" class="error" role="alert"></p>
  <div class="buttons"><button type="button" id="cancel" class="btn outline">Cancelar</button><button id="save" type="submit" class="btn">Salvar alterações</button></div>
</form>`;
const SCRIPT = `
  let models = null, saving = false;
  document.querySelectorAll('[data-icon]').forEach((el) => { el.outerHTML = icon(el.dataset.icon, 'sm'); });
  const pickers = { planModel: modelPicker('planModel'), execModel: modelPicker('execModel') };
  function suggestions() { if (!models) return; const m = models[$('agent').value]; pickers.planModel.setOptions(modelOptions(m)); pickers.execModel.setOptions(modelOptions(m)); }
  function busy(on) { saving = on; $('fields').disabled = on; $('save').disabled = on; $('cancel').disabled = on; $('save').textContent = on ? 'Salvando…' : 'Salvar alterações'; }
  $('agent').addEventListener('change', () => { $('planModel').value = ''; $('execModel').value = ''; suggestions(); pickers.planModel.setValue(''); pickers.execModel.setValue(''); });
  $('cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  $('form').addEventListener('submit', e => {
    e.preventDefault(); if (saving) return;
    $('error').textContent = ''; busy(true);
    const values = Object.fromEntries(['title', 'prompt', 'agent', 'planModel', 'execModel'].map(id => [id, $(id).value]));
    values.planFirst = $('planFirst').checked;
    vscode.postMessage({ type: 'save', values });
  });
  window.addEventListener('message', ({data}) => {
    if (data.type === 'init') { for (const [key, value] of Object.entries(data.values)) { if (key === 'planFirst') $(key).checked = value; else $(key).value = value; } models = data.models; suggestions(); pickers.planModel.setValue(data.values.planModel); pickers.execModel.setValue(data.values.execModel); }
    else if (data.type === 'models') { models = data.models; suggestions(); }
    else if (data.type === 'error') { busy(false); $('error').textContent = data.message; }
  });
  vscode.postMessage({ type: 'ready' });
`;
