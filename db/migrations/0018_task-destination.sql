CREATE TYPE "public"."task_destination" AS ENUM('vscode', 'vps');--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "destination" "task_destination" DEFAULT 'vscode' NOT NULL;