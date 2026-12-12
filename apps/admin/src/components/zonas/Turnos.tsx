import { useMemo, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ShieldAlert } from 'lucide-react';
import {
  AJUSTES_TURNOS_DE_FABRICA,
  ROL_ADMINISTRADOR,
  ajustesDespachoSchema,
  distanciasDeCercania,
  type AjustesDespacho,
  type AjustesTurnos,
  type MotorDeDespacho,
} from '@tax/shared';
import { Button, Modal, Segmented, Skeleton, Switch, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../../api/client';
import { useSesion } from '../../api/queries';
import { BarraDeCambios } from '../FichaPiezas';
import { Despacho, Paso } from './Despacho';

/**
 * La pestaña Despacho desde la etapa 2 (11/12/2026): dos maneras de buscarle
 * taxi a una carrera, y solo una en uso.
 *
 *  - Por turnos: al lado, turnos del barrio, cercanía. Es la nueva.
 *  - Por rondas: la de siempre. Queda como regreso de emergencia.
 *
 * Cuál está en uso lo cambia solo el administrador. Los valores de la que no
 * está en uso se pueden dejar listos sin que afecten a nadie.
 */

const AJUSTES = ['admin', 'dispatch'] as const;

function useAjustesDeDespacho() {
  return useQuery({ queryKey: AJUSTES, queryFn: () => api.get<AjustesDespacho>('/v1/admin/dispatch') });
}

const metros = (m: number) => (m >= 1000 ? `${String(Math.round(m / 100) / 10).replace('.', ',')} km` : `${m} m`);

export function DespachoConMotor({ editable }: { editable: boolean }) {
  const ajustes = useAjustesDeDespacho();
  const enUso: MotorDeDespacho = ajustes.data?.turnos?.motor ?? 'actual';
  const [elegida, setElegida] = useState<MotorDeDespacho | null>(null);
  const vista = elegida ?? enUso;

  if (ajustes.isError) {
    // La pantalla de siempre ya sabe decir que no pudo leer los ajustes.
    return <Despacho editable={editable} />;
  }
  if (!ajustes.data) {
    return (
      <div className="space-y-3 rounded-lg border border-line bg-surface p-5 shadow-sm" aria-busy="true">
        <p className="text-base text-ink-secondary">Cargando los ajustes…</p>
        <Skeleton className="h-5 w-4/5" />
        <Skeleton className="h-64" />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <Motor enUso={enUso} />
      <Segmented
        value={vista}
        onChange={(v: MotorDeDespacho) => setElegida(v)}
        options={[
          { value: 'turnos', label: enUso === 'turnos' ? 'Por turnos · en uso' : 'Por turnos' },
          { value: 'actual', label: enUso === 'actual' ? 'Por rondas · en uso' : 'Por rondas' },
        ]}
      />
      {vista === 'turnos' ? (
        <Turnos key="turnos" guardados={ajustes.data} editable={editable} enUso={enUso === 'turnos'} />
      ) : (
        <Despacho key="rondas" editable={editable} />
      )}
    </div>
  );
}

/* -------------------------------------------------------------------- motor */

/** Cuál despacho está en uso, y el botón para cambiarlo: solo del administrador. */
function Motor({ enUso }: { enUso: MotorDeDespacho }) {
  const sesion = useSesion();
  const cliente = useQueryClient();
  const { push } = useToast();
  const [pregunta, setPregunta] = useState(false);
  const [cambiando, setCambiando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const esAdministrador = sesion.data?.user.role === ROL_ADMINISTRADOR;
  const aCual: MotorDeDespacho = enUso === 'turnos' ? 'actual' : 'turnos';

  const cambiar = async () => {
    setCambiando(true);
    setError(null);
    try {
      const datos = await api.patch<AjustesDespacho>('/v1/admin/dispatch/motor', { motor: aCual });
      cliente.setQueryData(AJUSTES, datos);
      void cliente.invalidateQueries({ queryKey: ['admin', 'colas'] });
      setPregunta(false);
      push(
        aCual === 'turnos'
          ? { tone: 'positive', title: 'Despacho por turnos en uso', description: 'Las carreras que entren desde ahora se buscan por turnos.' }
          : { tone: 'warning', title: 'Se volvió al despacho por rondas', description: 'Las carreras que entren desde ahora se buscan como antes. Las colas se vacían.' },
      );
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo cambiar.');
    } finally {
      setCambiando(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-line bg-surface px-4 py-3 shadow-sm">
      <div className="min-w-[14rem] flex-1">
        <p className="text-lg font-semibold text-ink">
          {enUso === 'turnos' ? 'En uso: despacho por turnos' : 'En uso: despacho por rondas'}
        </p>
        <p className="text-base text-ink-muted">
          {enUso === 'turnos'
            ? 'Primero el taxi que está al lado, luego los turnos del barrio y después por cercanía.'
            : 'El de siempre: tres rondas por cercanía. El despacho por turnos está apagado; sus valores se pueden dejar listos.'}
        </p>
      </div>
      {esAdministrador ? (
        enUso === 'turnos' ? (
          <Button variant="danger" icon={<ShieldAlert className="size-4" />} onClick={() => setPregunta(true)}>
            Regreso de emergencia
          </Button>
        ) : (
          <Button variant="primary" onClick={() => setPregunta(true)}>
            Prender el despacho por turnos
          </Button>
        )
      ) : (
        <p className="text-caption text-ink-muted">Solo el administrador puede cambiar cuál se usa.</p>
      )}

      <Modal
        open={pregunta}
        onClose={() => setPregunta(false)}
        title={aCual === 'turnos' ? 'Prender el despacho por turnos' : 'Volver al despacho por rondas'}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button onClick={() => setPregunta(false)}>No cambiar</Button>
            <Button variant={aCual === 'turnos' ? 'primary' : 'danger'} disabled={cambiando} onClick={() => void cambiar()}>
              {cambiando ? 'Cambiando…' : aCual === 'turnos' ? 'Sí, prender' : 'Sí, volver a las rondas'}
            </Button>
          </div>
        }
      >
        <div className="space-y-2 text-base text-ink-secondary">
          {aCual === 'turnos' ? (
            <>
              <p>Las carreras que entren desde ahora se buscan por turnos. Las que ya se están buscando terminan como iban.</p>
              <p>Hágalo cuando todos los conductores tengan la aplicación nueva: con la anterior no pueden enturnarse.</p>
            </>
          ) : (
            <>
              <p>Las carreras que entren desde ahora se buscan con las rondas de siempre. Las que ya se están buscando terminan como iban.</p>
              <p>Las colas se vacían y los conductores dejan de ver los turnos. Las sanciones que ya corrían se cumplen.</p>
            </>
          )}
          <p>El cambio queda anotado con su nombre.</p>
          {error ? <p className="font-semibold text-danger">{error}</p> : null}
        </div>
      </Modal>
    </div>
  );
}

/* ------------------------------------------------------------------- turnos */

function Regla({ numero, titulo, descripcion, cambiada, extra, children }: {
  numero: ReactNode;
  titulo: string;
  descripcion: string;
  cambiada?: boolean;
  /** A la derecha del título: el interruptor de los turnos. */
  extra?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className={cn('grid grid-cols-[2.5rem_minmax(0,1fr)] gap-3 border-b border-line px-4 py-3.5', cambiada && 'bg-accent-soft/40')}>
      <span className="flex size-9 items-center justify-center rounded-full bg-ink text-lg font-bold text-on-ink">{numero}</span>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-lg font-semibold text-ink">{titulo}</p>
          {extra}
        </div>
        <p className="text-base text-ink-muted">{descripcion}</p>
        {children ? <div className="mt-2 space-y-2">{children}</div> : null}
      </div>
    </div>
  );
}

function Fila({ etiqueta, children }: { etiqueta: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <span className="text-base text-ink">{etiqueta}</span>
      {children}
    </div>
  );
}

function Turnos({ guardados, editable, enUso }: { guardados: AjustesDespacho; editable: boolean; enUso: boolean }) {
  const cliente = useQueryClient();
  const { push } = useToast();
  const base = useMemo<AjustesTurnos>(() => ({ ...AJUSTES_TURNOS_DE_FABRICA, ...guardados.turnos }), [guardados]);
  const [t, setT] = useState<AjustesTurnos>(base);
  const [candidatos, setCandidatos] = useState(guardados.lejanos.candidatos);
  const [sinReportar, setSinReportar] = useState(guardados.posicionMaximaMin);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cambiar = (cambio: Partial<AjustesTurnos>) => setT((antes) => ({ ...antes, ...cambio }));
  const distinto = <K extends keyof AjustesTurnos>(campo: K) => t[campo] !== base[campo];

  const cambios = useMemo(() => {
    const nombres: [keyof AjustesTurnos, string][] = [
      ['alLadoM', 'Distancia de «al lado»'],
      ['turnos', 'Turnos encendidos o apagados'],
      ['turnoSeg', 'Segundos para aceptar'],
      ['turnosQueSeLlaman', 'Turnos que se llaman'],
      ['esperaFueraMin', 'Espera fuera del barrio'],
      ['sancionMin', 'Sanción por no aceptar'],
      ['cercaniaPasoM', 'Paso de la cercanía'],
      ['cercaniaEsperaSeg', 'Espera en cada distancia'],
      ['cercaniaMaxKm', 'Distancia máxima'],
      ['seguirBuscandoMin', 'Seguir buscando'],
    ];
    const lista = nombres.filter(([campo]) => t[campo] !== base[campo]).map(([, nombre]) => nombre);
    if (candidatos !== guardados.lejanos.candidatos) lista.push('Taxis a avisar');
    if (sinReportar !== guardados.posicionMaximaMin) lista.push('Minutos sin reportar');
    return lista;
  }, [t, base, candidatos, sinReportar, guardados]);

  const distancias = distanciasDeCercania(t);
  const turnosS = t.turnos ? t.turnosQueSeLlaman * t.turnoSeg : 0;
  const cercaniaS = distancias.length * t.cercaniaEsperaSeg;

  const guardar = async () => {
    const nuevos = { ...guardados, lejanos: { ...guardados.lejanos, candidatos }, posicionMaximaMin: sinReportar, turnos: t };
    const validacion = ajustesDespachoSchema.safeParse(nuevos);
    if (!validacion.success) {
      setError(validacion.error.issues[0]?.message ?? 'Revise los valores');
      return;
    }
    setGuardando(true);
    setError(null);
    try {
      const datos = await api.patch<AjustesDespacho>('/v1/admin/dispatch', validacion.data);
      cliente.setQueryData(AJUSTES, datos);
      setT({ ...AJUSTES_TURNOS_DE_FABRICA, ...datos.turnos });
      setCandidatos(datos.lejanos.candidatos);
      setSinReportar(datos.posicionMaximaMin);
      push({
        tone: 'positive',
        title: 'Turnos actualizados',
        description: enUso ? 'Las próximas carreras se buscan con los valores nuevos.' : 'Quedan listos para cuando se prenda el despacho por turnos.',
      });
    } catch (causa) {
      setError(causa instanceof ApiError ? causa.message : 'No se pudo guardar.');
    } finally {
      setGuardando(false);
    }
  };

  const no = !editable;

  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface shadow-sm">
      <div className="grid grid-cols-[minmax(0,1fr)] lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <div className="lg:border-r lg:border-line">
          <div className="border-b border-line px-4 py-3">
            <h2 className="text-lg font-semibold text-ink">Así se le busca taxi a cada carrera</h2>
            <p className="mt-1 text-base text-ink-muted">Las reglas van en el mismo orden en que el sistema busca taxi.</p>
          </div>

          <Regla numero={1} titulo="Al lado" descripcion="Si hay taxis libres pegados al cliente, van primero." cambiada={distinto('alLadoM')}>
            <Fila etiqueta="Distancia">
              <Paso valor={t.alLadoM} unidad="m" paso={50} minimo={50} maximo={500} cambiado={distinto('alLadoM')} deshabilitado={no} onCambiar={(v) => cambiar({ alLadoM: v })} etiqueta="distancia de al lado" />
            </Fila>
          </Regla>

          <Regla
            numero={2}
            titulo="Turnos"
            descripcion="Se llama a los enturnados del barrio, en orden."
            cambiada={distinto('turnos') || distinto('turnoSeg') || distinto('turnosQueSeLlaman') || distinto('esperaFueraMin') || distinto('sancionMin')}
            extra={<Switch checked={t.turnos} onChange={(v) => cambiar({ turnos: v })} label={t.turnos ? 'Encendido' : 'Apagado'} disabled={no} />}
          >
            {t.turnos ? (
              <>
                <Fila etiqueta="Segundos para aceptar">
                  <Paso valor={t.turnoSeg} unidad="s" paso={1} minimo={5} maximo={10} cambiado={distinto('turnoSeg')} deshabilitado={no} onCambiar={(v) => cambiar({ turnoSeg: v })} etiqueta="segundos para aceptar" />
                </Fila>
                <Fila etiqueta="Turnos que se llaman">
                  <Paso valor={t.turnosQueSeLlaman} unidad="" paso={1} minimo={1} maximo={10} cambiado={distinto('turnosQueSeLlaman')} deshabilitado={no} onCambiar={(v) => cambiar({ turnosQueSeLlaman: v })} etiqueta="turnos que se llaman" />
                </Fila>
                <Fila etiqueta="Espera si sale del barrio o pierde señal">
                  <Paso valor={t.esperaFueraMin} unidad="min" paso={1} minimo={1} maximo={10} cambiado={distinto('esperaFueraMin')} deshabilitado={no} onCambiar={(v) => cambiar({ esperaFueraMin: v })} etiqueta="minutos de espera fuera del barrio" />
                </Fila>
                <Fila etiqueta="Sanción si no acepta su turno">
                  <Paso valor={t.sancionMin} unidad="min" paso={5} minimo={0} maximo={240} cambiado={distinto('sancionMin')} deshabilitado={no} onCambiar={(v) => cambiar({ sancionMin: v })} etiqueta="minutos de sanción" texto={(v) => (v === 0 ? 'Sin sanción' : null)} />
                </Fila>
              </>
            ) : (
              <p className="text-base text-ink-secondary">Apagados: nadie se enturna y las carreras van de «al lado» a la cercanía.</p>
            )}
          </Regla>

          <Regla
            numero={3}
            titulo="Cercanía"
            descripcion="Se avisa a todos los libres, cada vez más lejos. Gana el primero que acepte."
            cambiada={distinto('cercaniaPasoM') || distinto('cercaniaEsperaSeg') || distinto('cercaniaMaxKm')}
          >
            <Fila etiqueta="Crece de a">
              <Paso valor={t.cercaniaPasoM} unidad="m" paso={50} minimo={100} maximo={1000} cambiado={distinto('cercaniaPasoM')} deshabilitado={no} onCambiar={(v) => cambiar({ cercaniaPasoM: v })} etiqueta="paso de la cercanía" />
            </Fila>
            <Fila etiqueta="Espera en cada distancia">
              <Paso valor={t.cercaniaEsperaSeg} unidad="s" paso={1} minimo={5} maximo={30} cambiado={distinto('cercaniaEsperaSeg')} deshabilitado={no} onCambiar={(v) => cambiar({ cercaniaEsperaSeg: v })} etiqueta="segundos en cada distancia" />
            </Fila>
            <Fila etiqueta="Distancia máxima">
              <Paso valor={t.cercaniaMaxKm} unidad="km" paso={0.5} minimo={0.5} maximo={3} cambiado={distinto('cercaniaMaxKm')} deshabilitado={no} onCambiar={(v) => cambiar({ cercaniaMaxKm: v })} etiqueta="distancia máxima" />
            </Fila>
          </Regla>

          <div className={cn('tone-critical grid grid-cols-[2.5rem_minmax(0,1fr)] gap-3 border-b border-line bg-[var(--tone-bg)] px-4 py-3.5')}>
            <span className="flex size-9 items-center justify-center rounded-full bg-danger-fill text-white">
              <AlertTriangle className="size-4" />
            </span>
            <div className="min-w-0">
              <p className="text-lg font-semibold text-[var(--tone-ink)]">Si nadie acepta</p>
              <p className="text-base text-[var(--tone-ink)]">Se avisa a la operadora y se busca de nuevo, sin pausa.</p>
              <div className="mt-2">
                <Fila etiqueta="Seguir buscando antes de cancelar">
                  <Paso valor={t.seguirBuscandoMin} unidad="min" paso={1} minimo={1} maximo={15} cambiado={distinto('seguirBuscandoMin')} deshabilitado={no} onCambiar={(v) => cambiar({ seguirBuscandoMin: v })} etiqueta="minutos de seguir buscando" />
                </Fila>
              </div>
            </div>
          </div>

          <div className="space-y-4 px-4 py-3.5">
            <p className="text-lg font-semibold text-ink">Casos especiales</p>
            <div>
              <p className="text-base font-medium text-ink">Si no hay ningún taxi hasta la distancia máxima</p>
              <p className="text-base text-ink-muted">Se avisa a los más cercanos que existan, en la ciudad y en las veredas.</p>
              <div className="mt-2">
                <Fila etiqueta="Taxis a avisar">
                  <Paso valor={candidatos} unidad="" paso={1} minimo={1} maximo={20} cambiado={candidatos !== guardados.lejanos.candidatos} deshabilitado={no} onCambiar={setCandidatos} etiqueta="taxis a avisar" />
                </Fila>
              </div>
            </div>
            <div>
              <p className="text-base font-medium text-ink">Taxi sin ubicación</p>
              <p className="text-base text-ink-muted">Se le cierra el turno de trabajo. Cinco minutos antes le llega un aviso.</p>
              <div className="mt-2">
                <Fila etiqueta="Minutos sin reportar">
                  <Paso valor={sinReportar} unidad="min" paso={5} minimo={5} maximo={120} cambiado={sinReportar !== guardados.posicionMaximaMin} deshabilitado={no} onCambiar={setSinReportar} etiqueta="minutos sin reportar" />
                </Fila>
              </div>
            </div>
          </div>
        </div>

        <aside className="border-t border-line bg-surface-sunk px-4 py-4 lg:border-t-0">
          <p className="text-lg font-semibold text-ink">Así queda</p>
          <ol className="mt-2 space-y-2.5 text-base text-ink-secondary">
            <li>
              <span className="font-semibold text-ink">1.</span> Los taxis libres a {metros(t.alLadoM)} o menos del cliente la reciben primero, y de ellos el enturnado del barrio. Tienen {t.turnoSeg} s.
            </li>
            <li>
              <span className="font-semibold text-ink">2.</span>{' '}
              {t.turnos
                ? `Hasta ${t.turnosQueSeLlaman} ${t.turnosQueSeLlaman === 1 ? 'turno' : 'turnos'} del barrio, de a uno, ${t.turnoSeg} s cada uno (${turnosS} s como mucho). ${
                    t.sancionMin > 0 ? `Quien no acepta sale de la cola y queda en pausa ${t.sancionMin} min.` : 'Quien no acepta sale de la cola, sin sanción.'
                  }`
                : 'Sin turnos.'}
            </li>
            <li>
              <span className="font-semibold text-ink">3.</span> Por cercanía, a todos los libres: {metros(distancias[0] ?? 0)}
              {distancias.length > 1 ? `, ${metros(distancias[1]!)}` : ''}
              {distancias.length > 3 ? '…' : ''}
              {distancias.length > 2 ? ` hasta ${metros(distancias[distancias.length - 1]!)}` : ''}. Son {distancias.length}{' '}
              {distancias.length === 1 ? 'distancia' : 'distancias'} de {t.cercaniaEsperaSeg} s ({cercaniaS} s como mucho); las que no tienen taxis se saltan al instante.
            </li>
            <li>
              <span className="font-semibold text-ink">Si nadie acepta:</span> la operadora recibe el aviso y la búsqueda empieza de nuevo. {t.seguirBuscandoMin === 1 ? 'Al minuto' : `A los ${t.seguirBuscandoMin} min`} la
              carrera se cancela sola y el cliente recibe el mensaje.
            </li>
          </ol>
          <p className="mt-3 rounded-md border border-line bg-surface px-3 py-2 text-base text-ink">
            Una vuelta completa dura como mucho <span className="tnum font-semibold">{t.turnoSeg + turnosS + cercaniaS} s</span>.
          </p>
          {!enUso ? (
            <p className="mt-3 text-base text-ink-muted">El despacho por turnos está apagado: estos valores no afectan a ninguna carrera hasta que el administrador lo prenda.</p>
          ) : null}
        </aside>
      </div>

      {editable ? (
        cambios.length > 0 || error ? (
          <BarraDeCambios
            cambios={cambios}
            error={error}
            guardando={guardando}
            onDescartar={() => {
              setT(base);
              setCandidatos(guardados.lejanos.candidatos);
              setSinReportar(guardados.posicionMaximaMin);
              setError(null);
            }}
            onGuardar={() => void guardar()}
          />
        ) : (
          <p className="border-t border-line px-4 py-2.5 text-caption text-ink-muted">
            Solo quien tiene el permiso «Gestionar zonas y rondas» puede cambiarlo. Cada cambio queda anotado.
          </p>
        )
      ) : (
        <p className="border-t border-line px-4 py-2.5 text-caption text-ink-muted">Para cambiar los turnos hace falta el permiso «Gestionar zonas y rondas».</p>
      )}
    </div>
  );
}
