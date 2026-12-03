ALTER TABLE "agent_tasks" ADD COLUMN "vps_workspace" jsonb;--> statement-breakpoint
ALTER TABLE "vps_agent_workers" ADD COLUMN "follow_ups" boolean DEFAULT false NOT NULL;