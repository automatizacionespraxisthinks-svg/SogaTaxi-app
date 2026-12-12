import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, Minus, Plus } from 'lucide-react';
import type { AjustesDespacho, Ambito, Zone } from '@tax/shared';
import { AJUSTES_DESPACHO_DE_FABRICA, ajustesDespachoSchema, centroYRadioDe, haversineKm, poligonoCircular } from '@tax/shared';
import { Button, Input, Skeleton, cn, useToast } from '@tax/ui';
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
export function Paso({
  valor,
  unidad,
  paso,
  minimo,
  maximo,
  cambiado,
  deshabilitado,
  onCambiar,
  etiqueta,
  texto,
}: {
  valor: number;
  unidad: string;
  /** Para decir un valor con palabras: «Sin sanción» en vez de «0 min». */
  texto?: (valor: number) => string | null;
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
        {texto?.(valor) ?? `${String(valor).replace('.', ',')} ${unidad}`}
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
  /*
   * Si no se pudieron leer los ajustes (03/12/2026): antes se quedaban a la
   * vista los de fábrica como si fueran los reales. Ahora no se muestra nada
   * hasta que lleguen, y si fallan, se dice y se deja reintentar.
   */
  const [cargaFallida, setCargaFallida] = useState<string | null>(null);
  const [intento, setIntento] = useState(0);
  const [especiales, setEspeciales] = useState(false);
  /*
   * Casco urbano o veredas (03/12/2026): dos juegos de rondas, y esta
   * pantalla muestra uno a la vez. Toda carrera es de uno de los dos
   * (`ambitoDelPunto` en @tax/shared): lo que no es casco es vereda.
   */
  const [ambito, setAmbito] = useState<Ambito>('urbano');
  const clave = ambito === 'rural' ? 'rondasRurales' : 'rondas';
  const rural = ambito === 'rural';

  useEffect(() => {
    let vivo = true;
    setCargaFallida(null);
    api
      .get<AjustesDespacho>('/v1/admin/dispatch')
      .then((datos) => {
        if (!vivo) return;
        setGuardados(datos);
        setAjustes(datos);
      })
      .catch((causa: unknown) => {
        if (vivo) setCargaFallida(causa instanceof ApiError ? causa.message : 'Revise la conexión.');
      });
    return () => {
      vivo = false;
    };
  }, [intento]);

  const ronda = (wave: 1 | 2 | 3, cambio: { radiusKm?: number; timeoutSeconds?: number }) =>
    setAjustes((a) => ({ ...a, [clave]: a[clave].map((r) => (r.wave === wave ? { ...r, ...cambio } : r)) }));
  const lejanos = (cambio: Partial<AjustesDespacho['lejanos']>) => setAjustes((a) => ({ ...a, lejanos: { ...a.lejanos, ...cambio } }));

  // El cliente de ejemplo: el punto de partida de la ciudad, o el centro del mapa.
  const centro = useMemo(() => {
    const referencia = zones.find((z) => z.esReferencia) ?? zones.find((z) => z.kind === 'urbano');
    return referencia ? centroYRadioDe(referencia.polygon).center : { lat: CENTRO_DEL_MAPA[1], lng: CENTRO_DEL_MAPA[0] };
  }, [zones]);

  // Las rondas, como anillos en el mapa.
  const anillos = useMemo<Zone[]>(
    () =>
      ajustes[clave].map((r) => ({
        id: `ronda-${r.wave}`,
        name: `Ronda ${r.wave}`,
        kind: 'urbano',
        polygon: poligonoCircular(centro.lat, centro.lng, r.radiusKm).coordinates[0]!.map(([lng, lat]) => ({ lat, lng })),
        tortuosity: 1,
        waves: [],
      })),
    [ajustes, clave, centro],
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
    for (const [donde, juego] of [['casco urbano', 'rondas'], ['veredas', 'rondasRurales']] as const) {
      for (const r of ajustes[juego]) {
        const antes = guardados[juego].find((g) => g.wave === r.wave);
        if (!antes) continue;
        if (antes.radiusKm !== r.radiusKm) lista.push(`Rango de la ronda ${r.wave} (${donde})`);
        if (antes.timeoutSeconds !== r.timeoutSeconds) lista.push(`Espera de la ronda ${r.wave} (${donde})`);
      }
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
      push({ tone: 'positive', title: 'Despacho actualizado', description: 'Las próximas carreras se despachan con los valores nuevos, en el casco urbano y en las veredas.' });
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo guardar.');
    } finally {
      setGuardando(false);
    }
  };

  if (cargaFallida) {
    return (
      <div className="tone-critical rounded-lg border-2 border-[var(--danger-fill)] bg-surface p-5 shadow-sm">
        <p className="flex items-center gap-2 text-lg font-semibold text-danger">
          <AlertTriangle className="size-5 shrink-0" />
          No se pudieron leer los ajustes de despacho
        </p>
        <p className="mt-1 text-base text-ink-secondary">
          El despacho sigue funcionando con lo que estaba guardado. Aquí no se muestra nada para no confundir. {cargaFallida}
        </p>
        <Button className="mt-3" onClick={() => setIntento((n) => n + 1)}>
          Intentar de nuevo
        </Button>
      </div>
    );
  }

  if (!guardados) {
    return (
      <div className="space-y-3 rounded-lg border border-line bg-surface p-5 shadow-sm" aria-busy="true">
        <p className="text-base text-ink-secondary">Cargando los ajustes…</p>
        <Skeleton className="h-5 w-4/5" />
        <Skeleton className="h-5 w-2/3" />
        <Skeleton className="h-5 w-3/4" />
        <Skeleton className="h-64" />
      </div>
    );
  }

  const rondas = ajustes[clave];
  const mayor = Math.max(...rondas.map((r) => r.radiusKm));
  const esperaTotal = rondas.reduce((s, r) => s + r.timeoutSeconds, 0);
  const sinNadieEnLaPrimera = !rural && cuantos(rondas[0]?.radiusKm ?? 0) === 0 && libres.length > 0;

  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
      <div className="grid grid-cols-[minmax(0,1fr)] lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="relative min-h-[26rem] border-b border-line lg:border-b-0 lg:border-r">
          <div className="absolute inset-0">
            <MapaDeCarrera punto={centro} zonas={anillos} drivers={drivers} abarcarKm={mayor} className="size-full rounded-none border-0" />
          </div>
          <div className="pointer-events-none absolute inset-x-3 bottom-3 rounded-lg bg-ink px-4 py-3 text-on-ink shadow-lg">
            <p className="text-caption text-on-ink-muted">{rural ? 'Taxis libres que recibirían el aviso ahora, con estos rangos medidos desde el centro' : 'Taxis libres que recibirían el aviso ahora, para un cliente en el centro'}</p>
            <p className="mt-0.5 flex flex-wrap gap-x-4 text-lg font-semibold">
              {rondas.map((r) => {
                const ahora = cuantos(r.radiusKm);
                const antes = guardados ? cuantos(guardados[clave].find((g) => g.wave === r.wave)?.radiusKm ?? r.radiusKm) : ahora;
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
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-lg font-semibold text-ink">Así se le busca taxi a cada carrera</h2>
              <div role="tablist" aria-label="Casco urbano o veredas" className="inline-flex rounded-md border border-line-strong bg-surface-sunk p-0.5">
                {(
                  [
                    ['urbano', 'Casco urbano'],
                    ['rural', 'Veredas'],
                  ] as const
                ).map(([valor, texto]) => (
                  <button
                    key={valor}
                    type="button"
                    role="tab"
                    aria-selected={ambito === valor}
                    onClick={() => setAmbito(valor)}
                    className={cn(
                      'rounded px-3 py-1.5 text-base',
                      ambito === valor ? 'bg-surface font-semibold text-ink shadow-sm' : 'text-ink-secondary hover:text-ink',
                    )}
                  >
                    {texto}
                  </button>
                ))}
              </div>
            </div>
            <p className="mt-1 text-base text-ink-muted">
              {rural
                ? 'Para las carreras de las veredas: todo lo que queda fuera del casco urbano y dentro de Sogamoso. Cada ronda avisa a todos los taxis libres dentro de su rango, y se la lleva el primero que acepta.'
                : 'Para las carreras del casco urbano. Cada ronda avisa a todos los taxis libres dentro de su rango, y se la lleva el primero que acepta.'}
            </p>
          </div>

          {rondas.map((r) => {
            const antes = guardados?.[clave].find((g) => g.wave === r.wave);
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
                    <Paso valor={r.radiusKm} unidad="km" paso={pasoDeKm} minimo={0.1} maximo={rural ? 40 : 15} cambiado={cambioRango} deshabilitado={!editable} onCambiar={(v) => ronda(r.wave, { radiusKm: v })} etiqueta={`rango de la ronda ${r.wave}`} />
                    <span className="text-base text-ink-muted">y esperar</span>
                    <Paso valor={r.timeoutSeconds} unidad="s" paso={5} minimo={5} maximo={rural ? 300 : 120} cambiado={cambioEspera} deshabilitado={!editable} onCambiar={(v) => ronda(r.wave, { timeoutSeconds: v })} etiqueta={`espera de la ronda ${r.wave}`} />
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
        <p className="border-t border-line px-4 py-2.5 text-caption text-ink-muted">Para cambiar el despacho hace falta el permiso «Gestionar zonas y rondas».</p>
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
