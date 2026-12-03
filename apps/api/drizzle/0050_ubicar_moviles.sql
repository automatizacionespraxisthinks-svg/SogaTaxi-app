-- «Ubicar un móvil» pide su propio permiso desde el 03/12/2026: dice dónde está
-- una persona, también fuera de turno. Se le da a los roles que ya pueden ver
-- recorridos, que es información del mismo tipo; a los demás se les da desde
-- Sistema · Roles. El administrador lo tiene sin estar en la lista.
UPDATE "roles" SET "permissions" = "permissions" || '["moviles.ubicar"]'::jsonb
 WHERE jsonb_exists("permissions", 'recorridos.ver') AND NOT jsonb_exists("permissions", 'moviles.ubicar');
