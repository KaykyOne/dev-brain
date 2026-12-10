const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Github, parseOrigin } = require('../out/github');
const { extractPullRequestDrafts, canGeneratePullRequests, PR_PREPARATION_PROMPT } = require('../out/pullRequestDrafts');
const { ActivityReporter } = require('../out/activity');
const draft = { path: '.', branch: 'feature/task', title: 'Corrige busca', body: '## Alteração\nCorrige filtro.\n\n## Validação\nTestes locais.', headSha: 'a'.repeat(40), base: 'main' };

function fixture({ remoteSha, existing = [], localSha = draft.headSha, failPush = false, baseMissing = false, ahead = 3, remoteAhead = 3, missingObject = false, invisiblePush = false } = {}) {
  const calls = [];
  let publishedBody, visibleSha = remoteSha;
  const run = async (file, args, cwd, env) => {
    calls.push({ file, args, env });
    if (file === 'git') {
      if (args[0] === 'remote') return 'git@github.com:team/project.git';
      if (args[0] === 'rev-parse') return localSha;
      if (args[0] === 'cat-file') { if (missingObject) throw new Error('object missing'); return ''; }
      if (args[0] === 'fetch') return '';
      if (args[0] === 'rev-list') return String(ahead);
      if (args[0] === 'push') { if (failPush) throw new Error('non-fast-forward'); if (!invisiblePush) visibleSha = draft.headSha; return ''; }
    }
    if (args[0] === 'auth' && args[1] === 'status') return JSON.stringify({ hosts: { 'github.com': [{ login: 'personal', state: 'success' }, { login: 'work', state: 'success' }] } });
    if (args[0] === 'auth' && args[1] === 'token') return 'selected-account-token';
    if (args[0] === 'api') {
      const route = args.find(a => a.startsWith('repos/'));
      if (route.includes('branches?')) return 'main\nrelease/next\nfeature/task\n';
      if (route.includes('/branches/')) {
        if (baseMissing) throw new Error('HTTP 404: Not Found');
        return JSON.stringify({name:decodeURIComponent(route.split('/branches/')[1]),commit:{sha:'b'.repeat(40)}});
      }
      if (route.includes('/compare/')) return JSON.stringify({ahead_by:remoteAhead});
      return JSON.stringify(visibleSha ? [{ ref: 'refs/heads/feature/task', object: { sha: visibleSha } }] : []);
    }
    if (args[0] === 'repo') return JSON.stringify({defaultBranchRef:{name:'main'}});
    if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(existing);
    if (args[0] === 'pr' && ['create', 'edit'].includes(args[1])) {
      publishedBody = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');
      return 'https://github.com/team/project/pull/1';
    }
    throw new Error('Comando inesperado ' + file + args.join(' '));
  };
  return { gh: new Github(run), calls, body: () => publishedBody };
}

test('aceita origin HTTPS/SSH e recusa URL com credenciais ou parâmetros', () => {
  assert.equal(parseOrigin('https://github.com/team/repo.git').slug, 'github.com/team/repo');
  assert.equal(parseOrigin('ssh://git@github.com/team/repo.git').name, 'repo');
  assert.throws(() => parseOrigin('https://token@github.com/team/repo'));
  assert.throws(() => parseOrigin('https://github.com/team/repo?redirect=bad'));
});
test('origin SSH com alias do ~/.ssh/config usa o HostName real para listar as contas', async () => {
  const calls = [];
  const run = async (file, args) => {
    calls.push({ file, args });
    if (file === 'git') return 'git@github-work:team/project.git\n';
    if (file === 'ssh') return 'user git\nhostname github.com\nport 22\n';
    if (args[0] === 'auth' && args[1] === 'status') {
      assert.equal(args[args.indexOf('--hostname') + 1], 'github.com');
      return JSON.stringify({ hosts: { 'github.com': [{ login: 'personal', state: 'success' }, { login: 'work', state: 'success' }] } });
    }
    throw new Error('Comando inesperado ' + file + args.join(' '));
  };
  const gh = new Github(run);
  const repo = await gh.origin('/repo');
  assert.equal(repo.host, 'github.com');
  assert.equal(repo.slug, 'github.com/team/project');
  assert.deepEqual(calls.find(c => c.file === 'ssh').args, ['-G', 'github-work']);
  assert.deepEqual(await gh.accounts('/repo', repo.host), ['personal', 'work']);
});
test('origin SSH mantém o host quando o ssh não resolve o alias', async () => {
  const run = async (file) => {
    if (file === 'git') return 'git@github.com:team/project.git';
    throw new Error('ssh indisponível');
  };
  assert.equal((await new Github(run).origin('/repo')).host, 'github.com');
});
test('branch ausente exige aprovação; recusar não publica nem cria PR', async () => {
  const f = fixture(); let asked = 0;
  await assert.rejects(f.gh.publish('/repo', draft, 'work', async () => { asked++; return false; }), /não autorizado/);
  assert.equal(asked, 1);
  assert.equal(f.calls.some(c => c.args[0] === 'push'), false);
  assert.equal(f.calls.some(c => c.args[1] === 'create'), false);
});
test('push usa a conta selecionada somente no subprocesso e cria PR com o texto exato', async () => {
  const f = fixture();
  const pr = await f.gh.publish('/repo', draft, 'work', async () => true);
  assert.equal(pr.account, 'work');
  const auth = f.calls.find(c => c.args[1] === 'token');
  assert.deepEqual(auth.args.slice(-2), ['--user', 'work']);
  const push = f.calls.find(c => c.args[0] === 'push');
  assert.equal(push.env.GIT_CONFIG_VALUE_0, 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:selected-account-token').toString('base64'));
  assert.equal(push.args.includes('--force'), false);
  assert.ok(push.args.includes(`${draft.headSha}:refs/heads/${draft.branch}`));
  assert.equal(push.args.some(arg => arg.includes('selected-account-token')), false);
  assert.equal(f.calls.some(c => c.args.includes('switch') || c.args.includes('set-url')), false);
  const create = f.calls.find(c => c.args[1] === 'create');
  assert.equal(create.env.GH_TOKEN, 'selected-account-token');
  assert.equal(create.args[create.args.indexOf('--head') + 1], draft.branch);
  const list = f.calls.find(c => c.args[1] === 'list');
  assert.equal(list.args[list.args.indexOf('--head') + 1], draft.branch);
  assert.equal(f.body(), draft.body);
  assert.equal(fs.existsSync(create.args[create.args.indexOf('--body-file') + 1]), false);
});
test('branch já publicada dispensa push; PR existente é reutilizado', async () => {
  const f = fixture({ remoteSha: draft.headSha, existing: [{ url: 'https://github.com/team/project/pull/2', headRepositoryOwner: { login: 'team' }, title: draft.title, body: draft.body }] });
  const pr = await f.gh.publish('/repo', draft, 'personal', async () => { throw new Error('Não deveria perguntar'); });
  assert.equal(pr.url, 'https://github.com/team/project/pull/2');
  assert.equal(f.calls.some(c => c.args[0] === 'push' || c.args[1] === 'create'), false);
});
test('commits locais novos exigem confirmação e push recusado pelo remoto não abre PR', async () => {
  const f = fixture({ remoteSha: 'b'.repeat(40), failPush: true }); let asked = false;
  await assert.rejects(f.gh.publish('/repo', draft, 'work', async text => { asked = text.includes('commits locais'); return true; }), /non-fast-forward/);
  assert.equal(asked, true);
  assert.equal(f.calls.some(c => c.args[1] === 'create'), false);
});
test('texto desatualizado e perda do pedido bloqueiam publicação', async () => {
  const f = fixture({ localSha: 'c'.repeat(40) });
  await assert.rejects(f.gh.publish('/repo', draft, 'work', async () => true), /branch mudou/);
  const g = fixture();
  await assert.rejects(g.gh.publish('/repo', draft, 'work', async () => true, async () => { throw new Error('lease lost'); }), /lease lost/);
  assert.equal(g.calls.some(c => c.args[0] === 'push'), false);
});
test('conta indisponível não cai silenciosamente na conta ativa', async () => {
  const f = fixture();
  await assert.rejects(f.gh.publish('/repo', draft, 'missing', async () => true), /não está autenticada/);
  assert.equal(f.calls.some(c => c.args[0] === 'api'), false);
});
test('separa os textos de três PRs do resumo e ignora blocos inválidos', () => {
  const drafts = ['api', 'web', 'context'].map(path => ({ path, title: 'Ajuste ' + path, body: 'Mudanças em ' + path }));
  const result = extractPullRequestDrafts('Concluído.\n<agent-tasks-prs>' + JSON.stringify(drafts) + '</agent-tasks-prs>');
  assert.equal(result.summary, 'Concluído.');
  assert.equal(result.drafts.length, 3);
  assert.deepEqual(extractPullRequestDrafts('<agent-tasks-prs>invalid</agent-tasks-prs>').drafts, []);
});
test('atividade agrupa eventos, limita histórico e mede etapas sem escrita por token', () => {
  const patches = []; const reporter = new ActivityReporter(p => patches.push(p));
  reporter.phase('executing', 'Executando');
  for (let i = 0; i < 100; i++) reporter.event('tool', 'Comando ' + i);
  assert.equal(patches.length, 1);
  reporter.phase('finished', 'Encerrado');
  assert.equal(patches.length, 2);
  assert.equal(patches.at(-1).activity.events.length, 40);
  assert.ok(patches.at(-1).activity.phases[0].durationMs >= 0);
});

test('continuação atualiza título e corpo do PR existente sem criar outro', async () => {
  const f = fixture({ remoteSha: draft.headSha, existing: [{ url: 'https://github.com/team/project/pull/3', headRepositoryOwner: { login: 'team' }, title: 'Antigo', body: 'Antigo' }] });
  await f.gh.publish('/repo', draft, 'work', async () => true);
  assert.ok(f.calls.some(c => c.args[1] === 'edit'));
  assert.equal(f.calls.some(c => c.args[1] === 'create'), false);
  assert.equal(f.body(), draft.body);
});

test('permite tentar novamente quando só a preparação de PR falhou', () => {
 assert.equal(canGeneratePullRequests({status:'failed',messages:[{role:'user',content:PR_PREPARATION_PROMPT.trim()}]}),true);
 assert.equal(canGeneratePullRequests({status:'failed',messages:[{role:'user',content:'Implemente a funcionalidade'}]}),false);
 assert.equal(canGeneratePullRequests({status:'running'}),false);
});

test('lista destinos publicados e exclui a branch de origem', async () => {
 const f=fixture();
 assert.deepEqual(await f.gh.baseBranches('/repo','work',draft.branch),{names:['main','release/next'],defaultBranch:'main'});
 assert.ok(f.calls.find(c=>c.args.includes('--paginate')));
});
test('destino ausente e comparação sem commits são recusados antes de publicar', async () => {
 for(const options of [{baseMissing:true},{ahead:0}]) {
  const f=fixture(options);
  await assert.rejects(f.gh.publish('/repo',draft,'work',async()=>true), /destino|Não há commits/);
  assert.equal(f.calls.some(c=>c.args[0]==='push'||c.args[1]==='create'),false);
 }
});
test('busca o commit da base com a conta escolhida sem alterar checkout ou referências locais', async () => {
 const f=fixture({remoteSha:draft.headSha,missingObject:true});
 await f.gh.publish('/repo',draft,'work',async()=>true);
 const fetch=f.calls.find(c=>c.args[0]==='fetch');
 assert.ok(fetch.args.includes('--no-write-fetch-head'));
 assert.equal(fetch.env.GH_TOKEN,'selected-account-token');
 assert.equal(f.calls.some(c=>c.args[0]==='checkout'||c.args[0]==='switch'),false);
});
test('confere a branch publicada e a comparação do GitHub antes de criar o PR', async () => {
 for(const options of [{invisiblePush:true},{remoteAhead:0}]) {
  const f=fixture(options);
  await assert.rejects(f.gh.publish('/repo',draft,'work',async()=>true), /origin|GitHub/);
  assert.equal(f.calls.some(c=>c.args[1]==='create'),false);
 }
});
