import { TaskPullRequest, RepoState } from './types';

export const PR_INSTRUCTIONS = `
Ao concluir com sucesso, prepare também o título e a descrição de um PR por repositório alterado.
Siga as skills e os templates de PR de cada repositório (inclusive MCP). Não abra PR e não faça push.
Não acrescente assinatura, rodapé, atribuição ou menção à assistência de IA no título ou na descrição.
Depois do resumo final, inclua exatamente um bloco <agent-tasks-prs>JSON</agent-tasks-prs>.
O JSON é um array: [{"path":"caminho relativo do repositório no workspace, ou .","title":"título","body":"descrição Markdown","base":"branch de destino, se conhecida"}].
Inclua apenas repositórios alterados. Não invente testes ou resultados. O bloco é um artefato de PR e será separado do resumo pela extensão.`;

export function extractPullRequestDrafts(summary: string | undefined): { summary?: string; drafts: Partial<TaskPullRequest>[] } {
  if (!summary) return { summary, drafts: [] };
  const pattern = /<agent-tasks-prs>([\s\S]*?)<\/agent-tasks-prs>/g;
  const blocks = [...summary.matchAll(pattern)];
  if (!blocks.length) return { summary, drafts: [] };
  try {
    const data: unknown = JSON.parse(blocks[blocks.length - 1][1].trim());
    if (!Array.isArray(data) || data.length > 200) throw new Error('Formato inválido');
    const drafts: Partial<TaskPullRequest>[] = data.filter((v) => v && typeof v === 'object' &&
      typeof v.path === 'string' && typeof v.title === 'string' && v.title.trim() && v.title.length <= 200 &&
      typeof v.body === 'string' && v.body.trim() && v.body.length <= 50_000).map(v => ({
        path: v.path, title: v.title.trim(), body: v.body.trim(),
        ...(typeof v.base === 'string' && v.base.length <= 200 ? { base: v.base } : {}),
      }));
    return { summary: summary.replace(pattern, '').trim(), drafts };
  } catch { return { summary: summary.replace(pattern, '').trim(), drafts: [] }; }
}

/** Liga o texto do modelo ao repositório real; o modelo não escolhe caminho de execução nem branch. */
export function matchDraft(state: RepoState, drafts: Partial<TaskPullRequest>[]): Partial<TaskPullRequest> | undefined {
  return drafts.find(d => d.path === state.rel);
}

export const PR_PREPARATION_PROMPT = `Prepare somente os títulos e descrições dos PRs para o trabalho que já foi concluído nesta tarefa.
Considere todos os repositórios alterados durante a tarefa, mesmo que nesta rodada você não altere nenhum arquivo.
Não refaça a implementação, não altere arquivos de código, não faça commits, não rode testes novamente, não faça push e não abra PR.
Consulte as skills e os templates de PR de cada repositório. Use apenas validações realmente realizadas no histórico da tarefa.
` + PR_INSTRUCTIONS;

/** Pedido interno criado pelo botão: restringe a rodada à preparação de texto, inclusive em tarefas antigas. */
export function isPullRequestPreparation(content?: string): boolean {
  return content?.trim() === PR_PREPARATION_PROMPT.trim();
}

export function canGeneratePullRequests(task: { status: string; messages?: { role: string; content: string }[] }): boolean {
  if (task.status === 'done') return true;
  // Uma preparação antiga que falhou pode ser tentada novamente sem repetir a implementação.
  const lastUser = task.messages?.filter(m => m.role === 'user').at(-1);
  return task.status === 'failed' && isPullRequestPreparation(lastUser?.content);
}
