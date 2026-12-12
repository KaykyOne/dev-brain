export const VPS_PROMPT_LIMIT = 8_000;

export const DEFAULT_VPS_PROMPT = [
  "Implemente o código solicitado e respeite os padrões e componentes existentes do projeto.",
  "Use geradores e diagnósticos pontuais disponíveis offline para evitar trabalho repetitivo. Revise o diff e confira fluxos e permissões relevantes.",
  "Quando Python offline estiver disponível, agrupe buscas, edições e verificações em scripts curtos. Prefira os arquivos e skills diretamente ligados ao pedido.",
  "Ao terminar, descreva o que mudou e o que você validou. O usuário decide quando preparar e publicar o PR.",
].join("\n");
