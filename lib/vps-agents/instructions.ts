export const VPS_PROMPT_LIMIT = 8_000;

export const DEFAULT_VPS_PROMPT = [
  "Implemente o código solicitado e respeite os padrões e componentes existentes do projeto.",
  "Revise o diff por leitura e compare cada mudança com os requisitos da tarefa. Valide estaticamente imports, tipos, fluxos e permissões relevantes.",
  "Deixe a execução de testes, lint, Biome, formatação, checagem de tipos e build para o usuário no computador local.",
  "Ao terminar, descreva o que mudou e o que você conferiu por leitura. O usuário decide quando preparar e publicar o PR.",
].join("\n");
