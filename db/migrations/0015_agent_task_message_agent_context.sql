ALTER TABLE "agent_task_messages" ADD COLUMN "agent" "task_agent";--> statement-breakpoint
ALTER TABLE "agent_task_messages" ADD COLUMN "load_context" boolean DEFAULT false NOT NULL;