CREATE TABLE "vps_workspace_files" (
	"project_id" uuid NOT NULL,
	"path" text NOT NULL,
	"content" "bytea" NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vps_workspace_files_project_id_path_pk" PRIMARY KEY("project_id","path")
);
--> statement-breakpoint
ALTER TABLE "vps_github_repositories" DROP CONSTRAINT "vps_github_repositories_id_unique";--> statement-breakpoint
ALTER TABLE "vps_github_repositories" DROP CONSTRAINT "vps_github_repositories_pkey";--> statement-breakpoint
ALTER TABLE "vps_github_repositories" ADD PRIMARY KEY ("id");--> statement-breakpoint
ALTER TABLE "vps_github_repositories" ADD COLUMN "folder" text;--> statement-breakpoint
UPDATE "vps_github_repositories"
SET "folder" = left(
  CASE WHEN split_part("repository", '/', 2) ~ '^[A-Za-z0-9]'
    THEN lower(split_part("repository", '/', 2))
    ELSE 'repo-' || lower(split_part("repository", '/', 2))
  END, 80
);--> statement-breakpoint
ALTER TABLE "vps_github_repositories" ALTER COLUMN "folder" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "vps_workspace_files" ADD CONSTRAINT "vps_workspace_files_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vps_github_repositories" ADD CONSTRAINT "vps_github_project_folder_key" UNIQUE("project_id","folder");