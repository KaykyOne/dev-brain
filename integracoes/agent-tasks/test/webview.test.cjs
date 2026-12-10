const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const Module = require('node:module');
const originalLoad = Module._load;
const uri = { fsPath: '/extension', toString: () => 'file:///extension' };
const stub = { window: {}, ViewColumn: { Active: 1 }, Uri: { joinPath: () => uri }, workspace: { getConfiguration: () => ({ get: (_, d) => d }) } };
Module._load = function (name, ...args) { return name === 'vscode' ? stub : originalLoad.call(this, name, ...args); };
const { NewTaskPanel } = require('../out/newTaskPanel');
const { ChatPanel } = require('../out/chatPanel');
const { EditTaskPanel } = require('../out/editTaskPanel');
const { QueueViewProvider } = require('../out/sidebarView');
const { RemoteTaskQueue } = require('../out/remoteQueue');
const { PullRequests } = require('../out/pullRequests');
Module._load = originalLoad;
const webview = { cspSource: 'test', asWebviewUri: () => 'test://media' };
function script(html) { return html.match(/<script nonce=[^>]*>([\s\S]*?)<\/script>/)[1]; }
function formHtml() { return NewTaskPanel.prototype.html.call({ panel: { webview }, extUri: uri }); }

test('scripts das quatro webviews têm sintaxe válida', () => {
 const form = formHtml();
 const sidebar = QueueViewProvider.prototype.html.call({ extUri: uri }, webview);
 let chatHtml;
 stub.ViewColumn = { Active: 1 };
 let dispose;
 stub.window.createWebviewPanel = () => ({ webview: { ...webview, set html(v) { chatHtml = v; }, onDidReceiveMessage() {} }, onDidDispose(fn) { dispose = fn; } });
 ChatPanel.show({ extensionUri: uri, subscriptions: [] }, () => ({ get: () => undefined }), 'test');
 const capturedChat = chatHtml;
 new EditTaskPanel({ extensionUri: uri, subscriptions: [] }, () => ({}), {id:'test'});
 const editHtml = chatHtml;
 try { for (const html of [form, sidebar, capturedChat, editHtml]) new vm.Script(script(html)); }
 finally { dispose(); }
});

test('formulário preserva modelos por agente e impede envio durante refinamento', () => {
 const elements = new Map(), messages = [], listeners = {};
 function element() { return { value: '', innerHTML: '', hidden: false, options: [], classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, removeAttribute() {}, addEventListener(name, fn) { (this.events ??= {})[name] = fn; }, appendChild(child) { this.options.push(child); }, focus() {} }; }
 const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); }, querySelectorAll: () => [], addEventListener() {}, createElement: element };
 const context = vm.createContext({ document, window: { addEventListener: (name, fn) => listeners[name] = fn }, acquireVsCodeApi: () => ({ postMessage: msg => messages.push(msg) }), console });
 vm.runInContext(script(formHtml()), context);
 vm.runInContext(`models = { claude: { plan: 'opus', exec: 'haiku', suggestions: [] }, codex: { plan: 'planner', exec: 'worker', suggestions: [] } }; setAgent('claude');`, context);
 assert.equal(elements.get('planModel').value, 'opus');
 elements.get('planModel').value = 'custom-claude'; elements.get('planModel').events.input();
 vm.runInContext("setAgent('codex')", context);
 assert.equal(elements.get('planModel').value, 'planner');
 assert.equal(elements.get('execModel').value, 'worker');
 vm.runInContext("setAgent('claude')", context);
 assert.equal(elements.get('planModel').value, 'custom-claude');
 vm.runInContext('setRefining(true); submit(false)', context);
 assert.equal(elements.get('submitBtn').disabled, true);
 assert.equal(messages.filter(m => m.type === 'submit').length, 0);
});

test('formulário: "A IA cria" envia branchMode ai sem exigir nome', () => {
 const elements = new Map(), messages = [];
 function element() { return { value: '', innerHTML: '', hidden: false, options: [], classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, appendChild() {}, focus() {} }; }
 const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); }, querySelectorAll: () => [], addEventListener() {}, createElement: element };
 const context = vm.createContext({ document, window: { addEventListener() {} }, acquireVsCodeApi: () => ({ postMessage: msg => messages.push(msg) }), console });
 vm.runInContext(script(formHtml()), context);
 assert.equal(vm.runInContext('mode', context), 'ai'); // padrão: a IA cria a branch
 elements.get('title').value = 'Titulo'; elements.get('prompt').value = 'Instruções';
 vm.runInContext("repos = [{ root: '/r', repos: [], coverage: {}, local: [], remote: [] }]; setMode('ai'); submit(false)", context);
 const msg = messages.find(m => m.type === 'submit');
 assert.equal(msg.branchMode, 'ai');
 assert.equal(msg.newBranch, '');
 assert.equal(elements.get('nameField').hidden, true); // o campo de nome só existe no modo manual
 vm.runInContext("setMode('new')", context);
 assert.equal(elements.get('nameField').hidden, false);
 vm.runInContext("setMode('existing')", context);
 assert.equal(elements.get('newBox').hidden, true);
});

test('lista lateral: ações sempre abertas, com botão para recolher, sem regra de hover', () => {
 const html = QueueViewProvider.prototype.html.call({ extUri: uri }, webview);
 assert.equal(html.includes(':not(:hover)'), false); // era o que fazia o card abrir e fechar sozinho
 assert.ok(html.includes('data-more'));
 assert.ok(html.includes('.task.compact .actions'));
});

test('seletor de modelo: todas as opções ficam disponíveis, mesmo com um modelo já escolhido', () => {
 // O <input list> antigo filtrava as sugestões pelo que estava digitado: com "opus" no campo só aparecia "opus".
 const els = new Map();
 const el = () => ({ value: '', innerHTML: '', hidden: false, listeners: {}, addEventListener(n, f) { this.listeners[n] = f; }, focus() { this.focused = true; } });
 const document = { getElementById: (id) => { if (!els.has(id)) els.set(id, el()); return els.get(id); } };
 const prelude = script(formHtml()).split('let repos')[0]; // só o prelúdio compartilhado (inclui o seletor)
 const ctx = vm.createContext({ document, window: { addEventListener() {} }, acquireVsCodeApi: () => ({ postMessage() {} }), console });
 vm.runInContext(prelude, ctx);
 vm.runInContext(`var pick = modelPicker('m'); pick.setOptions([
   { id: 'opus', label: 'Opus', group: 'Apelidos' }, { id: 'sonnet', label: 'Sonnet', group: 'Apelidos' },
   { id: 'gpt-6-sol', label: 'GPT-6-Sol', group: 'Codex' } ]);`, ctx);
 const sel = els.get('mSel'), inp = els.get('m');
 const ids = () => [...sel.innerHTML.matchAll(/<option value="([^"]*)"/g)].map(m => m[1]);
 assert.deepEqual(ids(), ['', 'opus', 'sonnet', 'gpt-6-sol', '__custom__']); // padrão + todos + "Outro"
 assert.match(sel.innerHTML, /<optgroup label="Apelidos">/);

 vm.runInContext("pick.setValue('opus')", ctx);
 assert.equal(sel.value, 'opus'); assert.equal(inp.hidden, true);
 assert.deepEqual(ids(), ['', 'opus', 'sonnet', 'gpt-6-sol', '__custom__']); // escolher "opus" não esconde os outros

 sel.value = 'gpt-6-sol'; sel.listeners.change(); // o usuário escolhe outro na lista
 assert.equal(inp.value, 'gpt-6-sol'); assert.equal(inp.hidden, true);

 sel.value = '__custom__'; sel.listeners.change(); // "Outro": abre o campo, limpo, para digitar qualquer ID
 assert.equal(inp.hidden, false); assert.equal(inp.value, ''); assert.equal(inp.focused, true);
 inp.value = 'meu-modelo-novo';
 vm.runInContext("pick.setValue('meu-modelo-novo')", ctx);
 assert.equal(sel.value, '__custom__'); assert.equal(inp.hidden, false); // valor fora da lista continua válido
 assert.equal(vm.runInContext('pick.value()', ctx), 'meu-modelo-novo');

 sel.value = ''; sel.listeners.change(); // "Padrão da CLI"
 assert.equal(inp.value, ''); assert.equal(inp.hidden, true);
 assert.equal(vm.runInContext("modelOptions({ suggestions: ['x'] })[0].id", ctx), 'x'); // reserva: lista simples de IDs
});

test('abrir o chat não inicia CLIs de consulta de uso em paralelo com a tarefa', async () => {
 let usage = 0, renders = 0;
 await ChatPanel.prototype.onMessage.call({ push: async () => { renders++; }, sendUsage: async () => { usage++; } }, { type: 'ready' });
 assert.equal(renders, 1);
 assert.equal(usage, 0);
 await ChatPanel.prototype.onMessage.call({ sendUsage: async () => { usage++; } }, { type: 'usage', force: false });
 assert.equal(usage, 1);
});

test('o chat de uma tarefa local em execução usa memória sem buscar detalhes remotos', async () => {
 const task = { id:'task', status:'running', messages:[] };
 let requests = 0;
 const result = await RemoteTaskQueue.prototype.loadDetail.call({ live:new Map([['task',task]]), client:{ get:async () => { requests++; throw new Error('Não deve buscar'); } } }, 'task');
 assert.equal(result,task);
 assert.equal(requests,0);
});

test('tarefa antiga sem textos oferece preparar PRs sem repetir a implementação', async () => {
 const original = stub.window.showInformationMessage;
 let queued;
 stub.window.showInformationMessage = async () => 'Preparar textos dos PRs';
 const task = {id:'legacy',status:'done',hasSession:true,pullRequests:undefined};
 const queue = {isLocal:()=>true,followUp:async(id,prompt)=>{queued={id,prompt}}};
 try {
  await new PullRequests({},()=>queue).create(task);
  assert.equal(queued.id,'legacy');
  assert.match(queued.prompt,/Não refaça a implementação/);
  assert.match(queued.prompt,/agent-tasks-prs/);
 } finally {stub.window.showInformationMessage=original;}
});

test('recusar preparação em tarefa antiga não executa nada', async () => {
 const original = stub.window.showInformationMessage;
 stub.window.showInformationMessage = async () => undefined;
 let calls=0;
 try {
  await new PullRequests({},()=>({isLocal:()=>true,followUp:async()=>calls++})).create({id:'legacy',status:'done',hasSession:true});
  assert.equal(calls,0);
 } finally {stub.window.showInformationMessage=original;}
});
