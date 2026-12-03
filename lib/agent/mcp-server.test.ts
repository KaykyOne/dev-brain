import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  project: { id: "project-id", slug: "demo", active: true, ownerId: "owner", name: "Demo", defaultBranch: "main" },
  requestPullRequests: vi.fn(), getTask: vi.fn(), listTasks: vi.fn(), editTask: vi.fn(), runTaskCommand: vi.fn(), addFollowUp: vi.fn(),
}));
vi.mock("@/db", () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [mocks.project] }) }) }) } }));
vi.mock("@/lib/tasks/service", () => ({ ...mocks, createTask: vi.fn() }));
vi.mock("@/lib/tasks/pull-requests", () => ({ requestPullRequests: mocks.requestPullRequests }));
vi.mock("@/lib/activity", () => ({ logActivity: vi.fn() }));
vi.mock("@/lib/context-repo", () => ({ contextRepos: { init: vi.fn() }, RepoError: class extends Error {} }));
vi.mock("@/lib/env", () => ({ env: { APP_URL: "http://localhost" } }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn() } }));
vi.mock("@/lib/notifications", () => ({ notify: vi.fn() }));
vi.mock("@/lib/projects/create", () => ({ createProjectWithRepo: vi.fn() }));
vi.mock("@/lib/skills/queries", () => ({}));
vi.mock("@/lib/usage", () => ({ recordMcpUsage: vi.fn() }));
vi.mock("./proposals", () => ({ createAgentProposal: vi.fn(), proposeChangeSchema: {} }));
import { createMcpServer } from "./mcp-server";

const id = "11111111-1111-4111-8111-111111111111";
const task = { id, project: "demo", title: "Original", prompt: "Instruções", agent: "codex", planModel: "planner", execModel: "worker", planFirst: true };
let client: Client;
let server: ReturnType<typeof createMcpServer>;
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.getTask.mockResolvedValue(task);
  mocks.editTask.mockResolvedValue({ ok: true });
  mocks.runTaskCommand.mockResolvedValue({ ok: true });
  mocks.addFollowUp.mockResolvedValue({ ok: true });
  mocks.listTasks.mockResolvedValue([]);
  mocks.requestPullRequests.mockResolvedValue({ ok: true, data: { id: "job", status: "pending" } });
  server = createMcpServer({ ownerId: "owner", tokenId: "token", tokenName: "Agent" });
  client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
});
afterEach(async () => { await client.close(); await server.close(); });
const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: { project: "demo", id, ...args } });

describe("ferramentas de tarefas pelo protocolo MCP", () => {
  it("anuncia listagem, consulta, edição, comandos e continuação", async () => {
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(["list_tasks", "get_task", "update_task", "task_command", "send_task_message", "request_task_pull_requests"]));
  });
  it("solicita PRs pela conta autenticada sem expor escolha de conta ou aprovação de push", async () => {
    const response = await call("request_task_pull_requests");
    expect(response.isError).toBeFalsy();
    expect(mocks.requestPullRequests).toHaveBeenCalledWith("owner", id);
    mocks.getTask.mockResolvedValue({ ...task, project: "other" });
    expect((await call("request_task_pull_requests")).isError).toBe(true);
    expect(mocks.requestPullRequests).toHaveBeenCalledTimes(1);
  });
  it("edita somente o campo enviado preservando modelos e instruções", async () => {
    expect((await call("update_task", { title: "Corrigida" })).isError).toBeFalsy();
    expect(mocks.editTask).toHaveBeenCalledWith("owner", id, { title: "Corrigida", prompt: "Instruções", agent: "codex", planModel: "planner", execModel: "worker", planFirst: true }, "vscode");
  });
  it("não permite alterar tarefa de outro projeto", async () => {
    mocks.getTask.mockResolvedValue({ ...task, project: "other" });
    for (const name of ["update_task", "task_command", "send_task_message", "request_task_pull_requests"]) {
      expect((await call(name, { title: "X", command: "retry", content: "continue" })).isError).toBe(true);
    }
    expect(mocks.editTask).not.toHaveBeenCalled();
    expect(mocks.runTaskCommand).not.toHaveBeenCalled();
    expect(mocks.addFollowUp).not.toHaveBeenCalled();
  });
  it("devolve erro de estado do serviço", async () => {
    mocks.editTask.mockResolvedValue({ ok: false, error: "A tarefa está em execução" });
    const response = await call("update_task", { title: "X" });
    expect(response.isError).toBe(true);
    expect(response.content).toEqual([{ type: "text", text: "A tarefa está em execução" }]);
  });
  it("filtra o status no serviço antes de limitar os resultados", async () => {
    await call("list_tasks", { status: "failed", limit: 10 });
    expect(mocks.listTasks).toHaveBeenCalledWith("owner", { projects: ["demo"], status: "failed", limit: 10, destination: "vscode" });
  });
  it("continua tarefa e executa comandos usando a conta autenticada", async () => {
    expect((await call("send_task_message", { content: "continue", agent: "claude", loadContext: true })).isError).toBeFalsy();
    expect(mocks.addFollowUp).toHaveBeenCalledWith("owner", id, { content: "continue", agent: "claude", model: "", loadContext: true }, "vscode");
    await call("task_command", { command: "retry" });
    expect(mocks.runTaskCommand).toHaveBeenCalledWith("owner", id, "retry", "vscode");
  });
});
