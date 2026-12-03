CREATE TABLE "vps_agent_workers" (
	"owner_id" uuid PRIMARY KEY NOT NULL,
	"agents" jsonb NOT NULL,
	"projects" jsonb NOT NULL,
	"heartbeat_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vps_agent_workers" ADD CONSTRAINT "vps_agent_workers_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;