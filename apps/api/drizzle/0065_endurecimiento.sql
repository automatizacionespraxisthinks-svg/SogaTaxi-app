ALTER TABLE "clientes_app" ADD COLUMN "visto_en" timestamp with time zone;
--> statement-breakpoint
-- La bitácora tampoco se puede vaciar de un golpe (24/12/2026): el disparador
-- de 0001 no se entera de un TRUNCATE.
DROP TRIGGER IF EXISTS audit_log_no_truncate ON "audit_log";
--> statement-breakpoint
CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON "audit_log"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_log_is_append_only();
