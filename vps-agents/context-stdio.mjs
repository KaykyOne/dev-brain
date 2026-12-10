import { request } from "node:http";
import { createInterface } from "node:readline";

import { runWorkspaceTool, workspaceTools } from "./context-workspace.mjs";

const workspaceRoot = process.argv[2];
const readOnly = ["planning", "read-only"].includes(process.argv[3]);
const publicationDiff = process.argv[3] === "read-only" ? { path: process.argv[4], base: process.argv[5], head: process.argv[6] } : undefined;
const workspaceReads = new Set(["workspace_list", "workspace_search", "workspace_read", "workspace_review"]);
const exposedWorkspaceTools = readOnly ? workspaceTools.filter(({ name }) => workspaceReads.has(name)) : workspaceTools;

function call(operation) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: "/devbrain-context/context.sock", method: "POST", timeout: operation.name === "workspace_run_python" ? 68_000 : operation.name === "workspace_commit" ? 60_000 : 12_000, agent: false }, async (res) => {
      try {
        if (res.statusCode !== 200) throw new Error();
        const parts = [];
        for await (const part of res) parts.push(part);
        resolve(JSON.parse(Buffer.concat(parts).toString()));
      } catch (error) { reject(error); }
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("Tempo de resposta esgotado.")));
    req.end(JSON.stringify(operation));
  });
}

const write = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let message;
  try { message = JSON.parse(line); } catch { continue; }
  const { id, method, params } = message ?? {};
  if (id === undefined) continue;
  try {
    let result;
    if (method === "initialize") {
      result = {
        protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(params?.protocolVersion)
          ? params.protocolVersion : "2025-11-25",
        serverInfo: { name: "devbrain", version: "1.0.0" }, capabilities: { tools: {} },
        instructions: "Use as ferramentas do DevBrain para contexto, skills e tarefas. Comece pelo README.md e 00-base.md do projeto. A publicação exige confirmação no painel.",
      };
    } else if (method === "ping") {
      result = {};
    } else if (method === "tools/list") {
      const resultList = await call({ kind: "list" });
      result = workspaceRoot ? { tools: [...resultList.tools, ...exposedWorkspaceTools] } : resultList;
    } else if (method === "tools/call") {
      if (readOnly && workspaceTools.some(({ name }) => name === params?.name) && !workspaceReads.has(params.name)) {
        result = { isError: true, content: [{ type: "text", text: "Preparação de PR em modo somente leitura." }] };
      } else if (workspaceRoot && exposedWorkspaceTools.some(({ name }) => name === params?.name)) {
        try {
          const data = await runWorkspaceTool(workspaceRoot, params.name, params.arguments, publicationDiff);
          result = { content: [{ type: "text", text: JSON.stringify(data) }] };
        } catch (error) {
          const text = error.code ? "Não foi possível acessar o arquivo solicitado." : error.message;
          result = { isError: true, content: [{ type: "text", text }] };
        }
      } else {
        result = await call({ kind: "call", name: params?.name, arguments: params?.arguments ?? {} });
      }
    } else {
      write({ id, error: { code: -32601, message: "Método indisponível." } });
      continue;
    }
    write({ id, result });
  } catch {
    if (method === "tools/call") {
      write({ id, result: { isError: true, content: [{ type: "text", text: "O contexto do DevBrain está indisponível para esta chamada." }] } });
    } else {
      write({ id, error: { code: -32603, message: "Contexto do DevBrain indisponível." } });
    }
  }
}
