ALTER TABLE "projects" ADD COLUMN "vps_prompt" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "vps_agent_workers" ADD COLUMN "static_review" boolean DEFAULT false NOT NULL;