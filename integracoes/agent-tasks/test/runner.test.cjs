const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { TaskRun } = require('../out/runner');
const { refineInstructions } = require('../out/refine');
const { bringLocal, DirtyCopyError, ownedCopies, removeCopies, taskRepos } = require('../out/worktree');
const { buildHandoffContext, settledMessages } = require('../out/handoff');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tasks-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'initial.txt'), 'initial'); git('add', '.'); git('commit', '-qm', 'initial');
  const command = path.join(root, 'agent');
  fs.writeFileSync(command, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
let prompt = '';
process.stdin.on('data', d => prompt += d);
process.stdin.on('end', () => {
 const args = process.argv.slice(2);
 const calls = path.join(__dirname, 'calls.jsonl');
 fs.appendFileSync(calls, JSON.stringify({ args, prompt, cwd: process.cwd() }) + '\\n');
 const claude = args.includes('-p');
 if (!claude && !fs.existsSync('.git') && !args.includes('--skip-git-repo-check')) {
   console.error('Not inside a trusted directory and --skip-git-repo-check was not specified.'); process.exitCode = 1; return;
 }
 if (args.includes('--fail-stderr')) { console.error('\\x1b[31mThe model selected is not supported\\x1b[0m'); process.exitCode = 1; return; }
 if (args.includes('--fail-structured')) {
   fs.writeFileSync(args[args.indexOf('-o') + 1], 'Resposta parcial');
   console.log(JSON.stringify({type:'turn.failed',error:{message:'Token expirado'}})); process.exitCode = 1; return;
 }

 const preparingPR = prompt.includes('# Preparar textos dos PRs de uma tarefa já concluída');
 const plan = !preparingPR && (args[args.indexOf('--permission-mode') + 1] === 'plan' || args[args.indexOf('--sandbox') + 1] === 'read-only');
 const refine = args.includes('json') || (!args.includes('--json') && !claude);
 const resume = (args.includes('--resume') || args.includes('resume')) && !args.includes('11111111-1111-1111-1111-111111111111');
 let text = refine ? 'Instruções refinadas' : plan ? 'Plano completo para implementar' : resume ? 'Lembrei do contexto e continuei' : 'Primeira execução concluída';
 // Marcadores de teste no prompt: o agente falso cria branch como faria a skill do projeto.
 const mark = (re) => (re.exec(prompt) || []);
 if (!preparingPR && !plan && !refine && !resume) {
   const git = (cwd, ...a) => require('node:child_process').execFileSync('git', a, { cwd });
   const b = mark(/@@branch (\\S+)/); if (b[1]) git(process.cwd(), 'switch', '-c', b[1]);
   const i = mark(/@@in (\\S+) (\\S+)/); if (i[1]) { git(path.resolve(i[1]), 'switch', '-c', i[2]); fs.writeFileSync(path.join(i[1], 'touched.txt'), 'x'); }
 }
 if (args.includes('--pr-drafts') && !plan && !refine) {
   const roots = fs.existsSync('.git') ? ['.'] : fs.readdirSync('.').filter(name => fs.existsSync(path.join(name, '.git')));
   text += '\\n<agent-tasks-prs>' + JSON.stringify(roots.map(rel => ({ path: rel, title: 'Ajusta ' + rel, body: 'Descrição específica de ' + rel }))) + '</agent-tasks-prs>';
 }
 const inRepo = mark(/@@in (\\S+) /)[1];
 if (!preparingPR && !plan && !refine && !inRepo && !/@@noop/.test(prompt)) fs.writeFileSync('result.txt', resume ? 'second' : 'first');
 const session = plan ? '11111111-1111-1111-1111-111111111111' : '22222222-2222-2222-2222-222222222222';
 const out = args.indexOf('-o'); if (out >= 0) fs.writeFileSync(args[out + 1], text);
 if (claude && refine) { console.log(JSON.stringify({ result: text })); return; }
 const events = claude
   ? [{ type: 'system', subtype: 'init', session_id: session }, { type: 'result', subtype: 'success', result: text, session_id: session }]
   : [{ type: 'thread.started', thread_id: session }, { type: 'item.completed', item: { type: 'agent_message', text } }];
 if (args.includes('--recover')) events.unshift({type:'error',message:'Reconnecting...'});
 const data = events.map(e => JSON.stringify(e)).join('\\n');
 process.stdout.write(data.slice(0, 19));
 setTimeout(() => process.stdout.write(data.slice(19)), 5);
});
`, { mode: 0o755 });
  const settings = { claude: { command, permissionMode: 'dontAsk', extraArgs: [] }, codex: { command, sandbox: 'workspace-write', extraArgs: [] }, worktreeRoot: path.join(root, 'worktrees'), setupCommand: '', autoCommit: true, letAgentRenameBranch: false, promptPreamble: '', branchPrefix: 'ai/' };
  const task = { id: 'test-task', title: 'Test', prompt: 'Contexto original importante', agent: 'codex', repoRoot: repo, branchMode: 'new', requestedBranch: 'ai/test', useWorktree: true, status: 'running', createdAt: Date.now(), attachments: [], logPath: path.join(root, 'task.log'), planModel: 'planner', execModel: 'worker', planFirst: true };
  const run = () => new TaskRun(task, settings, () => {}, patch => Object.assign(task, patch)).run();
  const calls = () => fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return { root, repo, task, settings, run, calls, git };
}

for (const agent of ['codex', 'claude']) {
 test(agent + ': planeja, executa e retoma a mesma sessão com outro modelo', async t => {
  const f = fixture(t); f.task.agent = agent;
  const first = await f.run();
  assert.equal(first.ok, true, first.error);
  assert.equal(first.plan, 'Plano completo para implementar');
  assert.equal(first.sessionId, '22222222-2222-2222-2222-222222222222');
  assert.equal(first.committed, true);
  const firstCwd = f.task.cwd;
  f.task.followUp = { content: 'Continue com o contexto anterior', model: 'cheaper' };
  const second = await f.run();
  assert.equal(second.ok, true, second.error);
  assert.equal(second.plan, undefined);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(f.task.cwd, firstCwd);
  const calls = f.calls();
  assert.equal(calls.length, 3);
  assert.ok(calls[0].args.includes('planner'));
  assert.ok(calls[1].args.includes('worker'));
  assert.ok(calls[1].args.includes(agent === 'claude' ? '--resume' : 'resume'));
  assert.ok(calls[1].args.includes('11111111-1111-1111-1111-111111111111'));
  assert.ok(!calls[1].prompt.includes(first.plan));
  assert.ok(calls[2].args.includes('cheaper'));
  assert.ok(calls[2].args.includes(first.sessionId));
  assert.ok(calls[2].args.includes(agent === 'claude' ? '--resume' : 'resume'));
  assert.equal(calls[2].cwd, firstCwd);
  assert.ok(calls[2].prompt.includes(f.task.followUp.content));
  assert.equal(fs.readFileSync(path.join(firstCwd, 'result.txt'), 'utf8'), 'second');
  assert.equal(f.git('status', '--porcelain'), '');
 });
 test(agent + ': refinamento usa o modelo escolhido e mantém o repositório intacto', async t => {
  const f = fixture(t);
  const result = await refineInstructions({ agent, model: 'planner', cwd: f.repo, title: 'Tarefa', prompt: 'Melhore isto', attachmentNames: [], settings: f.settings });
  assert.equal(result, 'Instruções refinadas');
  assert.ok(f.calls()[0].args.includes('planner'));
  assert.equal(f.git('status', '--porcelain'), '');
 });
}

test('continua a conversa com a cópia apagada: recria a cópia da branch e retoma a mesma sessão', async t => {
 const f = fixture(t);
 const first = await f.run(); assert.equal(first.ok, true, first.error);
 const dir = f.task.cwd;
 fs.rmSync(dir, { recursive: true }); // apagada à mão, sem `git worktree remove`
 f.task.followUp = { content: 'continue' };
 const second = await f.run();
 assert.equal(second.ok, true, second.error);
 assert.equal(second.sessionId, first.sessionId);
 const last = f.calls().at(-1);
 assert.ok(last.args.includes('resume') && last.args.includes(first.sessionId));
 assert.equal(last.cwd, dir);
 assert.equal(fs.readFileSync(path.join(dir, 'result.txt'), 'utf8'), 'second');
 assert.equal(f.calls().length, 3); // continuou: não refez o planejamento nem a primeira execução
});

test('não continua se a branch da tarefa foi apagada', async t => {
 const f = fixture(t);
 assert.equal((await f.run()).ok, true);
 fs.rmSync(f.task.cwd, { recursive: true }); f.git('worktree', 'prune'); f.git('branch', '-D', 'ai/test');
 f.task.followUp = { content: 'continue' };
 const result = await f.run();
 assert.equal(result.ok, false);
 assert.match(result.error, /branch ai\/test não existe mais/);
 assert.equal(f.calls().length, 2);
});

test('refinamento já cancelado não inicia a CLI', async t => {
 const f = fixture(t), controller = new AbortController(); controller.abort();
 await assert.rejects(refineInstructions({ agent: 'codex', cwd: f.repo, title: '', prompt: 'x', attachmentNames: [], settings: f.settings, signal: controller.signal }), /Cancelado/);
 assert.equal(fs.existsSync(path.join(f.root, 'calls.jsonl')), false);
});

test('Codex executa na pasta pai de vários repositórios', async t => {
 const f = fixture(t), workspace = path.join(f.root, 'workspace'); fs.mkdirSync(workspace);
 fs.renameSync(f.repo, path.join(workspace, 'one'));
 execFileSync('git', ['clone', '-q', path.join(workspace, 'one'), path.join(workspace, 'two')]);
 f.task.repoRoot = workspace;
 const result = await f.run();
 assert.equal(result.ok, true, result.error);
 for (const call of f.calls()) assert.ok(call.args.includes('--skip-git-repo-check'));
});

test('Codex mostra o diagnóstico do stderr junto com o código de saída', async t => {
 const f = fixture(t); f.settings.codex.extraArgs = ['--fail-stderr'];
 const result = await f.run();
 assert.equal(result.ok, false);
 assert.match(result.error, /código 1/);
 assert.match(result.error, /The model.*not supported/);
 assert.match(result.error, /Edite a tarefa/);
 assert.equal(result.error.includes('\u001b'), false);
 assert.equal(f.calls().length, 1); // Não executa se o planejamento falhar.
});

test('erro estruturado prevalece sobre a resposta parcial da CLI', async t => {
 const f = fixture(t); f.task.planFirst = false; f.settings.codex.extraArgs = ['--fail-structured'];
 const result = await f.run();
 assert.equal(result.ok, false);
 assert.match(result.error, /Token expirado/);
 assert.equal(result.summary, 'Resposta parcial');
});

test('erro transitório recuperado pelo Codex não transforma sucesso em falha', async t => {
 const f = fixture(t); f.task.planFirst = false; f.settings.codex.extraArgs = ['--recover'];
 const result = await f.run();
 assert.equal(result.ok, true, result.error);
});

async function finished(t) {
 const f = fixture(t);
 const result = await f.run(); assert.equal(result.ok, true, result.error);
 f.task.status = 'done';
 return { ...f, dir: f.task.cwd, base: f.git('branch', '--show-current') };
}

test('apagar a cópia libera a pasta e mantém a branch e os commits', async t => {
 const f = await finished(t);
 assert.equal(fs.existsSync(f.dir), true);
 assert.equal(ownedCopies(f.task, f.settings.worktreeRoot).length, 1);
 const result = await removeCopies(f.task, f.settings.worktreeRoot);
 assert.deepEqual(result.removed, ['repo']);
 assert.equal(fs.existsSync(f.dir), false);
 assert.equal(f.git('show', 'ai/test:result.txt'), 'first'); // o trabalho continua na branch
 assert.equal(f.git('worktree', 'list', '--porcelain').includes(f.dir), false);
 assert.equal(f.git('branch', '--show-current'), f.base); // checkout original intocado
 assert.deepEqual((await removeCopies(f.task, f.settings.worktreeRoot)).removed, []); // idempotente
});

test('cópia com alterações não commitadas só é apagada se confirmar o descarte', async t => {
 const f = await finished(t);
 fs.writeFileSync(path.join(f.dir, 'rascunho.txt'), 'não commitado');
 await assert.rejects(removeCopies(f.task, f.settings.worktreeRoot), e => e instanceof DirtyCopyError && e.labels.includes('repo'));
 assert.equal(fs.existsSync(path.join(f.dir, 'rascunho.txt')), true); // nada foi mexido
 await removeCopies(f.task, f.settings.worktreeRoot, { force: true });
 assert.equal(fs.existsSync(f.dir), false);
 assert.equal(f.git('show', 'ai/test:result.txt'), 'first');
});

test('nunca apaga pasta que não é da extensão nem tarefa em andamento', async t => {
 const f = await finished(t);
 assert.deepEqual((await removeCopies(f.task, path.join(f.root, 'outra-pasta'))).removed, []);
 assert.equal(fs.existsSync(f.dir), true);
 f.task.status = 'running';
 await assert.rejects(removeCopies(f.task, f.settings.worktreeRoot), /fila ou em execução/);
 await assert.rejects(bringLocal(f.task, f.settings.worktreeRoot), /fila ou em execução/);
 assert.equal(fs.existsSync(f.dir), true);
});

test('trazer para o local: abre a branch no checkout original, apaga a cópia e a conversa continua lá', async t => {
 const f = await finished(t);
 const result = await bringLocal(f.task, f.settings.worktreeRoot);
 assert.deepEqual(result.checkedOut, ['repo']);
 assert.equal(f.git('branch', '--show-current'), 'ai/test');
 assert.equal(fs.readFileSync(path.join(f.repo, 'result.txt'), 'utf8'), 'first'); // o resultado está no seu checkout
 assert.equal(fs.existsSync(f.dir), false);
 Object.assign(f.task, result.patch);
 assert.equal(f.task.cwd, f.repo);
 assert.equal(f.task.worktreePath, undefined);
 assert.equal(taskRepos(f.task)[0].worktree, false);

 f.task.followUp = { content: 'continue no local' };
 const second = await f.run();
 assert.equal(second.ok, true, second.error);
 const last = f.calls().at(-1);
 assert.ok(last.args.includes('resume'));
 assert.equal(last.cwd, f.repo);
 assert.equal(fs.readFileSync(path.join(f.repo, 'result.txt'), 'utf8'), 'second');
 assert.equal(f.git('branch', '--show-current'), 'ai/test');
 assert.equal((await bringLocal(f.task, f.settings.worktreeRoot)).alreadyThere[0], 'repo'); // idempotente
});

test('trazer para o local recusa checkout com alterações pendentes e não apaga nada', async t => {
 const f = await finished(t);
 fs.writeFileSync(path.join(f.repo, 'initial.txt'), 'editei à mão');
 await assert.rejects(bringLocal(f.task, f.settings.worktreeRoot), /alterações não commitadas/);
 assert.equal(fs.existsSync(f.dir), true);
 assert.equal(f.git('branch', '--show-current'), f.base);
 assert.equal(fs.readFileSync(path.join(f.repo, 'initial.txt'), 'utf8'), 'editei à mão');
});

test('trazer para o local com cópia suja pede confirmação e preserva o checkout se recusar', async t => {
 const f = await finished(t);
 fs.writeFileSync(path.join(f.dir, 'rascunho.txt'), 'x');
 await assert.rejects(bringLocal(f.task, f.settings.worktreeRoot), DirtyCopyError);
 assert.equal(f.git('branch', '--show-current'), f.base);
 assert.equal(fs.existsSync(f.dir), true);
 assert.deepEqual((await bringLocal(f.task, f.settings.worktreeRoot, { force: true })).checkedOut, ['repo']);
 assert.equal(f.git('branch', '--show-current'), 'ai/test');
});

test('pasta pai com vários repositórios: trazer para o local abre a branch em cada um', async t => {
 const f = fixture(t), workspace = path.join(f.root, 'workspace'), taskDir = path.join(f.settings.worktreeRoot, 'ws-task');
 fs.mkdirSync(workspace); fs.renameSync(f.repo, path.join(workspace, 'one'));
 execFileSync('git', ['clone', '-q', path.join(workspace, 'one'), path.join(workspace, 'two')]);
 const repoStates = [];
 for (const rel of ['one', 'two']) {
  const root = path.join(workspace, rel), dir = path.join(taskDir, rel);
  fs.mkdirSync(taskDir, { recursive: true });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat/x', dir], { cwd: root });
  repoStates.push({ rel, root, dir, worktree: true, created: true });
 }
 fs.writeFileSync(path.join(taskDir, 'AGENTS.md'), 'solto');
 const task = { ...f.task, status: 'done', branch: 'feat/x', repoRoot: workspace, cwd: taskDir, worktreePath: taskDir, repoStates };

 const result = await bringLocal(task, f.settings.worktreeRoot);
 assert.deepEqual(result.checkedOut.sort(), ['one', 'two']);
 for (const rel of ['one', 'two']) assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: path.join(workspace, rel), encoding: 'utf8' }).trim(), 'feat/x');
 assert.equal(fs.existsSync(taskDir), false); // inclusive os arquivos soltos copiados
 assert.equal(result.patch.cwd, workspace);
 assert.ok(result.patch.repoStates.every(s => !s.worktree && s.dir === s.root));
});

// ---------- A IA cria a branch ----------

const aiMode = f => { f.task.branchMode = 'new'; f.task.requestedBranch = undefined; f.task.baseBranch = f.git('branch', '--show-current'); };

test('a IA cria a branch: a cópia nasce sem branch e a extensão descobre o nome, sem inventar um provisório', async t => {
 const f = fixture(t); aiMode(f); f.task.prompt = 'Faça a tarefa @@branch feat/ia-criou';
 const result = await f.run();
 assert.equal(result.ok, true, result.error);
 assert.equal(f.task.branch, 'feat/ia-criou');
 assert.equal(f.task.repoStates[0].branch, 'feat/ia-criou');
 assert.equal(f.git('show', 'feat/ia-criou:result.txt'), 'first');
 assert.equal(f.git('branch', '--list', 'ai/*'), ''); // nenhuma branch provisória
 const exec = f.calls().at(-1);
 assert.match(exec.prompt, /Crie a branch deste trabalho ANTES de editar/);
 assert.doesNotMatch(exec.prompt, /BRANCH:/); // sem o antigo "renomeio depois"
 assert.ok(exec.cwd.startsWith(f.settings.worktreeRoot)); // roda na cópia isolada
 assert.equal(f.git('branch', '--show-current'), f.task.baseBranch); // checkout intocado
});

test('a IA não criou branch mas alterou arquivos: a extensão cria uma para o trabalho não se perder', async t => {
 const f = fixture(t); aiMode(f);
 const result = await f.run();
 assert.equal(result.ok, true, result.error);
 assert.equal(f.task.branch, 'ai/test');
 assert.equal(f.git('show', 'ai/test:result.txt'), 'first');
});

test('a IA cria a branch em um dos repositórios da pasta pai: o outro, sem alterações, fica sem cópia e sem branch', async t => {
 const f = fixture(t), workspace = path.join(f.root, 'workspace'); fs.mkdirSync(workspace);
 fs.renameSync(f.repo, path.join(workspace, 'one'));
 execFileSync('git', ['clone', '-q', path.join(workspace, 'one'), path.join(workspace, 'two')]);
 f.task.repoRoot = workspace; f.task.branchMode = 'new'; f.task.requestedBranch = undefined; f.task.baseBranch = '';
 f.task.prompt = 'Altere só o one @@in one feat/multi';
 const result = await f.run();
 assert.equal(result.ok, true, result.error);
 assert.equal(f.task.branch, 'feat/multi');
 const one = f.task.repoStates.find(s => s.rel === 'one'), two = f.task.repoStates.find(s => s.rel === 'two');
 assert.equal(one.branch, 'feat/multi'); assert.equal(one.touched, true);
 assert.equal(two.dropped, true);
 const branches = rel => execFileSync('git', ['branch', '--format=%(refname:short)'], { cwd: path.join(workspace, rel), encoding: 'utf8' }).trim().split('\n');
 assert.ok(branches('one').includes('feat/multi'));
 assert.equal(branches('two').includes('feat/multi'), false);
 assert.equal(fs.existsSync(path.join(f.task.cwd, 'two')), false);
 assert.equal(execFileSync('git', ['show', 'feat/multi:touched.txt'], { cwd: path.join(workspace, 'one'), encoding: 'utf8' }), 'x');
});

// ---------- sincronização com o checkout local ----------

test('ao fim de cada rodada traz a branch para o checkout, e a próxima rodada já roda lá', async t => {
 const f = fixture(t); f.settings.syncToLocal = true;
 const base = f.git('branch', '--show-current');
 const first = await f.run();
 assert.equal(first.ok, true, first.error);
 assert.match(first.syncNote, /trazida para o seu checkout/);
 assert.equal(f.git('branch', '--show-current'), 'ai/test');
 assert.equal(fs.readFileSync(path.join(f.repo, 'result.txt'), 'utf8'), 'first');
 assert.equal(f.task.cwd, f.repo); assert.equal(f.task.worktreePath, undefined);
 assert.notEqual(base, 'ai/test');

 f.task.followUp = { content: 'continue' };
 const second = await f.run();
 assert.equal(second.ok, true, second.error);
 assert.equal(second.syncNote, undefined); // já estava sincronizado
 assert.equal(f.calls().at(-1).cwd, f.repo);
 assert.equal(fs.readFileSync(path.join(f.repo, 'result.txt'), 'utf8'), 'second');
 assert.equal(f.git('status', '--porcelain'), ''); // a rodada foi commitada na branch
 assert.equal(f.git('branch', '--show-current'), 'ai/test');
});

test('a branch criada pela IA também é trazida para o checkout', async t => {
 const f = fixture(t); aiMode(f); f.settings.syncToLocal = true; f.task.prompt = 'Faça @@branch feat/ia-sync';
 const result = await f.run();
 assert.equal(result.ok, true, result.error);
 assert.equal(f.git('branch', '--show-current'), 'feat/ia-sync');
 assert.equal(fs.readFileSync(path.join(f.repo, 'result.txt'), 'utf8'), 'first');
});

test('checkout com alterações pendentes: não sincroniza, avisa e mantém a cópia', async t => {
 const f = fixture(t); f.settings.syncToLocal = true;
 const base = f.git('branch', '--show-current');
 fs.writeFileSync(path.join(f.repo, 'initial.txt'), 'estou editando isto');
 const result = await f.run();
 assert.equal(result.ok, true, result.error);
 assert.match(result.syncNote, /Não sincronizei.*alterações não commitadas/);
 assert.equal(f.git('branch', '--show-current'), base); // não troca a sua branch
 assert.equal(fs.readFileSync(path.join(f.repo, 'initial.txt'), 'utf8'), 'estou editando isto');
 assert.equal(fs.existsSync(f.task.cwd), true); // a cópia continua lá, com o trabalho
 assert.equal(f.git('show', 'ai/test:result.txt'), 'first');
});

test('rodada sem alterações não troca a branch do seu checkout', async t => {
 const f = fixture(t); f.settings.syncToLocal = true;
 const base = f.git('branch', '--show-current');
 assert.equal((await f.run()).ok, true);
 assert.equal(f.git('branch', '--show-current'), 'ai/test'); // a 1ª rodada foi sincronizada
 f.git('checkout', '-q', base); // você voltou para a sua branch
 f.task.followUp = { content: 'só explique, não altere nada @@noop' };
 const second = await f.run();
 assert.equal(second.ok, true, second.error);
 assert.equal(second.syncNote, undefined);
 assert.equal(f.git('branch', '--show-current'), base); // não trouxe nada para o seu checkout
 assert.ok(f.calls().at(-1).cwd.startsWith(f.settings.worktreeRoot)); // rodou numa cópia recriada
});

// ---------- trocar o executor no meio da tarefa ----------

/** Estado de uma tarefa que o Claude terminou e que agora vai para o Codex (sessões não passam de uma CLI para a outra). */
async function switchedToCodex(t, { loadContext }) {
 const f = fixture(t); f.task.agent = 'claude';
 const first = await f.run(); assert.equal(first.ok, true, first.error);
 f.task.status = 'done';
 f.task.messages = [
  { role: 'plan', content: 'Plano do Claude', at: 1, agent: 'claude' },
  { role: 'agent', content: 'Criei o result.txt como pedido', at: 2, agent: 'claude' },
  { role: 'user', content: 'Agora adicione testes', at: 3, agent: 'codex', loadContext }, // pedido pendente, enviado ao trocar
 ];
 f.task.plan = 'Plano do Claude';
 Object.assign(f.task, { agent: 'codex', sessionId: undefined, planModel: undefined, execModel: 'gpt-novo', followUp: { content: 'Agora adicione testes', model: 'gpt-novo', loadContext } });
 return f;
}

test('trocar o executor: o outro agente abre uma sessão nova no mesmo workspace, com o contexto carregado', async t => {
 const f = await switchedToCodex(t, { loadContext: true });
 const dir = f.task.cwd, before = f.calls().length;
 const second = await f.run();
 assert.equal(second.ok, true, second.error);
 const call = f.calls().at(-1);
 assert.equal(f.calls().length, before + 1); // uma execução, sem refazer plano nem primeira rodada
 assert.ok(call.args.includes('exec') && !call.args.includes('resume')); // sessão NOVA, não retomada
 assert.ok(call.args.includes('-m') && call.args.includes('gpt-novo'));
 assert.equal(call.cwd, dir); // mesmo workspace e branch
 assert.match(call.prompt, /## Pedido original/);
 assert.ok(call.prompt.includes('Contexto original importante')); // a tarefa
 assert.match(call.prompt, /Claude Code vinha executando/); // quem estava antes
 assert.match(call.prompt, /Commits feitos na tarefa/); // o que já foi feito no código
 assert.match(call.prompt, /result\.txt/);
 assert.match(call.prompt, /Criei o result\.txt como pedido/); // a conversa até aqui
 assert.match(call.prompt, /## Novo pedido\n\nAgora adicione testes/);
 assert.equal(call.prompt.split('Agora adicione testes').length - 1, 1); // o pedido novo não se repete na conversa
 assert.ok(second.sessionId); // a sessão nova fica guardada para as próximas continuações
});

test('trocar o executor sem carregar contexto: o novo agente só recebe o pedido novo', async t => {
 const f = await switchedToCodex(t, { loadContext: false });
 const second = await f.run();
 assert.equal(second.ok, true, second.error);
 const call = f.calls().at(-1);
 assert.doesNotMatch(call.prompt, /## Pedido original/);
 assert.doesNotMatch(call.prompt, /Commits feitos na tarefa/);
 assert.match(call.prompt, /contexto anterior não foi carregado/);
 assert.match(call.prompt, /Agora adicione testes/);
});

test('contexto: cabe no limite, mantém o pedido e descarta as mensagens mais antigas', async t => {
 const f = fixture(t);
 f.task.messages = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'agent' : 'user', content: `mensagem ${i} ` + 'x'.repeat(3000), at: i, agent: 'claude' }));
 const text = await buildHandoffContext(f.task, { maxChars: 12000 });
 assert.ok(text.length <= 12000, String(text.length));
 assert.ok(text.includes('Contexto original importante')); // o pedido original sempre vai
 assert.ok(text.includes('mensagem 28') || text.includes('mensagem 27')); // as recentes ficam
 assert.equal(text.includes('mensagem 0 '), false); // as antigas saem
 assert.match(text, /mensagens mais antigas omitidas/);
 assert.equal(settledMessages([{ role: 'agent', content: 'a' }, { role: 'user', content: 'u1' }, { role: 'user', content: 'u2' }]).length, 1);
});

async function multiOneChanged(t, sync = false) {
 const f = fixture(t), workspace = path.join(f.root, 'workspace'); fs.mkdirSync(workspace);
 fs.renameSync(f.repo, path.join(workspace, 'one'));
 execFileSync('git', ['clone', '-q', path.join(workspace, 'one'), path.join(workspace, 'two')]);
 f.task.repoRoot = workspace; f.task.branchMode = 'new'; f.task.requestedBranch = undefined;
 f.task.prompt = 'Altere só o one @@in one feat/multi'; f.settings.syncToLocal = sync;
 const first = await f.run(); assert.equal(first.ok, true, first.error);
 f.task.status = 'done';
 return f;
}

for (const automatic of [false, true]) {
 test(`continuação multi-repo após trazer ao local (${automatic ? 'automático' : 'manual'}) restaura também o repo descartado`, async t => {
  const f = await multiOneChanged(t, automatic);
  if (!automatic) Object.assign(f.task, (await bringLocal(f.task, f.settings.worktreeRoot)).patch);
  const two = f.task.repoStates.find(s => s.rel === 'two');
  assert.equal(two.dropped, true); assert.equal(two.worktree, false); assert.equal(two.dir, two.root);
  // Simula estado persistido por uma versão antiga da extensão.
  two.worktree = true; two.dir = path.join(f.settings.worktreeRoot, 'old', 'two');
  f.task.followUp = { content: 'continue' };
  const result = await f.run(); assert.equal(result.ok, true, result.error);
  assert.equal(f.calls().at(-1).cwd, f.task.repoRoot);
  assert.ok(f.task.repoStates.every(s => s.dir === s.root));
 });
}

for (const dirty of [false, true]) {
 test(`continuação com locais mistos ${dirty ? 'preserva checkout sujo' : 'reaproveita cópias sem mover os checkouts'}`, async t => {
  const f = fixture(t), workspace = path.join(f.root, 'workspace'), taskDir = path.join(f.settings.worktreeRoot, 'mixed');
  fs.mkdirSync(workspace); fs.renameSync(f.repo, path.join(workspace, 'one'));
  execFileSync('git', ['clone', '-q', path.join(workspace, 'one'), path.join(workspace, 'two')]);
  fs.mkdirSync(taskDir, { recursive: true });
  f.task.repoRoot = workspace; f.task.cwd = taskDir; f.task.branch = 'feat/mixed';
  f.task.sessionId = '22222222-2222-2222-2222-222222222222';
  f.task.repoStates = ['one', 'two'].map(rel => {
   const root = path.join(workspace, rel), dir = path.join(taskDir, rel);
   execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat/mixed', dir], { cwd: root });
   return { rel, root, dir, worktree: true, created: false, branch: 'feat/mixed' };
  });
  const one = f.task.repoStates[0], two = f.task.repoStates[1];
  execFileSync('git', ['worktree', 'remove', one.dir], { cwd: one.root });
  execFileSync('git', ['checkout', f.task.branch], { cwd: one.root });
  if (dirty) fs.writeFileSync(path.join(two.root, 'initial.txt'), 'edição do usuário');
  f.task.followUp = { content: 'continue' };
  const result = await f.run();
  assert.equal(result.ok, true, result.error);
  const cwd = f.calls().at(-1).cwd;
  assert.equal(fs.realpathSync(path.join(cwd, 'one')), fs.realpathSync(one.root));
  if (dirty) assert.equal(fs.readFileSync(path.join(two.root, 'initial.txt'), 'utf8'), 'edição do usuário');
  assert.equal(fs.existsSync(path.join(one.root, 'initial.txt')), true);

 });
}

test('repositório sujo antes da IA sem alterações novas não é marcado como alterado', async t => {
 const f = fixture(t); f.task.useWorktree = false; f.task.branchMode = 'existing';
 f.task.requestedBranch = f.git('branch', '--show-current');
 f.task.planFirst = false; f.task.prompt = '@@noop';
 fs.writeFileSync(path.join(f.repo, 'rascunho.txt'), 'do usuário');
 const result = await f.run(); assert.equal(result.ok, true, result.error);
 assert.equal(f.task.repoStates[0].touched, false);
 assert.equal(fs.readFileSync(path.join(f.repo, 'rascunho.txt'), 'utf8'), 'do usuário');
});

async function existingMulti(t, count = 5) {
 const f = fixture(t), workspace = path.join(f.root, 'workspace'); fs.mkdirSync(workspace);
 fs.renameSync(f.repo, path.join(workspace, 'repo0'));
 const roots = [path.join(workspace, 'repo0')];
 for (let n = 1; n < count; n++) {
  roots.push(path.join(workspace, 'repo' + n));
  execFileSync('git', ['clone', '-q', roots[0], roots[n]]);
 }
 for (const root of roots) execFileSync('git', ['branch', 'feature/existing'], { cwd: root });
 f.task.repoRoot = workspace; f.task.branchMode = 'existing'; f.task.requestedBranch = 'feature/existing';
 f.task.planFirst = false; f.task.prompt = '@@noop';
 return { ...f, roots, workspace };
}

test('falha no setup de branch existente libera as cinco cópias e mantém as branches para uma nova task', async t => {
 const f = await existingMulti(t); f.settings.setupCommand = 'exit 1';
 const failed = await f.run(); assert.equal(failed.ok, false); assert.match(failed.error, /Setup/);
 for (const root of f.roots) {
  assert.equal(execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: root, encoding: 'utf8' }).split('worktree ').length - 1, 1);
  execFileSync('git', ['show-ref', '--verify', '--quiet', 'refs/heads/feature/existing'], { cwd: root });
 }
 f.settings.setupCommand = ''; f.task.id = 'new-task';
 const retry = await f.run(); assert.equal(retry.ok, true, retry.error);
});

test('cancelamento antes da CLI libera worktrees de branch existente e preserva todos os checkouts', async t => {
 const f = await existingMulti(t); let run;
 const cancelled = new Promise(resolve => {
  run = new TaskRun(f.task, f.settings, text => {
   if (text.includes('[agent-tasks] Diretório:')) run.cancel();
  }, patch => Object.assign(f.task, patch));
  resolve(run.run());
 });
 const result = await cancelled; assert.equal(result.cancelled, true);
 for (const root of f.roots) {
  const trees = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: root, encoding: 'utf8' });
  assert.equal(trees.split('worktree ').length - 1, 1);
 }
 f.task.id = 'after-cancel'; assert.equal((await f.run()).ok, true);
});

test('uma task nova reaproveita worktrees antigos em três de cinco repos sem perder commits nem arquivos pendentes', async t => {
 const f = await existingMulti(t), old = path.join(f.settings.worktreeRoot, 'old-task'); fs.mkdirSync(old, { recursive: true });
 const copies = [];
 for (const root of f.roots.slice(2)) {
  const dir = path.join(old, path.basename(root)); copies.push(dir);
  execFileSync('git', ['worktree', 'add', '-q', dir, 'feature/existing'], { cwd: root });
 }
 execFileSync('git', ['config', 'user.name', 'Test'], { cwd: f.roots[2] });
 execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: f.roots[2] });
 fs.writeFileSync(path.join(copies[0], 'preserved.txt'), 'commit anterior');
 execFileSync('git', ['add', '.'], { cwd: copies[0] }); execFileSync('git', ['commit', '-qm', 'previous'], { cwd: copies[0] });
 fs.writeFileSync(path.join(copies[1], 'dirty.txt'), 'não perder');
 const result = await f.run(); assert.equal(result.ok, true, result.error);
 assert.equal(fs.readFileSync(path.join(copies[1], 'dirty.txt'), 'utf8'), 'não perder');
 assert.equal(execFileSync('git', ['show', 'feature/existing:preserved.txt'], { cwd: f.roots[2], encoding: 'utf8' }), 'commit anterior');
 const call = f.calls().at(-1); assert.ok(call.args.includes('--add-dir'));
 assert.ok(call.args.includes(copies[1]));
});

test('branch no checkout principal de só um repo auxiliar não bloqueia a task', async t => {
 const f = await existingMulti(t);
 execFileSync('git', ['checkout', 'feature/existing'], { cwd: f.roots[4] });
 fs.writeFileSync(path.join(f.roots[4], 'dirty.txt'), 'do usuário');
 const result = await f.run(); assert.equal(result.ok, true, result.error);
 assert.equal(fs.realpathSync(path.join(f.task.cwd, 'repo4')), fs.realpathSync(f.roots[4]));
 assert.equal(fs.readFileSync(path.join(f.roots[4], 'dirty.txt'), 'utf8'), 'do usuário');
});

test('conflito com worktree externo mostra o repo, caminho e comando de liberação sem apagar nada', async t => {
 const f = await existingMulti(t), external = path.join(f.root, 'external-worktree');
 execFileSync('git', ['worktree', 'add', '-q', external, 'feature/existing'], { cwd: f.roots[3] });
 const result = await f.run(); assert.equal(result.ok, false);
 assert.ok(result.error.includes(external)); assert.match(result.error, /git -C .* worktree remove/);
 assert.ok(fs.existsSync(path.join(external, '.git')));
});

test('apagar a cópia de uma task antiga é bloqueado enquanto outra execução usa os repos', async t => {
 const f = await finished(t);
 const { acquireRepoLease } = require('../out/repoLease');
 const release = await acquireRepoLease([f.repo], f.settings.worktreeRoot, 'new-task', () => false, () => {});
 try {
  await assert.rejects(removeCopies(f.task, f.settings.worktreeRoot), /outra tarefa usando/);
  await assert.rejects(bringLocal(f.task, f.settings.worktreeRoot), /outra tarefa usando/);
  assert.ok(fs.existsSync(f.dir));
 } finally { release(); }
});

test('cancelamento durante a CLI preserva arquivos pendentes e libera o lease', async t => {
 const f = fixture(t); f.task.planFirst = false;
 fs.writeFileSync(f.settings.codex.command, `#!${process.execPath}
const fs = require('node:fs');
process.stdin.resume();
process.stdin.on('end', () => {
 fs.writeFileSync('pendente.txt', 'trabalho interrompido');
 process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'test-session' }) + '\\n');
 setInterval(() => {}, 1000);
});
`, { mode: 0o755 });
 let run;
 run = new TaskRun(f.task, f.settings, text => { if (text.includes('thread.started')) run.cancel(); }, patch => Object.assign(f.task, patch));
 const result = await run.run(); assert.equal(result.cancelled, true);
 assert.equal(fs.readFileSync(path.join(f.task.cwd, 'pendente.txt'), 'utf8'), 'trabalho interrompido');
 assert.equal(f.task.repoStates[0].touched, true);
 assert.equal(f.task.repoStates[0].dropped, undefined);
 assert.deepEqual(fs.readdirSync(path.join(f.settings.worktreeRoot, '.locks')), []);
});

test('reaproveita a sessão de planejamento quando o modelo de execução é o mesmo', async (t) => {
  const f = fixture(t);
  f.task.execModel = f.task.planModel;
  const result = await f.run();
  assert.equal(result.ok, true);
  const calls = f.calls();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args.includes('resume'), true);
  assert.ok(calls[1].args.includes('11111111-1111-1111-1111-111111111111'));
  assert.match(calls[1].prompt, /Execute agora o plano/);
  assert.match(calls[1].prompt, /agent-tasks-prs/);
  assert.equal(f.task.activity.phase, 'finished');
  assert.ok(f.task.activity.phases.some(p => p.phase === 'planning' && p.durationMs >= 0));
});

test('prepara PRs ligados às branches e SHAs reais de cada repositório alterado', async (t) => {
  const f = fixture(t);
  f.settings.codex.extraArgs = ['--pr-drafts'];
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(result.summary.includes('<agent-tasks-prs>'), false);
  assert.equal(f.task.pullRequests.length, 1);
  assert.equal(f.task.pullRequests[0].branch, f.task.branch);
  assert.equal(f.task.pullRequests[0].headSha, f.git('rev-parse', f.task.branch));
  assert.equal(f.calls().length, 2); // Planejamento + execução; nenhuma sessão extra para preparar o PR.
});

test('continuação preserva sobras de um worktree removido e usa outro caminho', async t => {
 const f = await finished(t);
 f.git('worktree','remove',f.dir);
 const leftover = path.join(f.dir,'temp','preservar.txt');
 fs.mkdirSync(path.dirname(leftover),{recursive:true});fs.writeFileSync(leftover,'dados de outro processo');
 f.task.followUp={content:'Continue sem remover os dados existentes'};
 const result=await f.run();
 assert.equal(result.ok,true,result.error);
 assert.notEqual(f.task.cwd,f.dir);
 assert.match(f.task.cwd,/-recovered-/);
 assert.equal(fs.readFileSync(leftover,'utf8'),'dados de outro processo');
 assert.equal(fs.readFileSync(path.join(f.task.cwd,'result.txt'),'utf8'),'second');
});

for (const agent of ['claude','codex']) test(agent + ': preparar PR não recria worktree nem troca checkout', async t => {
 const f = await finished(t);
 f.task.agent=agent;
 f.task.sessionId='22222222-2222-2222-2222-222222222222';
 f.settings[agent].extraArgs=['--pr-drafts'];
 f.git('worktree','remove',f.dir);
 const leftover=path.join(f.dir,'temp','preservar.txt');
 fs.mkdirSync(path.dirname(leftover),{recursive:true});fs.writeFileSync(leftover,'dados do container');
 fs.writeFileSync(path.join(f.repo,'do-usuario.txt'),'alteração pendente');
 const before=f.git('status','--porcelain'), worktrees=f.git('worktree','list','--porcelain');
 const states=JSON.stringify(f.task.repoStates), priorCalls=f.calls().length;
 const { PR_PREPARATION_PROMPT }=require('../out/pullRequestDrafts');
 f.task.followUp={content:PR_PREPARATION_PROMPT.trim()};
 const result=await f.run();
 assert.equal(result.ok,true,result.error);
 assert.equal(f.calls().length,priorCalls+1);
 const call=f.calls().at(-1);
 assert.equal(call.cwd,f.repo);
 assert.ok(call.args.includes(agent==='codex'?'read-only':'plan'));
 assert.equal(call.args.includes('resume')||call.args.includes('--resume'),false);
 assert.equal(f.git('status','--porcelain'),before);
 assert.equal(f.git('worktree','list','--porcelain'),worktrees);
 assert.equal(f.git('branch','--show-current'),f.base);
 assert.equal(fs.readFileSync(leftover,'utf8'),'dados do container');
 assert.equal(JSON.stringify(f.task.repoStates),states);
 assert.equal(f.task.pullRequests[0].headSha,f.git('rev-parse',f.task.branch));
 assert.equal(result.sessionId,f.task.sessionId);
});

test('continuação multi-repo com pasta temp remanescente cria uma vista sem sobrescrever a pasta', async t => {
 const f=fixture(t), workspace=path.join(f.root,'workspace');fs.mkdirSync(workspace);
 fs.renameSync(f.repo,path.join(workspace,'one'));
 execFileSync('git',['clone','-q',path.join(workspace,'one'),path.join(workspace,'two')]);
 f.task.repoRoot=workspace;f.task.branchMode='new';f.task.requestedBranch='';f.task.prompt='@@in one feat/pr-resume';
 let result=await f.run();assert.equal(result.ok,true,result.error);
 const state=f.task.repoStates.find(s=>s.rel==='one');
 execFileSync('git',['worktree','remove',state.dir],{cwd:state.root});
 const marker=path.join(state.dir,'temp','preservar.txt');fs.mkdirSync(path.dirname(marker),{recursive:true});fs.writeFileSync(marker,'dados');
 f.task.followUp={content:'Continue a conversa'};
 result=await f.run();assert.equal(result.ok,true,result.error);
 assert.equal(fs.readFileSync(marker,'utf8'),'dados');
 assert.notEqual(f.task.repoStates.find(s=>s.rel==='one').dir,state.dir);
 assert.match(f.task.repoStates.find(s=>s.rel==='one').dir,/-recovered-/);
 assert.equal(fs.realpathSync(path.join(f.task.cwd,'one')),fs.realpathSync(f.task.repoStates.find(s=>s.rel==='one').dir));
});
