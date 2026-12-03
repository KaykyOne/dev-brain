ALTER TABLE "agent_tasks" ADD COLUMN "pull_requests" jsonb;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "pr_request" jsonb;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "activity" jsonb;