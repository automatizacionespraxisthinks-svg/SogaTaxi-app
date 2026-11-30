-- 30/11/2026: el tope sin ubicación baja de 30 a 20 minutos, y pasado ese
-- tiempo se cierra el turno. Solo se cambia si seguía en el valor de fábrica.
UPDATE "dispatch_settings" SET "posicion_maxima_min" = 20 WHERE "posicion_maxima_min" = 30;
