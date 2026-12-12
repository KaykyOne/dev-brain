import { z } from "zod";

export const vpsAllocationSchema = z.object({
  cpus: z.coerce.number().min(0.25).max(256),
  memoryMiB: z.coerce.number().int().min(128).max(1_048_576),
});

export const vpsHostSampleSchema = z.object({
  cpuCount: z.int().positive().max(256),
  cpuPercent: z.number().min(0).max(25_600),
  memoryMiB: z.int().positive(),
  memoryUsedMiB: z.number().nonnegative(),
  defaults: vpsAllocationSchema,
  activeAllocation: vpsAllocationSchema.optional(),
  projects: z.array(z.object({
    name: z.string().min(1).max(150),
    cpuPercent: z.number().nonnegative(),
    memoryMiB: z.number().nonnegative(),
  })).max(256),
});

export type VpsAllocation = z.infer<typeof vpsAllocationSchema>;
export type VpsHostSample = z.infer<typeof vpsHostSampleSchema>;
