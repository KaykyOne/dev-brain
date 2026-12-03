CREATE TABLE "vps_task_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"runner" text NOT NULL,
	"status" "task_status" NOT NULL,
	"model" text,
	"usage" jsonb,
	"prompt_chars" integer,
	"log_tail" text,
	"error" text,
	"summary" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "vps_task_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"agent" "task_agent" NOT NULL,
	"model" text,
	"native_id" uuid,
	"status" text NOT NULL,
	"compacted_context" text,
	"legacy" boolean DEFAULT false NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_interaction_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "agent_task_messages" ADD COLUMN "vps_session_id" uuid;--> statement-breakpoint
ALTER TABLE "vps_task_runs" ADD CONSTRAINT "vps_task_runs_task_id_agent_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vps_task_runs" ADD CONSTRAINT "vps_task_runs_session_id_vps_task_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."vps_task_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vps_task_sessions" ADD CONSTRAINT "vps_task_sessions_task_id_agent_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vps_task_runs_task_idx" ON "vps_task_runs" USING btree ("task_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "vps_task_runs_running_key" ON "vps_task_runs" USING btree ("task_id") WHERE "vps_task_runs"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "vps_task_sessions_active_key" ON "vps_task_sessions" USING btree ("task_id") WHERE "vps_task_sessions"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "vps_task_sessions_compacting_key" ON "vps_task_sessions" USING btree ("task_id") WHERE "vps_task_sessions"."status" = 'compacting';--> statement-breakpoint
CREATE UNIQUE INDEX "vps_task_sessions_native_key" ON "vps_task_sessions" USING btree ("agent","native_id");--> statement-breakpoint
CREATE INDEX "vps_task_sessions_task_idx" ON "vps_task_sessions" USING btree ("task_id","created_at");--> statement-breakpoint
ALTER TABLE "agent_task_messages" ADD CONSTRAINT "agent_task_messages_vps_session_id_vps_task_sessions_id_fk" FOREIGN KEY ("vps_session_id") REFERENCES "public"."vps_task_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_task_messages_vps_session_idx" ON "agent_task_messages" USING btree ("vps_session_id","created_at");
--> statement-breakpoint
INSERT INTO vps_task_sessions (task_id, agent, model, status, legacy, created_at, last_interaction_at)
SELECT t.id, t.agent, t.exec_model, 'archived', true, t.created_at, coalesce(t.finished_at, t.started_at, t.created_at)
FROM agent_tasks t
WHERE t.destination = 'vps' AND (t.result_branch IS NOT NULL OR t.started_at IS NOT NULL OR t.finished_at IS NOT NULL
  OR EXISTS (SELECT 1 FROM agent_task_messages m WHERE m.task_id = t.id));
--> statement-breakpoint
UPDATE agent_task_messages m SET vps_session_id = s.id
FROM vps_task_sessions s WHERE s.legacy AND s.task_id = m.task_id;
--> statement-breakpoint
INSERT INTO agent_task_messages (task_id, vps_session_id, role, content, model, agent, created_at)
SELECT t.id, s.id, 'agent', coalesce(t.summary, t.error), t.exec_model, t.agent, coalesce(t.finished_at, t.created_at)
FROM agent_tasks t JOIN vps_task_sessions s ON s.task_id = t.id AND s.legacy
WHERE coalesce(t.summary, t.error) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agent_task_messages m WHERE m.task_id=t.id);
--> statement-breakpoint
INSERT INTO vps_task_runs (task_id, session_id, runner, status, model, log_tail, error, summary, started_at, finished_at)
SELECT t.id, s.id, coalesce(t.runner, 'legacy'), t.status, t.exec_model, t.log_tail, t.error, t.summary, t.started_at, t.finished_at
FROM agent_tasks t JOIN vps_task_sessions s ON s.task_id = t.id AND s.legacy
WHERE t.started_at IS NOT NULL AND t.finished_at IS NOT NULL AND t.status IN ('done', 'failed', 'cancelled');
--> statement-breakpoint
UPDATE agent_tasks t SET status='failed', finished_at=now(), error='Use Nova conversa com contexto para retomar esta tarefa antiga.'
WHERE t.destination='vps' AND t.status='queued' AND EXISTS (SELECT 1 FROM vps_task_sessions s WHERE s.task_id=t.id AND s.legacy);
