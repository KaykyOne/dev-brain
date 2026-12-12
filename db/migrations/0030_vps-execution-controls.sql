ALTER TABLE "agent_tasks" ADD COLUMN "vps_settings" jsonb;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "vps_settings" jsonb;--> statement-breakpoint
ALTER TABLE "vps_task_runs" ADD COLUMN "planning_usage" jsonb;--> statement-breakpoint
ALTER TABLE "vps_task_runs" ADD COLUMN "resource_samples" jsonb;--> statement-breakpoint
ALTER TABLE "vps_task_runs" ADD COLUMN "resource_limits" jsonb;
--> statement-breakpoint
WITH snapshots AS (
  SELECT r.id, r.usage,
    lag(r.usage) OVER (PARTITION BY r.session_id ORDER BY r.started_at, r.id) AS previous
  FROM vps_task_runs r JOIN vps_task_sessions s ON s.id=r.session_id
  WHERE s.agent='codex' AND r.usage IS NOT NULL
)
UPDATE vps_task_runs r SET usage = (
  SELECT jsonb_object_agg(entry.key, greatest(0, entry.value::bigint - coalesce((snapshots.previous->>entry.key)::bigint, 0)))
  FROM jsonb_each_text(snapshots.usage) entry
)
FROM snapshots
WHERE r.id=snapshots.id AND snapshots.previous IS NOT NULL
  AND (snapshots.usage->>'input')::bigint >= (snapshots.previous->>'input')::bigint;
