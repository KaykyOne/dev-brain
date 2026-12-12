import { AgentId, AGENT_LABEL } from './types';

export function formatAgentError(agent: AgentId, code: number | null, signal: string | null, detail?: string): string {
  const clean = (detail ?? '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').trim();
  let hint = '';
  if (/not inside a trusted directory|skip-git-repo-check/i.test(clean)) {
    hint = 'O Codex recusou a pasta de trabalho por ela não ser um repositório Git. Atualize a extensão e rode novamente.';
  } else if (/unauthorized|unauthenticated|not logged in|401|authentication|login required/i.test(clean)) {
    hint = `Confira a autenticação com ${agent === 'codex' ? 'codex login' : 'claude auth login'} no terminal.`;
  } else if (/model.*(not found|not supported|does not exist|unavailable)|unsupported.*model/i.test(clean)) {
    hint = 'Edite a tarefa e escolha um modelo disponível na sua conta.';
  } else if (/rate.limit|quota|usage.limit|429|insufficient.*credit/i.test(clean)) {
    hint = 'Confira os limites de uso e o saldo da conta antes de tentar novamente.';
  }
  const reason = signal ? `interrompido pelo sinal ${signal}` : code === 0 ? 'retornou uma falha' : `terminou com código ${code ?? 'desconhecido'}`;
  return [`${AGENT_LABEL[agent]} ${reason}.`, clean ? clean.slice(-3800) : 'A CLI não informou a causa. Consulte o log completo da tarefa.', hint].filter(Boolean).join('\n\n');
}
