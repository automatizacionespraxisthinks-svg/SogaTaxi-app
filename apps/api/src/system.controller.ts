import { ConflictException, Controller, Get, HttpCode, Inject, Post, UseGuards } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { formatRelative, type ServiceCheck } from '@tax/shared';
import { DB, type Database } from './db/db.module';
import { loadEnv } from './config/env';
import { RequierePermiso, SessionGuard } from './modules/identity/guards';
import { WahaMonitorService } from './modules/integrations/waha-monitor.service';
import { GeocodingService } from './modules/pricing/geocoding.service';
import { versionPublicada } from './app-conductor.controller';

/** Más que esto sin respuesta y el servicio cuenta como caído. */
const TIEMPO_LIMITE_MS = 3_000;
/** Un evento que lleva más que esto sin entregarse ya no es un reintento suelto. */
const ATASCO_OUTBOX_MS = 5 * 60_000;
/** El monitor revisa cada minuto; tres sin revisar es que se paró. */
const MONITOR_PARADO_MS = 3 * 60_000;
/** Rotación trimestral de la clave de la integración (§8.2). */
const ROTACION_CLAVE_DIAS = 90;

/**
 * Comprobaciones de la página de estado (§10.4), solo para la oficina.
 *
 * Va aparte de `/status` (cifras de carreras y memoria, también solo con
 * sesión desde el 03/12/2026) porque esto dice versiones, nombres de bases y
 * de claves, y pide además su permiso.
 *
 * Cada consulta comprueba de verdad: nada sale de una caché ni de un texto
 * fijo. Una comprobación que falla no tumba a las demás: se marca con fallo
 * y las otras siguen.
 */
@Controller('v1/admin/system')
@UseGuards(SessionGuard)
export class SystemController {
  private readonly env = loadEnv();

  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly monitor: WahaMonitorService,
    private readonly geocoding: GeocodingService,
  ) {}

  /**
   * Conexiones (29/11/2026): lo que el sistema necesita de fuera para
   * funcionar —WhatsApp, Google, n8n— y la app de los conductores, dicho
   * para la oficina. Sin versiones de la base ni memoria: eso es `checks`.
   */
  @Get('conexiones')
  @RequierePermiso('sistema.tecnico')
  async conexiones() {
    const [whatsapp, n8n, clave, google, app] = await Promise.all([
      this.whatsapp(),
      this.n8n(),
      this.claveDeApi(),
      this.geocoding.estado(),
      this.appDeConductores(),
    ]);
    return { checkedAt: new Date().toISOString(), whatsapp, n8n, clave, google, app };
  }

  /** Qué versión está publicada y en cuántos celulares hay una sesión viva. */
  private async appDeConductores() {
    const publicada = versionPublicada(this.env);
    const { rows } = await this.db.execute<{
      vivos: number;
      semana: number;
      conductores: number;
      al_dia: number;
      atrasados: number;
      sin_dato: number;
    }>(sql`
      select count(*)::int as vivos,
             count(*) filter (where dd.last_seen_at > now() - interval '7 days')::int as semana,
             count(distinct dd.driver_id)::int as conductores,
             count(*) filter (where dd.app_version >= ${publicada.versionCode ?? 0})::int as al_dia,
             count(*) filter (where dd.app_version < ${publicada.versionCode ?? 0})::int as atrasados,
             count(*) filter (where dd.app_version is null)::int as sin_dato
        from driver_devices dd
        join drivers d on d.id = dd.driver_id
       where dd.revoked_at is null and d.active and not d.es_prueba
    `);
    const f = rows[0]!;
    return {
      versionCode: publicada.versionCode,
      versionName: publicada.versionName,
      minVersionCode: publicada.minVersionCode,
      conEnlace: publicada.url !== null,
      dispositivos: f.vivos,
      vistosEnLaSemana: f.semana,
      conductores: f.conductores,
      alDia: publicada.versionCode ? f.al_dia : 0,
      atrasados: publicada.versionCode ? f.atrasados : 0,
      sinDato: f.sin_dato,
    };
  }

  /** Revisa las líneas ya, sin esperar al minuto. Es el «Actualizar» del panel. */
  // Solo técnicos (17/11/2026): antes bastaba con tener sesión.
  @Post('whatsapp/revisar')
  @RequierePermiso('sistema.tecnico')
  @HttpCode(200)
  async revisarLineas() {
    if (!this.monitor.configurado) {
      throw new ConflictException('Falta WAHA_URL en la API: el monitor de líneas está apagado');
    }
    return this.monitor.revisar();
  }

  /**
   * Los plazos de borrado que rigen de verdad, los del entorno (17/11/2026).
   * El panel los mostraba escritos a mano y diciendo «pendientes de
   * confirmar» mientras la purga ya corría con otros. Solo pide sesión: son
   * plazos, no datos.
   */
  @Get('plazos')
  plazos() {
    const env = loadEnv();
    return { fotosDias: env.PHOTO_RETENTION_DAYS, posicionesDias: env.POSITION_RETENTION_DAYS };
  }

  /**
   * Cómo está el geocodificador de Google: si hay clave, si la última vez
   * respondió, la última prueba y el uso (hoy, el mes y 30 días). No consulta a Google: es lo que
   * la API ya sabe. Lo pinta el panel junto a las líneas de WhatsApp.
   */
  @Get('geocodificador')
  estadoDelGeocodificador() {
    return this.geocoding.estado();
  }

  /**
   * Prueba la clave ahora, con una dirección conocida y sin caché. Cada
   * prueba es una consulta que Google cuenta en el cupo, por eso pide el
   * permiso de tareas técnicas.
   */
  @Post('geocodificador/probar')
  @HttpCode(200)
  @RequierePermiso('sistema.tecnico')
  async probarGeocodificador() {
    const prueba = await this.geocoding.probar();
    return { prueba, estado: await this.geocoding.estado() };
  }

  /* ---------------------------------------------------------- servicios */

  /**
   * Los webhooks no se pueden probar sin mandar uno, así que se mira lo que
   * de verdad pasa con los que se mandan: si salen, si se atascan, si mueren.
   */
  private async n8n(): Promise<ServiceCheck> {
    const nombre = 'Webhooks de n8n';
    try {
      const resultado = await conTiempo(
        this.db.execute<{
          pendientes: number;
          reintentando: number;
          muertos: number;
          mas_antiguo: Date | null;
          ultimo_entregado: Date | null;
          ultimo_error: string | null;
        }>(sql`
          select
            count(*) filter (where status in ('pending', 'delivering'))::int as pendientes,
            count(*) filter (where status = 'pending' and attempts > 0)::int as reintentando,
            count(*) filter (where status = 'dead')::int as muertos,
            min(created_at) filter (where status in ('pending', 'delivering')) as mas_antiguo,
            max(delivered_at) as ultimo_entregado,
            (select last_error from outbox_events
              where last_error is not null and status <> 'delivered' and payload ->> 'suprimido' is null
              order by created_at desc limit 1) as ultimo_error
          from outbox_events
          -- Los de un cliente que pidió borrar sus datos no son una falla (16/12/2026).
          where payload ->> 'suprimido' is null or status = 'delivered'
        `),
      );
      const fila = resultado.rows[0]!;
      const masAntiguo = fila.mas_antiguo ? new Date(fila.mas_antiguo) : null;
      const entregado = fila.ultimo_entregado
        ? `último entregado ${formatRelative(new Date(fila.ultimo_entregado))}`
        : 'ninguno entregado todavía';
      // En palabras (03/12/2026): el detalle técnico queda en los registros del servidor.
      const error = fila.ultimo_error ? ` · el último no lo recibió el asistente` : '';

      if (!this.env.N8N_WEBHOOK_URL || !this.env.N8N_WEBHOOK_SECRET) {
        return {
          id: 'n8n',
          name: nombre,
          state: 'apagado',
          detail: `el asistente no está conectado (falta su dirección en el servidor): no sale ningún aviso, ${fila.pendientes} esperando`,
        };
      }
      if (masAntiguo && Date.now() - masAntiguo.getTime() > ATASCO_OUTBOX_MS) {
        return {
          id: 'n8n',
          name: nombre,
          state: 'fallo',
          detail: `${fila.pendientes} sin entregar, el más antiguo de ${formatRelative(masAntiguo)}${error}`,
        };
      }
      if (fila.muertos > 0 || fila.reintentando > 0) {
        const partes = [
          fila.muertos > 0 ? `${fila.muertos} sin enviar (ver la lista de abajo)` : null,
          fila.reintentando > 0 ? `${fila.reintentando} reintentando` : null,
        ].filter(Boolean);
        return { id: 'n8n', name: nombre, state: 'aviso', detail: `${partes.join(', ')} · ${entregado}${error}` };
      }
      return { id: 'n8n', name: nombre, state: 'ok', detail: `${entregado}, ninguno pendiente` };
    } catch (error) {
      return { id: 'n8n', name: nombre, state: 'fallo', detail: `no se pudo revisar: ${motivo(error)}` };
    }
  }

  private async whatsapp(): Promise<ServiceCheck> {
    const nombre = 'WhatsApp (WAHA)';
    if (!this.monitor.configurado) {
      return {
        id: 'whatsapp',
        name: nombre,
        state: 'apagado',
        detail: 'el servicio de WhatsApp no está configurado en el servidor: nadie revisa las líneas',
      };
    }

    const ultima = this.monitor.ultimaRevision();
    if (!ultima) {
      return { id: 'whatsapp', name: nombre, state: 'aviso', detail: 'aún sin revisar desde que arrancó el servidor' };
    }
    const cuando = formatRelative(ultima.at);
    if (Date.now() - new Date(ultima.at).getTime() > MONITOR_PARADO_MS) {
      return {
        id: 'whatsapp',
        name: nombre,
        state: 'fallo',
        detail: `la última revisión fue ${cuando}: la revisión automática se detuvo`,
      };
    }
    if (!ultima.ok) {
      return { id: 'whatsapp', name: nombre, state: 'fallo', detail: `el servicio de WhatsApp no responde · ${cuando}` };
    }
    if (ultima.lineas === 0) {
      return { id: 'whatsapp', name: nombre, state: 'aviso', detail: `no hay ninguna línea de WhatsApp vinculada · ${cuando}` };
    }
    const conectadas = `${ultima.conectadas} de ${ultima.lineas} ${ultima.lineas === 1 ? 'línea conectada' : 'líneas conectadas'}`;
    return {
      id: 'whatsapp',
      name: nombre,
      state: ultima.conectadas < ultima.lineas ? 'aviso' : 'ok',
      detail: `${conectadas} · revisado ${cuando}`,
    };
  }

  /**
   * La clave con la que n8n crea carreras. Se toma la última usada entre las
   * activas con permiso de escritura: es la que está en el flujo.
   */
  private async claveDeApi(): Promise<ServiceCheck> {
    const nombre = 'Clave de API de la integración';
    try {
      const resultado = await conTiempo(
        this.db.execute<{ name: string; prefix: string; created_at: Date; last_used_at: Date | null }>(sql`
          select name, prefix, created_at, last_used_at
            from api_keys
           where revoked_at is null
             and (expires_at is null or expires_at > now())
             and scopes @> '["rides:write"]'::jsonb
           order by last_used_at desc nulls last, created_at desc
        `),
      );
      const [clave, ...otras] = resultado.rows;
      if (!clave) {
        return {
          id: 'api_key',
          name: nombre,
          state: 'fallo',
          detail: 'no hay ninguna clave activa: el asistente no puede crear carreras',
        };
      }

      const dias = Math.floor((Date.now() - new Date(clave.created_at).getTime()) / 86_400_000);
      const uso = clave.last_used_at ? `último uso ${formatRelative(new Date(clave.last_used_at))}` : 'nunca usada';
      const mas = otras.length > 0 ? ` · y ${otras.length} más activa${otras.length === 1 ? '' : 's'}` : '';
      const detalle = `«${clave.name}» (${clave.prefix}…) · creada hace ${dias} ${dias === 1 ? 'día' : 'días'} · ${uso}${mas}`;

      if (dias > ROTACION_CLAVE_DIAS) {
        return { id: 'api_key', name: nombre, state: 'aviso', detail: `${detalle} · conviene cambiarla (cada ${ROTACION_CLAVE_DIAS} días): avise al técnico` };
      }
      return { id: 'api_key', name: nombre, state: clave.last_used_at ? 'ok' : 'aviso', detail: detalle };
    } catch (error) {
      return { id: 'api_key', name: nombre, state: 'fallo', detail: `no se pudo leer: ${motivo(error)}` };
    }
  }
}

function conTiempo<T>(promesa: Promise<T>): Promise<T> {
  let temporizador: NodeJS.Timeout | undefined;
  const limite = new Promise<never>((_, rechazar) => {
    temporizador = setTimeout(() => rechazar(new Error(`sin respuesta en ${TIEMPO_LIMITE_MS / 1000} s`)), TIEMPO_LIMITE_MS);
  });
  return Promise.race([promesa, limite]).finally(() => clearTimeout(temporizador));
}

function motivo(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
