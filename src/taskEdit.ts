import { TaskEdit } from './types';

export function validateTaskEdit(input: TaskEdit): TaskEdit {
  const title = input.title.trim(), prompt = input.prompt.trim();
  const planModel = input.planModel.trim(), execModel = input.execModel.trim();
  if (!title || title.length > 200) throw new Error('O título deve ter de 1 a 200 caracteres.');
  if (!prompt || prompt.length > 50_000) throw new Error('As instruções devem ter de 1 a 50 mil caracteres.');
  if (input.agent !== 'claude' && input.agent !== 'codex') throw new Error('Escolha um agente válido.');
  for (const model of [planModel, execModel]) {
    if (!/^[\w.:/\[\]-]*$/.test(model) || model.length > 100) throw new Error('Nome de modelo inválido.');
  }
  if (typeof input.planFirst !== 'boolean') throw new Error('Opção de planejamento inválida.');
  return { title, prompt, agent: input.agent, planModel, execModel, planFirst: input.planFirst };
}
