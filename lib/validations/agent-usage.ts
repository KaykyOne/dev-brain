import { z } from "zod";

import { TASK_AGENTS } from "./task";

export const agentUsageSampleSchema = z.object({
  plan: z.string().max(64).optional(),
  windows: z.array(z.object({
    label: z.string().min(1).max(80),
    usedPercent: z.number().min(0).max(100),
    resetsAt: z.number().int().min(0).max(8_640_000_000_000_000).optional(),
    resetsText: z.string().max(160).optional(),
  })).max(12),
  notes: z.array(z.string().max(160)).max(6),
  fetchedAt: z.number().int().min(0).max(8_640_000_000_000_000),
}).refine(({ windows, notes }) => windows.length > 0 || notes.length > 0);

export type AgentUsageSample = z.infer<typeof agentUsageSampleSchema>;

export type AgentUsageView = {
  agent: (typeof TASK_AGENTS)[number];
  status: "queued" | "running" | "ready" | "failed";
  sample: AgentUsageSample | null;
};

export const agentUsageWorkerAction = z.object({
  action: z.literal("agentUsage"),
  id: z.uuid(),
  agent: z.enum(TASK_AGENTS),
  sample: agentUsageSampleSchema.nullable(),
});
