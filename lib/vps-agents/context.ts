import "server-only";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { db } from "@/db";
import { agentTasks, projects, vpsProjectWork } from "@/db/schema";
import { setVpsBranchName } from "./branch-name";
import { createMcpServer } from "@/lib/agent/mcp-server";

export const workerContextAction = z.object({
  action: z.literal("taskContext"),
  id: z.uuid(),
  runner: z.string().max(100),
  operation: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("list") }),
    z.object({ kind: z.literal("call"), name: z.string().min(1).max(100), arguments: z.record(z.string(), z.unknown()) }),
  ]),
});

const branchTool = {
  name: "workspace_set_branch",
  description: "Define ou altera o nome Git comum às branches desta tarefa. Consulte a skill de branches do projeto antes de escolher. A operação atualiza o nome na VPS; a publicação é confirmada pelo usuário.",
  inputSchema: { type: "object" as const, properties: { name: { type: "string" } }, required: ["name"] },
};
const publicationTools = new Set(["get_project", "list_context_files", "read_context_file", "list_skills", "get_skill", "repo_log"]);

export async function taskContext(ownerId: string, input: z.infer<typeof workerContextAction>) {
  const [project] = await db.select({ slug: projects.slug, readOnly: sql<boolean>`exists (
    select 1 from ${vpsProjectWork} where ${vpsProjectWork.taskId} = ${agentTasks.id} and ${vpsProjectWork.status} = 'drafting'
  )` }).from(agentTasks)
    .innerJoin(projects, eq(projects.id, agentTasks.projectId))
    .where(and(eq(agentTasks.ownerId, ownerId), eq(agentTasks.id, input.id), eq(agentTasks.destination, "vps"),
      eq(agentTasks.runner, input.runner), eq(agentTasks.status, "running"), eq(projects.ownerId, ownerId), eq(projects.active, true)))
    .limit(1);
  if (!project) return null;

  const { operation } = input;
  if (operation.kind === "call" && operation.name === branchTool.name) {
    const { name } = operation.arguments;
    const result = await setVpsBranchName(ownerId, input.id, typeof name === "string" ? name : "", input.runner);
    return result.ok ? { structuredContent: result.data, content: [{ type: "text", text: `Branch da tarefa: ${result.data.branch}` }] }
      : { isError: true, content: [{ type: "text", text: result.error }] };
  }
  const server = createMcpServer({ ownerId, tokenName: "Executor da VPS", tokenId: null }, "vps");
  const client = new Client({ name: "devbrain-vps", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    if (operation.kind === "call") {
      if (project.readOnly && !publicationTools.has(operation.name)) {
        return { isError: true, content: [{ type: "text", text: "Preparação de PR em modo somente leitura." }] };
      }
      return await client.callTool({ name: operation.name, arguments: operation.arguments });
    }
    const list = await client.listTools();
    const tools = project.readOnly ? list.tools.filter(({ name }) => publicationTools.has(name)) : list.tools;
    return { ...list, tools: [...tools, branchTool] };
  } finally {
    await client.close();
    await server.close();
  }
}
