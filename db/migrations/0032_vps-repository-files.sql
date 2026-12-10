ALTER TABLE "vps_github_repositories" ALTER COLUMN "profile_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "vps_agent_workers" ADD COLUMN "repository_files" boolean DEFAULT false NOT NULL;