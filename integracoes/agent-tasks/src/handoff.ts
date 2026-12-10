import * as fs from 'fs';
import { tryGit } from './git';
import { AGENT_LABEL, AgentId, Task, TaskMessage } from './types';
import { taskRepos } from './worktree';
import { repoLabel } from './workspace';

/** Limite do contexto montado, para caber com folga na janela do agente que assume. */
export const HANDOFF_MAX_CHARS = 28_000;

const MAX_MESSAGE_CHARS = 3_500;
const MAX_COMMITS = 40;
const MAX_STAT_LINES = 40;
const MAX_STATUS_LINES = 30;

const clip = (text: string, max: number): string => {
  const t = text.trim();
  if (t.length <= max) {
    return t;
  }
  const head = Math.floor(max * 0.65);
  return `${t.slice(0, head)}\n[... ${t.length - max} caracteres omitidos ...]\n${t.slice(t.length - (max - head))}`;
};

const lines = (text: string | undefined, max: number): string[] => {
  const all = (text ?? '').split('\n').map((l) => l.trimEnd()).filter(Boolean);
  return all.length > max ? [...all.slice(0, max), `… (+${all.length - max} linhas)`] : all;
};

/** Mensagens da conversa que já têm resposta: as que o usuário acabou de enviar (ainda pendentes) ficam de fora. */
export function settledMessages(messages: TaskMessage[] = []): TaskMessage[] {
  let end = messages.length;
  while (end > 0 && messages[end - 1].role === 'user') {
    end--;
  }
  return messages.slice(0, end);
}

/** Quem respondeu por último antes da troca (o agente que está saindo). */
export function previousAgent(task: Task): AgentId | undefined {
  const last = [...settledMessages(task.messages)].reverse().find((m) => m.agent);
  return last?.agent;
}

async function codeSection(task: Task): Promise<string[]> {
  const out: string[] = [];
  const repos = taskRepos(task);
  if (!repos.length) {
    out.push('Ainda não há alterações de código registradas nesta máquina para esta tarefa.');
    return out;
  }
  const multi = repos.length > 1 || repos[0].rel !== '.';
  for (const r of repos) {
    const branch = r.branch ?? task.branch;
    const dir = fs.existsSync(r.dir) ? r.dir : r.root;
    const name = repoLabel(r.rel, task.repoRoot);
    const head = [multi ? `### Repositório ${name}` : '', branch ? `Branch: \`${branch}\`` : 'Branch: (nenhuma criada)'].filter(Boolean);
    const body: string[] = [];
    if (branch && r.startCommit) {
      const range = `${r.startCommit}..${branch}`;
      const log = lines(await tryGit(dir, ['log', '--no-decorate', '--oneline', range]), MAX_COMMITS);
      const stat = lines(await tryGit(dir, ['diff', '--stat', range]), MAX_STAT_LINES);
      body.push(log.length ? 'Commits feitos na tarefa:' : 'Nenhum commit novo na tarefa.', ...log.map((l) => `- ${l}`));
      if (stat.length) {
        body.push('', 'Arquivos alterados:', '```', ...stat, '```');
      }
    }
    if (fs.existsSync(r.dir)) {
      const pending = lines(await tryGit(r.dir, ['status', '--short']), MAX_STATUS_LINES);
      if (pending.length) {
        body.push('', 'Alterações ainda não commitadas:', '```', ...pending, '```');
      }
    }
    out.push(...head, ...body, '');
  }
  return out;
}

/**
 * Monta o contexto que o novo agente precisa para assumir a tarefa: o pedido, o plano, a conversa até aqui e o que já
 * mudou no código. Sessões não passam de uma CLI para outra, então isto é o que "carrega" o trabalho.
 */
export async function buildHandoffContext(task: Task, opts: { maxChars?: number } = {}): Promise<string> {
  const max = opts.maxChars ?? HANDOFF_MAX_CHARS;
  const to = task.agent;
  const from = previousAgent(task);
  const intro = [
    `# Contexto da tarefa: ${task.title}`,
    '',
    from && from !== to
      ? `Você (${AGENT_LABEL[to]}) está assumindo uma tarefa que ${AGENT_LABEL[from]} vinha executando. O trabalho feito até aqui está no repositório e resumido abaixo: continue de onde ele parou, sem refazer o que já está pronto.`
      : 'Esta tarefa já está em andamento. O trabalho feito até aqui está no repositório e resumido abaixo: continue de onde parou.',
    '',
    '## Pedido original',
    '',
    clip(task.prompt, 8_000),
  ];
  const files = task.attachments.filter((a) => a.path);
  if (files.length) {
    intro.push('', 'Anexos do pedido (leia se precisar):', ...files.map((a) => `- ${a.path}`));
  }
  if (task.plan?.trim()) {
    intro.push('', '## Plano', '', clip(task.plan, 6_000));
  }

  const code = ['## O que já foi feito no código', '', ...(await codeSection(task))];

  const settled = settledMessages(task.messages);
  const convo: string[] = [];
  for (const m of settled) {
    if (m.role === 'plan') {
      continue; // o plano já está acima
    }
    const who = m.role === 'user' ? 'Usuário' : AGENT_LABEL[m.agent ?? task.agent];
    convo.push(`**${who}:** ${clip(m.content, MAX_MESSAGE_CHARS)}`, '');
  }
  if (!settled.length) {
    const last = task.summary?.trim() || (task.status !== 'done' ? task.error?.trim() : '');
    if (last) {
      convo.push(`**${AGENT_LABEL[from ?? to]}:** ${clip(last, MAX_MESSAGE_CHARS)}`, '');
    }
  }

  const fixed = [...intro, '', ...code].join('\n');
  // A conversa é o que mais cresce: cabe o que sobrar, descartando as mais antigas.
  let budget = Math.max(2_000, max - fixed.length - 200);
  const kept: string[] = [];
  for (let i = convo.length - 2; i >= 0; i -= 2) {
    const block = `${convo[i]}\n`;
    if (block.length > budget && kept.length) {
      kept.unshift('_(mensagens mais antigas omitidas)_', '');
      break;
    }
    budget -= block.length;
    kept.unshift(convo[i], '');
  }
  const conversation = kept.length ? ['', '## Conversa até aqui', '', ...kept] : [];
  const text = [fixed, ...conversation].join('\n').trim();
  return text.length > max ? clip(text, max) : text;
}
