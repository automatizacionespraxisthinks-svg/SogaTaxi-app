#!/usr/bin/env bash
#
# Respaldo diario de SOGATAXI: la base de la aplicación y, si se pide, n8n.
#
# Saca una copia completa de PostgreSQL, comprueba que se puede leer, la
# cifra si se le da una clave, la sube a un almacenamiento FUERA del servidor
# y borra las copias locales viejas. Si algo falla termina con error y, si se
# le dio a dónde, AVISA: un respaldo que falla en silencio es como no tenerlo.
#
# Los snapshots del proveedor no son un respaldo: viven en el mismo sitio que
# el servidor. Esto es lo que permite levantar la empresa en otro lado.
#
# De dónde saca la base (una de las dos):
#   RESPALDO_SERVICIO   nombre del servicio de la base en Dokploy/Swarm, p. ej.
#                       «sogataxi-database». El contenedor se busca en cada
#                       pasada: su nombre completo cambia con cada despliegue
#                       (03/12/2026). Usa el usuario y la base del contenedor.
#   DATABASE_URL        postgres://usuario:clave@host:puerto/base, con pg_dump
#                       instalado en el servidor (o PG_DUMP/PG_RESTORE).
#
# n8n (opcional; sus flujos y credenciales no están en la base de SOGATAXI):
#   RESPALDO_N8N_SERVICIO  servicio de la base PostgreSQL de n8n, igual que arriba.
#   RESPALDO_N8N_DIR       carpeta de datos de n8n en el servidor (el volumen de
#                          /home/node/.n8n). Lleva la clave con que n8n cifra
#                          las credenciales: sin ella, la copia de su base no
#                          sirve para recuperarlas.
#
# Avisos:
#   RESPALDO_AVISO_URL     se le hace POST con el motivo si algo falla (un tema
#                          de ntfy.sh en el celular, un webhook…).
#   RESPALDO_LATIDO_URL    se llama solo si todo salió bien (healthchecks.io o
#                          parecido): avisa también si el respaldo NO corrió.
#
# Lo demás:
#   RESPALDO_DIR      dónde dejar las copias locales        (./respaldos)
#   RESPALDO_DIAS     cuántos días se guardan en local      (14)
#   RESPALDO_REMOTO   destino de rclone, p. ej. b2:sogataxi-respaldos
#                     (sin esto la copia se queda SOLO en el servidor, y avisa)
#   RESPALDO_CLAVE    frase para cifrar las copias con gpg antes de subirlas
#   PG_DUMP / PG_RESTORE   cómo llamarlos con DATABASE_URL (pg_dump / pg_restore)
#
# Restaurar (en una base vacía):
#   pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" sogataxi-AAAAMMDD-HHMM.dump
# Si está cifrada, antes: gpg -d archivo.dump.gpg > archivo.dump
# La carpeta de n8n: tar -xzf n8n-datos-AAAAMMDD-HHMM.tar.gz -C <volumen>

set -euo pipefail

RESPALDO_DIR="${RESPALDO_DIR:-./respaldos}"
RESPALDO_DIAS="${RESPALDO_DIAS:-14}"
PG_DUMP="${PG_DUMP:-pg_dump}"
PG_RESTORE="${PG_RESTORE:-pg_restore}"
marca="$(date +%Y%m%d-%H%M)"
temporales=()

avisar_fallo() {
  local motivo="$1"
  echo "[respaldo] ERROR: $motivo" >&2
  if [ -n "${RESPALDO_AVISO_URL:-}" ]; then
    curl -fsS -m 20 -H 'Title: Respaldo de SOGATAXI fallido' -d "Respaldo de SOGATAXI ($(hostname), $marca): $motivo" \
      "$RESPALDO_AVISO_URL" >/dev/null || echo "[respaldo] Tampoco se pudo avisar a RESPALDO_AVISO_URL." >&2
  fi
}

al_salir() {
  local estado=$?
  for t in "${temporales[@]}"; do rm -f "$t"; done
  if [ "$estado" -ne 0 ] && [ -z "${YA_AVISADO:-}" ]; then
    avisar_fallo "terminó con error ($estado) cerca de la línea ${LINEA_DEL_ERROR:-?}"
  fi
}
trap 'LINEA_DEL_ERROR=$LINENO' ERR
trap al_salir EXIT

fallar() {
  avisar_fallo "$1"
  YA_AVISADO=1
  exit 1
}

# El contenedor que hoy sirve a un servicio de Swarm/Dokploy (vacío si no hay).
contenedor_de() {
  local servicio="$1" c
  c="$(docker ps -q --filter "label=com.docker.swarm.service.name=$servicio" | head -n1)"
  [ -n "$c" ] || c="$(docker ps -q --filter "name=$servicio" | head -n1)"
  echo "$c"
}

# Vuelca una base en formato propio de PostgreSQL (ya va comprimido).
# $1: contenedor (vacío = usar DATABASE_URL).
volcar() {
  if [ -n "$1" ]; then
    docker exec -i "$1" sh -c 'pg_dump --format=custom --no-owner --no-privileges -U "$POSTGRES_USER" -d "${POSTGRES_DB:-$POSTGRES_USER}"'
  else
    $PG_DUMP --format=custom --no-owner --no-privileges "$DATABASE_URL"
  fi
}

listar() {
  if [ -n "$1" ]; then
    docker exec -i "$1" pg_restore --list
  else
    $PG_RESTORE --list
  fi
}

# Cifra (si hay clave) y sube (si hay destino) un archivo ya escrito.
guardar() {
  local archivo="$1"
  if [ -n "${RESPALDO_CLAVE:-}" ]; then
    # La frase entra por un descriptor, no por la línea de órdenes: ahí la
    # vería cualquiera que liste los procesos.
    gpg --batch --yes --symmetric --cipher-algo AES256 --passphrase-fd 3 \
        --output "$archivo.gpg" "$archivo" 3<<<"$RESPALDO_CLAVE"
    rm -f "$archivo"
    archivo="$archivo.gpg"
    echo "[respaldo] Cifrada: $archivo"
  fi
  if [ -n "${RESPALDO_REMOTO:-}" ]; then
    rclone copy "$archivo" "$RESPALDO_REMOTO" --no-traverse || fallar "no se pudo subir $archivo a $RESPALDO_REMOTO"
    echo "[respaldo] Subida a $RESPALDO_REMOTO"
  fi
}

# Copia una base, comprueba que se puede leer y la guarda.
# $1: nombre del archivo, $2: servicio (vacío = DATABASE_URL), $3: mínimo de tablas.
respaldar_base() {
  local nombre="$1" servicio="$2" minimo="$3" contenedor=""
  local archivo="$RESPALDO_DIR/$nombre-$marca.dump"
  if [ -n "$servicio" ]; then
    contenedor="$(contenedor_de "$servicio")"
    [ -n "$contenedor" ] || fallar "no hay ningún contenedor corriendo del servicio «$servicio»"
  fi
  temporales+=("$archivo.tmp")
  echo "[respaldo] Copiando $nombre a $archivo"
  # A un temporal: un respaldo a medias nunca queda con nombre de respaldo bueno.
  volcar "$contenedor" > "$archivo.tmp" || fallar "pg_dump de $nombre falló"

  # Una copia que no se puede leer no es una copia: se comprueba antes de darla
  # por buena, y se cuentan las tablas para no guardar un archivo vacío.
  local tablas
  tablas="$(listar "$contenedor" < "$archivo.tmp" | grep -c ' TABLE DATA ' || true)"
  if [ "${tablas:-0}" -lt "$minimo" ]; then
    fallar "la copia de $nombre solo trae ${tablas:-0} tablas; no se guarda"
  fi
  mv "$archivo.tmp" "$archivo"
  echo "[respaldo] Copia legible de $nombre: $tablas tablas, $(du -h "$archivo" | cut -f1)"
  guardar "$archivo"
}

[ -n "${RESPALDO_SERVICIO:-}" ] || [ -n "${DATABASE_URL:-}" ] || fallar "falta RESPALDO_SERVICIO o DATABASE_URL"

mkdir -p "$RESPALDO_DIR"
# Solo el dueño lee las copias: llevan teléfonos de clientes.
chmod 700 "$RESPALDO_DIR" 2>/dev/null || true

respaldar_base sogataxi "${RESPALDO_SERVICIO:-}" 10

if [ -n "${RESPALDO_N8N_SERVICIO:-}" ]; then
  respaldar_base n8n "$RESPALDO_N8N_SERVICIO" 5
fi
if [ -n "${RESPALDO_N8N_DIR:-}" ]; then
  [ -d "$RESPALDO_N8N_DIR" ] || fallar "no existe la carpeta de n8n $RESPALDO_N8N_DIR"
  datos="$RESPALDO_DIR/n8n-datos-$marca.tar.gz"
  temporales+=("$datos.tmp")
  tar -czf "$datos.tmp" -C "$RESPALDO_N8N_DIR" . || fallar "no se pudo empacar la carpeta de n8n"
  mv "$datos.tmp" "$datos"
  echo "[respaldo] Carpeta de n8n: $(du -h "$datos" | cut -f1)"
  guardar "$datos"
fi

if [ -z "${RESPALDO_REMOTO:-}" ]; then
  echo "[respaldo] AVISO: sin RESPALDO_REMOTO las copias solo existen en este servidor." >&2
fi

# Las locales viejas se borran; las del almacenamiento remoto las gobierna
# su propia regla de retención.
find "$RESPALDO_DIR" \( -name 'sogataxi-*.dump*' -o -name 'n8n-*.dump*' -o -name 'n8n-datos-*.tar.gz*' \) -type f -mtime "+$RESPALDO_DIAS" -delete

if [ -n "${RESPALDO_LATIDO_URL:-}" ]; then
  curl -fsS -m 20 "$RESPALDO_LATIDO_URL" >/dev/null || echo "[respaldo] AVISO: no se pudo marcar el latido." >&2
fi
echo "[respaldo] Listo."
