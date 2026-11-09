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
