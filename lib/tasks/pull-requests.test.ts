import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const fixture = vi.hoisted(() => ({ task: null as Record<string, unknown> | null, changes: [] as Record<string, unknown>[] }));
vi.mock("@/db", () => {
  const tx = {
    select: () => ({ from: () => ({ where: () => ({ limit: () => ({ for: async () => fixture.task ? [structuredClone(fixture.task)] : [] }) }) }) }),
    update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => {
      fixture.changes.push(values);
      Object.assign(fixture.task!, values);
    } }) }),
  };
  return { db: { transaction: async (fn: (tx: unknown) => unknown) => fn(tx) } };
});
import { cancelPullRequestJob, requestPullRequests, updatePullRequestJob } from "./pull-requests";
const pr = { path: "api", branch: "feature/task", title: "Ajusta API", body: "Descrição", headSha: "a".repeat(40) };
const input = { runner: "machine", workerId: "worker", requestId: "job", action: "claim" as const };
beforeEach(() => {
  fixture.task = { id: "task", ownerId: "owner", status: "done", runner: "machine", pullRequests: [pr], prRequest: null };
  fixture.changes = [];
});
describe("pedidos de PR", () => {
  it("cria pedido pendente e pedidos repetidos retornam o mesmo id", async () => {
    const first = await requestPullRequests("owner", "task");
    const second = await requestPullRequests("owner", "task");
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    expect(fixture.changes).toHaveLength(1);
  });
  it("exige tarefa concluída, textos preparados e executor registrado", async () => {
    for (const patch of [{ status: "running" }, { status: "done", pullRequests: [] }, { pullRequests: [pr], runner: null }]) {
      Object.assign(fixture.task!, patch);
      expect((await requestPullRequests("owner", "task")).ok).toBe(false);
    }
    fixture.task = null;
    expect((await requestPullRequests("owner", "task")).ok).toBe(false);
  });
  it("só a máquina original assume o pedido e um segundo claim é recusado", async () => {
    fixture.task!.prRequest = { id: "job", status: "pending", updatedAt: new Date().toISOString() };
    expect(await updatePullRequestJob("owner", "task", { ...input, runner: "other" })).toBe(false);
    expect(await updatePullRequestJob("owner", "task", input)).toBe(true);
    expect(await updatePullRequestJob("owner", "task", input)).toBe(false);
  });
  it("recupera um executor sem heartbeat e recusa resultados de pedidos antigos", async () => {
    fixture.task!.prRequest = { id: "job", status: "processing", workerId: "worker", updatedAt: new Date(Date.now() - 121_000).toISOString() };
    expect(await updatePullRequestJob("owner", "task", { ...input, workerId: "replacement" })).toBe(true);
    expect(await updatePullRequestJob("owner", "task", { ...input, action: "heartbeat" })).toBe(false);
    expect(await updatePullRequestJob("owner", "task", { ...input, requestId: "old", action: "complete" })).toBe(false);
  });
  it("preserva sucesso parcial e impede alteração do conteúdo ou destino pelo resultado", async () => {
    fixture.task!.prRequest = { id: "job", status: "processing", workerId: "worker", updatedAt: new Date().toISOString() };
    const result = { ...pr, url: "https://github.com/team/api/pull/1", account: "work" };
    expect(await updatePullRequestJob("owner", "task", { ...input, action: "heartbeat", pullRequests: [{ ...result, branch: "main" }] })).toBe(false);
    expect(await updatePullRequestJob("owner", "task", { ...input, action: "heartbeat", pullRequests: [result] })).toBe(true);
    expect(await updatePullRequestJob("owner", "task", { ...input, action: "complete", error: "Outro repositório falhou" })).toBe(true);
    expect(fixture.task!.pullRequests).toEqual([result]);
    expect(fixture.task!.prRequest).toMatchObject({ status: "failed" });
  });
  it("cancelar bloqueia publicação pelo executor e permite novo pedido", async () => {
    fixture.task!.prRequest = { id: "job", status: "processing", workerId: "worker", updatedAt: new Date().toISOString() };
    await cancelPullRequestJob("owner", "task");
    expect(await updatePullRequestJob("owner", "task", { ...input, action: "heartbeat" })).toBe(false);
    expect((await requestPullRequests("owner", "task")).ok).toBe(true);
  });
});
