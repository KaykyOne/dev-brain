"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";

import { formatDuration } from "@/components/tasks/task-meta";
import { Button } from "@/components/ui/button";
import { interruptVpsTask } from "@/lib/vps-agents/actions";

export function RefreshVpsTasks({ active, interval }: { active: boolean; interval?: number }) {
  const router = useRouter();

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) router.refresh();
    }, interval ?? (active ? 4_000 : 20_000));
    return () => clearInterval(timer);
  }, [active, interval, router]);

  return null;
}

export function VpsTaskDuration({ startedAt }: { startedAt: string }) {
  const [now, setNow] = useState<number>();

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);

  return now === undefined ? null : <> · {formatDuration(now - Date.parse(startedAt))}</>;
}

export function InterruptVpsTask({ id, queued, requested }: { id: string; queued: boolean; requested: boolean }) {
  const [error, setError] = useState<string>();
  const [pending, startTransition] = useTransition();

  function interrupt() {
    setError(undefined);
    startTransition(async () => {
      try {
        const result = await interruptVpsTask(id);
        if (!result.ok) setError(result.error);
      } catch {
        setError("Não foi possível enviar o cancelamento. Tente novamente.");
      }
    });
  }

  return (
    <div className="grid justify-items-start gap-2">
      <Button variant="outline" onClick={interrupt} disabled={pending || requested}>
        {pending || requested ? "Cancelando…" : queued ? "Cancelar" : "Interromper"}
      </Button>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>
  );
}
