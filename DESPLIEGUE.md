# Despliegue en Dokploy

Guía para poner Tax Turístico en el VPS. Supone lo que ya tienes: un dominio
propio apuntando al servidor, y Dokploy sobre Docker Swarm con PostgreSQL y
Redis ya corriendo para otros servicios.

Las versiones del VPS son **PostgreSQL 18** y **Redis 8**, por delante de las
16 y 7 del documento de arquitectura. Comprobado contra esas versiones: las
migraciones aplican enteras, la exclusividad por índice parcial sigue siendo
atómica, la bitácora de solo inserción rechaza `UPDATE` y `DELETE` incluso
desde un superusuario, y BullMQ acepta Redis 8.

Son tres aplicaciones en Dokploy, las tres desde el mismo repositorio:

| Aplicación | Qué es | Subdominio |
| --- | --- | --- |
| `tax-api` | La API de NestJS | `api.TUDOMINIO` |
| `tax-panel` | El panel de oficina | `panel.TUDOMINIO` |
| `tax-conductor` | La PWA del conductor | `conductor.TUDOMINIO` |

### Aplicación, no Compose

Las tres se crean en Dokploy como **Application**, no como Compose. Compose
tiene sentido cuando varios contenedores forman una unidad: comparten
volúmenes, dependen del arranque del otro, se despliegan juntos o nunca.

Aquí no es el caso. Son tres piezas independientes con tres dominios, tres
`Dockerfile` y tres argumentos de construcción distintos, y la ventaja real
está en poder desplegarlas por separado: reconstruir el panel sin reiniciar la
API, revertir una sola, o volver a desplegar el conductor sin que la API
vuelva a pasar por sus migraciones. Con Compose, cada cambio mueve el conjunto.

Además, los dominios y los argumentos de construcción se configuran en la
propia interfaz de Dokploy. En Compose habría que escribir a mano las
etiquetas de Traefik de cada servicio, que es más trabajo y más sitios donde
equivocarse.

**Despliégalas de una en una.** Cada construcción instala el monorepo entero,
y tres a la vez en un VPS modesto pueden agotar la memoria y morir a mitad.
Empieza por `tax-api`, comprueba `/ready`, y solo entonces sigue.

**Por qué tres subdominios del mismo dominio y no dominios distintos:** la
sesión del panel va en una cookie `SameSite=Lax`. Entre subdominios del mismo
dominio el navegador la considera «mismo sitio» y la manda; desde un dominio
distinto no la mandaría y nadie podría entrar. Si cambias este esquema, hay
que tocar la cookie.

---

## 0. Antes de tocar Dokploy

### 0.1 Sube los archivos de despliegue

Los `Dockerfile` son nuevos. Sin ellos Dokploy no tiene nada que construir:

```bash
git add -A && git commit -m "Añade Dockerfiles y configuración de despliegue" && git push
```

### 0.2 Apunta el DNS al VPS

Tres registros `A` hacia la IP del servidor:

```
api.TUDOMINIO        A    <IP del VPS>
panel.TUDOMINIO      A    <IP del VPS>
conductor.TUDOMINIO  A    <IP del VPS>
```

Hazlo ya: Let's Encrypt comprueba el DNS al emitir el certificado, y la
propagación puede tardar. Si llegas a Dokploy antes de que resuelva, el
certificado falla y hay que reintentarlo.

### 0.3 Crea la base y el usuario en PostgreSQL

Entra al servidor por SSH y abre `psql` como superusuario. Las contraseñas
están en `apps/api/.env.produccion.local`, que **no** está en el repositorio.

```sql
CREATE USER tax WITH PASSWORD 'LA_DE_PGPASSWORD_TAX';
CREATE DATABASE tax OWNER tax;
```

Eso es todo: no hacen falta extensiones. Las migraciones crean el esquema
entero —tablas, índices, secuencias, funciones y el disparador de la bitácora—
al arrancar el contenedor, y los identificadores los genera la aplicación, no
la base.

**El usuario `tax` solo puede tocar la base `tax`.** No le des superusuario:
si algún día la API se ve comprometida, el daño se queda en su propia base y
no alcanza a n8n ni a lo demás que vive en ese PostgreSQL.

### 0.4 Prepara Redis

Tax Turístico comparte la instancia de Redis con otros servicios del VPS, pero
**no crea usuario**: usa el usuario por defecto y se separa con una base
lógica propia y un prefijo de claves.

No hay nada que ejecutar aquí. La separación se configura en la URL de la
aplicación, en el paso siguiente:

```
REDIS_URL=redis://default:CONTRASEÑA@tax-turistico-waha-db-lrgghu:6379/1
REDIS_PREFIX=tax:
```

El `/1` es el índice de base lógica.

**La contraseña es obligatoria** si el Redis la tiene puesta, y el de Dokploy
la tiene. Esto despista: `redis-cli` **dentro** del contenedor funciona sin
pedirla, porque Dokploy le deja la variable `REDISCLI_AUTH` y `redis-cli` la
usa sola. Desde fuera no hay tal ayuda y la API se queda así, reintentando sin
parar:

```
ReplyError: NOAUTH HELLO must be called with the client already authenticated
```

Para sacarla:

```bash
docker ps --format "{{.Names}}" | grep waha-db | head -1 | xargs -I{} docker exec {} env | grep -iE "password|auth"
```

Si la contraseña lleva `@`, `/`, `:`, `#` o `?`, hay que codificarla para la
URL (`@` → `%40`, y así) o la URL se parte por donde no debe. Comprobado con BullMQ 6 e ioredis 6: las
claves aterrizan en la base 1 y la 0 queda intacta.

**Por qué no una ACL, que sería más estricta.** Porque en una instancia de
Redis arrancada sin fichero de configuración —como la que despliega Dokploy—
`ACL SAVE` y `CONFIG REWRITE` fallan los dos: el usuario existiría solo en
memoria y desaparecería en el primer reinicio, dejando a la API sin conectar
de madrugada y sin aviso. Una separación que no sobrevive a un reinicio es
peor que ninguna, porque da una falsa sensación de aislamiento.

**Lo que esto no te da.** A diferencia de Postgres, donde el usuario `tax` no
alcanza la base de n8n, aquí no hay barrera: quien entre al Redis ve y borra
todo, también tus colas. Se acepta porque está en la red interna del Swarm y,
sobre todo, porque **la verdad no vive en Redis**: las carreras, el outbox, las
claves de idempotencia y la bitácora están en Postgres. Si este Redis se
vacía, el barrido del outbox recupera los eventos pendientes y las posiciones
se rehacen en diez segundos. Se pierden temporizadores de oleada en vuelo, no
datos.

Si algún día hace falta aislamiento de verdad, la salida no es la ACL: es
darle a Tax Turístico su propia instancia de Redis.

### 0.5 Comprueba la política de memoria

Esto sí hay que mirarlo, y es la única condición que puede invalidar lo
anterior:

```bash
docker exec CONTENEDOR_REDIS redis-cli CONFIG GET maxmemory-policy
docker exec CONTENEDOR_REDIS redis-cli CONFIG GET maxmemory
```

Tienen que decir `noeviction` y `0`, que son los valores por defecto de Redis.

**Si devuelve otra política** —`allkeys-lru` o parecida—, no compartas esta
instancia: Redis puede descartar claves cuando le falte memoria, y las que
descarte pueden ser trabajos de BullMQ, es decir carreras que nunca se
despachan. Y sin fichero de configuración tampoco podrías corregirlo de forma
duradera. En ese caso, Redis propio.

---

## 1. La API (`tax-api`)

En Dokploy: **Create Application** → nombre `tax-api`.

### Source

| Campo | Valor |
| --- | --- |
| Provider | GitHub |
| Repository | `automatizacionespraxisthinks-svg/Tax_Turistico_WebApp` |
| Branch | `main` |

### Build

| Campo | Valor |
| --- | --- |
| Build Type | **Dockerfile** |
| Docker File | `apps/api/Dockerfile` |
| Build Path / Context | `/` |

El contexto es la raíz, **no** `apps/api`. Es un monorepo: la API importa
`@tax/shared`, que vive en `packages/`, y el `pnpm-lock.yaml` está en la raíz.

**Este es el error número uno al desplegar esto.** Si Dokploy deja vacío el
campo del contexto, usa la carpeta del Dockerfile y la construcción muere así:

```
ERR_PNPM_NO_LOCKFILE  Cannot install with "frozen-lockfile"
because pnpm-lock.yaml is absent
```

Se reconoce antes incluso de llegar ahí, mirando la línea
`transferring context` del log: tiene que rondar los **4 MB** (el repositorio
entero). Si dice unos 500 kB, está mandando solo `apps/api` y va a fallar.
Rellena el campo de contexto con `.` explícitamente, aunque parezca que el
valor por defecto ya es ese.

### Environment

Pega esto y reemplaza lo que está en mayúsculas. Las cinco primeras salen de
`apps/api/.env.produccion.local`:

```
NODE_ENV=production
PORT=3000
LOG_LEVEL=info

DATABASE_URL=postgres://tax:PGPASSWORD_TAX@tax-turistico-database-ja1hse:5432/tax
DATABASE_POOL_MAX=10

REDIS_URL=redis://default:CONTRASEÑA@tax-turistico-waha-db-lrgghu:6379/1
REDIS_PREFIX=tax:

SESSION_SECRET=...
ENCRYPTION_KEY=...
SESSION_TTL_HOURS=12

VAPID_PUBLIC_KEY=...
VAPID_PRIVATE_KEY=...
VAPID_SUBJECT=mailto:soporte@TUDOMINIO

GOOGLE_GEOCODING_API_KEY=...

# Monitor de las líneas de WhatsApp: ver la nota de abajo.
WAHA_URL=http://NOMBRE-DEL-SERVICIO-WAHA:3000
WAHA_API_KEY=...

PUBLIC_ORIGINS=https://panel.TUDOMINIO,https://conductor.TUDOMINIO

# Usuarios activos a la vez, de cualquier rol menos administrador.
MAX_OPERADORES=5

# Minutos a bordo antes de poder finalizar (0 lo desactiva, 120 es el máximo;
# la PWA lo recibe al abrir, sin recompilarla), y días que se guarda la foto
# del lugar.
MIN_DURACION_CARRERA_MIN=10
PHOTO_RETENTION_DAYS=30

POSITION_MAX_AGE_SECONDS=60
ARRIVAL_RADIUS_METERS=150
# Minutos que se insiste con un aviso al cliente (reemplaza a OUTBOX_MAX_ATTEMPTS).
OUTBOX_MAX_AGE_MINUTES=30

# Cada cuánto manda la PWA su posición (el ritmo del mapa del panel) y cada
# cuánto se guarda en el histórico. Son dos cosas distintas: acelerar el envío
# no engorda la base.
POSITION_REPORT_RIDE_SECONDS=2
POSITION_REPORT_IDLE_SECONDS=2
POSITION_SAMPLE_RIDE_SECONDS=10
POSITION_SAMPLE_IDLE_SECONDS=30
POSITION_SAMPLE_DISTANCE_METERS=20

POSITION_RETENTION_DAYS=3650
POSITION_PURGE_BATCH=5000
POSITION_PURGE_PAUSE_MS=2000
POSITION_PURGE_MAX_ROWS=2000000
POSITION_PURGE_CRON=0 4 * * *
PURGE_TIMEZONE=America/Bogota
```

Las que no salen aquí (búsqueda hasta que el cliente cancele, reenvío de
avisos, n8n, mensajes, versión del APK, `TRUST_PROXY`…) están con su valor de
fábrica y su explicación en `PUESTA-EN-MARCHA.md`, Paso 3.

Tres cosas que se equivocan siempre:

- **Los anfitriones son nombres de servicio de Swarm**, no `localhost` ni el
  nombre del contenedor. Dentro del contenedor, `localhost` es el propio
  contenedor; y el nombre que sale en `docker ps`
  —`tax-turistico-database-ja1hse.1.abc123…`— es el de la **tarea**, que
  cambia en cada despliegue. El que resuelve siempre es el del servicio, el
  que lista `docker service ls`. Ambos servicios y la aplicación tienen que
  estar en la red `dokploy-network`.
- **`PUBLIC_ORIGINS`** sin barra final y con `https://`. Si no coincide
  exactamente con lo que el navegador manda, el panel recibe un error de CORS
  y no carga.
- **`OLEADA_FINAL_A_TODOS` ya no existe** (26/11/2026). Era una ronda de prueba
  que avisaba a toda la flota y hacía cruzar la ciudad. Si sigue puesta en el
  entorno, la API la ignora; se puede borrar.
- **Despacho por cercanía** (26/11/2026). No depende de la zona ni de
  variables de entorno: se ajusta en el panel, en *Zonas → Despacho por
  cercanía*, y se guarda en la tabla `dispatch_settings` (la crea la
  migración 0029; vacía, valen los valores de fábrica). Tres rondas avisan a
  **todos** los taxis disponibles a 1 km, luego hasta 2 km y luego hasta 3 km,
  y se la lleva el primero que acepta. Si en las tres no hubo ningún taxi a
  quien avisar —una vereda, la madrugada—, se avisa a los más cercanos que
  haya (hasta 3, a una distancia parecida a la del primero, y en cada
  reintento se suman los siguientes), hasta 40 km; si sí hubo y nadie aceptó,
  la carrera se relanza cerca. Un taxi que lleva más de 30 minutos sin
  reportar su ubicación no recibe ofertas.
  Los barrios y las veredas solo sirven para las estadísticas. Un conductor en pausa no la recibe, y quien rechazó la
  carrera tampoco.
- **`GOOGLE_GEOCODING_API_KEY`** convierte las direcciones que el cliente
  escribe por WhatsApp en coordenadas. Necesita la API de Geocoding
  habilitada en el proyecto de Google. **Es opcional**: sin ella la API no
  adivina direcciones y exige que la carrera llegue con coordenadas, así que
  el agente tendrá que pedirle la ubicación al cliente en todos los casos.
  Conviene restringirla por IP a la del VPS. **Si falta, toda dirección
  escrita queda «sin ubicar»** y se despacha desde el punto de partida: es lo
  primero que hay que mirar si las carreras con dirección aparecen en la
  zona equivocada. Para saber si funciona, en el panel, arriba junto a las
  líneas de WhatsApp: «Direcciones · Google» en verde es que sí; «sin
  Google» es que falta la clave; en rojo, con letrero, es que Google la
  rechaza (al tocarlo sale su mensaje y el botón «Probar ahora»). En los
  registros de la API, al arrancar: «Geocodificador ENCENDIDO», «APAGADO» o
  «SIN SERVICIO», y en cada carrera de dónde salió el punto de recogida.
- **`WAHA_URL`** enciende el monitor de las líneas de WhatsApp: cada minuto
  le pregunta a WAHA por sus sesiones y, si una deja de atender, suena una
  alerta en el panel, queda un letrero rojo arriba hasta que vuelva y sale el
  evento `waha.line_down` hacia n8n. Es el nombre del **servicio** de WAHA en
  la red interna (`docker service ls | grep waha`) con su puerto, que por
  defecto es el 3000; no hace falta publicarlo en internet. **`WAHA_API_KEY`**
  es la clave en texto plano que WAHA exige en `X-Api-Key`, la misma que usa
  Chatwoot para hablarle. Sin `WAHA_URL` el monitor no arranca y *Sistema*
  lo dice; antes la página prometía «revisión cada minuto» sin que nada
  revisara.
- **`ENCRYPTION_KEY`** cifra el secreto TOTP de cada operador. Si la pierdes o
  la cambias, nadie de la oficina puede entrar y hay que volver a dar de alta
  el segundo factor de todos. Guárdala en el gestor de contraseñas antes de
  seguir.

### Domains

| Campo | Valor |
| --- | --- |
| Host | `api.TUDOMINIO` |
| Container Port | `3000` |
| HTTPS | sí, Let's Encrypt |

### Despliega

**Deploy**. Mira los logs: deben aparecer `→ Aplicando migraciones…`,
`Migraciones al día.` y después las rutas que registra Nest. La primera vez
tarda varios minutos porque construye el monorepo entero.

Cuando termine:

```bash
curl https://api.TUDOMINIO/health
curl https://api.TUDOMINIO/ready
```

`/health` dice que el proceso vive. **`/ready` es el que importa**: comprueba
de verdad PostgreSQL y Redis. Si devuelve `"postgres": false` o
`"redis": false`, el problema está en las URL de conexión del paso anterior,
no en la aplicación.

---

## 2. El panel (`tax-panel`)

**Create Application** → `tax-panel`. Mismo repositorio y rama.

### Build

| Campo | Valor |
| --- | --- |
| Build Type | **Dockerfile** |
| Docker File | `apps/admin/Dockerfile` |
| Build Path / Context | `/` |

### Build Arguments

```
VITE_API_BASE=https://api.TUDOMINIO
```

**Esto es un argumento de construcción, no una variable de entorno.** Vite
incrusta las `VITE_*` dentro del JavaScript al compilar. Si lo pones en
Environment, el panel se construirá apuntando a `localhost:3000` y no
funcionará. Y si algún día cambias el dominio de la API, hay que **reconstruir**,
no solo reiniciar.

### Domains

| Campo | Valor |
| --- | --- |
| Host | `panel.TUDOMINIO` |
| Container Port | `80` |
| HTTPS | sí |

---

## 3. La PWA del conductor (`tax-conductor`)

Igual que el panel, cambiando:

| Campo | Valor |
| --- | --- |
| Docker File | `apps/driver/Dockerfile` |
| Build Argument | `VITE_API_BASE=https://api.TUDOMINIO` |
| Host | `conductor.TUDOMINIO` |
| Container Port | `80` |

**HTTPS no es opcional aquí.** Sin él no hay service worker, y sin service
worker no hay Web Push: los conductores solo verían las ofertas con la
aplicación abierta en pantalla.

### Cómo la instalan los conductores

La aplicación se ofrece a sí misma, distinto en cada sistema:

- **Android**: aparece un botón «Instalar aplicación» en la pantalla de
  acceso. Para que Chrome lo permita, el manifiesto necesita iconos **PNG** de
  192 y 512; con solo SVG el evento de instalación no se dispara nunca y no
  hay botón. Los genera `apps/driver/scripts/generar-iconos.mjs`.
- **iPhone**: no existe nada programático, así que la pantalla explica los tres
  toques (Compartir → Añadir a pantalla de inicio → abrirla desde el icono).

**En iPhone instalar no es opcional**: Web Push solo funciona con la
aplicación en la pantalla de inicio (iOS 16.4+). Un conductor que la use desde
Safari no recibirá ofertas con el teléfono bloqueado, y la oleada 1 dura 45
segundos.

Dile a los conductores de iPhone que **la instalen antes de entrar**: la
aplicación instalada tiene su propio almacenamiento, separado del de Safari,
así que quien entre primero en el navegador tendrá que escribir su código otra
vez dentro. La pantalla ya lo advierte.

---

## 4. Primer arranque

### 4.1 Siembra las zonas

La base está vacía: sin zonas no hay dónde despachar. Desde el terminal del
contenedor `tax-api` en Dokploy:

```bash
node dist/cli/sembrar-produccion.js
```

Crea la zona provisional de Sogamoso (el casco urbano, «Centro») con su factor de tortuosidad y sus oleadas. Es
idempotente: repetirlo no duplica nada. Ya no siembra tarifas: el sistema no
maneja precios.

Las zonas son círculos, guardados como polígonos de 64 lados. Si la base se
sembró cuando todavía eran rectángulos, la migración `0014_zonas_circulares`
las cambia sola al desplegar; solo toca las que siguen siendo el rectángulo de
la siembra.

> **No ejecutes `dist/db/seed.js` aquí.** Ese es el sembrado de desarrollo y
> además de las zonas crea cinco conductores de mentira **con el código de acceso
> `SG4821`**, un usuario de oficina con la contraseña
> `desarrollo-no-usar-en-produccion` y tres líneas de WhatsApp inventadas.
> Cualquiera que haya leído el repositorio podría entrar como conductor y
> aceptar carreras. Los dos comparten las zonas (`db/datos-base.ts`),
> así que no hay riesgo de que se desincronicen.

### 4.2 Crea el usuario de la oficina

```bash
node dist/cli/crear-usuario.js ana@TUDOMINIO "Ana Gómez" administrador
```

El primero tiene que ser un administrador, y se crea así, desde el terminal.
Los demás, también otros administradores, se crean desde el panel. El usuario
puede ser un correo o un nombre de usuario corto (`ana.gomez`); el tercer
argumento es la clave de un rol (`administrador`, `operador` o uno creado en
el panel).

Imprime una contraseña **temporal** una sola vez: caduca a las 72 horas y, al
entrar con ella, el panel obliga a cambiarla antes de nada. En la base solo
queda el hash Argon2.

El segundo factor no se activa aquí a propósito: lo da de alta la propia
persona al entrar, justo después de cambiar la contraseña, escaneando el QR
con su teléfono. Así el secreto TOTP nunca pasa por las manos de quien crea la
cuenta.

### 4.2.0 Los usuarios y sus roles, desde el panel

Con el administrador dentro, el resto se crea en *Sistema › Usuarios › Nuevo
usuario*: nombre, usuario (correo o nombre corto) y rol. El panel enseña la
contraseña temporal una sola vez, con un botón que copia un mensaje listo para
mandárselo por WhatsApp: la dirección del panel, el usuario, la contraseña y
cuándo caduca.

Qué puede hacer cada rol se ve y se cambia en *Sistema › Roles y permisos*.
Ver la operación es de todos; los permisos son lo que se puede cambiar
(despachar, cancelar, suspender conductores, zonas…) y lo que se ve aparte
(reportes, auditoría). La migración 0018 deja `administrador` con todo y
`operador` con lo mismo que tenía antes de que hubiera roles editables, así
que desplegar no le cambia nada a nadie.

Dar un rol distinto del de operador, cambiar el rol de alguien o tocar los
permisos de un rol pide **el código de la aplicación de autenticación** de
quien lo hace, aunque ya tenga la sesión abierta: un computador desatendido
no basta para hacerse administrador. Además nadie puede dar permisos que su
rol no tiene, nadie se cambia su propio rol y siempre queda un administrador
activo.

Al entrar, el operador pasa por dos pantallas antes del panel: elegir su
contraseña y activar el segundo factor. No son avisos de la interfaz: hasta
cambiar la temporal, el servidor responde `PASSWORD_CHANGE_REQUIRED` a todo
salvo al propio cambio; y hasta activar el segundo factor, `TOTP_SETUP_REQUIRED`.
El orden importa: quien creó la cuenta conoce la temporal, y si el segundo
factor fuera primero podría adelantarse y dar de alta su propio teléfono.

Caben **cinco usuarios activos** sin contar administradores
(`MAX_OPERADORES`). Para dar de alta a otro
con el cupo lleno, se desactiva a quien ya no esté en la oficina: deja de poder
entrar en el acto y sus sesiones se cierran, pero no se borra, porque su
nombre sigue en la bitácora y en las carreras que despachó.

### 4.2.1 Si pierdes la contraseña

La contraseña **no se puede recuperar**: en la base solo vive su hash Argon2.
Lo que sí se puede, desde el terminal del contenedor, es ver qué usuarios hay
y generar una nueva.

```bash
node dist/cli/usuarios.js
```

Lista correo, nombre, rol, si tiene segundo factor activo y el último acceso.
El correo no es secreto; la contraseña no aparece por ninguna parte.

```bash
node dist/cli/usuarios.js ana@TUDOMINIO
```

Genera una contraseña temporal y la imprime una vez: al entrar habrá que
cambiarla. **Conserva el segundo factor**, así que seguirás necesitando el
código de tu aplicación o uno de tus códigos de respaldo. Lo mismo hace
*Reiniciar contraseña* en *Sistema › Usuarios*.

Si además perdiste el teléfono y los códigos de respaldo:

```bash
node dist/cli/usuarios.js ana@TUDOMINIO --reiniciar-segundo-factor
```

Eso desactiva el segundo factor y borra los códigos de respaldo viejos: al
entrar tendrás que darlo de alta otra vez desde cero. Úsalo solo en ese caso,
porque deja la cuenta un rato protegida por contraseña a secas.

Las dos operaciones quedan en la bitácora como «Terminal del servidor».

### 4.3 Da de alta el segundo factor

Entra a `https://panel.TUDOMINIO`. Como la cuenta aún no tiene segundo factor,
el panel no te deja pasar de la pantalla de alta: escanea el QR con tu
aplicación de autenticación, escribe el código y **guarda los diez códigos de
respaldo**. No se vuelven a mostrar.

Esto no es un aviso de la interfaz: el servidor responde `TOTP_SETUP_REQUIRED`
a todo lo demás hasta que el alta esté hecha.

### 4.4 Da de alta los conductores

Sin esto nadie puede entrar a la PWA: el sembrado de producción no crea
conductores a propósito.

**Todos de una vez, desde el listado maestro** (el Excel «Listado Maestro»
de la empresa, hoja «Taxis»). El script crea los móviles con su ficha y su
propietario, los conductores y relevadores con su licencia, y quién maneja
cada móvil. Por defecto **simula**: hace todo, lo deshace e informa.

Desde tu computador, sube el Excel al VPS y pásaselo al contenedor por la
entrada estándar (el `-`), sin copiarlo dentro:

```bash
scp "Listado Maestro.xlsx" root@tu-vps:/root/listado.xlsx
ssh root@tu-vps
# Dokploy llama al contenedor «tax-turistico-api-…» y le cambia el sufijo en
# cada despliegue: se busca por nombre en vez de copiarlo.
API=$(docker ps --filter name=tax-turistico-api -q | head -1)
docker exec -i "$API" node dist/cli/importar-listado-maestro.js - < /root/listado.xlsx
```

Se ejecuta **en el VPS, no dentro del contenedor**: el `<` lo resuelve la
consola donde se escribe, y el Excel está en el VPS. Desde la consola del
contenedor (`docker exec -it … sh`) sale «Permission denied», porque allí
`/root` es otra carpeta y el usuario de la app no puede leerla. Va con `-i` y
sin `-t`: con `-t` el archivo llega estropeado.

Lee el informe: cuántos móviles y conductores crearía, quién queda sin
celular, los avisos del Excel. Si está bien, repítelo con `--aplicar`; los
PIN de los nuevos salen en pantalla **una sola vez**, y con `--pines` además
en un CSV dentro del contenedor, que sacas y borras:

```bash
docker exec -i "$API" node dist/cli/importar-listado-maestro.js - --aplicar --pines=/tmp/pines.csv < /root/listado.xlsx
docker cp "$API":/tmp/pines.csv ./pines.csv && docker exec "$API" rm /tmp/pines.csv
rm /root/listado.xlsx   # lleva cédulas: no lo dejes en el servidor
```

- Los códigos son consecutivos desde **101** (`--desde=` cambia el inicio) y
  se saltan los ya usados. Son de la persona, no del taxi: si cambia de
  móvil, conserva el suyo. El número interno del móvil va aparte y llega a
  n8n en `ride.assigned` como `data.driver.movil`.
- **Se puede repetir con el Excel de cada mes.** Al móvil se le reconoce por
  su número interno y a la persona por la huella de su cédula: lo que ya
  está se actualiza (celular, licencia, propietario, quién maneja qué), y
  nadie pierde su código ni su PIN.
- Lo que está en la base y ya no en el Excel solo se informa. Con
  `--desactivar-ausentes` se desactiva: hazlo cuando estés seguro de que no
  falta una fila por error.
- Un número interno o una placa repetidos en el Excel detienen la carga.
- Las cédulas se guardan cifradas; la bitácora registra la carga con códigos
  y números internos, nunca cédulas ni PIN.

**O con un script SQL, desde un cliente de PostgreSQL** (DBeaver, pgAdmin,
psql), sin entrar al contenedor. Se genera en tu computador a partir del
Excel:

```bash
node dist/cli/generar-sql-listado-maestro.js "Listado Maestro.xlsx" carga.sql
```

El `.sql` hace lo mismo que el comando de arriba, en una sola transacción:
en la línea marcada con `>>>` se pega la `ENCRYPTION_KEY` de tax-api (con ella
Postgres calcula la huella de cada cédula), se ejecuta entero contra la base
`tax`, y al final muestra el resumen, los PIN de los nuevos y lo que está en
la base pero no en el Excel. Para probar, se cambia el `commit;` final por
`rollback;`. Diferencias con el comando:

- Los PIN se sortean y se pasan por Argon2 al generar el archivo, porque
  Postgres no tiene Argon2: **el `.sql` trae los PIN**, y se borra al
  entregarlos.
- La cédula cifrada queda vacía, porque Postgres no cifra con AES-GCM como la
  app. La huella basta para reconocer a cada persona; si luego se corre una
  vez el comando `importar-listado-maestro --aplicar`, completa las cédulas
  cifradas de los conductores y de los propietarios.
- La entrada de la bitácora la escribe el propio script, con el mismo
  encadenado de hashes que la API.

**Uno por uno**, para un conductor que entra a mitad de mes:

```bash
node dist/cli/crear-conductor.js 101 "Jairo Pérez" +573118889900 UBP472 sedan
```

El último argumento es `sedan`, `hatchback`, `camioneta` o `van`. Crea también el vehículo
si esa placa no existía. Imprime un código de acceso de seis caracteres **una sola vez**.

Dáselo al conductor por un canal distinto del que usa para su código: el
código circula entre compañeros y la placa es pública, así que el código de
acceso es lo único que de verdad autentica (§8.1). El conductor entra con su
cédula y ese código de seis caracteres; el PIN viejo de cuatro dígitos ya no
abre la aplicación. Tras varios intentos fallidos el acceso se pausa 15
minutos, y la sesión se cierra sola a los 15 días sin abrir turno
(`DRIVER_SESSION_IDLE_DAYS`).

La relación conductor-vehículo es por turno, no fija (§6): puede abrir turno
con cualquier placa dada de alta, no solo con la suya. El vínculo del listado
maestro (conductor o relevador de un móvil) es lo que ve la oficina en
*Flota*; no restringe con qué taxi se abre turno, salvo que el móvil esté
inactivo.

### 4.4.1 Carga el catálogo de lugares

Las señas («frente al hospital», «la terminal») solo se reconocen si el lugar
está en el catálogo. Se agregan uno a uno en *Zonas › Catálogo de lugares*, o
muchos de una vez desde un GeoJSON de puntos, con `nombre` y `alias`:

```bash
node dist/cli/generar-sql-lugares.js puntos.geojson carga-lugares.sql
```

El SQL se ejecuta entero en la base «tax», como el del listado maestro, y
cumple las reglas del panel: cada lugar entra en la zona donde cae y con su
tipo, ningún nombre ni palabra clave se repite, y **lo que cae fuera de toda
zona no se carga** (allí no se despacha). Al final dice qué pasó con cada uno.
Se puede volver a ejecutar: lo que ya está se actualiza. Para probar sin
guardar, se cambia el COMMIT del final por ROLLBACK.

### 4.5 Emite la clave de API para n8n

Desde el terminal del contenedor `tax-api` en Dokploy:

```bash
node dist/cli/crear-clave-api.js n8n rides:write rides:read
```

Los dos ámbitos hacen falta: `rides:write` para crear carreras y `rides:read`
para consultarlas. Con uno solo, n8n recibe un `403` al leer.

El secreto se imprime **una sola vez** y en la base solo queda su hash:
cópialo directo a las credenciales de n8n.

---

## 5. Comprobaciones finales

- `https://api.TUDOMINIO/ready` → `ok: true`, postgres y redis en `true`.
- En el panel, *Sistema › Estado*: cada servicio se comprueba de verdad en
  cada consulta y dice qué vio —eventos a n8n atascados o en cola muerta, la
  clave de API que usa n8n y su antigüedad—.
  Las líneas de WhatsApp aparecen en menos de un minuto, con el número que
  tiene vinculado cada sesión. Si una pide el QR, se escanea desde el panel
  de WAHA.
- El panel carga, entras con contraseña + código, y el mapa de Sogamoso se ve.
- En la PWA, abre turno con un conductor de prueba: debe pedir permiso de
  notificaciones y de ubicación.
- Crea una carrera desde n8n con la clave de API y comprueba que la oferta
  llega al teléfono.
- A la mañana siguiente, mira la bitácora: si había posiciones caducadas,
  debe haber una entrada `Borrado por retención`.

---

## Lo que falta y conviene saber

- **Copias de seguridad.** Configúralas antes de que haya datos reales, con
  `scripts/respaldo.sh` (§5): copia la base de SOGATAXI y la de n8n, comprueba
  que se pueden leer, las saca del servidor y avisa si algo falla. La
  bitácora es de solo inserción, pero eso no la protege de perder el disco.
- **Una sola réplica.** Las migraciones se aplican al arrancar el contenedor.
  Con dos réplicas arrancando a la vez, migrarían a la vez. Si algún día
  escalas, saca las migraciones a un paso previo.
- **El `ENCRYPTION_KEY` y las claves VAPID son irremplazables en caliente.**
  Cambiar el VAPID invalida todas las suscripciones de push y los conductores
  tienen que volver a activarlas; cambiar el `ENCRYPTION_KEY` deja a la
  oficina fuera.
- **Avisar al equipo técnico de una línea caída** es cosa de n8n. La API
  manda `waha.line_down` y `waha.line_up` al mismo webhook que los eventos de
  carrera, sin `rideId` y con un `data.message` ya redactado («Se cayó la
  línea «principal» (+57…): pide escanear el QR otra vez»). El flujo de
  avisos al cliente los deja pasar de largo; para que lleguen a alguien hace
  falta una rama que los filtre y los mande por el canal que se quiera. Sin
  ella, la alerta del panel funciona igual.
- **Avisos al cliente con plazo (migración `0049_plazo_de_los_avisos`).**
  Antes, un aviso hacia n8n se rendía al décimo intento, unos 17 minutos: si
  n8n o Chatwoot caían más que eso, el cliente no recibía «va en camino» ni
  «ya llegó». Ahora se reintenta a 1, 2, 4… segundos y luego cada minuto
  durante `OUTBOX_MAX_AGE_MINUTES` (30 de fábrica), y pasado ese plazo se
  descarta: un «va en camino» que llega una hora tarde confunde. Los avisos
  viejos que estuvieran en cola al desplegar se descartan solos, sin mandarse.
  Los descartados quedan como fallidos, con el motivo «Vencido…», y se pueden
  reenviar. `OUTBOX_MAX_ATTEMPTS` ya no se usa: se puede quitar de Dokploy.
- **Decisiones del 03/12/2026 (migraciones `0050_ubicar_moviles` y
  `0051_sin_tabla_de_tarifas`):**
  - «Ubicar móvil» pide el permiso nuevo **Ubicar móviles** (Flota). La
    migración se lo da a los roles que ya podían ver recorridos; a los demás
    se les da en Sistema · Roles. Cada consulta queda en la bitácora, esté el
    conductor en turno o no.
  - Se borra la tabla `fare_rules`, que nada usaba. Si en producción tenía
    filas, quedan en el respaldo de antes de desplegar.
  - Se quitaron rutas que nada llamaba: el QR de WAHA, `GET
    /v1/admin/system`, `GET /v1/admin/drivers/:id/shift`, `PATCH
    /v1/admin/rides/:id/address` (la de n8n, `PATCH /v1/rides/:id/address`,
    sigue) y `GET /v1/zones`.
  - Una vereda escrita que no está en el catálogo ya no sale desde la plaza:
    la API responde `MISSING_LOCATION` y el agente le pide al cliente la
    ubicación de WhatsApp. Una dirección urbana sin ubicar sí sale desde la
    plaza, como antes. Las veredas que se agreguen en Zonas · Lugares se
    reconocen solas.
  - Las reservas se lanzan solas aunque vayan tarde (la API estuvo caída):
    antes, pasados 15 minutos, se quedaban esperando a la oficina. La que
    sale con más de 15 minutos de atraso deja un aviso en el panel
    («Reserva … lanzada con N min de retraso»), y la que a 5 minutos de su hora sigue sin
    taxi avisa una vez («Reserva sin taxi») y suena. El sistema la sigue
    buscando solo en los dos casos.
  - Todos los avisos del panel (letreros rojos y avisos de esquina) se
    quitan solos a los 4 segundos; con el ratón encima esperan. Lo pendiente
    sigue en su sección (Carreras, Reservas, Sistema).
  - Cada APK publicado es obligatorio: ver la nota de la versión en
    `PUESTA-EN-MARCHA.md`, «Actualizar una instalación en marcha».
- **Recorridos empacados (migraciones `0047_recorridos_empacados` y
  `0048_indice_por_turno`).** Crean la tabla `driver_tracks` y un índice por
  turno en `driver_positions`. Desde ahí, cada diez minutos la API pasa el
  recorrido de los turnos cerrados a una fila por turno: unos 3 bytes por
  lectura en lugar de 181. Lo que ya hubiera guardado se empaca solo, en
  tandas de 200 turnos; el registro muestra «Recorridos empacados» con lo que
  hizo y «No se pudo empacar…» si un turno falla (queda suelto y se reintenta).
  Nada que configurar. Detalle en `apps/api/README.md`.
- **La migración `0009_monitor_de_lineas` borra las tres líneas inventadas**
  que dejaba el sembrado de desarrollo (`line-1`, `line-2`, `line-3`, con sus
  números de mentira). Si se quedaran, el monitor no las encontraría en WAHA y
  alertaría de la caída de dos líneas que nunca existieron. Las de verdad las
  escribe el monitor.
- **Sin precios, el flujo del agente de n8n cambia.** `POST /v1/quotes` ya
  no existe: en el flujo «Agente de carreras» hay que borrar la herramienta
  `cotizar_tarifa` y la sección «LA TARIFA» del prompt. Si se quedan, el agente
  intentará cotizar, recibirá un 404 y no sabrá qué decirle al cliente.
- **Lo que n8n recibe y puede mandar desde la migración `0012_fotos_y_sin_tarifas`:**
  - `ride.assigned` trae `data.driver` con `code`, `name`, `plate` y
    `vehicleType`, y `GET /v1/rides/:id` trae lo mismo en `driver`: con eso se
    arma el «ya va en camino» con código y placa.
  - La foto del lugar: `pickupPhotoUrl` al crear la carrera (el `data_url` del
    adjunto de Chatwoot), o después `POST /v1/rides/:id/photo` con la imagen
    como cuerpo (`content-type: image/jpeg`, «n8n Binary File» en el nodo HTTP
    Request) o con `{ "url": "…" }`. Hasta 5 MB; JPEG, PNG o WebP.
  - Ningún evento lleva ya `fareEstimate` ni `fareFinal`.
  - Los botones «Ir con Maps» e «Ir con Waze» de la PWA salen de lo que n8n
    ya manda: `pickup.text` (la nomenclatura), `pickup.reference` y, si el
    cliente compartió su ubicación, `pickup.point`. No hay que mandar enlaces
    ni la precisión: la API sabe si el punto es la ubicación compartida, una
    dirección geocodificada o una sin ubicar, y la PWA avisa al conductor en
    los dos últimos casos. Al destino solo hay botones si llega
    `dropoff.point`.
- **Reportes cambió de endpoints (migración `0013_marcas_de_prueba`).** El
  tablero se pide entero a `GET /v1/reports/dashboard` y sus opciones a
  `GET /v1/reports/filters`; ya no existen `summary`, `rides-by-hour`,
  `assignment-times`, `demand-by-zone` ni `automation-rate`. Solo los usaba el
  panel, así que no hay que tocar n8n. La migración añade `es_prueba` a
  `customers` y a `drivers`, en falso: hasta que alguien marque un teléfono o
  una cuenta de conductor, «No incluir pruebas» no deja nada fuera.
- **`MIN_DURACION_CARRERA_MIN`** (10 por defecto): minutos con el pasajero a
  bordo antes de poder finalizar. **`PHOTO_RETENTION_DAYS`** (30): cuánto se
  guarda la foto del lugar; se borra con la purga de madrugada.
- **El conductor puede cancelar (migración `0020_cancelacion_del_conductor`).**
  Añade `cancelled_by` y `cancel_code` a `rides` y llena `cancelled_by` de las
  canceladas viejas desde la bitácora; no hay que hacer nada a mano. Cuando
  cancela el conductor, `ride.cancelled` llega a n8n con `data.cancelledBy:
  "driver"`, `data.code` (la clave del motivo) y `data.reason` (el motivo en
  palabras). El flujo de avisos solo distingue hoy si la canceló el cliente:
  en este caso le manda al cliente el aviso genérico de cancelación. Si se
  quiere otro mensaje («el conductor tuvo un imprevisto, ¿le buscamos otro
  taxi?»), hace falta una rama que mire `cancelledBy`.
- **Las exportaciones no necesitan volumen.** Los Excel y PDF se guardan en
  la tabla `report_exports` (migración `0011_exportaciones`) y se borran solos
  a los siete días. Llevan nombres y teléfonos de clientes, así que viajan con
  las copias de la base, como el resto de los datos. Las librerías nuevas
  (`exceljs`, `pdfkit`) están en `pnpm-lock.yaml`: sin él, el
  `--frozen-lockfile` del Dockerfile rechaza el despliegue.
- **Borra `apps/api/.env.produccion.local`** de tu máquina cuando los secretos
  estén en Dokploy y en el gestor de contraseñas de la empresa.

## 5. Respaldo diario de la base

Los snapshots del proveedor viven en el mismo sitio que el servidor: si se
pierde la cuenta o la máquina, se pierden con ella. `scripts/respaldo.sh`
saca una copia completa, comprueba que se puede leer (y que trae tablas), la
cifra, la sube a un almacenamiento fuera del servidor y **avisa si algo
falla**: un respaldo que falla en silencio es como no tenerlo.

1. Instalar en el VPS `rclone` y `gpg`, y configurar un destino de rclone
   (`rclone config`) en otro proveedor: Backblaze B2, Cloudflare R2 o
   similar. Copiar el script a `/usr/local/bin/sogataxi-respaldo.sh` (el
   repositorio no queda en el servidor: Dokploy lo clona para construir) y
   darle `chmod 700`.
2. Guardar las variables en un archivo que solo lea root (`chmod 600`), por
   ejemplo `/etc/sogataxi-respaldo.env`:

   ```
   # La base: el nombre del servicio en Dokploy, no el del contenedor. El
   # contenedor se busca en cada pasada, porque cambia con cada despliegue.
   RESPALDO_SERVICIO=NOMBRE_DEL_SERVICIO_POSTGRES

   # n8n: sus flujos y credenciales no están en la base de SOGATAXI.
   RESPALDO_N8N_SERVICIO=NOMBRE_DEL_SERVICIO_POSTGRES_DE_N8N
   RESPALDO_N8N_DIR=/ruta/del/volumen/de/n8n

   RESPALDO_DIR=/var/respaldos/sogataxi
   RESPALDO_REMOTO=b2:sogataxi-respaldos
   RESPALDO_CLAVE=una-frase-larga-guardada-fuera-del-servidor

   # Avisos: a dónde avisar si falla, y un latido que avisa si NO corrió.
   RESPALDO_AVISO_URL=https://ntfy.sh/UN-TEMA-DIFICIL-DE-ADIVINAR
   RESPALDO_LATIDO_URL=https://hc-ping.com/EL-UUID-DEL-CHEQUEO
   ```

   - Sin `RESPALDO_SERVICIO` el script usa `DATABASE_URL` con un `pg_dump`
     instalado en el servidor (o lo que digan `PG_DUMP` y `PG_RESTORE`).
   - `RESPALDO_N8N_DIR` es la carpeta del volumen montado en
     `/home/node/.n8n`. Guarda la clave con que n8n cifra sus credenciales: sin
     ella, la copia de la base de n8n no sirve para recuperarlas. Si n8n usa
     SQLite en vez de PostgreSQL, basta con esta carpeta.
   - `RESPALDO_AVISO_URL` recibe un POST con el motivo del fallo; con
     [ntfy](https://ntfy.sh) llega como notificación al celular de quien se
     suscriba al tema. `RESPALDO_LATIDO_URL` se llama solo si todo salió bien:
     un servicio como healthchecks.io avisa cuando pasa un día sin latido, que
     es justo el caso que el aviso no cubre (el cron no corrió, el servidor
     estaba apagado).

3. Programarlo de madrugada (`crontab -e` de root), después de la purga de
   posiciones de las 4:00:

   ```
   30 4 * * * set -a; . /etc/sogataxi-respaldo.env; set +a; /usr/local/bin/sogataxi-respaldo.sh >> /var/log/sogataxi-respaldo.log 2>&1
   ```

4. Correrlo una vez a mano y mirar el registro: tiene que decir «Copia legible
   de sogataxi: N tablas», «Subida a …» y «Listo.».
5. **Probar la restauración una vez**, en una base vacía, antes de fiarse:

   ```
   gpg -d sogataxi-AAAAMMDD-HHMM.dump.gpg > copia.dump
   pg_restore --no-owner -d postgres://.../base_de_prueba copia.dump
   ```

La frase de `RESPALDO_CLAVE` tiene que estar guardada también fuera del
servidor: sin ella las copias cifradas no se pueden abrir.

Las copias locales de más de `RESPALDO_DIAS` (14) se borran solas; las del
almacenamiento remoto las gobierna la regla de retención que se le ponga allá.

Comprobado en desarrollo (03/12/2026): la copia desde el contenedor buscado
por su servicio, la lectura (39 tablas), el fallo cuando el servicio no
existe (termina con error) y el aviso, que llega una sola vez. Antes se había
probado la restauración en una base vacía. **No se han probado aquí** el
cifrado con gpg, la subida con rclone ni las copias de n8n: hay que mirarlas
en el servidor en el paso 4.

## 6. La app Android del conductor

- Firma y publicación de versiones: `apps/conductor-android/README.md`.
- En el entorno de la API (`tax-api`), al publicar un APK:

  ```
  APP_ANDROID_VERSION_CODE=20
  APP_ANDROID_VERSION_NAME=0.8.6
  APP_ANDROID_URL=https://conductor.tu-dominio/sogataxi-conductor.apk
  ```

  En producción el enlace tiene que ser HTTPS o la API no arranca.

## 7. La aplicación del cliente (`tax-cliente`)

Es una página instalable (Android y iPhone), aparte de la del conductor. Va
**después** de la API: necesita la migración `0064_app_del_cliente`, que corre
sola al arrancar.

1. **DNS:** registro `A` de `pedir.TUDOMINIO` hacia el VPS.
2. **API, en Environment:** agregar `https://pedir.TUDOMINIO` al final de
   `PUBLIC_ORIGINS`, separado por coma, y los números que verá el cliente:

   ```
   OFICINA_WHATSAPP=573001234567
   OFICINA_TELEFONO=573001234567
   ```

   Sin ellos se usa el de la línea de WhatsApp registrada. Se quitan borrando
   la línea, no dejándola vacía. Volver a desplegar la API.
3. **Create Application** `tax-cliente`: mismo repositorio y rama, Build Type
   Dockerfile, Docker File `apps/cliente/Dockerfile`, contexto `.`
4. **Build-time Arguments:** `VITE_API_BASE=https://api.TUDOMINIO`
5. **Domains:** `pedir.TUDOMINIO`, puerto 80, HTTPS con Let's Encrypt. Sin
   HTTPS no hay ubicación ni avisos.

Las carreras entran con la línea «Aplicación». El celular no se comprueba: si
alguien hace pedidos falsos, se bloquea desde la ficha de la carrera.
