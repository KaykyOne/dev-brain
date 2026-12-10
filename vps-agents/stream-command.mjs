import { spawn } from "node:child_process";

export function streamCommand(program, args, options = {}) {
  const child = spawn(program, args, { ...options, stdio: ["ignore", "pipe", "ignore"] });
  const finished = new Promise((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  return { stdout: child.stdout, finished, stop: () => child.kill() };
}
