CREATE TABLE "usage_events" (
	"id" bigint GENERATED ALWAYS AS IDENTITY,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid,
	"board_id" uuid,
	"feature_key" text NOT NULL,
	"qty" bigint NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"idempotency_key" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "usage_events_pkey" PRIMARY KEY ("id", "occurred_at"),
	CONSTRAINT "usage_events_idempotency_key" UNIQUE ("idempotency_key", "occurred_at")
) PARTITION BY RANGE ("occurred_at");
--> statement-breakpoint
CREATE INDEX "usage_events_workspace_occurred_idx" ON "usage_events" ("workspace_id", "occurred_at" DESC);
--> statement-breakpoint
SELECT partman.create_parent(p_parent_table := 'public.usage_events', p_control := 'occurred_at', p_interval := '1 month', p_premake := 4);
--> statement-breakpoint
UPDATE partman.part_config SET infinite_time_partitions = true WHERE parent_table = 'public.usage_events';
