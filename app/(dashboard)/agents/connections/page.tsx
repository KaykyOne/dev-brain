import type { Metadata } from "next";
import { Suspense } from "react";

import { AgentsIndexHeader } from "@/components/agents/agents-index-header";
import { AgentConnections as ConnectionCards } from "@/components/agents/agent-connections";
import { Skeleton } from "@/components/ui/skeleton";
import { getCurrentUser } from "@/lib/auth/dal";
import { listConnections } from "@/lib/vps-agents/connections";
import { listAgentUsage } from "@/lib/vps-agents/usage";
import { getVpsWorkerStatus, isVpsWorkerOwner } from "@/lib/vps-agents/worker";

export const metadata: Metadata = { title: "Conexões dos agentes" };

export default function AgentConnectionsPage() {
  return (
    <>
      <AgentsIndexHeader />
      <Suspense fallback={<Skeleton className="h-32 w-full" />}>
        <AgentConnections />
      </Suspense>
    </>
  );
}

async function AgentConnections() {
  const user = await getCurrentUser();
  if (!isVpsWorkerOwner(user.email)) {
    return <p className="text-sm text-muted-foreground">O executor da VPS está disponível para a conta administradora.</p>;
  }
  const [worker, connections, usage] = await Promise.all([getVpsWorkerStatus(user.id), listConnections(user.id), listAgentUsage(user.id)]);
  return <ConnectionCards initial={{ online: worker.online, agents: worker.agents, connections, usage }} />;
}
