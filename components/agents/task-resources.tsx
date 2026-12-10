"use client";

import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { ResourceSample } from "@/lib/validations/vps-execution";

const time = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Sao_Paulo" });

export function TaskResources({ samples, limits, wallClock = false }: {
  samples: ResourceSample[];
  wallClock?: boolean;
  limits: { cpus: number; memoryMiB: number } | null;
}) {
  if (!samples.length) return <p className="text-sm text-muted-foreground">Ainda não há amostras de CPU e RAM neste período.</p>;
  const origin = samples[0].at;
  const points = samples.map(({ at, cliCpu, cliMemory, scriptCpu, scriptMemory }) => ({
    time: wallClock ? at : Math.round((at - origin) / 1000),
    cpu: Math.round(cliCpu + scriptCpu),
    memory: Math.round(cliMemory + scriptMemory),
    python: Math.round(scriptMemory),
  }));
  const latest = points[points.length - 1];
  const peak = Math.max(...points.map(({ memory }) => memory));
  const formatTime = (value: number) => wallClock ? time.format(value) : `${value}s`;
  return (
    <div className="grid gap-4">
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <div><dt className="text-sm text-muted-foreground">Última leitura de CPU</dt><dd className="font-medium">{latest.cpu}% {limits && <span className="text-xs text-muted-foreground">/ {limits.cpus} vCPUs</span>}</dd></div>
        <div><dt className="text-sm text-muted-foreground">Última leitura de RAM</dt><dd className="font-medium">{latest.memory} MiB {limits && <span className="text-xs text-muted-foreground">/ {limits.memoryMiB} MiB</span>}</dd></div>
        <div><dt className="text-sm text-muted-foreground">Maior amostra de RAM</dt><dd className="font-medium">{peak} MiB</dd></div>
      </dl>
      <div className="grid gap-4 xl:grid-cols-2">
        <div className="min-w-0">
          <h4 className="text-sm font-medium">CPU · 100% equivale a 1 vCPU</h4>
          <ResponsiveContainer width="100%" height={190}>
            <LineChart data={points}><CartesianGrid stroke="var(--border)" /><XAxis dataKey="time" type="number" domain={["dataMin", "dataMax"]} tickFormatter={formatTime} /><YAxis unit="%" width={52} />
              <Tooltip labelFormatter={(value) => formatTime(Number(value))} /><Line dataKey="cpu" name="CPU total (%)" stroke="var(--chart-1)" dot={false} isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
        <div className="min-w-0">
          <h4 className="text-sm font-medium">RAM (MiB)</h4>
          <ResponsiveContainer width="100%" height={190}>
            <LineChart data={points}><CartesianGrid stroke="var(--border)" /><XAxis dataKey="time" type="number" domain={["dataMin", "dataMax"]} tickFormatter={formatTime} /><YAxis width={48} />
              <Tooltip labelFormatter={(value) => formatTime(Number(value))} /><Line dataKey="memory" name="RAM total" stroke="var(--chart-2)" dot={false} isAnimationActive={false} />
              {!wallClock && <Line dataKey="python" name="RAM Python e Git" stroke="var(--chart-3)" dot={false} isAnimationActive={false} />}
            </LineChart>
          </ResponsiveContainer>
        </div>
      </div>
    </div>
  );
}
