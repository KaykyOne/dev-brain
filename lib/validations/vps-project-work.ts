import { z } from "zod";

export type ProjectWorkStatus = "drafting" | "queued" | "running" | "prepared" | "pushQueued" | "pushing" | "done" | "failed" | "pushFailed";

const entry = z.object({ name: z.string().min(1).max(1024), directory: z.boolean() });
export const prTextFields = z.object({
  title: z.string().trim().min(1).max(200).refine((value) => !/[\r\n]/.test(value)),
  body: z.string().trim().min(1).max(12_000),
});
export const prDraftSchema = z.object({
  type: z.literal("pr"),
  files: z.array(z.string().max(1024)).max(100),
  truncated: z.boolean(),
  diff: z.string().max(24 * 1024),
  diffTruncated: z.boolean(),
  account: z.string().max(100),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(20_000),
  branch: z.string().max(220),
  base: z.string().max(200),
  repository: z.string().max(180),
  publishSha: z.string().regex(/^[a-f0-9]{40}$/),
});
const diffFileSchema = z.object({
  path: z.string().max(4096),
  previousPath: z.string().max(4096).optional(),
  status: z.enum(["added", "deleted", "modified", "renamed"]),
  insertions: z.int().nonnegative(),
  deletions: z.int().nonnegative(),
  binary: z.boolean(),
});
export const taskDiffSchema = z.object({
  type: z.literal("diff"), files: z.array(diffFileSchema).max(500), count: z.int().nonnegative(),
  insertions: z.int().nonnegative(), deletions: z.int().nonnegative(), truncated: z.boolean(),
});
export type TaskDiff = z.infer<typeof taskDiffSchema>;
export const taskPatchSchema = z.object({ type: z.literal("patch"), text: z.string().max(65_536), truncated: z.boolean() });
export type TaskPatch = z.infer<typeof taskPatchSchema>;

export const projectWorkResultSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("tree"), entries: z.array(entry).max(1000), truncated: z.boolean() }),
  z.object({ type: z.literal("taskTree"), entries: z.array(entry.extend({ size: z.int().nonnegative().optional() })).max(1000), truncated: z.boolean() }),
  z.object({ type: z.literal("size"), bytes: z.int().nonnegative() }),
  z.object({ type: z.enum(["download", "taskDownload"]) }),
  z.object({ type: z.literal("file"), text: z.string().max(262_144) }),
  taskDiffSchema,
  taskPatchSchema,
  prDraftSchema,
  prTextFields.extend({ type: z.literal("prText"), publishSha: z.string().regex(/^[a-f0-9]{40}$/) }),
  z.object({ type: z.literal("published"), publishSha: z.string().regex(/^[a-f0-9]{40}$/).optional(), url: z.url().refine((url) => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url)) }),
]);
export type ProjectWorkResult = z.infer<typeof projectWorkResultSchema>;

export const repositoryFilePath = z.string().max(4096).refine((path) => !path || path.split("/").every((part) =>
  part && !/^\.{1,2}$|^\.git$/i.test(part) && !/[\x00-\x1f\x7f]/.test(part)));

export const projectWorkWorkerAction = z.object({
  action: z.literal("projectWorkResult"),
  id: z.uuid(),
  runner: z.string().min(1).max(100),
  outcome: z.union([
    projectWorkResultSchema,
    z.object({ type: z.literal("error"), error: z.string().min(1).max(300), code: z.literal("branchTaken").optional() }),
  ]),
});
