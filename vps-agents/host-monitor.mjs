import { readFile } from "node:fs/promises";
import { runDocker } from "./docker.mjs";
import { parseDockerStat } from "./resources.mjs";

const captureBytes = 256 * 1024;

function cpuTimes(stat) {
  const ticks = stat.split("\n", 1)[0].trim().split(/\s+/).slice(1, 9).map(Number);
  if (ticks.length !== 8 || ticks.some((value) => !Number.isFinite(value))) throw new Error("CPU da VPS indisponível.");
  return { total: ticks.reduce((total, value) => total + value, 0), idle: ticks[3] + ticks[4] };
}

export function projectSamples(containers, stats) {
  const projects = new Map(containers.trim().split("\n").map((line) => {
    const [name, compose, directory = "", job] = line.split("\t");
    const app = /^\/opt\/apps\/([^/]+)/.exec(directory)?.[1];
    return [name, (job === "true" ? "Execuções de IA" : app || compose || name).slice(0, 150)];
  }));
  const totals = new Map();
  for (const line of stats.split("\n").filter(Boolean)) {
    const container = JSON.parse(line);
    const name = projects.get(container.Name);
    const usage = parseDockerStat(container);
    if (!name || !usage) continue;
    const group = totals.get(name) ?? { name, cpuPercent: 0, memoryMiB: 0 };
    group.cpuPercent += usage.cpu;
    group.memoryMiB += usage.memory;
    totals.set(name, group);
  }
  return [...totals.values()].sort((a, b) => b.memoryMiB - a.memoryMiB).slice(0, 256);
}

export function createHostMonitor(capacity, defaults) {
  let previous;
  return async () => {
    const times = cpuTimes(await readFile("/proc/stat", "utf8"));
    const baseline = previous;
    previous = times;
    if (!baseline || times.total <= baseline.total) return null;
    const cpu = 1 - (times.idle - baseline.idle) / (times.total - baseline.total);

    const [memory, containers, stats] = await Promise.all([
      readFile("/proc/meminfo", "utf8"),
      runDocker(["ps", "--format", '{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Label "devbrain.agents.job"}}'], { captureBytes }),
      runDocker(["stats", "--no-stream", "--format", "{{json .}}"], { captureBytes }),
    ]);
    const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(memory);
    if (!available || containers.code !== 0 || stats.code !== 0 || !containers.captured || !stats.captured) {
      throw new Error("Não foi possível coletar CPU e RAM da VPS e de seus contêineres.");
    }
    return {
      ...capacity,
      cpuPercent: Math.min(1, Math.max(0, cpu)) * capacity.cpuCount * 100,
      memoryUsedMiB: Math.max(0, capacity.memoryMiB - Number(available[1]) / 1024),
      defaults,
      projects: projectSamples(containers.captured.toString(), stats.captured.toString()),
    };
  };
}
