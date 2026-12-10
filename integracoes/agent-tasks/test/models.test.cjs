const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ModelCatalog, readCodexModels, parseClaudeAvailable, fetchClaudeAliases, describeAlias, CLAUDE_FALLBACK_ALIASES } = require('../out/models');

function tmp(t) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tasks-models-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; }
function script(dir, name, body) { const p = path.join(dir, name); fs.writeFileSync(p, `#!${process.execPath}\n${body}`, { mode: 0o755 }); return p; }

const CLAUDE_MODEL_TEXT = 'Current model: `Sonnet 5.5`\nUsage: /model <name>. Available: sonnet, opus, haiku, fable, best, sonnet[1m], opus[1m], fable[1m], opusplan, default, or a full model ID.\n';

test('Codex: lista os modelos visíveis que a CLI conhece, na ordem dela, e o padrão do config.toml', t => {
 const home = tmp(t);
 fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({ models: [
  { slug: 'gpt-b', display_name: 'GPT B', visibility: 'list', priority: 2, description: 'segundo' },
  { slug: 'gpt-oculto', display_name: 'Oculto', visibility: 'hide', priority: 1 },
  { slug: 'gpt-a', display_name: 'GPT A', visibility: 'list', priority: 1, description: 'primeiro' },
 ] }));
 fs.writeFileSync(path.join(home, 'config.toml'), 'model = "gpt-fora-da-lista"\nmodel_reasoning_effort = "medium"\n');
 const list = readCodexModels(home);
 assert.deepEqual(list.map(m => m.id), ['gpt-fora-da-lista', 'gpt-a', 'gpt-b']); // oculto não entra; o padrão vem primeiro
 assert.equal(list[1].label, 'GPT A');
 assert.equal(list[0].description, 'Padrão do seu config.toml');
});

test('Codex: sem cache nem config devolve lista vazia, sem lançar', t => {
 assert.deepEqual(readCodexModels(tmp(t)), []);
});

test('Claude: interpreta a linha "Available:" do /model', () => {
 assert.deepEqual(parseClaudeAvailable(CLAUDE_MODEL_TEXT), ['sonnet', 'opus', 'haiku', 'fable', 'best', 'sonnet[1m]', 'opus[1m]', 'fable[1m]', 'opusplan']);
 assert.deepEqual(parseClaudeAvailable('sem a linha'), []);
});

test('Claude: pergunta à CLI e usa o que ela aceitar', async t => {
 const dir = tmp(t);
 const cmd = script(dir, 'claude', `process.stdout.write(${JSON.stringify(CLAUDE_MODEL_TEXT)});`);
 assert.deepEqual((await fetchClaudeAliases(cmd, 10000)).slice(0, 3), ['sonnet', 'opus', 'haiku']);
 assert.deepEqual(await fetchClaudeAliases(path.join(dir, 'nao-existe'), 5000), []);
});

test('catálogo do Claude: apelidos, IDs completos e os seus modelos, sem repetir', () => {
 const catalog = new ModelCatalog(undefined, () => 'claude');
 const ids = catalog.options('claude', ['meu-modelo', 'opus', ' ']).map(m => m.id);
 for (const alias of CLAUDE_FALLBACK_ALIASES) assert.ok(ids.includes(alias), alias);
 assert.ok(ids.includes('claude-opus-5-5'));
 assert.equal(ids.filter(id => id === 'opus').length, 1); // "opus" extra não duplica
 assert.equal(catalog.options('claude', ['meu-modelo']).at(-1).group, 'Seus modelos');
 assert.equal(describeAlias('opus[1m]').label, 'Opus · contexto de 1M');
});

test('catálogo: guarda os apelidos da CLI em cache e avisa quem escuta', async t => {
 const dir = tmp(t), store = new Map();
 const cmd = script(dir, 'claude', `process.stdout.write('Available: alfa, beta, or a full model ID.');`);
 const catalog = new ModelCatalog({ get: k => store.get(k), update: (k, v) => void store.set(k, v) }, () => cmd, () => dir);
 let changed = 0; catalog.onChange(() => changed++);
 await catalog.refresh();
 assert.deepEqual(catalog.options('claude').slice(0, 2).map(m => m.id), ['alfa', 'beta']);
 assert.equal(changed, 1);
 assert.deepEqual(store.get('agentTasks.claudeAliases').list, ['alfa', 'beta']);
 // nova instância: lê do cache, sem executar a CLI
 const again = new ModelCatalog({ get: k => store.get(k), update() {} }, () => path.join(dir, 'nao-existe'), () => dir);
 assert.deepEqual(again.options('claude').slice(0, 2).map(m => m.id), ['alfa', 'beta']);
 await again.refresh(); // cache fresco: não tenta de novo
});
