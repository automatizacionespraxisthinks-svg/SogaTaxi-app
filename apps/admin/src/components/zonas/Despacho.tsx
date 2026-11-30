import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, Minus, Plus } from 'lucide-react';
import type { AjustesDespacho, Zone } from '@tax/shared';
import { AJUSTES_DESPACHO_DE_FABRICA, ajustesDespachoSchema, centroYRadioDe, haversineKm, poligonoCircular } from '@tax/shared';
import { Input, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../../api/client';
import { useLive } from '../../live/store';
import { CENTRO_DEL_MAPA } from '../../map/style';
import { MapaDeCarrera } from '../MapaDeCarrera';
import { BarraDeCambios } from '../FichaPiezas';

/**
 * Despacho (rehecho el 29/11/2026): cómo se le busca taxi a cada carrera.
 *
 * Es lo que decide el servicio, así que es lo primero de la sección. Las
 * tres rondas se leen como pasos —«avisar a los que estén a 1 km y esperar
 * 20 s; si nadie acepta, ampliar…»— y cada una se cambia ahí mismo con − y +.
 * El mapa dibuja las rondas como anillos con los taxis que hay ahora, y
 * antes de guardar se ve el efecto: a cuántos les llegaría el aviso.
 *
 * Antes eran casillas con números sueltos que había que saber interpretar.
 */

const TEXTO: Record<number, string> = {
  1: 'Primera ronda: avisar a los taxis libres que estén a',
  2: 'Si nadie acepta, ampliar a',
  3: 'Última ronda, hasta',
};

/**
 * El rango de una ronda baja hasta 0,1 km (30/11/2026): por debajo de 1 km se
 * mueve de a 0,1 km y desde 1 km de a 0,5 km, para no caer en 0,6 o 1,1.
 */
const pasoDeKm = (valor: number, sube: boolean) => ((sube ? valor < 1 : valor <= 1) ? 0.1 : 0.5);

/** Un valor con − y +: se cambia de a pasos, sin escribir. */
function Paso({
  valor,
  unidad,
  paso,
  minimo,
  maximo,
  cambiado,
  deshabilitado,
  onCambiar,
  etiqueta,
}: {
  valor: number;
  unidad: string;
  /** Cuánto cambia cada clic; puede depender del valor y de si sube o baja. */
  paso: number | ((valor: number, sube: boolean) => number);
  minimo: number;
  maximo: number;
  cambiado: boolean;
  deshabilitado: boolean;
  onCambiar: (valor: number) => void;
  etiqueta: string;
}) {
  const cuanto = (sube: boolean) => (typeof paso === 'number' ? paso : paso(valor, sube));
  const mover = (sube: boolean) => {
    const delta = sube ? cuanto(true) : -cuanto(false);
    onCambiar(Math.min(maximo, Math.max(minimo, Math.round((valor + delta) * 10) / 10)));
  };
  return (
    <span
      className={cn(
        'inline-flex h-11 items-stretch overflow-hidden rounded-md border-2 bg-surface',
        cambiado ? 'border-ink ring-[3px] ring-accent-soft' : 'border-line-strong',
        deshabilitado && 'opacity-70',
      )}
    >
      <button type="button" disabled={deshabilitado || valor <= minimo} onClick={() => mover(false)} aria-label={`Menos ${etiqueta}`} className="flex w-10 items-center justify-center text-ink-secondary hover:bg-surface-sunk disabled:opacity-30">
        <Minus className="size-4" />
      </button>
      <span className="tnum flex min-w-[5.5rem] items-center justify-center border-x border-line px-2 text-lg font-semibold text-ink" aria-label={etiqueta}>
        {String(valor).replace('.', ',')} {unidad}
      </span>
      <button type="button" disabled={deshabilitado || valor >= maximo} onClick={() => mover(true)} aria-label={`Más ${etiqueta}`} className="flex w-10 items-center justify-center text-ink-secondary hover:bg-surface-sunk disabled:opacity-30">
        <Plus className="size-4" />
      </button>
    </span>
  );
}

export function Despacho({ editable }: { editable: boolean }) {
  const { push } = useToast();
  const zones = useLive((s) => s.zones);
  const drivers = useLive((s) => s.drivers);
  const [guardados, setGuardados] = useState<AjustesDespacho | null>(null);
  const [ajustes, setAjustes] = useState<AjustesDespacho>(AJUSTES_DESPACHO_DE_FABRICA);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [especiales, setEspeciales] = useState(false);

  useEffect(() => {
    let vivo = true;
    api
      .get<AjustesDespacho>('/v1/admin/dispatch')
      .then((datos) => {
        if (!vivo) return;
        setGuardados(datos);
        setAjustes(datos);
      })
      .catch((causa: unknown) => {
        if (vivo) setError(causa instanceof ApiError ? causa.message : 'No se pudieron leer los ajustes.');
      });
    return () => {
      vivo = false;
    };
  }, []);

  const ronda = (wave: 1 | 2 | 3, cambio: { radiusKm?: number; timeoutSeconds?: number }) =>
    setAjustes((a) => ({ ...a, rondas: a.rondas.map((r) => (r.wave === wave ? { ...r, ...cambio } : r)) }));
  const lejanos = (cambio: Partial<AjustesDespacho['lejanos']>) => setAjustes((a) => ({ ...a, lejanos: { ...a.lejanos, ...cambio } }));

  // El cliente de ejemplo: el punto de partida de la ciudad, o el centro del mapa.
  const centro = useMemo(() => {
    const referencia = zones.find((z) => z.esReferencia) ?? zones.find((z) => z.kind === 'urbano');
    return referencia ? centroYRadioDe(referencia.polygon).center : { lat: CENTRO_DEL_MAPA[1], lng: CENTRO_DEL_MAPA[0] };
  }, [zones]);

  // Las rondas, como anillos en el mapa.
  const anillos = useMemo<Zone[]>(
    () =>
      ajustes.rondas.map((r) => ({
        id: `ronda-${r.wave}`,
        name: `Ronda ${r.wave}`,
        kind: 'urbano',
        polygon: poligonoCircular(centro.lat, centro.lng, r.radiusKm).coordinates[0]!.map(([lng, lat]) => ({ lat, lng })),
        tortuosity: 1,
        waves: [],
      })),
    [ajustes.rondas, centro],
  );

  /** A cuántos taxis libres les llegaría el aviso en cada ronda, con la flota de este momento. */
  const libres = useMemo(
    () => drivers.filter((d) => d.status === 'AVAILABLE' && d.position).map((d) => haversineKm(centro, d.position!)),
    [drivers, centro],
  );
  const cuantos = (km: number) => libres.filter((d) => d <= km).length;

  const cambios = useMemo(() => {
    if (!guardados) return [] as string[];
    const lista: string[] = [];
    for (const r of ajustes.rondas) {
      const antes = guardados.rondas.find((g) => g.wave === r.wave);
      if (!antes) continue;
      if (antes.radiusKm !== r.radiusKm) lista.push(`Rango de la ronda ${r.wave}`);
      if (antes.timeoutSeconds !== r.timeoutSeconds) lista.push(`Espera de la ronda ${r.wave}`);
    }
    if (JSON.stringify(guardados.lejanos) !== JSON.stringify(ajustes.lejanos)) lista.push('Sin taxis en el rango');
    if (guardados.posicionMaximaMin !== ajustes.posicionMaximaMin) lista.push('Sin ubicación');
    return lista;
  }, [guardados, ajustes]);

  const guardar = async () => {
    const validacion = ajustesDespachoSchema.safeParse(ajustes);
    if (!validacion.success) {
      setError(validacion.error.issues[0]?.message ?? 'Revise los valores');
      return;
    }
    setGuardando(true);
    setError(null);
    try {
      const datos = await api.patch<AjustesDespacho>('/v1/admin/dispatch', validacion.data);
      setGuardados(datos);
      setAjustes(datos);
      push({ tone: 'positive', title: 'Despacho actualizado', description: 'Las próximas carreras se despachan con los valores nuevos, en toda la ciudad.' });
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo guardar.');
    } finally {
      setGuardando(false);
    }
  };

  const mayor = Math.max(...ajustes.rondas.map((r) => r.radiusKm));
  const esperaTotal = ajustes.rondas.reduce((s, r) => s + r.timeoutSeconds, 0);
  const sinNadieEnLaPrimera = cuantos(ajustes.rondas[0]?.radiusKm ?? 0) === 0 && libres.length > 0;

  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
      <div className="grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="relative min-h-[26rem] border-b border-line lg:border-b-0 lg:border-r">
          <div className="absolute inset-0">
            <MapaDeCarrera punto={centro} zonas={anillos} drivers={drivers} abarcarKm={mayor} className="size-full rounded-none border-0" />
          </div>
          <div className="pointer-events-none absolute inset-x-3 bottom-3 rounded-lg bg-ink px-4 py-3 text-on-ink shadow-lg">
            <p className="text-caption text-on-ink-muted">Taxis libres que recibirían el aviso ahora, para un cliente en el centro</p>
            <p className="mt-0.5 flex flex-wrap gap-x-4 text-lg font-semibold">
              {ajustes.rondas.map((r) => {
                const ahora = cuantos(r.radiusKm);
                const antes = guardados ? cuantos(guardados.rondas.find((g) => g.wave === r.wave)?.radiusKm ?? r.radiusKm) : ahora;
                return (
                  <span key={r.wave} className="tnum">
                    Ronda {r.wave}:{' '}
                    {antes !== ahora ? <span className="mr-1 font-normal text-on-ink-muted line-through">{antes}</span> : null}
                    <span className={cn(antes !== ahora && 'text-brand')}>{ahora}</span>
                  </span>
                );
              })}
            </p>
          </div>
        </div>

        <div>
          <div className="border-b border-line px-4 py-3">
            <h2 className="text-lg font-semibold text-ink">Así se le busca taxi a cada carrera</h2>
            <p className="text-base text-ink-muted">
              Una sola regla para toda la ciudad. Cada ronda avisa a todos los taxis libres dentro de su rango, y se la lleva el primero que acepta.
            </p>
          </div>

          {ajustes.rondas.map((r) => {
            const antes = guardados?.rondas.find((g) => g.wave === r.wave);
            const cambioRango = Boolean(antes && antes.radiusKm !== r.radiusKm);
            const cambioEspera = Boolean(antes && antes.timeoutSeconds !== r.timeoutSeconds);
            return (
              <div key={r.wave} className={cn('grid grid-cols-[2.5rem_minmax(0,1fr)] gap-3 border-b border-line px-4 py-3.5', (cambioRango || cambioEspera) && 'bg-accent-soft/40')}>
                <span className="flex size-9 items-center justify-center rounded-full bg-ink text-lg font-bold text-on-ink">{r.wave}</span>
                <div className="min-w-0">
                  <p className="text-base text-ink">
                    {TEXTO[r.wave]}
                    {cambioRango || cambioEspera ? (
                      <span className="ml-2 text-caption text-brand-ink">
                        modificada · antes {String(antes!.radiusKm).replace('.', ',')} km y {antes!.timeoutSeconds} s
                      </span>
                    ) : null}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
                    <Paso valor={r.radiusKm} unidad="km" paso={pasoDeKm} minimo={0.1} maximo={15} cambiado={cambioRango} deshabilitado={!editable} onCambiar={(v) => ronda(r.wave, { radiusKm: v })} etiqueta={`rango de la ronda ${r.wave}`} />
                    <span className="text-base text-ink-muted">y esperar</span>
                    <Paso valor={r.timeoutSeconds} unidad="s" paso={5} minimo={5} maximo={120} cambiado={cambioEspera} deshabilitado={!editable} onCambiar={(v) => ronda(r.wave, { timeoutSeconds: v })} etiqueta={`espera de la ronda ${r.wave}`} />
                  </div>
                </div>
              </div>
            );
          })}

          <div className="tone-critical grid grid-cols-[2.5rem_minmax(0,1fr)] gap-3 border-b border-line bg-[var(--tone-bg)] px-4 py-3">
            <span className="flex size-9 items-center justify-center rounded-full bg-danger-fill text-white">
              <AlertTriangle className="size-4" />
            </span>
            <p className="self-center text-base text-[var(--tone-ink)]">
              Si nadie aceptó en {esperaTotal} segundos, la carrera pasa a «Requieren atención» y se vuelve a ofrecer.
            </p>
          </div>

          <div>
            <button
              type="button"
              onClick={() => setEspeciales((v) => !v)}
              aria-expanded={especiales}
              className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-base text-ink-secondary hover:bg-surface-sunk"
            >
              <span>
                <span className="font-semibold text-ink">Casos especiales</span>
                <span className="ml-2 text-ink-muted">sin taxis en el rango (veredas, madrugada) · cierre de turno sin ubicación</span>
              </span>
              <ChevronDown className={cn('size-5 shrink-0 transition-transform', especiales && 'rotate-180')} />
            </button>
            {especiales ? (
              <div className="space-y-4 border-t border-line px-4 py-3">
                <div>
                  <p className="text-base font-medium text-ink">Si no hay ningún taxi dentro del rango</p>
                  <p className="text-caption text-ink-muted">
                    Se avisa a los más cercanos que haya, aunque estén más lejos que la última ronda, pero solo a los que estén a una distancia parecida a la del primero. Si sí había taxis y ninguno aceptó, no se avisa más lejos.
                  </p>
                  <div className="mt-2 grid gap-2 sm:grid-cols-3">
                    <Numero etiqueta="Taxis a avisar" valor={ajustes.lejanos.candidatos} minimo={0} paso={1} deshabilitado={!editable} onCambiar={(v) => lejanos({ candidatos: v })} />
                    <Numero etiqueta="Hasta (km)" valor={ajustes.lejanos.hastaKm} minimo={3} paso={1} deshabilitado={!editable} onCambiar={(v) => lejanos({ hastaKm: v })} />
                    <Numero etiqueta="Margen sobre el primero (km)" valor={ajustes.lejanos.margenKm} minimo={0.2} paso={0.5} deshabilitado={!editable} onCambiar={(v) => lejanos({ margenKm: v })} />
                  </div>
                </div>
                <div>
                  <p className="text-base font-medium text-ink">Sin ubicación</p>
                  <p className="text-caption text-ink-muted">
                    A un taxi que lleva más de estos minutos sin reportar dónde está se le cierra el turno y deja de recibir ofertas. Cinco minutos antes le llega un aviso al celular. Si va en una carrera, no se le cierra.
                  </p>
                  <div className="mt-2 max-w-48">
                    <Numero etiqueta="Minutos" valor={ajustes.posicionMaximaMin} minimo={2} paso={5} deshabilitado={!editable} onCambiar={(v) => setAjustes((a) => ({ ...a, posicionMaximaMin: v }))} />
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {sinNadieEnLaPrimera ? (
        <p className="border-t border-line bg-[var(--brand-tint)] px-4 py-2 text-base text-brand-ink">
          Con estos valores, en este momento ningún taxi libre recibiría el aviso en la primera ronda para un cliente del centro.
        </p>
      ) : null}

      {editable ? (
        cambios.length > 0 || error ? (
          <BarraDeCambios
            cambios={cambios}
            error={error}
            guardando={guardando}
            onDescartar={() => {
              if (guardados) setAjustes(guardados);
              setError(null);
            }}
            onGuardar={() => void guardar()}
          />
        ) : (
          <p className="border-t border-line px-4 py-2.5 text-caption text-ink-muted">
            Las rondas suman: quien no contestó sigue con la oferta en la siguiente. Nada cambia hasta guardar, y queda en la bitácora.
          </p>
        )
      ) : (
        <p className="border-t border-line px-4 py-2.5 text-caption text-ink-muted">Para cambiar el despacho hace falta el permiso «Gestionar zonas y oleadas».</p>
      )}
    </div>
  );
}

function Numero({
  etiqueta,
  valor,
  minimo,
  paso,
  deshabilitado,
  onCambiar,
}: {
  etiqueta: string;
  valor: number;
  minimo: number;
  paso: number;
  deshabilitado: boolean;
  onCambiar: (valor: number) => void;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-micro font-medium uppercase tracking-[0.05em] text-ink-muted">{etiqueta}</span>
      <Input type="number" min={minimo} step={paso} disabled={deshabilitado} value={valor} onChange={(e) => onCambiar(Number(e.target.value))} className="tnum h-10" />
    </label>
  );
}
