CREATE TABLE "vps_project_work" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"binding_id" uuid NOT NULL,
	"task_id" uuid,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"path" text DEFAULT '' NOT NULL,
	"runner" text,
	"result" jsonb,
	"error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vps_project_work_task_binding_key" UNIQUE("task_id","binding_id")
);
--> statement-breakpoint
ALTER TABLE "vps_agent_workers" ADD COLUMN "workspace" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "vps_agent_workers" ADD COLUMN "project_work" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "vps_project_work" ADD CONSTRAINT "vps_project_work_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vps_project_work" ADD CONSTRAINT "vps_project_work_task_id_agent_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vps_project_work_owner_status_idx" ON "vps_project_work" USING btree ("owner_id","status","updated_at");