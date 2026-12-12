import "server-only";

import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { vpsAllocationChanges, vpsHostSamples } from "@/db/schema";
import { fail, type ActionResult } from "@/lib/action-result";
import type { VpsAllocation, VpsHostSample } from "@/lib/validations/vps-host";

export async function getVpsAllocation(ownerId: string) {
  const [row] = await db.select({ allocation: vpsAllocationChanges.allocation }).from(vpsAllocationChanges)
    .where(eq(vpsAllocationChanges.ownerId, ownerId)).orderBy(desc(vpsAllocationChanges.changedAt), desc(vpsAllocationChanges.id)).limit(1);
  return row?.allocation;
}

export async function saveVpsAllocation(ownerId: string, allocation: VpsAllocation): Promise<ActionResult> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${ownerId}), 59)`);
    const [latest] = await tx.select().from(vpsHostSamples).where(eq(vpsHostSamples.ownerId, ownerId))
      .orderBy(desc(vpsHostSamples.recordedAt)).limit(1);
    if (!latest || Date.now() - latest.recordedAt.getTime() > 60_000) return fail("Aguarde a VPS enviar uma amostra atual.");
    if (allocation.cpus > latest.sample.cpuCount || allocation.memoryMiB > latest.sample.memoryMiB) {
      return fail("O limite precisa caber na CPU e na memória disponíveis na VPS.");
    }
    const [previous] = await tx.select().from(vpsAllocationChanges).where(eq(vpsAllocationChanges.ownerId, ownerId))
      .orderBy(desc(vpsAllocationChanges.changedAt), desc(vpsAllocationChanges.id)).limit(1);
    if (previous?.allocation.cpus !== allocation.cpus || previous.allocation.memoryMiB !== allocation.memoryMiB) {
      await tx.insert(vpsAllocationChanges).values({ ownerId, allocation });
    }
    return { ok: true, data: undefined };
  });
}

export async function recordVpsHostSample(ownerId: string, sample: VpsHostSample) {
  const now = Date.now();
  await db.insert(vpsHostSamples).values({ ownerId, sample, recordedAt: new Date(now) });
  if (now % 3_600_000 < 18_000) {
    await db.delete(vpsHostSamples).where(and(eq(vpsHostSamples.ownerId, ownerId),
      lt(vpsHostSamples.recordedAt, new Date(now - 7 * 86_400_000))));
  }
}

export async function getVpsHostDashboard(ownerId: string) {
  const now = Date.now();
  const since = new Date(now - 24 * 3_600_000);
  const bucket = sql`date_bin('10 minutes', ${vpsHostSamples.recordedAt}, '2000-01-01T00:00:00Z'::timestamptz)`;
  const [latestRows, recent, older, changes] = await Promise.all([
    db.select().from(vpsHostSamples).where(eq(vpsHostSamples.ownerId, ownerId))
      .orderBy(desc(vpsHostSamples.recordedAt)).limit(1),
    db.select().from(vpsHostSamples).where(eq(vpsHostSamples.ownerId, ownerId)).orderBy(desc(vpsHostSamples.recordedAt)).limit(60),
    db.selectDistinctOn([bucket]).from(vpsHostSamples).where(and(eq(vpsHostSamples.ownerId, ownerId), gte(vpsHostSamples.recordedAt, since)))
      .orderBy(bucket, desc(vpsHostSamples.recordedAt)).limit(145),
    db.select().from(vpsAllocationChanges).where(eq(vpsAllocationChanges.ownerId, ownerId))
      .orderBy(desc(vpsAllocationChanges.changedAt), desc(vpsAllocationChanges.id)).limit(20),
  ]);
  const latest = latestRows[0];
  const newestRange = recent.at(-1)?.recordedAt;
  return {
    latest,
    online: !!latest && now - latest.recordedAt.getTime() < 60_000,
    history: [...older.filter(({ recordedAt }) => !newestRange || recordedAt < newestRange), ...recent.toReversed()],
    changes,
    allocation: changes[0]?.allocation ?? latest?.sample.defaults,
  };
}
