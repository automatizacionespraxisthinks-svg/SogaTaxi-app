ALTER TABLE "dispatch_settings" ADD COLUMN "rondas_rurales" jsonb;--> statement-breakpoint
ALTER TABLE "rides" ADD COLUMN "ambito" text DEFAULT 'urbano' NOT NULL;--> statement-breakpoint
-- Las carreras que ya existen (03/12/2026): rural si su zona es rural o vereda, o
-- si se ubicaron en el mapa y no cayeron en ninguna zona; el resto, casco
-- urbano. Las «sin ubicar» se quedan urbanas: su punto es el del pueblo.
UPDATE "rides" r SET "ambito" = 'rural'
 WHERE EXISTS (SELECT 1 FROM "zones" z WHERE z.id = r.zone_id AND z.kind IN ('rural', 'vereda'))
    OR (r.zone_id IS NULL AND r.pickup_source IS DISTINCT FROM 'sin_ubicar');
