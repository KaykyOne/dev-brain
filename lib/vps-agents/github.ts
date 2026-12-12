import "server-only";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, isNull, lt, ne, or } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import { projects, vpsGithubProfiles as profiles, vpsGithubRepositories as bindings, vpsWorkspaceFiles } from "@/db/schema";
import { VPS_PROMPT_LIMIT } from "./instructions";
import { isValidBranchName } from "@/lib/validations/task";
import { workspaceFolderPattern, workspacePathsOverlap } from "./workspace-paths";

const repository = z.string().max(180).regex(/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/)
  .refine((value) => !value.endsWith("/.") && !value.endsWith("/.."));
const branch = z.string().min(1).max(200).refine(isValidBranchName);
const publicRepository = z.string().trim().max(210).regex(/^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/?$/i)
  .transform((url) => url.replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "").replace(/\.git$/i, ""))
  .pipe(repository);
const repo = z.object({ name: repository, branch, private: z.boolean() });

export const githubBrowserAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("saveVpsPrompt"), projectId: z.uuid(), prompt: z.string().trim().max(VPS_PROMPT_LIMIT) }),
  z.object({ action: z.literal("add"), label: z.string().trim().min(1).max(60) }),
  z.object({ action: z.enum(["connect", "cancel", "refresh", "disconnect"]), id: z.uuid() }),
  z.object({ action: z.literal("bind"), projectId: z.uuid(), id: z.uuid().optional(), profileId: z.uuid(), repository, branch, folder: z.string().regex(workspaceFolderPattern) }),
  z.object({ action: z.literal("clonePublic"), projectId: z.uuid(), url: publicRepository,
    branch: branch.or(z.literal("")).default(""), folder: z.string().regex(workspaceFolderPattern) }),
  z.object({ action: z.enum(["unbind", "deleteRepository", "retryClone"]), projectId: z.uuid(), id: z.uuid() }),
]);

export const githubWorkerAction = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("githubProfile"), runner: z.string().min(1).max(100), id: z.uuid(),
    deviceCode: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/).optional(),
    result: z.enum(["connected", "disconnected", "failed"]).optional(),
    login: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/).optional(),
    repositories: z.array(z.unknown()).max(500).transform((values) => values.flatMap((value) => {
      const result = repo.safeParse(value);
      return result.success ? [result.data] : [];
    })).optional(),
  }),
  z.object({
    action: z.literal("githubRepository"), runner: z.string().min(1).max(100), id: z.uuid(),
    result: z.enum(["ready", "failed", "deleted", "deleteFailed"]),
    branch: branch.optional(),
  }),
]);

export type GithubProfile = {
  id: string; label: string; login: string | null; status: typeof profiles.$inferSelect.status;
  deviceCode: string | null; repositories: z.infer<typeof repo>[];
};

export async function githubPanel(ownerId: string) {
  const [accounts, projectsWithRepos] = await Promise.all([
    db.select({
      id: profiles.id, label: profiles.label, login: profiles.login, status: profiles.status,
      deviceCode: profiles.deviceCode, repositories: profiles.repositories,
    }).from(profiles).where(eq(profiles.ownerId, ownerId)).orderBy(profiles.label),
    db.select({
      id: projects.id, slug: projects.slug, name: projects.name, active: projects.active, vpsPrompt: projects.vpsPrompt,
      binding: { id: bindings.id, folder: bindings.folder, profileId: bindings.profileId, repository: bindings.repository, branch: bindings.branch, status: bindings.status },
    }).from(projects).leftJoin(bindings, eq(bindings.projectId, projects.id))
      .where(eq(projects.ownerId, ownerId)).orderBy(projects.name),
  ]);
  type Row = (typeof projectsWithRepos)[number];
  const grouped = new Map<string, Omit<Row, "binding"> & { bindings: NonNullable<Row["binding"]>[] }>();
  for (const { binding, ...project } of projectsWithRepos) {
    const item = grouped.get(project.id) ?? { ...project, bindings: [] };
    if (binding) item.bindings.push(binding);
    grouped.set(project.id, item);
  }
  return { accounts, projects: [...grouped.values()] };
}

export type GithubPanel = Awaited<ReturnType<typeof githubPanel>>;

export async function applyGithubAction(ownerId: string, input: z.infer<typeof githubBrowserAction>) {
  if (input.action === "saveVpsPrompt") {
    const [project] = await db.update(projects).set({ vpsPrompt: input.prompt })
      .where(and(eq(projects.ownerId, ownerId), eq(projects.id, input.projectId)))
      .returning({ id: projects.id });
    return !!project;
  }

  if (input.action === "add") {
    await db.insert(profiles).values({ ownerId, label: input.label, status: "queued" });
    return true;
  }

  if ("projectId" in input) {
    return db.transaction(async (tx) => {
      const [project] = await tx.select({ id: projects.id }).from(projects)
        .where(and(eq(projects.ownerId, ownerId), eq(projects.id, input.projectId))).limit(1).for("update");
      if (!project) return false;
      if (input.action === "unbind" || input.action === "deleteRepository" || input.action === "retryClone") {
        const match = and(eq(bindings.projectId, input.projectId), eq(bindings.id, input.id));
        if (input.action === "unbind") {
          const [removed] = await tx.delete(bindings).where(and(match, inArray(bindings.status, ["ready", "failed", "queued"])))
            .returning({ id: bindings.id });
          return !!removed;
        }
        const deleting = input.action === "deleteRepository";
        const [updated] = await tx.update(bindings).set({ status: deleting ? "deleting" : "queued", runner: null })
          .where(and(match, inArray(bindings.status, deleting ? ["queued", "ready", "failed", "deleteFailed"] : ["failed"])))
          .returning({ id: bindings.id });
        return !!updated;
      }
      if (input.action !== "bind" && input.action !== "clonePublic") return false;
      if (input.action === "bind") {
        const [account] = await tx.select({ repositories: profiles.repositories }).from(profiles)
          .where(and(eq(profiles.id, input.profileId), eq(profiles.ownerId, ownerId),
            inArray(profiles.status, ["connected", "refresh"]))).limit(1);
        if (!account?.repositories.some((item) => item.name === input.repository)) return false;
      }
      const id = input.action === "bind" ? input.id : undefined;
      const [otherRepos, files] = await Promise.all([
        tx.select({ id: bindings.id, folder: bindings.folder }).from(bindings).where(eq(bindings.projectId, input.projectId)),
        tx.select({ path: vpsWorkspaceFiles.path }).from(vpsWorkspaceFiles).where(eq(vpsWorkspaceFiles.projectId, input.projectId)),
      ]);
      if (otherRepos.some((item) => item.id !== id && item.folder === input.folder)
        || files.some(({ path }) => workspacePathsOverlap(path, input.folder))) return false;
      const values = { profileId: input.action === "bind" ? input.profileId : null,
        repository: input.action === "bind" ? input.repository : input.url, branch: input.branch,
        folder: input.folder, status: "queued" as const };
      if (id) {
        const [updated] = await tx.update(bindings).set({ ...values, id: randomUUID(), runner: null })
          .where(and(eq(bindings.projectId, input.projectId), eq(bindings.id, id),
            inArray(bindings.status, ["ready", "failed", "queued"]))).returning({ id: bindings.id });
        return !!updated;
      }
      if (otherRepos.length >= 50) return false;
      await tx.insert(bindings).values({ projectId: input.projectId, ...values });
      return true;
    });
  }

  const from = {
    connect: ["disconnected", "failed"], cancel: ["queued", "connecting"],
    refresh: ["connected"], disconnect: ["connected", "failed", "refresh"],
  } as const;
  const to = { connect: "queued", cancel: "disconnected", refresh: "refresh", disconnect: "disconnect" } as const;
  const rows = await db.update(profiles).set({ status: to[input.action], runner: null, deviceCode: null, startedAt: null })
    .where(and(eq(profiles.ownerId, ownerId), eq(profiles.id, input.id),
      inArray(profiles.status, [...from[input.action]]))).returning({ id: profiles.id });
  return rows.length > 0;
}

export async function claimGithubWork(ownerId: string, runner: string, repositoryFiles: boolean) {
  return db.transaction(async (tx) => {
    await tx.update(profiles).set({ status: "failed", runner: null, deviceCode: null })
      .where(and(eq(profiles.ownerId, ownerId), eq(profiles.status, "connecting"),
        or(ne(profiles.runner, runner), lt(profiles.startedAt, new Date(Date.now() - 11 * 60_000)))));
    const [account] = await tx.select({ id: profiles.id, status: profiles.status, login: profiles.login }).from(profiles)
      .where(and(eq(profiles.ownerId, ownerId), inArray(profiles.status, ["queued", "refresh", "disconnect"])))
      .limit(1).for("update", { skipLocked: true });
    if (account) {
      await tx.update(profiles).set({
        runner, startedAt: new Date(), status: account.status === "queued" ? "connecting" : account.status, deviceCode: null,
      }).where(eq(profiles.id, account.id));
      const action = account.status === "refresh" ? "refresh" : account.status === "disconnect" ? "logout" : "login";
      return { action, id: account.id, login: account.login };
    }

    const [repo] = await tx.select({ id: bindings.id, profileId: bindings.profileId, status: bindings.status,
      repository: bindings.repository, branch: bindings.branch, folder: bindings.folder, slug: projects.slug }).from(bindings)
      .innerJoin(projects, eq(bindings.projectId, projects.id))
      .leftJoin(profiles, eq(profiles.id, bindings.profileId))
      .where(and(eq(projects.ownerId, ownerId), or(
        repositoryFiles ? eq(bindings.status, "deleting") : undefined,
        and(inArray(bindings.status, ["queued", "preparing"]), or(
          repositoryFiles ? isNull(bindings.profileId) : undefined,
          and(eq(profiles.ownerId, ownerId), eq(profiles.status, "connected")),
        )),
      )))
      .limit(1).for("update", { of: bindings, skipLocked: true });
    if (!repo) return null;
    const deleting = repo.status === "deleting";
    await tx.update(bindings).set({ status: deleting ? "deleting" : "preparing", runner }).where(eq(bindings.id, repo.id));
    return { ...repo, action: deleting ? "deleteRepository" as const : "clone" as const };
  });
}

export async function updateGithubWork(ownerId: string, input: z.infer<typeof githubWorkerAction>) {
  if (input.action === "githubProfile") {
    const match = and(eq(profiles.ownerId, ownerId), eq(profiles.id, input.id), eq(profiles.runner, input.runner),
      inArray(profiles.status, ["connecting", "refresh", "disconnect"]));
    if (input.result === "connected" && (!input.login || !input.repositories)) return false;
    const [row] = await db.update(profiles).set(input.result
      ? { status: input.result, login: input.login, repositories: input.repositories ?? [], deviceCode: null, runner: null, startedAt: null }
      : { deviceCode: input.deviceCode ?? null }).where(match).returning({ id: profiles.id });
    return !!row;
  }
  const deleting = input.result === "deleted" || input.result === "deleteFailed";
  const match = and(eq(bindings.id, input.id), eq(bindings.runner, input.runner),
    eq(bindings.status, deleting ? "deleting" : "preparing"),
    inArray(bindings.projectId, db.select({ id: projects.id }).from(projects).where(eq(projects.ownerId, ownerId))));
  const [row] = input.result === "deleted"
    ? await db.delete(bindings).where(match).returning({ id: bindings.id })
    : await db.update(bindings).set({ status: input.result, runner: null, branch: input.branch })
      .where(match).returning({ id: bindings.id });
  return !!row;
}

export async function githubProjectBindings(ownerId: string, includeInactive = false) {
  return db.select({ slug: projects.slug, projectId: projects.id, id: bindings.id, folder: bindings.folder, profileId: bindings.profileId,
    repository: bindings.repository, branch: bindings.branch, status: bindings.status, profileStatus: profiles.status, login: profiles.login }).from(bindings)
    .innerJoin(projects, eq(bindings.projectId, projects.id))
    .leftJoin(profiles, eq(bindings.profileId, profiles.id))
    .where(and(eq(projects.ownerId, ownerId), or(isNull(bindings.profileId), eq(profiles.ownerId, ownerId)), includeInactive ? undefined : eq(projects.active, true)));
}

export function isReadyGithubProject(binding: Awaited<ReturnType<typeof githubProjectBindings>>[number]) {
  return binding.status === "ready" && (!binding.profileId || binding.profileStatus === "connected" || binding.profileStatus === "refresh");
}

export function groupGithubBindings(bindings: Awaited<ReturnType<typeof githubProjectBindings>>) {
  const groups = new Map<string, typeof bindings>();
  for (const binding of bindings) {
    const group = groups.get(binding.slug) ?? [];
    group.push(binding);
    groups.set(binding.slug, group);
  }
  return groups;
}
