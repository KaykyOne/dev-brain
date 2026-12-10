import { z } from "zod";
import { vpsAllocationSchema } from "./vps-host";
import { resourceSampleSchema } from "./vps-execution";

export const nativeSessionId = z.string().uuid();
export const tokenUsageSchema = z.object({
  input: z.int().nonnegative(),
  cachedInput: z.int().nonnegative().optional(),
  cacheWrite: z.int().nonnegative().optional(),
  output: z.int().nonnegative(),
  reasoningOutput: z.int().nonnegative().optional(),
});
export type TokenUsage = z.infer<typeof tokenUsageSchema>;

export const nativeRunProgress = z.object({
  id: z.uuid(),
  nativeId: nativeSessionId.optional(),
  model: z.string().max(100).optional(),
  usage: tokenUsageSchema.optional(),
  planningUsage: tokenUsageSchema.optional(),
  resourceSample: resourceSampleSchema.optional(),
  resourceLimits: vpsAllocationSchema.optional(),
  promptChars: z.int().nonnegative().optional(),
});
