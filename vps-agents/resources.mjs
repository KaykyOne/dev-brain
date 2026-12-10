import { runDocker } from "./docker.mjs";

export function defaultAllocation(host, capacity) {
  const units = { k: 1 / 1024, m: 1, g: 1024 };
  const memoryMiB = Number(host.memory.slice(0, -1)) * units[host.memory.at(-1).toLowerCase()];
  return {
    cpus: Math.min(capacity.cpuCount, Math.max(0.25, Number(host.cpus))),
    memoryMiB: Math.min(capacity.memoryMiB, Math.max(128, Math.floor(memoryMiB))),
  };
}

export function taskConfig(host, settings, allocation, capacity) {
  const requested = allocation ?? defaultAllocation(host, capacity);
  const cpus = Math.min(capacity.cpuCount, requested.cpus);
  const memoryMiB = Math.min(capacity.memoryMiB, requested.memoryMiB);
  const helperMemory = Math.floor(memoryMiB / 2);
  const halfCpu = String(Math.floor(cpus * 500_000_000) / 1_000_000_000);
  return {
    cpus: halfCpu,
    memory: `${memoryMiB - helperMemory}m`,
    seconds: Math.min(Number(host.seconds), settings?.timeoutSeconds ?? Number(host.seconds)),
    helper: { cpus: halfCpu, memory: `${helperMemory}m` },
    limits: { cpus, memoryMiB },
  };
}

export function parseDockerStat(sample) {
  const memory = /^([\d.]+)\s*(B|KiB|MiB|GiB|TiB)/.exec(sample.MemUsage);
  const factor = { B: 1 / 1048576, KiB: 1 / 1024, MiB: 1, GiB: 1024, TiB: 1048576 };
  const cpu = Number.parseFloat(sample.CPUPerc);
  return memory && Number.isFinite(cpu) ? { cpu, memory: Number(memory[1]) * factor[memory[2]] } : null;
}

async function readStats(name) {
  const result = await runDocker(["stats", "--no-stream", "--format", "{{json .}}", name]).catch(() => null);
  if (result?.code !== 0) return null;
  try {
    return parseDockerStat(JSON.parse(result.stdout.trim()));
  } catch { return null; }
}

export async function collectResourceSample(name, scriptName) {
  const [cli, script] = await Promise.all([readStats(name), scriptName ? readStats(scriptName) : null]);
  if (!cli && !script) return;
  return { at: Date.now(), cliCpu: cli?.cpu ?? 0, cliMemory: cli?.memory ?? 0, scriptCpu: script?.cpu ?? 0, scriptMemory: script?.memory ?? 0 };
}
