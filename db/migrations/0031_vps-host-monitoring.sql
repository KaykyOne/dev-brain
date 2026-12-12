CREATE TABLE "vps_allocation_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"allocation" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vps_host_samples" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sample" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vps_allocation_changes" ADD CONSTRAINT "vps_allocation_changes_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vps_host_samples" ADD CONSTRAINT "vps_host_samples_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vps_allocation_owner_time_idx" ON "vps_allocation_changes" USING btree ("owner_id","changed_at");--> statement-breakpoint
CREATE INDEX "vps_host_samples_owner_time_idx" ON "vps_host_samples" USING btree ("owner_id","recorded_at");