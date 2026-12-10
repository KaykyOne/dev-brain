import { z } from "zod";

export const resourceLimitsSchema = z.object({
  timeoutSeconds: z.coerce.number().int().min(60).max(7200),
  tokenBudget: z.coerce.number().int().min(0).max(100_000_000),
  python: z.boolean(),
});
export const vpsSettingsSchema = resourceLimitsSchema.extend({
  planningPrompt: z.string().trim().max(8000),
  executionPrompt: z.string().trim().max(8000),
});
export type VpsSettings = z.infer<typeof vpsSettingsSchema>;
export const defaultVpsSettings: VpsSettings = {
  timeoutSeconds: 1800, tokenBudget: 2_000_000, python: true,
  planningPrompt: "Identifique requisitos e arquivos relevantes. Leia apenas o contexto necessário. Entregue um plano curto com passos, restrições e critérios de aceitação. Deixe as alterações para o executor.",
  executionPrompt: "Implemente o plano e o pedido. Agrupe buscas e edições repetitivas. Use geradores do projeto e diagnósticos pontuais quando as ferramentas já estiverem disponíveis. Limite a saída a resumo, arquivo e linha. Revise o diff e crie os commits locais seguindo as skills aplicáveis.",
};
export const resourceSampleSchema = z.object({
  at: z.int().positive(),
  cliCpu: z.number().nonnegative(),
  cliMemory: z.number().nonnegative(),
  scriptCpu: z.number().nonnegative(),
  scriptMemory: z.number().nonnegative(),
});
export type ResourceSample = z.infer<typeof resourceSampleSchema>;
