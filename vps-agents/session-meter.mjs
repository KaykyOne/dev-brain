import { spawn } from "node:child_process";
import { createReadStream, readdirSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";

const [agent, resumed, budgetValue, ...command] = process.argv.slice(2);
const budget = Number(budgetValue);
const keys = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens"];
let session = resumed || undefined;
let budgetReached = false;
let running = false;
let killTimer;
let usage;
let offset = 0;
let file;
let scanning;
const claudeMessages = new Map();

function findSession(dir, id) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith(`-${id}.jsonl`)) return path;
    if (entry.isDirectory()) {
      const result = findSession(path, id);
      if (result) return result;
    }
  }
}

async function scan(emit) {
  if (agent !== "codex" || !session || !/^[a-f0-9-]{36}$/.test(session)) return;
  if (!file) {
    try { file = findSession(join(process.env.CODEX_HOME, "sessions"), session); } catch { return; }
    if (!file) return;
  }
  const length = statSync(file).size;
  if (length <= offset) return;
  // Only consume complete records. The writer can still be flushing the final line.
  let consumed = 0;
  let remainder = Buffer.alloc(0);
  for await (const chunk of createReadStream(file, { start: offset, end: length - 1 })) {
    remainder = Buffer.concat([remainder, chunk]);
    let newline;
    while ((newline = remainder.indexOf(10)) !== -1) {
      const line = remainder.subarray(0, newline);
      remainder = remainder.subarray(newline + 1);
      consumed += newline + 1;
      let item;
      try { item = JSON.parse(line.toString()); } catch { continue; }
      if (item.type === "event_msg" && item.payload?.type === "token_count" && item.payload.info?.total_token_usage) {
        usage = item.payload.info.total_token_usage;
      }
    }
  }
  offset += consumed;
  if (emit && usage) {
    const delta = Object.fromEntries(keys.map((key) => [key, Math.max(0, (usage[key] ?? 0) - (baseline?.[key] ?? 0))]));
    publish(delta);
  }
}

await scan(false);
const baseline = usage;
const child = spawn(command[0], command.slice(1), { stdio: ["inherit", "pipe", "inherit"] });
running = true;
function publish(sample) {
  process.stdout.write(JSON.stringify({ type: "devbrain.usage", usage: sample }) + "\n");
  if (running && !budgetReached && budget > 0 && sample.input_tokens + sample.output_tokens >= budget) {
    budgetReached = true;
    stopChild();
  }
}

function stopChild() {
  child.kill("SIGTERM");
  killTimer ??= setTimeout(() => child.kill("SIGKILL"), 2500);
}

const lines = createInterface({ input: child.stdout });
lines.on("line", (line) => {
  process.stdout.write(line + "\n");
  let item;
  try { item = JSON.parse(line); } catch { return; }
  if (item.type === "thread.started") session = item.thread_id;
  if (agent === "claude" && item.type === "assistant" && item.message?.usage && item.message.id && budget > 0) {
    claudeMessages.set(item.message.id, item.message.usage);
    const summary = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    for (const values of claudeMessages.values()) {
      for (const key of Object.keys(summary)) summary[key] += values[key] ?? 0;
    }
    if (summary.input_tokens + summary.output_tokens + summary.cache_read_input_tokens + summary.cache_creation_input_tokens >= budget) {
      publish(summary);
      budgetReached = true;
      stopChild();
    }
  }
});
const timer = setInterval(() => {
  scanning ??= scan(true).catch(() => {}).finally(() => { scanning = undefined; });
}, 750);
const code = await new Promise((resolve) => {
  child.once("error", () => resolve(1));
  child.once("close", resolve);
});
running = false;
clearTimeout(killTimer);
clearInterval(timer);
await scanning;
await scan(true).catch(() => {});
process.exitCode = budgetReached ? 73 : code ?? 1;
