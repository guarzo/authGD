CREATE TYPE "public"."structure_fuel_alert_level" AS ENUM('low', 'critical', 'out');--> statement-breakpoint
ALTER TABLE "structure" ADD COLUMN "fuel_alert_sent_level" "structure_fuel_alert_level";--> statement-breakpoint
ALTER TABLE "structure" ADD COLUMN "fuel_alert_pending_level" "structure_fuel_alert_level";--> statement-breakpoint
ALTER TABLE "structure" ADD COLUMN "fuel_alert_sent_at" timestamp with time zone;