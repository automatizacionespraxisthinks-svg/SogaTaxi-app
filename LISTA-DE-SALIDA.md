# Lista de salida de SOGATAXI

Lo que falta fuera del código para abrir el servicio con conductores. Va en
orden: cada paso supone hecho el anterior. Escrita el 03/12/2026, cuando
GitHub tenía la versión con migraciones hasta la `0038` y este computador
hasta la `0052`.

Las guías de detalle son `PUESTA-EN-MARCHA.md` (valores de este servidor),
`DESPLIEGUE.md` §5 (respaldo) y `flujos-n8n/sogataxi/LEEME.md` (n8n).

Hacerlo en un horario sin operación, mejor a media mañana o media tarde. La
purga corre a las 4:00 y el respaldo a las 4:30.

---

## 1. En este computador: subir el código

- [ ] Commit y push a `main` de todo lo pendiente (unos 310 archivos:
      cambiados, nuevos y borrados). Entre ellos van las migraciones
      `0039` a `0052` con sus `meta/*_snapshot.json`, y el APK 0.8.6 en
      `apps/driver/public/sogataxi-conductor.apk`.
- APK 0.8.6 (código 20), compilado el 04/12: firma
  `3b1d59a5…2ce0b5` (la clave de siempre); SHA-256 del archivo
  `59336A4F…EBC43AF5`. Si el archivo que se sube no da esa huella, no es
  el revisado. Respecto de la 0.8.5: la vibración de la oferta va como
  alarma y sale al instante, el turno vuelve solo al prender el celular o
  al actualizar la app, y los mensajes de la oficina que llegan al
  reconectar suenan.
- `PROMPT-AUDITORIA-PREPRODUCCION.md` no se sube (decidido el 03/12): está
  en `.gitignore`. Los usuarios de prueba viven solo en la base local, no
  en el código.
- [ ] Comprobar después: `git status` sin nada pendiente.

Revisado otra vez el 03/12 en la tarde, con los grupos A y B ya hechos: no se sube ningún secreto. Están ignorados `apps/api/.env`,
`keystore.properties`, `local.properties`, `mfa-dev.local` y los
certificados locales. La carpeta `flujos-n8n` está fuera del repositorio a
propósito.

## 2. Servidor, antes de desplegar

Por SSH al servidor (`176.126.87.23`).

**Respaldo instalado y probado**
- [ ] Instalar `scripts/respaldo.sh` como dice `DESPLIEGUE.md` §5, con los
      valores de `PUESTA-EN-MARCHA.md` Paso 7.
- [ ] Crear el tema privado de ntfy: un nombre largo y al azar, porque
      quien lo adivine lee los avisos. Instalar la app ntfy en el celular y
      suscribirse. Ese tema es para el respaldo (`RESPALDO_AVISO_URL`).
      Las alertas de n8n van por Telegram (paso 7).
- [ ] Correrlo a mano y ver «Listo.». Comprobar que el archivo quedó
      también fuera del servidor y que se puede leer:
      `pg_restore --list ARCHIVO | head`.
- [ ] Anotar el nombre de ese respaldo: es el punto de retorno.

**Actualizaciones de seguridad** (Ubuntu tenía 3 pendientes y pedía reinicio)
- [ ] `sudo apt update && sudo apt upgrade -y`
- [ ] Si existe `/var/run/reboot-required`: `sudo reboot`. Al volver,
      comprobar en Dokploy que todos los servicios están arriba y que
      `https://api.sogataxi.praxisia.org/ready` responde `ok: true`.
- [ ] Ver que las de seguridad se instalen solas en adelante:
      `systemctl is-enabled unattended-upgrades` debe decir `enabled`.

**Rotación de los registros de Docker.** Sin ella, los registros de la API
llenan el disco con los meses.
- [ ] Mirar si ya está: `cat /etc/docker/daemon.json`. Si ya trae
      `log-opts` con `max-size`, saltar al último punto.
- [ ] Si no existe el archivo, crearlo con esto. Si existe con otras
      cosas, agregar solo estas dos claves sin borrar las demás:

      ```json
      {
        "log-driver": "json-file",
        "log-opts": { "max-size": "50m", "max-file": "5" }
      }
      ```

- [ ] `sudo systemctl restart docker`. Se cortan todos los servicios unos
      segundos: hacerlo junto con el reinicio de arriba.
- [ ] Solo aplica a contenedores nuevos: queda puesto al desplegar cada
      servicio en los pasos siguientes. Comprobar después del paso 4:
      `docker inspect $(docker ps -q -f name=sogataxi-api) --format '{{.HostConfig.LogConfig}}'`
      debe mostrar `max-size:50m`.

**Para poder volver atrás**
- [ ] En Dokploy, anotar el despliegue actual de `sogataxi-api`,
      `sogataxi-panel` y `sogataxi-conductor`.
- [ ] Copiar en el gestor de contraseñas las variables actuales de
      `sogataxi-api`.

## 3. Variables de `sogataxi-api`

En Dokploy, pestaña *Environment*:

- [ ] `POSITION_RETENTION_DAYS=3650` (10 años).
- [ ] `OUTBOX_MAX_AGE_MINUTES=30` (añadir).
- [ ] Borrar `OUTBOX_MAX_ATTEMPTS`: ya no se usa.
- [ ] `APP_ANDROID_URL=https://conductor.sogataxi.praxisia.org/sogataxi-conductor.apk`
- [ ] **Todavía no** cambiar `APP_ANDROID_VERSION_CODE` ni
      `APP_ANDROID_VERSION_NAME`: van en el paso 5.
- [ ] Si n8n ya está montado: que `N8N_WEBHOOK_URL` y `N8N_WEBHOOK_SECRET`
      estén puestas, y el secreto igual al `secretoEventos` de «Avisos al
      cliente».

## 4. Desplegar la API

- [ ] Desplegar `sogataxi-api`, sola, a una hora de poco movimiento: las
      14 migraciones van en una sola transacción y, mientras corren, la API
      vieja se queda esperando en carreras y posiciones. Antes, en el
      servidor, mirar cuántas posiciones hay:
      `select count(*) from driver_positions;` (con millones, tarda más).
- [ ] En los registros: «Migraciones al día.». Aplica de la `0039` a la
      `0052` de una vez. Si una falla, la API no arranca: volver al
      despliegue anterior.
- [ ] `https://api.sogataxi.praxisia.org/ready` → `ok: true`, postgres y
      redis en `true`. Si algo falla responde 503.
- [ ] A los pocos minutos sale «Recorridos empacados».

## 5. Desplegar conductor y panel, y obligar la versión 0.8.6

- [ ] Desplegar `sogataxi-conductor` (PWA y APK).
- [ ] Comprobar que el APK baja: abrir
      `https://conductor.sogataxi.praxisia.org/sogataxi-conductor.apk`
      desde el navegador.
- [ ] **Recién ahora**, en las variables de la API:
      `APP_ANDROID_VERSION_CODE=20` y `APP_ANDROID_VERSION_NAME=0.8.6`.
      Volver a desplegar `sogataxi-api`. Desde ese momento, un Android con
      una versión más vieja no deja abrir turno hasta actualizar.
- [ ] Desplegar `sogataxi-panel`.

## 6. Datos a mano

- [ ] **Veredas:** correr `apps/api/datos/carga-veredas.sql` contra la base
      `sogataxi`. Primero con `ROLLBACK` en la última línea, leer el
      resultado, y luego con `COMMIT`. Las instrucciones están en la
      cabecera del archivo. Deben salir los 25 lugares; se ven en *Zonas ·
      Lugares*.
- [ ] **Cédulas de los conductores:** necesitan la cédula para entrar.
      Con el Excel de la empresa:
      1. Copiarlo al contenedor:
         `docker cp archivo.xlsx $(docker ps -q -f name=sogataxi-api):/tmp/c.xlsx`
      2. Dentro del contenedor (`cd /app/apps/api`), primero solo mirar:
         `node dist/cli/completar-cedulas.js /tmp/c.xlsx`, y luego con
         `--detalle`.
      3. Si cuadra, guardar con `--aplicar`.
      4. Borrar `/tmp/c.xlsx` del contenedor y la copia del servidor.

      Las que no coincidan sin duda quedan para cargarlas a mano en la
      ficha.
- [ ] **Códigos de acceso:** en *Flota*, en la ficha de cada conductor,
      generar su código de 6 caracteres y entregárselo en persona o por
      su WhatsApp. No mandarlo en un grupo.

## 7. n8n

Todo está en `flujos-n8n/sogataxi/LEEME.md`, «Orden para ponerlos en
marcha». En resumen:

- [ ] Exportar los flujos actuales: son la vuelta atrás.
- [ ] Importar los tres de `corregidos/`: Atención y pedidos de carreras,
      Avisos al cliente, y el nuevo **Alertas de error**.
- [ ] En el `Config` de Atención: `secretoChatwoot`, el mismo que se pone
      en el webhook de Chatwoot. Sin él, cualquiera que conozca la
      dirección puede crear carreras.
- [x] Alertas de error por Telegram (04/12): bot @Alertas_taxisbot,
      credencial `SogaTaxi Telegram`, llegan al chat privado con el bot.
- [ ] En Atención y en Avisos: *Settings* → *Error workflow* → Alertas de
      error.
- [ ] Activar Alertas, luego Avisos y por último Atención.
- [ ] Probar que la alerta llega a Telegram (paso 8 del LEEME).
- [ ] Conversación de prueba por WhatsApp. Tres pedidos: dirección del
      casco, ubicación compartida en una vereda y «vereda X + referencia».
      Luego cancelar uno. Deben llegar «va en camino», «ya llegó» y
      «gracias». En *Sistema*, la cola de n8n sin nada pendiente.

No hace falta limpiar la cola de avisos viejos. La API descarta sola, sin
mandarlos, los que tengan más de 30 minutos, y quedan en la lista de
fallidos de *Sistema*.

## 8. Monitor externo

Para enterarse si la API se cae aunque nadie esté mirando el panel.

- [ ] Crear una cuenta gratuita en un vigilante de páginas
      (UptimeRobot u otro).
- [ ] Monitor HTTP(s) a `https://api.sogataxi.praxisia.org/ready`, cada
      5 minutos. Avisa cuando la respuesta no es 200.
- [ ] Alertas a la app del celular y al correo.
- [ ] Probarlo: en Dokploy, parar un momento `sogataxi-api` y ver que
      llega el aviso. Volver a arrancarla.

## 9. Prueba real con teléfonos

Con un conductor de prueba y uno real de confianza.

**Android con el APK 0.8.6**
- [ ] Instalar desde `https://conductor.sogataxi.praxisia.org/sogataxi-conductor.apk`
      (pide permitir apps de esta fuente).
- [ ] Entrar con cédula y código.
- [ ] Dar los permisos: ubicación «todo el tiempo», notificaciones y sin
      ahorro de batería.
- [ ] Abrir turno, recibir una oferta con la pantalla apagada y aceptarla.
      Con el teléfono en silencio también debe vibrar.
- [ ] Con el turno abierto, apagar y prender el celular: en uno o dos
      minutos vuelve la notificación «En turno» sin abrir la app.
- [ ] Marcar «llegué», empezar y finalizar.
- [ ] Mandar y recibir un mensaje con la oficina.
- [ ] Pausar y volver.
- [ ] En el panel, ver el recorrido de esa carrera.
- [ ] Solo con el conductor de prueba: aceptar una carrera y cancelarla con
      «Otro motivo». Debe salir el aviso «Estás suspendido» con
      «Entendido», y la pantalla «Suspendido hasta las…» sin botón para
      volver. Para no esperar los 30 minutos: en el panel, en su ficha,
      «Levantar». En menos de un minuto el teléfono pasa solo a «Esperando
      carrera».

**iPhone con la PWA**
- [ ] Abrir `https://conductor.sogataxi.praxisia.org` en Safari →
      Compartir → «Agregar a inicio».
- [ ] Hacer la misma vuelta que en Android.
- [ ] Ver que llegan los avisos de oferta con la app en segundo plano.

**Panel**
- [ ] Cada persona de la oficina entra, cambia la contraseña si es
      temporal y da de alta el segundo factor. En *Sistema · Usuarios*,
      la columna «Segundo factor» debe quedar en «Activo» para todos.
- [ ] En *Sistema · Conexiones*, «Avisos al cliente que no salieron» debe
      decir «Todos los avisos salieron» después de la prueba de n8n.

## 10. Avisar antes de salir

Borradores para mandar por el canal de siempre. Ajustarlos a gusto.

**A la oficina**

> Desde [fecha], el panel de SOGATAXI pide un segundo paso al entrar.
> Instalen en su celular Google Authenticator (o Aegis o Microsoft
> Authenticator). La primera vez que entren, el panel les muestra un código
> QR: lo escanean con esa aplicación y escriben los 6 números que aparecen.
> Guarden los códigos de respaldo que les da en un lugar seguro. Desde ahí,
> cada vez que entren les pedirá los 6 números del momento. Si cambian o
> pierden el celular, avisen al administrador.

**A los conductores**

> Desde [fecha], para entrar a la app de SOGATAXI se usa su cédula y un
> código de 6 caracteres que le entrega la oficina. Ese código es personal:
> no lo comparta. Si tiene Android, actualice la app desde este enlace:
> https://conductor.sogataxi.praxisia.org/sogataxi-conductor.apk. Sin la
> versión nueva no podrá abrir turno. Si tiene iPhone, la app se actualiza
> sola al abrirla. Cualquier problema, escriba a la oficina.

Si alguien de la oficina pierde el celular del segundo factor, otro
administrador se lo reinicia desde *Sistema · Usuarios* → «Reiniciar
segundo factor», con el código de su propia aplicación. Si no hay otro
administrador, desde el servidor:
`node dist/cli/usuarios.js correo@… --reiniciar-segundo-factor`, dentro del
contenedor de la API.

## 11. Al día siguiente

- [ ] `df -h` en el servidor: el disco no debe haber saltado.
- [ ] Tamaño del rastreo:
      `select pg_size_pretty(pg_total_relation_size('driver_positions'));`
- [ ] El respaldo de la noche dijo «Listo.» y el archivo está fuera del
      servidor.
- [ ] Ningún aviso inesperado en ntfy (respaldo), en Telegram (n8n) ni en
      el vigilante.

---

## Si hay que volver atrás

*Rollback* de cada servicio en Dokploy, o revertir el commit en `main` y
desplegar. La versión anterior funciona sobre la base nueva, con cuatro
cuidados:

1. **Reservas:** la versión anterior no conoce el estado «Reservada».
   Antes de volver, lanzar o cancelar todas las reservas.
2. **Códigos de acceso:** cada código de 6 caracteres reemplaza el PIN de 4
   números de ese conductor. Con la versión anterior, a esos conductores
   hay que ponerles un PIN nuevo.
3. **Tabla de tarifas:** la `0051` la borró. La versión anterior no la
   usaba, así que no le hace falta.
4. **Conductores sancionados:** con la versión nueva, la sanción por
   cancelar deja al conductor en pausa y lo vuelve a poner disponible solo.
   La versión anterior no hace esto último: el que estaba sancionado al
   volver atrás queda en pausa hasta que toque «Volver a estar disponible»
   (ya cumplido el tiempo), o hasta que la oficina le quite la suspensión.

Último recurso: restaurar el respaldo del paso 2. Se pierde lo creado
después.
