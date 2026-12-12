const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { acquireRepoLease } = require('../out/repoLease');
function fixture(t) {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-lease-'));
 t.after(() => fs.rmSync(root, { recursive: true, force: true }));
 const repo = path.join(root, 'repo'); fs.mkdirSync(repo);
 execFileSync('git', ['init', '-q', repo]);
 return { repo, storage: path.join(root, 'storage') };
}
test('duas execuções nos mesmos repos esperam a liberação, inclusive com roots em ordem inversa', async t => {
 const f = fixture(t), repo2 = f.repo + '2'; execFileSync('git', ['init', '-q', repo2]);
 const release = await acquireRepoLease([f.repo, repo2], f.storage, 'first', () => false, () => {});
 let waiting; const ready = new Promise(r => waiting = r); let acquired = false;
 const second = acquireRepoLease([repo2, f.repo], f.storage, 'second', () => false, waiting).then(r => { acquired = true; return r; });
 await ready; assert.equal(acquired, false); release();
 (await second)();
 assert.deepEqual(fs.readdirSync(path.join(f.storage, '.locks')), []);
});
test('cancelar enquanto aguarda não rouba o lease de outra tarefa', async t => {
 const f = fixture(t); const release = await acquireRepoLease([f.repo], f.storage, 'first', () => false, () => {});
 let cancelled = false;
 const second = await acquireRepoLease([f.repo], f.storage, 'second', () => cancelled, () => { cancelled = true; });
 assert.equal(second, undefined); assert.equal(fs.readdirSync(path.join(f.storage, '.locks')).length, 1); release();
});
test('repositórios independentes continuam podendo executar em paralelo', async t => {
 const f = fixture(t), repo2 = f.repo + '2'; execFileSync('git', ['init', '-q', repo2]);
 const a = await acquireRepoLease([f.repo], f.storage, 'first', () => false, () => {});
 const b = await acquireRepoLease([repo2], f.storage, 'second', () => false, () => assert.fail('não deve esperar'));
 a(); b();
});
test('lease de processo encerrado é recuperado', async t => {
 const f = fixture(t); const release = await acquireRepoLease([f.repo], f.storage, 'old', () => false, () => {});
 const dir = path.join(f.storage, '.locks'), file = path.join(dir, fs.readdirSync(dir)[0]);
 const child = spawn(process.execPath, ['-e', '']); const pid = child.pid;
 await new Promise(r => child.on('exit', r));
 fs.writeFileSync(file, JSON.stringify({ pid, token: 'dead' })); release();
 const next = await acquireRepoLease([f.repo], f.storage, 'next', () => false, () => {}); next();
 assert.deepEqual(fs.readdirSync(dir), []);
});

test('outra janela/processo mantém exclusão e um processo morto não bloqueia a próxima execução', { timeout: 5000 }, async t => {
 const f = fixture(t);
 const code = `const {acquireRepoLease}=require(${JSON.stringify(require.resolve('../out/repoLease'))});
 acquireRepoLease(${JSON.stringify([f.repo])},${JSON.stringify(f.storage)},'other-window',()=>false,()=>{}).then(()=>{console.log('ready');setInterval(()=>{},1000)});`;
 const child = spawn(process.execPath, ['-e', code]); t.after(() => child.kill());
 await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
 let waited = false;
 const release = await acquireRepoLease([f.repo], f.storage, 'this-window', () => false, () => { waited = true; child.kill(); });
 assert.equal(waited, true); release();
 assert.deepEqual(fs.readdirSync(path.join(f.storage, '.locks')), []);
});
