const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseResetText, parseClaudeUsage, parseCodexRateLimits, fetchClaudeUsage, fetchCodexUsage, readCodexUsageFromSessions, UsageService } = require('../out/usage');

function tmp(t) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tasks-usage-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; }
function script(dir, name, body) { const p = path.join(dir, name); fs.writeFileSync(p, `#!${process.execPath}\n${body}`, { mode: 0o755 }); return p; }

const CLAUDE_USAGE = `You are currently using your subscription to power your Claude Code usage

Current session: 52% used · resets Nov 10, 12:30pm (America/Sao_Paulo)
Current week (all models): 58% used · resets Nov 13, 10am (America/Sao_Paulo)
Current week (Fable): 0% used · resets Nov 13, 10am (America/Sao_Paulo)

What's contributing to your usage?
`;

test('reset do Claude vira um instante real, respeitando o fuso informado', () => {
 const now = Date.UTC(2026, 10, 10, 12, 0); // 09:00 em São Paulo
 assert.equal(parseResetText('Nov 10, 12:30pm (America/Sao_Paulo)', now), Date.UTC(2026, 10, 10, 15, 30));
 assert.equal(parseResetText('Nov 13, 10am (America/Sao_Paulo)', now), Date.UTC(2026, 10, 13, 13, 0));
 assert.equal(parseResetText('Dec 31, 12am (UTC)', now), Date.UTC(2026, 11, 31, 0, 0));
 assert.equal(parseResetText('Jan 2, 9am (America/Sao_Paulo)', Date.UTC(2026, 11, 30, 12, 0)), Date.UTC(2027, 0, 2, 12, 0)); // vira o ano
 assert.equal(parseResetText('3:15pm (America/Sao_Paulo)', Date.UTC(2026, 10, 10, 20, 0)), Date.UTC(2026, 10, 11, 18, 15)); // só hora: já passou hoje → amanhã
 assert.equal(parseResetText('quando der', now), undefined);
});

test('Claude: interpreta as janelas do /usage', () => {
 const u = parseClaudeUsage(CLAUDE_USAGE, Date.UTC(2026, 10, 10, 12, 0));
 assert.deepEqual(u.windows.map(w => [w.label, w.usedPercent]), [['Sessão atual (5 h)', 52], ['Semana · todos os modelos', 58], ['Semana · Fable', 0]]);
 assert.equal(u.windows[0].resetsAt, Date.UTC(2026, 10, 10, 15, 30));
 assert.equal(u.plan, 'assinatura');
 assert.match(parseClaudeUsage('You are using an API key.\n').notes[0], /chave de API/);
});

test('Codex: converte os limites (app-server e arquivos usam nomes diferentes)', () => {
 const live = parseCodexRateLimits({ primary: { usedPercent: 4, windowDurationMins: 300, resetsAt: 1794331789 }, secondary: { usedPercent: 68, windowDurationMins: 10080, resetsAt: 1794425667 }, credits: { hasCredits: true, balance: '12' }, planType: 'plus' });
 assert.deepEqual(live.windows.map(w => [w.label, w.usedPercent]), [['Janela de 5 h', 4], ['Semana', 68]]);
 assert.equal(live.windows[0].resetsAt, 1794331789000);
 assert.equal(live.plan, 'plus'); assert.match(live.notes[0], /Créditos disponíveis: 12/);
 const file = parseCodexRateLimits({ primary: { used_percent: 57, window_minutes: 300, resets_at: 1794278148 }, secondary: null });
 assert.equal(file.windows.length, 1); assert.equal(file.windows[0].usedPercent, 57);
});

test('Claude: executa a CLI e lê o uso; CLI ausente vira erro legível', async t => {
 const dir = tmp(t);
 const cmd = script(dir, 'claude', `process.stdout.write(${JSON.stringify(CLAUDE_USAGE)});`);
 const u = await fetchClaudeUsage(cmd, 10000);
 assert.equal(u.ok, true); assert.equal(u.windows.length, 3); assert.equal(u.source, 'live');
 const bad = await fetchClaudeUsage(path.join(dir, 'nao-existe'), 5000);
 assert.equal(bad.ok, false); assert.match(bad.error, /iniciar|Resposta|informou/);
 const weird = script(dir, 'claude2', `console.log('Algo que não esperávamos');`);
 assert.match((await fetchClaudeUsage(weird, 5000)).error, /Resposta inesperada/);
});

const FAKE_APP_SERVER = `
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', l => { const m = JSON.parse(l);
 if (m.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
 if (m.id === 2) console.log(JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 2000000000 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 2000100000 }, planType: 'plus' } } }));
});`;

test('Codex: pergunta ao app-server (ao vivo)', async t => {
 const dir = tmp(t);
 const cmd = script(dir, 'codex', `if (process.argv[2] !== 'app-server') process.exit(2);\n${FAKE_APP_SERVER}`);
 const u = await fetchCodexUsage(cmd, 10000, dir);
 assert.equal(u.ok, true); assert.equal(u.source, 'live'); assert.equal(u.plan, 'plus');
 assert.deepEqual(u.windows.map(w => w.usedPercent), [10, 40]);
});

test('Codex: se o app-server falha, usa o último valor salvo nas sessões e avisa', async t => {
 const home = tmp(t);
 const dir = path.join(home, 'sessions', '2026', '11', '10'); fs.mkdirSync(dir, { recursive: true });
 fs.writeFileSync(path.join(dir, 'rollout-a.jsonl'), [
  JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 33, window_minutes: 300, resets_at: 1794278148 }, secondary: { used_percent: 66, window_minutes: 10080, resets_at: 1794425667 } } } }),
  '{"linha":"cortada',
 ].join('\n'));
 const broken = script(home, 'codex', 'process.exit(1);');
 const u = await fetchCodexUsage(broken, 5000, home);
 assert.equal(u.ok, true); assert.equal(u.source, 'cache');
 assert.deepEqual(u.windows.map(w => w.usedPercent), [33, 66]);
 assert.match(u.notes.join(' '), /pode estar desatualizado/);
 assert.equal(readCodexUsageFromSessions(path.join(home, 'vazio')), undefined);
 const none = await fetchCodexUsage(broken, 5000, path.join(home, 'vazio'));
 assert.equal(none.ok, false); assert.ok(none.error);
});

test('serviço de uso: cache curto, sem repetir a consulta', async t => {
 const dir = tmp(t), counter = path.join(dir, 'count');
 const cmd = script(dir, 'claude', `require('node:fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(${JSON.stringify(CLAUDE_USAGE)});`);
 const svc = new UsageService(() => ({ claude: cmd, codex: 'codex' }), 60000);
 const [a, b] = await Promise.all([svc.get('claude'), svc.get('claude')]); // simultâneas: uma só execução
 assert.equal(fs.readFileSync(counter, 'utf8').length, 1); assert.equal(a, b);
 await svc.get('claude'); assert.equal(fs.readFileSync(counter, 'utf8').length, 1); // dentro do prazo
 await svc.get('claude', true); assert.equal(fs.readFileSync(counter, 'utf8').length, 2); // forçado
});
