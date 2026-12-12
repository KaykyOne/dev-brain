import { ExecutionActivity, Task } from './types';

/** Eventos limitados e atualizações agrupadas: nenhuma escrita de estado por token do agente. */
export class ActivityReporter {
  private value: ExecutionActivity = { phase: 'preparing', detail: 'Preparando execução', updatedAt: Date.now(), phases: [], events: [] };
  private lastSent = 0;
  private pending?: NodeJS.Timeout;
  constructor(private readonly emit: (patch: Partial<Task>) => void) {}
  phase(phase: ExecutionActivity['phase'], detail: string): void {
    const now = Date.now();
    const last = this.value.phases.at(-1);
    if (last) last.durationMs = Math.max(0, now - last.startedAt);
    this.value.phase = phase;
    this.value.detail = detail;
    this.value.phases = [...this.value.phases.slice(-28), { phase, startedAt: now }];
    this.send(now);
  }
  event(kind: 'message' | 'tool' | 'error', text: string): void {
    const now = Date.now();
    const cleaned = text.replace(/\s+/g, ' ').trim().slice(0, 1000);
    if (!cleaned) return;
    this.value.events = [...this.value.events.slice(-39), { at: now, kind, text: cleaned }];
    this.value.detail = cleaned.slice(0, 500);
    this.value.updatedAt = now;
    if (now - this.lastSent >= 1000) this.send(now);
    else if (!this.pending) this.pending = setTimeout(() => this.send(Date.now()), 1000 - (now - this.lastSent));
  }
  private send(now: number): void {
    if (this.pending) clearTimeout(this.pending);
    this.pending = undefined;
    this.lastSent = now;
    this.value.updatedAt = now;
    this.emit({ activity: structuredClone(this.value) });
  }
}
