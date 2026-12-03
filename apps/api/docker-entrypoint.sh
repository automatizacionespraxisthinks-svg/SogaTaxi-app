#!/bin/sh
set -e

# Arranque de la API en el VPS.
#
# Las migraciones se aplican antes de servir la primera petición, no a mano
# después: si el contenedor nuevo arranca contra un esquema viejo, lo que
# falla no es el despliegue sino la primera carrera que entre.
#
# Es seguro repetirlo. El migrador de Drizzle lleva su propia tabla de
# control, así que un reinicio no vuelve a aplicar nada. Todas las pendientes
# van juntas en UNA transacción: o entran todas o ninguna. Mientras corren,
# las tablas que tocan quedan bloqueadas hasta el final; por eso un
# despliegue con muchas migraciones se hace con poco tráfico.
#
# Ojo si algún día hay más de una réplica: dos contenedores arrancando a la
# vez migrarían a la vez. Con una sola réplica —que es el caso— no pasa.

echo "→ Aplicando migraciones…"
node dist/db/migrate.js

echo "→ Arrancando la API"
exec "$@"
