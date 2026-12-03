import { createServer } from "node:http";
import { connect } from "node:net";

const allowed = new Set([
  "api.openai.com:443",
  "auth.openai.com:443",
  "chatgpt.com:443",
  "api.anthropic.com:443",
  "claude.ai:443",
  "platform.claude.com:443",
  "console.anthropic.com:443",
]);

const proxy = createServer((_req, res) => res.writeHead(403).end());
proxy.on("connect", (request, client, head) => {
  const authority = request.url?.toLowerCase();
  client.on("error", () => client.destroy());
  if (!allowed.has(authority)) {
    client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }

  const remote = connect({ port: 443, host: authority.slice(0, -4), family: 4 });
  client.on("close", () => remote.destroy());
  remote.once("timeout", () => remote.destroy());
  remote.setTimeout(12_000);
  remote.on("error", () => {
    client.destroy();
    remote.destroy();
  });
  remote.once("connect", () => {
    if (client.destroyed) {
      remote.destroy();
      return;
    }
    remote.setTimeout(6 * 60_000);
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) remote.write(head);
    client.pipe(remote).pipe(client);
  });
  remote.on("close", () => client.end());
});
proxy.listen(8888, "0.0.0.0");
