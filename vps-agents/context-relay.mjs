import { createServer as createHttpServer } from "node:http";
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { githubStateRoot } from "./github.mjs";

export async function startContextRelay(call) {
  const parent = join(githubStateRoot, "task-context");
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "task-"));
  const socket = join(directory, "context.sock");
  const server = createHttpServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/") {
      response.writeHead(405).end();
      return;
    }
    try {
      let size = 0;
      const parts = [];
      for await (const part of request) {
        size += part.length;
        if (size > 2 * 1024 * 1024) {
          response.writeHead(413).end();
          return;
        }
        parts.push(part);
      }
      const result = await call(JSON.parse(Buffer.concat(parts).toString()));
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
    } catch {
      response.writeHead(502).end();
    }
  });
  server.requestTimeout = 15_000;
  server.maxConnections = 8;
  try {
    await chmod(directory, 0o755);
    await copyFile(new URL("./context-stdio.mjs", import.meta.url), join(directory, "stdio.mjs"));
    await copyFile(new URL("./session-meter.mjs", import.meta.url), join(directory, "meter.mjs"));
    await copyFile(new URL("./context-workspace.mjs", import.meta.url), join(directory, "context-workspace.mjs"));
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    await chmod(socket, 0o666);
  } catch (error) {
    server.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    mount: `task-context/${directory.split("/").at(-1)}`,
    async close() {
      server.close();
      server.closeAllConnections();
      await rm(directory, { recursive: true, force: true });
    },
  };
}
