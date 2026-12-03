CREATE TABLE "vps_github_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"label" text NOT NULL,
	"login" text,
	"status" text NOT NULL,
	"device_code" text,
	"repositories" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"runner" text,
	"started_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "vps_github_repositories" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"repository" text NOT NULL,
	"branch" text NOT NULL,
	"status" text NOT NULL,
	"runner" text,
	CONSTRAINT "vps_github_repositories_id_unique" UNIQUE("id")
);
--> statement-breakpoint
ALTER TABLE "vps_github_profiles" ADD CONSTRAINT "vps_github_profiles_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vps_github_repositories" ADD CONSTRAINT "vps_github_repositories_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vps_github_repositories" ADD CONSTRAINT "vps_github_repositories_profile_id_vps_github_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."vps_github_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vps_github_profiles_owner_idx" ON "vps_github_profiles" USING btree ("owner_id");