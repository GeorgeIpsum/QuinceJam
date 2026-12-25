CREATE TABLE "board_acl" (
	"board_id" uuid NOT NULL,
	"principal_type" "acl_principal_type" NOT NULL,
	"principal_id" uuid NOT NULL,
	"role" "board_role" NOT NULL,
	"granted_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "board_acl_board_id_principal_type_principal_id_pk" PRIMARY KEY("board_id","principal_type","principal_id")
);
--> statement-breakpoint
ALTER TABLE "board_acl" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "board_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"board_id" uuid NOT NULL,
	"label" text NOT NULL,
	"message" text,
	"frontiers" jsonb NOT NULL,
	"snapshot_key" text NOT NULL,
	"author_id" uuid NOT NULL,
	"parent_version_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "board_versions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "boards" (
	"id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"title" text NOT NULL,
	"slug" text NOT NULL,
	"created_by" uuid NOT NULL,
	"visibility" "board_visibility" DEFAULT 'private' NOT NULL,
	"room_mode" "room_mode" DEFAULT 'hosted' NOT NULL,
	"doc_codec" text DEFAULT 'loro-v1' NOT NULL,
	"doc_schema_version" integer DEFAULT 0 NOT NULL,
	"snapshot_key" text,
	"snapshot_seq" bigint DEFAULT 0 NOT NULL,
	"doc_frontiers" jsonb,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"thumbnail_key" text,
	"last_edited_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "boards" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "share_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"board_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"role" "share_link_role" NOT NULL,
	"password_hash" text,
	"allow_anonymous" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone,
	"max_uses" integer,
	"use_count" integer DEFAULT 0 NOT NULL,
	"created_by" uuid NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "share_links_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "share_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "board_acl" ADD CONSTRAINT "board_acl_board_id_boards_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."boards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_acl" ADD CONSTRAINT "board_acl_granted_by_user_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_versions" ADD CONSTRAINT "board_versions_board_id_boards_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."boards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_versions" ADD CONSTRAINT "board_versions_author_id_user_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_versions" ADD CONSTRAINT "board_versions_parent_version_id_board_versions_id_fk" FOREIGN KEY ("parent_version_id") REFERENCES "public"."board_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "boards" ADD CONSTRAINT "boards_workspace_id_workspace_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspace"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "boards" ADD CONSTRAINT "boards_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "share_links" ADD CONSTRAINT "share_links_board_id_boards_id_fk" FOREIGN KEY ("board_id") REFERENCES "public"."boards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "share_links" ADD CONSTRAINT "share_links_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "board_acl_principal_idx" ON "board_acl" USING btree ("principal_type","principal_id");--> statement-breakpoint
CREATE INDEX "board_versions_board_created_idx" ON "board_versions" USING btree ("board_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "boards_workspace_updated_idx" ON "boards" USING btree ("workspace_id","updated_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "share_links_board_id_idx" ON "share_links" USING btree ("board_id");--> statement-breakpoint
CREATE POLICY "board_acl_workspace_isolation" ON "board_acl" AS PERMISSIVE FOR ALL TO "app_user" USING (exists (select 1 from boards b where b.id = "board_acl"."board_id" and b.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)) WITH CHECK (exists (select 1 from boards b where b.id = "board_acl"."board_id" and b.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid));--> statement-breakpoint
CREATE POLICY "board_versions_workspace_isolation" ON "board_versions" AS PERMISSIVE FOR ALL TO "app_user" USING (exists (select 1 from boards b where b.id = "board_versions"."board_id" and b.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)) WITH CHECK (exists (select 1 from boards b where b.id = "board_versions"."board_id" and b.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid));--> statement-breakpoint
CREATE POLICY "boards_workspace_isolation" ON "boards" AS PERMISSIVE FOR ALL TO "app_user" USING ("boards"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("boards"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "share_links_workspace_isolation" ON "share_links" AS PERMISSIVE FOR ALL TO "app_user" USING (exists (select 1 from boards b where b.id = "share_links"."board_id" and b.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)) WITH CHECK (exists (select 1 from boards b where b.id = "share_links"."board_id" and b.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid));