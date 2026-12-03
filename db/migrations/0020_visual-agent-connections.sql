CREATE TABLE "vps_agent_connections" (
	"owner_id" uuid NOT NULL,
	"agent" "task_agent" NOT NULL,
	"id" uuid NOT NULL,
	"command" text NOT NULL,
	"status" text NOT NULL,
	"runner" text,
	"url" text,
	"device_code" text,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "vps_agent_connections_owner_id_agent_pk" PRIMARY KEY("owner_id","agent")
);
--> statement-breakpoint
ALTER TABLE "vps_agent_connections" ADD CONSTRAINT "vps_agent_connections_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;