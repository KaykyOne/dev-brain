import type { Metadata } from "next";
import { Suspense } from "react";

import { GithubSettings } from "@/components/settings/github-settings";
import { PageHeader } from "@/components/shared/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { getCurrentUser } from "@/lib/auth/dal";
import { githubPanel } from "@/lib/vps-agents/github";
import { getVpsWorkerStatus, isVpsWorkerOwner } from "@/lib/vps-agents/worker";

export const metadata: Metadata = { title: "Perfis GitHub" };

export default function GithubPage({ searchParams }: PageProps<"/settings/github">) {
  return (
    <>
      <PageHeader title="GitHub" description="Conecte os perfis e escolha qual conta os agentes usam em cada repositório." />
      <Suspense fallback={<Skeleton className="h-32 w-full" />}>
        <Settings searchParams={searchParams} />
      </Suspense>
    </>
  );
}

async function Settings({ searchParams }: Pick<PageProps<"/settings/github">, "searchParams">) {
  const user = await getCurrentUser();
  if (!isVpsWorkerOwner(user.email)) return <p className="text-sm text-muted-foreground">Acesso restrito à conta administradora.</p>;
  const params = await searchParams;
  const [panel, worker] = await Promise.all([githubPanel(user.id), getVpsWorkerStatus(user.id)]);
  const selected = panel.projects.find(({ slug }) => slug === params.project)?.id;
  return <GithubSettings initial={{ ...panel, online: worker.online }} projectId={selected} />;
}
