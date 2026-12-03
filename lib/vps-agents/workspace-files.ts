import "server-only";

import { and, asc, eq, sql } from "drizzle-orm";

import { db } from "@/db";
import { projects, vpsGithubRepositories, vpsWorkspaceFiles as files } from "@/db/schema";
import { workspaceFilePath, workspacePathsOverlap } from "./workspace-paths";

export const workspaceFileLimit = 2 * 1024 * 1024;
const workspaceTotalLimit = 8 * 1024 * 1024;
const byteSize = sql<number>`octet_length(${files.content})`;

export async function workspaceFileList(projectId: string) {
  return db.select({ path: files.path, size: byteSize, updatedAt: files.updatedAt })
    .from(files).where(eq(files.projectId, projectId)).orderBy(asc(files.path));
}

export async function workspaceFile(projectId: string, path: string) {
  const [file] = await db.select({ content: files.content }).from(files)
    .where(and(eq(files.projectId, projectId), eq(files.path, path))).limit(1);
  return file?.content;
}

export async function readWorkspaceFiles(ownerId: string, slug: string) {
  const rows = await db.select({ path: files.path, content: files.content }).from(files)
    .innerJoin(projects, eq(files.projectId, projects.id))
    .where(and(eq(projects.ownerId, ownerId), eq(projects.slug, slug), eq(projects.active, true)));
  return rows.map(({ path, content }) => ({ path, base64: content.toString("base64") }));
}

export async function workspaceProjectsWithFiles(ownerId: string) {
  return db.selectDistinct({ slug: projects.slug }).from(files)
    .innerJoin(projects, eq(files.projectId, projects.id))
    .where(and(eq(projects.ownerId, ownerId), eq(projects.active, true)));
}

export async function saveWorkspaceFile(ownerId: string, projectId: string, name: string, content: Buffer | null) {
  const path = workspaceFilePath(name);
  if (!path) return "Use um caminho relativo válido, como AGENTS.md ou docs/guia.md.";
  if (content && content.length > workspaceFileLimit) return "O arquivo excede o limite de 2 MiB.";

  return db.transaction(async (tx) => {
    const [project] = await tx.select({ id: projects.id }).from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.ownerId, ownerId))).limit(1).for("update");
    if (!project) return "Projeto indisponível.";
    if (!content) {
      await tx.delete(files).where(and(eq(files.projectId, projectId), eq(files.path, path)));
      return null;
    }
    const [siblings, repos] = await Promise.all([
      tx.select({ path: files.path, size: byteSize }).from(files).where(eq(files.projectId, projectId)),
      tx.select({ folder: vpsGithubRepositories.folder }).from(vpsGithubRepositories)
        .where(eq(vpsGithubRepositories.projectId, projectId)),
    ]);
    if (repos.some(({ folder }) => workspacePathsOverlap(folder, path))
      || siblings.some((file) => file.path !== path && workspacePathsOverlap(file.path, path))) {
      return "O caminho sobrepõe outro arquivo ou a pasta de um repositório.";
    }
    const others = siblings.filter((file) => file.path !== path);
    if (others.length >= 100 || others.reduce((sum, file) => sum + file.size, content.length) > workspaceTotalLimit) {
      return "O espaço aceita até 100 arquivos, com 8 MiB no total.";
    }
    await tx.insert(files).values({ projectId, path, content }).onConflictDoUpdate({
      target: [files.projectId, files.path], set: { content, updatedAt: new Date() },
    });
    return null;
  });
}
