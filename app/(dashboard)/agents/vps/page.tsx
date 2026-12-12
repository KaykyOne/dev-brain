import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { AgentsIndexHeader } from "@/components/agents/agents-index-header";
import { RefreshVpsTasks } from "@/components/agents/task-controls";
import { TaskResources } from "@/components/agents/task-resources";
import { VpsHostSettings } from "@/components/agents/vps-host-settings";
import { Skeleton } from "@/components/ui/skeleton";
import { getCurrentUser } from "@/lib/auth/dal";
import { getVpsHostDashboard } from "@/lib/vps-agents/host";
import { isVpsWorkerOwner } from "@/lib/vps-agents/worker";

export const metadata: Metadata = { title: "Monitor da VPS" };

const number = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });
const stamp = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "medium", timeZone: "America/Sao_Paulo" });

export default function VpsPage({ searchParams }: { searchParams: Promise<{ project?: string }> }) {
  return (
    <>
      <AgentsIndexHeader />
      <Suspense fallback={<Skeleton className="h-48 w-full" />}>
        <VpsDashboard searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function VpsDashboard({ searchParams }: { searchParams: Promise<{ project?: string }> }) {
  const user = await getCurrentUser();
  if (!isVpsWorkerOwner(user.email)) return <p className="text-sm text-muted-foreground">O monitor da VPS está disponível para a conta administradora.</p>;
  const [{ latest, online, history, changes, allocation }, { project }] = await Promise.all([getVpsHostDashboard(user.id), searchParams]);
  if (!latest || !allocation) return <><RefreshVpsTasks active interval={12_000} /><p className="text-sm text-muted-foreground">Aguardando a primeira leitura da VPS.</p></>;
  const { sample, recordedAt } = latest;
  const currentProjects = new Map(sample.projects.map((usage) => [usage.name, usage]));
  const projectNames = [...new Set([...currentProjects.keys(), ...history.flatMap(({ sample }) => sample.projects.map(({ name }) => name))])];
  const samples = project && !projectNames.includes(project) ? [] : history.map(({ recordedAt, sample }) => {
    const usage = project ? sample.projects.find(({ name }) => name === project) : { cpuPercent: sample.cpuPercent, memoryMiB: sample.memoryUsedMiB };
    return { at: recordedAt.getTime(), cliCpu: usage?.cpuPercent ?? 0, cliMemory: usage?.memoryMiB ?? 0, scriptCpu: 0, scriptMemory: 0 };
  });

  return (
    <div className="grid gap-5">
      <RefreshVpsTasks active interval={12_000} />
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="grid content-start gap-4 rounded-xl border p-4">
          <div className="space-y-1">
            <h2 className="font-semibold">Uso da VPS</h2>
            <p className="text-sm text-muted-foreground">{online ? "Última leitura" : "Monitor offline · última leitura"} · {stamp.format(recordedAt)} (Brasília)</p>
          </div>
          <dl className="grid grid-cols-2 gap-3">
            <div><dt className="text-sm text-muted-foreground">CPU</dt><dd className="text-xl font-semibold">{number.format(sample.cpuPercent / 100)} / {sample.cpuCount} vCPUs</dd></div>
            <div><dt className="text-sm text-muted-foreground">RAM</dt><dd className="text-xl font-semibold">{number.format(sample.memoryUsedMiB / 1024)} / {number.format(sample.memoryMiB / 1024)} GiB</dd></div>
          </dl>
          {sample.activeAllocation && <p className="text-sm text-muted-foreground">Teto da execução atual · {number.format(sample.activeAllocation.cpus)} vCPUs e {number.format(sample.activeAllocation.memoryMiB)} MiB</p>}
        </section>
        <VpsHostSettings key={`${allocation.cpus}/${allocation.memoryMiB}`} allocation={allocation} capacity={{ cpus: sample.cpuCount, memoryMiB: sample.memoryMiB }} online={online} />
      </div>
      <section className="grid gap-3 rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">Histórico de uso{project && ` · ${project}`}</h2>
          {project && <Link href="/agents/vps" scroll={false} className="text-sm underline">Ver VPS inteira</Link>}
        </div>
        <p className="text-sm text-muted-foreground">Últimas 24 horas. As leituras recentes têm intervalo de cerca de 12 segundos.</p>
        <TaskResources samples={samples} limits={null} wallClock />
      </section>
      <section className="grid gap-3 rounded-xl border p-4">
        <h2 className="font-semibold">Uso por projeto Docker</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-muted-foreground"><tr className="border-b"><th className="py-2 text-left font-medium">Projeto</th><th className="px-2 text-right font-medium">CPU (vCPUs)</th><th className="text-right font-medium">RAM (MiB)</th></tr></thead>
            <tbody>{projectNames.map((name) => {
              const usage = currentProjects.get(name);
              return (
                <tr key={name} className="border-b last:border-b-0">
                  <td className="py-2"><Link href={`/agents/vps?project=${encodeURIComponent(name)}`} scroll={false} className="hover:underline">{name}</Link></td>
                  <td className="px-2 text-right tabular-nums">{usage ? number.format(usage.cpuPercent / 100) : "—"}</td>
                  <td className="text-right tabular-nums">{usage ? number.format(usage.memoryMiB) : "—"}</td>
                </tr>
              );
            })}</tbody>
          </table>
        </div>
        {!projectNames.length && <p className="text-sm text-muted-foreground">Nenhum contêiner em execução na última leitura.</p>}
      </section>
      <section className="grid gap-3 rounded-xl border p-4">
        <h2 className="font-semibold">Alterações do limite global</h2>
        {!changes.length && <p className="text-sm text-muted-foreground">Usando o limite inicial do executor. Nenhuma alteração registrada.</p>}
        {changes.length > 0 && <ul className="divide-y text-sm">{changes.map(({ id, changedAt, allocation }) => (
          <li key={id} className="flex flex-wrap justify-between gap-x-4 py-2">
            <time dateTime={changedAt.toISOString()} className="text-muted-foreground">{stamp.format(changedAt)}</time>
            <span>{number.format(allocation.cpus)} vCPUs · {number.format(allocation.memoryMiB)} MiB</span>
          </li>
        ))}</ul>}
      </section>
    </div>
  );
}
