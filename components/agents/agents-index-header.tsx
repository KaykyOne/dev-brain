import { PageHeader } from "@/components/shared/page-header";
import { AgentsNavigation } from "@/components/agents/agents-navigation";

export function AgentsIndexHeader() {
  return (
    <>
      <PageHeader title="Agentes" description="Tarefas e conexões do Codex e do Claude Code na VPS." />
      <AgentsNavigation />
    </>
  );
}
