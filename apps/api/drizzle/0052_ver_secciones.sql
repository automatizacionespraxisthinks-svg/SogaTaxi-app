-- Cada quien ve solo las secciones que su rol tiene habilitadas (03/12/2026).
-- Flota, Despacho y zonas, y Documentos pasan a pedir su permiso de «ver».
-- Los roles que ya existen los conservan, para que nadie pierda nada al
-- actualizar; el administrador se los quita a quien no deba verlas desde
-- Sistema · Roles. El rol administrador los tiene sin estar en la lista.
UPDATE "roles" SET "permissions" = "permissions" || '["flota.ver"]'::jsonb
 WHERE NOT jsonb_exists("permissions", 'flota.ver');
--> statement-breakpoint
UPDATE "roles" SET "permissions" = "permissions" || '["zonas.ver"]'::jsonb
 WHERE NOT jsonb_exists("permissions", 'zonas.ver');
--> statement-breakpoint
UPDATE "roles" SET "permissions" = "permissions" || '["documentos.ver"]'::jsonb
 WHERE NOT jsonb_exists("permissions", 'documentos.ver');
