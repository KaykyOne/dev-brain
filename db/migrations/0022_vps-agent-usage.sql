CREATE TABLE "vps_agent_usage" (
	"owner_id" uuid NOT NULL,
	"agent" "task_agent" NOT NULL,
	"request_id" uuid NOT NULL,
	"status" text NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"sample" jsonb,
	CONSTRAINT "vps_agent_usage_owner_id_agent_pk" PRIMARY KEY("owner_id","agent")
);
--> statement-breakpoint
ALTER TABLE "vps_agent_usage" ADD CONSTRAINT "vps_agent_usage_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;