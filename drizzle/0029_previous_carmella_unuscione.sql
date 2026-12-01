CREATE TABLE "pg_boss_migration" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"phase" text NOT NULL,
	"source_schema" text DEFAULT 'pgboss' NOT NULL,
	"target_schema" text DEFAULT 'pgboss_v48' NOT NULL,
	"source_version" integer,
	"target_version" integer,
	"source_fingerprint" text,
	"receipt" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pg_boss_migration_singleton_ck" CHECK ("pg_boss_migration"."id" = 1),
	CONSTRAINT "pg_boss_migration_phase_ck" CHECK ("pg_boss_migration"."phase" IN ('copy_committed', 'supervision_started', 'supervision_committed', 'cutover_ready', 'rollback_committed'))
);
--> statement-breakpoint
CREATE TABLE "pg_boss_migration_job" (
	"source_id" uuid NOT NULL,
	"origin_kind" text NOT NULL,
	"source_name" text NOT NULL,
	"source_state" text NOT NULL,
	"target_id" uuid,
	"target_name" text,
	"classification" text NOT NULL,
	"copied_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "pg_boss_migration_job_source_id_origin_kind_pk" PRIMARY KEY("source_id","origin_kind"),
	CONSTRAINT "pg_boss_migration_job_kind_ck" CHECK ("pg_boss_migration_job"."origin_kind" IN ('ordinary', 'send-it'))
);
