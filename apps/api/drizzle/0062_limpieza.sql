ALTER TABLE "dispatch_settings" DROP COLUMN "rondas";--> statement-breakpoint
ALTER TABLE "dispatch_settings" DROP COLUMN "rondas_rurales";--> statement-breakpoint
ALTER TABLE "dispatch_settings" DROP COLUMN "lejanos_km";--> statement-breakpoint
ALTER TABLE "dispatch_settings" DROP COLUMN "lejanos_margen_km";--> statement-breakpoint
ALTER TABLE "zones" DROP COLUMN "waves";--> statement-breakpoint
ALTER TABLE "customers" DROP COLUMN "last_lat";--> statement-breakpoint
ALTER TABLE "customers" DROP COLUMN "last_lng";--> statement-breakpoint
ALTER TABLE "customers" DROP COLUMN "last_seen_at";--> statement-breakpoint
ALTER TABLE "rides" DROP COLUMN "fare_estimate";--> statement-breakpoint
ALTER TABLE "rides" DROP COLUMN "fare_rule_version";--> statement-breakpoint
ALTER TABLE "rides" DROP COLUMN "fare_final";--> statement-breakpoint
ALTER TABLE "rides" DROP COLUMN "chatwoot_conversation_id";--> statement-breakpoint
ALTER TABLE "waha_sessions" DROP COLUMN "messages_today";--> statement-breakpoint
DROP SEQUENCE "public"."ride_code_seq";--> statement-breakpoint
-- El despacho por turnos es el único desde la limpieza (12/12/2026): la clave
-- que elegía entre rondas y turnos ya no existe.
UPDATE "dispatch_settings" SET "turnos" = "turnos" - 'motor' WHERE "turnos" ? 'motor';