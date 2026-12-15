import { useCallback, useEffect, useRef, useState } from 'react';
import type { Emergencia, ResultadoDeEmergencia } from '@tax/shared';
import { RESULTADOS_DE_EMERGENCIA } from '@tax/shared';
import { Button, cn } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { sonarEmergencia } from '../live/alarma';
import { MapaDeCarrera } from './MapaDeCarrera';

/**
 * La emergencia en el panel (pantalla 8, aprobada el 11/12/2026).
 *
 * Aparece cuando un conductor deja oprimida la campana. La franja roja sale
 * arriba en cualquier pantalla y suena hasta que alguien la atiende: es la
 * única alerta del panel que no se quita sola. Quien la atiende ve dónde va
 * el móvil, sus datos, y la cierra diciendo qué pasó.
 */

/** Cada cuánto se vuelve a pedir: seguido con una abierta (la ubicación), despacio sin ninguna. */
const CON_ABIERTAS_MS = 4_000;
const SIN_ABIERTAS_MS = 30_000;
const CADA_CUANTO_SUENA_MS = 1_600;

function hace(desde: string, ahora: number): string {
  const seg = Math.max(0, Math.round((ahora - new Date(desde).getTime()) / 1000));
  if (seg < 60) return `Hace ${seg} ${seg === 1 ? 'segundo' : 'segundos'}`;
  const min = Math.floor(seg / 60);
  if (min < 60) return `Hace ${min} ${min === 1 ? 'minuto' : 'minutos'}`;
  const h = Math.floor(min / 60);
  return `Hace ${h} h ${min % 60} min`;
}

const hora = (iso: string) => new Date(iso).toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Bogota' });

const ESTADOS: Record<string, string> = { ASSIGNED: 'va a recoger al cliente', DRIVER_ARRIVED: 'está en el lugar de recogida', IN_PROGRESS: 'lleva al cliente' };

function llevaCliente(e: Emergencia): string {
  if (!e.carrera) return 'No';
  if (e.carrera.estado === 'IN_PROGRESS') return e.carrera.aBordoDesde ? `Sí, desde las ${hora(e.carrera.aBordoDesde)}` : 'Sí';
  return ESTADOS[e.carrera.estado] ? `Todavía no: ${ESTADOS[e.carrera.estado]}` : 'No';
}

function paraLaPolicia(e: Emergencia): string {
  const lineas = [
    `EMERGENCIA SOGATAXI · Móvil ${e.movil}`,
    `Conductor: ${e.conductor.nombre}`,
    e.placa ? `Placa: ${e.placa}` : null,
    e.carro ? `Carro: ${e.carro}` : null,
    e.conductor.telefono ? `Teléfono: ${e.conductor.telefono}` : null,
    `Lleva cliente: ${llevaCliente(e)}`,
    e.carrera?.hacia ? `Iba hacia: ${e.carrera.hacia}` : null,
    e.ubicacion
      ? `Ubicación${e.ubicacion.barrio ? ` (barrio ${e.ubicacion.barrio})` : ''}: https://www.google.com/maps?q=${e.ubicacion.lat.toFixed(6)},${e.ubicacion.lng.toFixed(6)}`
      : 'Ubicación: no se conoce',
    `Alerta de las ${hora(e.desde)}`,
  ];
  return lineas.filter(Boolean).join('\n');
}

export function Emergencias() {
  const [lista, setLista] = useState<Emergencia[]>([]);
  const [ahora, setAhora] = useState(() => Date.now());
  /** Las que esta persona tiene desplegadas. */
  const [abiertas, setAbiertas] = useState<Set<string>>(() => new Set());
  const [cerrada, setCerrada] = useState<string | null>(null);
  /** No se pudo marcar como atendida: sigue sonando, y hay que decir por qué. */
  const [fallo, setFallo] = useState<string | null>(null);
  const vivo = useRef(true);

  const cargar = useCallback(async () => {
    try {
      const datos = await api.get<Emergencia[]>('/v1/admin/emergencias');
      if (vivo.current) setLista(Array.isArray(datos) ? datos : []);
    } catch {
      // Sin red se conserva lo último que se vio: una emergencia no desaparece por un corte.
    }
  }, []);

  useEffect(() => {
    vivo.current = true;
    void cargar();
    const alCambiar = () => void cargar();
    window.addEventListener('tax:emergencias', alCambiar);
    window.addEventListener('online', alCambiar);
    return () => {
      vivo.current = false;
      window.removeEventListener('tax:emergencias', alCambiar);
      window.removeEventListener('online', alCambiar);
    };
  }, [cargar]);

  const hay = lista.length > 0;
  useEffect(() => {
    const t = window.setInterval(() => void cargar(), hay ? CON_ABIERTAS_MS : SIN_ABIERTAS_MS);
    return () => window.clearInterval(t);
  }, [hay, cargar]);
  useEffect(() => {
    if (!hay) return;
    const t = window.setInterval(() => setAhora(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [hay]);

  // Suena mientras quede alguna sin atender.
  const sinAtender = lista.some((e) => !e.atendidaPor);
  useEffect(() => {
    if (!sinAtender) return;
    sonarEmergencia();
    const t = window.setInterval(sonarEmergencia, CADA_CUANTO_SUENA_MS);
    return () => window.clearInterval(t);
  }, [sinAtender]);

  useEffect(() => {
    if (!cerrada) return;
    const t = window.setTimeout(() => setCerrada(null), 8000);
    return () => window.clearTimeout(t);
  }, [cerrada]);

  const desplegar = (id: string, si: boolean) =>
    setAbiertas((antes) => {
      const despues = new Set(antes);
      if (si) despues.add(id);
      else despues.delete(id);
      return despues;
    });

  const atender = async (e: Emergencia) => {
    desplegar(e.id, true);
    setFallo(null);
    try {
      const atendida = await api.post<Emergencia>(`/v1/admin/emergencias/${e.id}/atender`, {});
      setLista((antes) => antes.map((x) => (x.id === e.id ? atendida : x)));
    } catch (causa) {
      // 404: otra persona ya la cerró, y al recargar desaparece.
      if (!(causa instanceof ApiError && causa.status === 404)) setFallo('No se pudo marcar como atendida. Revise la conexión y toque «Atender» otra vez.');
      void cargar();
    }
  };

  if (!hay && !cerrada) return null;
  return (
    <div className="relative z-40 max-h-[75dvh] shrink-0 overflow-y-auto" role="alert" aria-live="assertive">
      {cerrada ? (
        <p className="m-3 rounded-lg bg-ink px-4 py-3 text-on-ink">✓ Emergencia cerrada. El móvil {cerrada} vuelve a recibir servicios.</p>
      ) : null}
      {fallo && sinAtender ? <p className="m-3 rounded-lg bg-ink px-4 py-3 text-on-ink">{fallo}</p> : null}
      {lista.map((e) => (
        <Una
          key={e.id}
          e={e}
          ahora={ahora}
          desplegada={abiertas.has(e.id)}
          onAtender={() => void atender(e)}
          onDesplegar={(si) => desplegar(e.id, si)}
          onCerrada={() => {
            setCerrada(e.movil);
            setLista((antes) => antes.filter((x) => x.id !== e.id));
            void cargar();
          }}
        />
      ))}
    </div>
  );
}

function Una({
  e,
  ahora,
  desplegada,
  onAtender,
  onDesplegar,
  onCerrada,
}: {
  e: Emergencia;
  ahora: number;
  desplegada: boolean;
  onAtender: () => void;
  onDesplegar: (si: boolean) => void;
  onCerrada: () => void;
}) {
  const [cerrando, setCerrando] = useState(false);
  const [copiado, setCopiado] = useState<'si' | 'no' | null>(null);
  const atendida = e.atendidaPor !== null;

  const copiar = async () => {
    const texto = paraLaPolicia(e);
    let listo = false;
    try {
      await navigator.clipboard.writeText(texto);
      listo = true;
    } catch {
      // Algunos navegadores no dejan usar el portapapeles así: se copia a la antigua.
      const caja = document.createElement('textarea');
      caja.value = texto;
      caja.style.position = 'fixed';
      caja.style.opacity = '0';
      document.body.appendChild(caja);
      caja.select();
      try {
        listo = document.execCommand('copy');
      } catch {
        listo = false;
      }
      caja.remove();
    }
    setCopiado(listo ? 'si' : 'no');
    window.setTimeout(() => setCopiado(null), 4000);
  };

  return (
    <section className="border-b border-line bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 text-white" style={{ background: 'var(--danger-fill)' }}>
        <span>
          <b className="block text-[20px] leading-tight">Emergencia · Móvil {e.movil}</b>
          {atendida ? `La atiende ${e.atendidaPor}` : '🔊 Suena hasta que alguien la atienda'} · {hace(e.desde, ahora)}
        </span>
        {atendida ? (
          <button type="button" className="rounded-lg border border-white/60 px-3 py-2 font-semibold" onClick={() => onDesplegar(!desplegada)}>
            {desplegada ? 'Ocultar' : 'Ver'}
          </button>
        ) : (
          <button type="button" className="rounded-lg bg-white px-4 py-2 text-[17px] font-bold text-ink" onClick={onAtender}>
            Atender
          </button>
        )}
      </div>

      {atendida && desplegada && !cerrando ? (
        <div className="grid gap-3 p-4 lg:grid-cols-2">
          <div className="rounded-lg border border-line bg-surface p-3">
            {e.ubicacion ? (
              <>
                <MapaDeCarrera punto={{ lat: e.ubicacion.lat, lng: e.ubicacion.lng }} drivers={[]} className="h-56 w-full overflow-hidden rounded-md" />
                <p className="mt-2">
                  <b>{e.ubicacion.barrio ? `Barrio ${e.ubicacion.barrio}` : 'Fuera de los barrios del plano'}</b>
                  {e.ubicacion.at ? ` · Ubicación de ${hace(e.ubicacion.at, ahora).toLowerCase()}` : ' · Sin ubicación reciente'}
                </p>
              </>
            ) : (
              <p className="text-ink-secondary">No se conoce la ubicación del móvil.</p>
            )}
          </div>
          <div className="rounded-lg border border-line bg-surface p-3">
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
              <Dato nombre="Conductor" valor={e.conductor.nombre} />
              <Dato nombre="Placa" valor={e.placa ?? 'Sin carro en turno'} />
              {e.carro ? <Dato nombre="Carro" valor={e.carro} /> : null}
              <Dato nombre="Teléfono" valor={e.conductor.telefono ?? 'Sin teléfono'} />
              <Dato nombre="Lleva cliente" valor={llevaCliente(e)} />
              {e.carrera?.hacia ? <Dato nombre="Iba hacia" valor={e.carrera.hacia} /> : null}
            </dl>
            <p className="mt-3 rounded-lg px-3 py-2.5" style={{ background: 'var(--danger-tint)', color: 'var(--danger)' }}>
              <b>Piense antes de llamarlo.</b> Si hay un asaltante, la llamada lo puede poner en peligro.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="primary" onClick={() => void copiar()}>
                {copiado === 'si' ? '✓ Datos copiados' : copiado === 'no' ? 'No se pudo copiar' : 'Copiar datos para la policía'}
              </Button>
              <Button onClick={() => setCerrando(true)}>Cerrar la emergencia</Button>
            </div>
            <p className="mt-2.5 text-micro text-ink-muted">
              Mientras esté abierta, el móvil no recibe servicios. No pierde su puesto ni queda sancionado.
            </p>
          </div>
        </div>
      ) : null}

      {atendida && desplegada && cerrando ? <Cierre e={e} onVolver={() => setCerrando(false)} onCerrada={onCerrada} /> : null}
    </section>
  );
}

function Dato({ nombre, valor }: { nombre: string; valor: string }) {
  return (
    <>
      <dt className="text-ink-muted">{nombre}</dt>
      <dd className="font-semibold text-ink">{valor}</dd>
    </>
  );
}

function Cierre({ e, onVolver, onCerrada }: { e: Emergencia; onVolver: () => void; onCerrada: () => void }) {
  const [resultado, setResultado] = useState<ResultadoDeEmergencia | null>(null);
  const [nota, setNota] = useState('');
  const [ocupado, setOcupado] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const falta = !resultado || !nota.trim();

  const cerrar = async () => {
    if (falta || ocupado) return;
    setOcupado(true);
    setError(null);
    try {
      await api.post(`/v1/admin/emergencias/${e.id}/cerrar`, { resultado, nota: nota.trim() });
      onCerrada();
    } catch (err) {
      // Otra persona la cerró primero: para esta pantalla también quedó cerrada.
      if (err instanceof ApiError && err.status === 404) onCerrada();
      else setError(err instanceof ApiError && err.status !== 0 ? err.message : 'No se pudo cerrar. Revise la conexión e intente de nuevo.');
      setOcupado(false);
    }
  };

  return (
    <div className="p-4">
      <div className="max-w-xl rounded-lg border border-line bg-surface p-4">
        <h3 className="text-title font-bold">Cerrar la emergencia</h3>
        <p className="mb-1.5 mt-2.5">¿Qué pasó?</p>
        <div className="flex flex-wrap gap-2">
          {(Object.keys(RESULTADOS_DE_EMERGENCIA) as ResultadoDeEmergencia[]).map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={resultado === r}
              onClick={() => setResultado(r)}
              className={cn('rounded-lg border border-line px-3.5 py-2 font-semibold', resultado === r ? 'bg-ink text-on-ink' : 'bg-surface text-ink')}
            >
              {RESULTADOS_DE_EMERGENCIA[r]}
            </button>
          ))}
        </div>
        <label className="my-3.5 block">
          <span className="text-micro text-ink-muted">Cuente en pocas palabras</span>
          <textarea
            rows={3}
            maxLength={1000}
            value={nota}
            onChange={(ev) => setNota(ev.target.value)}
            placeholder="Se avisó a la policía y el conductor está bien"
            className="mt-1 block w-full rounded-lg border border-line bg-surface p-2 text-ink"
          />
        </label>
        {error ? <p className="mb-2" style={{ color: 'var(--danger)' }}>{error}</p> : null}
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" disabled={falta} loading={ocupado} onClick={() => void cerrar()}>
            Cerrar
          </Button>
          <Button disabled={ocupado} onClick={onVolver}>
            Volver
          </Button>
        </div>
      </div>
    </div>
  );
}
