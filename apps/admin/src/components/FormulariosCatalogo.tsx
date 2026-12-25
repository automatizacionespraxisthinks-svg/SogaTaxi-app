import { useEffect, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, MessageSquareQuote, Plus, Trash2, X } from 'lucide-react';
import type { Place, Point, Zone } from '@tax/shared';
import {
  MAX_PALABRAS_CLAVE,
  ZONA_POR_DEFECTO,
  buscarLugar,
  cambiosZonaSchema,
  centroYRadioDe,
  normalizarParaBuscar,
  nucleoDe,
  nuevaZonaSchema,
  nuevoLugarSchema,
  zonaMasCercana,
  poligonoCircular,
  zonasEncimadas,
} from '@tax/shared';
import { Banner, Button, Field, Input, Modal, SectionLabel, Segmented, cn, useToast } from '@tax/ui';
import { ApiError, api } from '../api/client';
import { actions, useLive } from '../live/store';
import { SelectorDePunto } from './SelectorDePunto';

const mensajeDe = (error: unknown) =>
  error instanceof ApiError ? error.message : 'No se pudo guardar. Revise la conexión y vuelva a intentarlo.';

/** El primer problema que encuentra un esquema, para decirlo en una línea. */
function primerError(resultado: { success: boolean; error?: { issues: { message: string }[] } }): string | null {
  return resultado.success ? null : (resultado.error?.issues[0]?.message ?? 'Revise los datos');
}

/* --------------------------------------------------------------- zona --- */

/**
 * Crear una zona: un círculo con su centro, su radio y su tipo.
 *
 * La vista previa es el mismo polígono que guardará la API. Si se monta sobre
 * otra zona se avisa aquí mismo, antes de enviar, y la API lo vuelve a
 * comprobar: un punto en dos zonas no sabría con qué oleadas despacharse.
 */
export function FormularioZona({ open, onClose }: { open: boolean; onClose: () => void }) {
  const zonas = useLive((s) => s.zones);
  const toast = useToast();
  const [nombre, setNombre] = useState('');
  const [tipo, setTipo] = useState<'urbano' | 'rural'>('urbano');
  const [radio, setRadio] = useState<number>(ZONA_POR_DEFECTO.urbano.radiusKm);
  const [tortuosidad, setTortuosidad] = useState<number>(ZONA_POR_DEFECTO.urbano.tortuosity);
  const [centro, setCentro] = useState<Point>();
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setNombre('');
    setTipo('urbano');
    setRadio(ZONA_POR_DEFECTO.urbano.radiusKm);
    setTortuosidad(ZONA_POR_DEFECTO.urbano.tortuosity);
    setCentro(undefined);
    setError(null);
  }, [open]);

  const cambiarTipo = (nuevo: 'urbano' | 'rural') => {
    setTipo(nuevo);
    setRadio(ZONA_POR_DEFECTO[nuevo].radiusKm);
    setTortuosidad(ZONA_POR_DEFECTO[nuevo].tortuosity);
  };

  const encima =
    centro && radio > 0
      ? zonas.find((z) =>
          zonasEncimadas(
            poligonoCircular(centro.lat, centro.lng, radio).coordinates[0]!.map(([lng, lat]) => ({ lat, lng })),
            z.polygon,
          ),
        )
      : undefined;

  const entrada = { name: nombre, kind: tipo, center: centro, radiusKm: radio, tortuosity: tortuosidad };
  const invalido = centro ? primerError(nuevaZonaSchema.safeParse(entrada)) : 'Toque el mapa para poner el centro';

  const crear = async () => {
    if (invalido || encima) return;
    setGuardando(true);
    setError(null);
    try {
      await api.post('/v1/admin/zones', entrada);
      await actions.refreshZones();
      toast.push({
        tone: 'positive',
        title: 'Zona creada',
        description: `${nombre.trim()}: las carreras que se pidan ahí o cerca se cuentan en esta zona.`,
      });
      onClose();
    } catch (causa) {
      setError(mensajeDe(causa));
    } finally {
      setGuardando(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      // Un clic afuera no se lleva lo escrito (24/12/2026): se sale con «Cancelar».
      soloConBotones
      width="lg"
      title="Nueva zona"
      subtitle="Un barrio o una vereda, como círculo. Sirve para las estadísticas: el despacho es por cercanía y no depende de la zona."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="primary" loading={guardando} disabled={Boolean(invalido || encima)} onClick={() => void crear()}>
            Crear zona
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]">
        <div className="space-y-4">
          <Field label="Nombre" required>
            <Input autoFocus value={nombre} onChange={(e) => setNombre(e.target.value)} placeholder="Vereda Rincón de España" />
          </Field>

          <Field label="Tipo" hint="Barrio del casco urbano o vereda. Solo clasifica: no cambia a quién se le avisa.">
            <Segmented<'urbano' | 'rural'>
              value={tipo}
              onChange={cambiarTipo}
              options={[
                { value: 'urbano', label: 'Casco urbano' },
                { value: 'rural', label: 'Vereda' },
              ]}
            />
          </Field>

          <Field label="Radio (km)" required hint="De 0,3 a 15 km. El círculo punteado del mapa es la zona.">
            <Input
              type="number"
              step="0.1"
              min="0.3"
              max="15"
              value={Number.isFinite(radio) ? radio : ''}
              onChange={(e) => setRadio(Number(e.target.value))}
            />
          </Field>

          <Field
            label="Factor de tortuosidad"
            hint="Cuánto más larga es la ruta real que la línea recta: 1,3 en el casco, 1,8 en vereda. Afina el tiempo estimado."
          >
            <Input
              type="number"
              step="0.05"
              min="1"
              max="3"
              value={Number.isFinite(tortuosidad) ? tortuosidad : ''}
              onChange={(e) => setTortuosidad(Number(e.target.value))}
            />
          </Field>

          {encima ? (
            <Banner tone="critical" icon={<AlertTriangle className="size-4" />}>
              Se monta sobre «{encima.name}». Mueva el centro o reduzca el radio.
            </Banner>
          ) : null}
          {error ? (
            <Banner tone="critical" icon={<AlertTriangle className="size-4" />}>
              {error}
            </Banner>
          ) : null}
        </div>

        <SelectorDePunto
          valor={centro}
          onCambiar={setCentro}
          zonas={zonas}
          radioKm={radio}
          tipoVistaPrevia={tipo}
          className="min-h-96"
        />
      </div>
    </Modal>
  );
}

/* --------------------------------------------- mover o cambiar tamaño --- */

/**
 * Mover una zona o cambiarle el tamaño.
 *
 * El centro y el radio no se guardan en la tabla —solo queda el polígono—, así
 * que se vuelven a sacar de él con `centroYRadioDe` para rellenar el
 * formulario. Antes la ficha de la zona solo dejaba cambiar las oleadas: para
 * corregir un círculo mal puesto había que borrar la zona y crearla otra vez,
 * con los lugares y las carreras que colgaban de ella.
 */
/** Con `key` por zona: el mapa abre centrado en ella, no en la anterior (15/12/2026). */
export function FormularioMoverZona(props: { zona: Zone | null; open: boolean; onClose: () => void }) {
  return <MoverZona key={props.zona?.id ?? 'ninguna'} {...props} />;
}

function MoverZona({
  zona,
  open,
  onClose,
}: {
  zona: Zone | null;
  open: boolean;
  onClose: () => void;
}) {
  const zonas = useLive((s) => s.zones);
  const toast = useToast();
  const [radio, setRadio] = useState(() => (zona ? centroYRadioDe(zona.polygon).radiusKm : 0));
  const [centro, setCentro] = useState<Point | undefined>(() => (zona ? centroYRadioDe(zona.polygon).center : undefined));
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !zona) return;
    const actual = centroYRadioDe(zona.polygon);
    setCentro(actual.center);
    setRadio(actual.radiusKm);
    setError(null);
  }, [open, zona]);

  // Contra las demás, no contra todas: una zona siempre se toca consigo misma.
  const otras = zona ? zonas.filter((z) => z.id !== zona.id) : zonas;
  const encima =
    centro && radio > 0
      ? otras.find((z) =>
          zonasEncimadas(
            poligonoCircular(centro.lat, centro.lng, radio).coordinates[0]!.map(([lng, lat]) => ({ lat, lng })),
            z.polygon,
          ),
        )
      : undefined;

  const cambios = { center: centro, radiusKm: radio };
  const invalido = centro
    ? primerError(cambiosZonaSchema.safeParse(cambios))
    : 'Toque el mapa para poner el centro';

  const guardar = async () => {
    if (!zona || invalido || encima) return;
    setGuardando(true);
    setError(null);
    try {
      await api.patch(`/v1/admin/zones/${zona.id}`, cambios);
      await actions.refreshZones();
      toast.push({
        tone: 'positive',
        title: 'Zona actualizada',
        // El despacho es por cercanía, no por zona (03/12/2026): decir que usaba el
        // círculo era falso. La zona solo agrupa las carreras en Reportes.
        description: `${zona.name}: las carreras que entren de ahora en adelante quedan en el círculo nuevo. La zona sirve para agrupar las carreras en Reportes.`,
      });
      onClose();
    } catch (causa) {
      setError(mensajeDe(causa));
    } finally {
      setGuardando(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      // Un clic afuera no se lleva lo escrito (24/12/2026): se sale con «Cancelar».
      soloConBotones
      width="lg"
      title={zona ? `Mover ${zona.name}` : 'Mover la zona'}
      subtitle="El centro y el tamaño del círculo. Las carreras ya creadas conservan la zona que tenían."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            variant="primary"
            loading={guardando}
            disabled={Boolean(invalido || encima)}
            onClick={() => void guardar()}
          >
            Guardar
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]">
        <div className="space-y-4">
          <Field label="Radio (km)" required hint="De 0,3 a 15 km. El círculo punteado del mapa es la zona.">
            <Input
              type="number"
              step="0.1"
              min="0.3"
              max="15"
              value={Number.isFinite(radio) ? radio : ''}
              onChange={(e) => setRadio(Number(e.target.value))}
            />
          </Field>

          <p className="text-caption text-ink-muted">
            Toque el mapa, o pegue un enlace de Google Maps, para mover el centro.
          </p>

          {encima ? (
            <Banner tone="critical" icon={<AlertTriangle className="size-4" />}>
              Se monta sobre «{encima.name}». Mueva el centro o reduzca el radio.
            </Banner>
          ) : null}
          {error ? (
            <Banner tone="critical" icon={<AlertTriangle className="size-4" />}>
              {error}
            </Banner>
          ) : null}
        </div>

        {/* `ZoneKind` también admite «vereda», que el selector no conoce: para
            la vista previa cuenta como rural, igual que la etiqueta «Vereda»
            del formulario de creación. */}
        <SelectorDePunto
          valor={centro}
          onCambiar={setCentro}
          zonas={otras}
          radioKm={radio}
          tipoVistaPrevia={zona?.kind === 'urbano' ? 'urbano' : 'rural'}
          className="min-h-96"
        />
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------- lugar --- */

/**
 * Crear o editar un lugar del catálogo.
 *
 * Lo importante son las palabras clave: así lo nombran los clientes. Con
 * ellas el asistente ubica un pedido que llega sin ubicación y sin dirección
 * —«frente a la terminal», «donde Don Pacho»—, y el taxi va al punto del
 * lugar. El probador de abajo usa la misma búsqueda que la API.
 */
interface PropsDeLugar {
  open: boolean;
  onClose: () => void;
  /** Con lugar, se edita; sin él, se crea. */
  lugar?: Place;
  lugares: Place[];
}

/** Con `key` por lugar: el mapa abre centrado en él, no en el anterior (15/12/2026). */
export function FormularioLugar(props: PropsDeLugar) {
  return <Lugar key={props.lugar?.id ?? 'nuevo'} {...props} />;
}

function Lugar({ open, onClose, lugar, lugares }: PropsDeLugar) {
  const zonas = useLive((s) => s.zones);
  const toast = useToast();
  const qc = useQueryClient();
  const [nombre, setNombre] = useState(lugar?.name ?? '');
  const [palabras, setPalabras] = useState<string[]>(lugar?.aliases ?? []);
  const [borrador, setBorrador] = useState('');
  const [avisoPalabra, setAvisoPalabra] = useState<string | null>(null);
  const [punto, setPunto] = useState<Point | undefined>(lugar?.point);
  /** Quitar del catálogo pide un segundo clic. */
  const [porQuitar, setPorQuitar] = useState(false);
  const [prueba, setPrueba] = useState('');
  const [guardando, setGuardando] = useState<'guardar' | 'quitar' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setNombre(lugar?.name ?? '');
    setPalabras(lugar?.aliases ?? []);
    setPunto(lugar?.point);
    setBorrador('');
    setPrueba('');
    setAvisoPalabra(null);
    setError(null);
  }, [open, lugar]);

  // De quién es cada nombre y palabra clave, sin contar este mismo lugar.
  const ocupadas = new Map<string, string>();
  for (const otro of lugares) {
    if (otro.id === lugar?.id) continue;
    // Por núcleo, como compara la API: «la terminal» y «terminal» chocan.
    for (const p of [otro.name, ...otro.aliases]) ocupadas.set(nucleoDe(p), otro.name);
  }

  /** La lista con lo escrito agregado; null si esa palabra no sirve (y dice por qué). */
  const conElBorrador = (): string[] | null => {
    const avisar = (motivo: string) => {
      setAvisoPalabra(motivo);
      return null;
    };
    const palabra = borrador.trim().replace(/\s+/g, ' ');
    if (!normalizarParaBuscar(palabra)) return palabras;
    if (normalizarParaBuscar(palabra).length < 3) return avisar('Necesita al menos 3 letras.');
    const clave = nucleoDe(palabra);
    if (palabras.some((p) => nucleoDe(p) === clave)) return avisar('Ya está en la lista, con otras palabras.');
    const dueno = ocupadas.get(clave);
    if (dueno) return avisar(`«${palabra}» ya es de «${dueno}»: dos lugares no pueden compartirla.`);
    if (palabras.length >= MAX_PALABRAS_CLAVE) return avisar(`Hasta ${MAX_PALABRAS_CLAVE} palabras clave.`);
    return [...palabras, palabra];
  };

  const agregar = () => {
    const lista = conElBorrador();
    if (!lista) return;
    setPalabras(lista);
    setBorrador('');
    setAvisoPalabra(null);
  };

  const alTeclear = (e: KeyboardEvent<HTMLInputElement>) => {
    // Enter o coma agregan la palabra; no envían el formulario.
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      agregar();
    } else if (e.key === 'Backspace' && !borrador && palabras.length) {
      setPalabras(palabras.slice(0, -1));
    }
  };

  // Dentro de una zona o cerca de una: la misma regla con la que la API anota el lugar.
  const zona = punto ? zonaMasCercana(punto, zonas)?.zona : undefined;
  const entrada = { name: nombre, aliases: palabras, point: punto };
  const invalido = !punto
    ? 'Toque el mapa para poner el punto del lugar'
    : ocupadas.get(nucleoDe(nombre))
        ? `«${nombre.trim()}» ya está en el catálogo como «${ocupadas.get(nucleoDe(nombre))}»`
        : primerError(nuevoLugarSchema.safeParse(entrada));

  const reconocido = prueba.trim()
    ? buscarLugar(prueba, [{ id: 'este', name: nombre || '—', aliases: palabras, uses: 0 }])
    : null;
  const deOtro = prueba.trim() && !reconocido ? buscarLugar(prueba, lugares.filter((l) => l.id !== lugar?.id)) : null;

  const guardar = async () => {
    if (invalido) return;
    // Una palabra escrita sin pulsar Enter también cuenta; si no sirve, se dice y no se guarda.
    const aliases = conElBorrador();
    if (!aliases) return;
    setGuardando('guardar');
    setError(null);
    try {
      if (lugar) await api.patch(`/v1/admin/places/${lugar.id}`, { ...entrada, aliases });
      else await api.post('/v1/admin/places', { ...entrada, aliases });
      await qc.invalidateQueries({ queryKey: ['places'] });
      toast.push({
        tone: 'positive',
        title: lugar ? 'Lugar actualizado' : 'Lugar agregado al catálogo',
        description: aliases.length
          ? `El asistente lo reconoce por ${aliases.length} ${aliases.length === 1 ? 'palabra clave' : 'palabras clave'} y por su nombre.`
          : 'El asistente lo reconoce por su nombre. Con palabras clave lo reconocería mejor.',
      });
      onClose();
    } catch (causa) {
      setError(mensajeDe(causa));
    } finally {
      setGuardando(null);
    }
  };

  const quitar = async () => {
    if (!lugar) return;
    if (!porQuitar) {
      setPorQuitar(true);
      return;
    }
    setGuardando('quitar');
    setError(null);
    try {
      await api.patch(`/v1/admin/places/${lugar.id}`, { active: false });
      await qc.invalidateQueries({ queryKey: ['places'] });
      toast.push({ tone: 'info', title: 'Lugar quitado del catálogo', description: `${lugar.name} ya no se reconoce en los pedidos.` });
      onClose();
    } catch (causa) {
      setError(mensajeDe(causa));
    } finally {
      setGuardando(null);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      // Un clic afuera no se lleva lo escrito (24/12/2026): se sale con «Cancelar».
      soloConBotones
      width="lg"
      title={lugar ? `Editar «${lugar.name}»` : 'Nuevo lugar'}
      subtitle="Un sitio de Sogamoso que los clientes nombran sin dirección. El taxi va al punto que marque."
      footer={
        <>
          {lugar ? (
            <Button
              variant="ghost-danger"
              icon={<Trash2 className="size-3.5" />}
              loading={guardando === 'quitar'}
              onClick={() => void quitar()}
              onBlur={() => setPorQuitar(false)}
              className="mr-auto"
            >
              {porQuitar ? 'Confirmar: quitar' : 'Quitar del catálogo'}
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="primary" loading={guardando === 'guardar'} disabled={Boolean(invalido)} onClick={() => void guardar()}>
            {lugar ? 'Guardar' : 'Agregar lugar'}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <div className="space-y-5">
          <Field label="Nombre del lugar" required>
            <Input autoFocus value={nombre} onChange={(e) => setNombre(e.target.value)} placeholder="Terminal de transporte" />
          </Field>

          {/* Lugares frecuentes: cómo lo dice la gente. */}
          <section className="space-y-2.5 rounded-lg border border-line bg-surface-sunk p-3.5">
            <div>
              <SectionLabel>Cómo lo nombran los clientes</SectionLabel>
              <p className="mt-1 text-caption text-ink-muted">
                Palabras clave para que el asistente reconozca el lugar aunque el cliente no dé una dirección.
                Escríbalas como las dicen: «la terminal», «donde Don Pacho», «frente a la iglesia».
              </p>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {palabras.map((p) => (
                <span
                  key={p}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--brand-line)] bg-accent-soft py-0.5 pl-2.5 pr-1 text-caption text-accent-ink"
                >
                  {p}
                  <button
                    type="button"
                    aria-label={`Quitar «${p}»`}
                    onClick={() => setPalabras(palabras.filter((x) => x !== p))}
                    className="flex size-4 items-center justify-center rounded-full hover:bg-surface"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ))}
              {palabras.length === 0 ? (
                <span className="text-caption text-ink-muted">Todavía ninguna: solo lo reconocería por su nombre.</span>
              ) : null}
            </div>

            <div className="flex gap-2">
              <Input
                value={borrador}
                onChange={(e) => {
                  setBorrador(e.target.value);
                  setAvisoPalabra(null);
                }}
                onKeyDown={alTeclear}
                placeholder="Escriba una y pulse Enter"
                aria-label="Nueva palabra clave"
                className="flex-1"
              />
              <Button variant="secondary" icon={<Plus className="size-3.5" />} onClick={agregar} disabled={!borrador.trim()}>
                Agregar
              </Button>
            </div>
            <p className={cn('text-micro', avisoPalabra ? 'text-[var(--t-critical-ink)]' : 'text-ink-muted')}>
              {avisoPalabra ?? `${palabras.length} de ${MAX_PALABRAS_CLAVE}. Mayúsculas y tildes no importan.`}
            </p>

            <div className="space-y-1.5 border-t border-line pt-2.5">
              <label className="flex items-center gap-1.5 text-micro font-semibold uppercase tracking-[0.06em] text-ink-muted">
                <MessageSquareQuote className="size-3.5" />
                Pruébelo como lo escribiría un cliente
              </label>
              <Input value={prueba} onChange={(e) => setPrueba(e.target.value)} placeholder="Estoy frente a la terminal, al lado de la panadería" />
              {prueba.trim() ? (
                reconocido ? (
                  <p className="flex items-center gap-1.5 text-caption text-[var(--t-positive-ink)]">
                    <CheckCircle2 className="size-3.5" />
                    Lo reconoce por «{reconocido.palabra}».
                  </p>
                ) : deOtro ? (
                  <p className="flex items-center gap-1.5 text-caption text-[var(--t-warning-ink)]">
                    <AlertTriangle className="size-3.5" />
                    Reconocería otro lugar: «{deOtro.lugar.name}», por «{deOtro.palabra}».
                  </p>
                ) : (
                  <p className="flex items-center gap-1.5 text-caption text-ink-muted">
                    <AlertTriangle className="size-3.5" />
                    No lo reconoce. Agregue la palabra que usó el cliente.
                  </p>
                )
              ) : null}
            </div>
          </section>

          {error ? (
            <Banner tone="critical" icon={<AlertTriangle className="size-4" />}>
              {error}
            </Banner>
          ) : null}
        </div>

        <div className="flex flex-col gap-2">
          <SectionLabel>Dónde queda</SectionLabel>
          <SelectorDePunto valor={punto} onCambiar={setPunto} zonas={zonas} className="min-h-96 flex-1" />
          {punto ? (
            zona ? (
              <p className="text-caption text-ink-secondary">
                Queda en <span className="font-semibold text-ink">{zona.name}</span> ·{' '}
                {zona.kind === 'rural' ? 'vereda' : 'casco urbano'}
              </p>
            ) : (
              <p className="text-caption text-ink-secondary">
                No está en ninguna zona definida: se guarda sin zona. El despacho es por cercanía y no
                la necesita; solo no contará en las estadísticas de un barrio.
              </p>
            )
          ) : null}
        </div>
      </div>
    </Modal>
  );
}

