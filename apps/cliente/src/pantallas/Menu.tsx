import { useEffect, useState, type ReactNode } from 'react';
import { ChevronRight, Clock, House, Plus, Trash2 } from 'lucide-react';
import { MEDIO_DE_PAGO_LABEL, etapaViva, type CuentaDelCliente, type ViajeDelCliente } from '@tax/shared';
import { pedir, textoDelError } from '../api/red';
import type { Lugares } from '../piezas/estado';
import { Instalar } from '../piezas/Instalar';
import { Cabecera, Falla, Hoja, Renglon, celularLegible, dia, escribirALaOficina, hora } from '../piezas/piezas';
import { Detalle, Enlace } from './Cierre';
import { iconoDelLugar } from './Escribir';

const flecha = <ChevronRight size={22} />;

export function Menu({
  cuenta,
  onViajes,
  onLugares,
  onSalir,
  onBorrar,
  onVolver,
}: {
  cuenta: CuentaDelCliente;
  onViajes: () => void;
  onLugares: () => void;
  onSalir: () => Promise<void>;
  onBorrar: () => Promise<void>;
  onVolver: () => void;
}) {
  const [pregunta, setPregunta] = useState<'salir' | 'borrar' | null>(null);
  const [falla, setFalla] = useState('');
  const [enviando, setEnviando] = useState(false);
  const oficina = escribirALaOficina(cuenta, `Hola, soy ${cuenta.nombre}.`);
  const hacer = (que: () => Promise<void>) => {
    setEnviando(true);
    setFalla('');
    que().catch((e: unknown) => {
      setFalla(textoDelError(e));
      setEnviando(false);
    });
  };
  const cerrar = () => {
    setPregunta(null);
    setFalla('');
  };
  return (
    <div className="pantalla">
      <Cabecera titulo="Menú" onVolver={onVolver} />
      <div className="cuerpo">
        <div className="carro">
          <span className="inicial">{cuenta.nombre.charAt(0).toUpperCase()}</span>
          <div>
            <b className="conductor">{cuenta.nombre}</b>
            <span className="suave">{celularLegible(cuenta.celular)}</span>
          </div>
        </div>
        <div className="lista">
          <Renglon icono={<Clock size={24} />} titulo="Mis viajes" fin={flecha} onClick={onViajes} />
          <Renglon icono={<House size={24} />} titulo="Mis lugares" detalle="Casa, Trabajo y los que usted guarde" fin={flecha} onClick={onLugares} />
          {oficina && <Enlace href={oficina} titulo="Escribir a la oficina" detalle="Por WhatsApp" />}
        </div>
        <Instalar />
        <div className="lista">
          <a className="renglon" href="/privacidad.html" target="_blank" rel="noreferrer">
            <span className="renglon-texto">
              <b>Aviso de privacidad</b>
            </span>
            {flecha}
          </a>
          <Renglon titulo="Borrar mi cuenta" fin={flecha} onClick={() => setPregunta('borrar')} />
        </div>
      </div>
      <div className="pie transparente">
        <button type="button" className="boton" onClick={() => setPregunta('salir')}>
          Cerrar sesión
        </button>
      </div>
      {pregunta === 'salir' && (
        <Hoja titulo="¿Cerrar sesión?" onCerrar={cerrar}>
          <p>Para volver a pedir tendrá que registrarse otra vez, y «Mis viajes» empezará vacío.</p>
          <Falla>{falla}</Falla>
          <button type="button" className="boton principal" onClick={cerrar}>
            No, seguir
          </button>
          <button type="button" className="boton" disabled={enviando} onClick={() => hacer(onSalir)}>
            Cerrar sesión
          </button>
        </Hoja>
      )}
      {pregunta === 'borrar' && (
        <Hoja titulo="¿Borrar su cuenta?" onCerrar={cerrar}>
          <p>Se borran de la aplicación su nombre, su celular, sus viajes y sus lugares guardados. No se puede deshacer.</p>
          <p className="suave">Los servicios que ya tomó quedan en los registros de la empresa. Si también quiere que se borren sus datos de allí, escríbale a la oficina.</p>
          <Falla>{falla}</Falla>
          <button type="button" className="boton principal" onClick={cerrar}>
            No, conservarla
          </button>
          <button type="button" className="boton rojo" disabled={enviando} onClick={() => hacer(onBorrar)}>
            {enviando ? 'Borrando…' : 'Sí, borrar mi cuenta'}
          </button>
        </Hoja>
      )}
    </div>
  );
}

const COMO_TERMINO = { sin_taxi: 'No hubo taxi', cancelado: 'Cancelado' } as const;

export function MisViajes({ viajes, falla, onAbrir, onVolver }: { viajes: ViajeDelCliente[] | null; falla: string; onAbrir: (id: string) => void; onVolver: () => void }) {
  const dias: { dia: string; viajes: ViajeDelCliente[] }[] = [];
  for (const v of viajes ?? []) {
    const suyo = dia(v.pedidoEn);
    if (dias.at(-1)?.dia !== suyo) dias.push({ dia: suyo, viajes: [] });
    dias.at(-1)!.viajes.push(v);
  }
  return (
    <div className="pantalla">
      <Cabecera titulo="Mis viajes" onVolver={onVolver} />
      <div className="cuerpo">
        <Falla>{falla}</Falla>
        {!viajes && !falla && <p className="suave">Cargando…</p>}
        {viajes?.length === 0 && <p className="suave">Aquí aparecerán los taxis que pida desde este celular.</p>}
        {dias.map((d) => (
          <section key={d.dia}>
            <b>{d.dia}</b>
            <div className="lista">
              {d.viajes.map((v) => (
                <Renglon
                  key={v.id}
                  titulo={v.recogida}
                  detalle={[
                    hora(v.pedidoEn),
                    v.taxi?.movil ? `Móvil ${v.taxi.movil}` : null,
                    v.etapa === 'sin_taxi' || v.etapa === 'cancelado' ? COMO_TERMINO[v.etapa] : etapaViva(v.etapa) ? 'En curso' : MEDIO_DE_PAGO_LABEL[v.medioPago],
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  fin={flecha}
                  onClick={() => onAbrir(v.id)}
                />
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

/** La lista se pide al entrar: no hace falta tenerla siempre al día. */
export function useHistorial(abierto: boolean) {
  const [viajes, setViajes] = useState<ViajeDelCliente[] | null>(null);
  const [falla, setFalla] = useState('');
  useEffect(() => {
    if (!abierto) return;
    setFalla('');
    pedir<{ viajes: ViajeDelCliente[] }>('/v1/cliente/viajes')
      .then((r) => setViajes(r.viajes))
      .catch((e: unknown) => setFalla(textoDelError(e)));
  }, [abierto]);
  return { viajes, falla };
}

export function UnViaje({ viaje: v, cuenta, onRepetir, onVolver }: { viaje: ViajeDelCliente; cuenta: CuentaDelCliente; onRepetir: () => void; onVolver: () => void }) {
  return (
    <div className="pantalla">
      <Cabecera titulo={`${dia(v.pedidoEn)}, ${hora(v.pedidoEn)}`} onVolver={onVolver} />
      <div className="cuerpo">
        {(v.etapa === 'sin_taxi' || v.etapa === 'cancelado') && <p className="suave">{COMO_TERMINO[v.etapa]}</p>}
        <Detalle viaje={v} cuenta={cuenta} />
      </div>
      {v.punto && !etapaViva(v.etapa) && (
        <div className="pie">
          <button type="button" className="boton principal" onClick={onRepetir}>
            Pedir desde aquí
          </button>
        </div>
      )}
    </div>
  );
}

export function MisLugares({ lugares: { lugares, quitarLugar }, onPoner, onVolver }: { lugares: Lugares; onPoner: (nombre: string) => void; onVolver: () => void }) {
  const [nombre, setNombre] = useState<string | null>(null);
  const [quitar, setQuitar] = useState<string | null>(null);
  const fijos = ['Casa', 'Trabajo'];
  const nombres = [...fijos, ...lugares.map((l) => l.nombre).filter((n) => !fijos.includes(n))];
  const renglon = (n: string): ReactNode => {
    const l = lugares.find((x) => x.nombre === n);
    return (
      <div key={n} className="con-boton">
        <Renglon icono={iconoDelLugar(n)} titulo={n} detalle={l ? l.direccion : 'Toque para guardar dónde queda'} onClick={() => onPoner(n)} />
        {l && (
          <button type="button" className="icono" aria-label={`Quitar ${n}`} onClick={() => setQuitar(n)}>
            <Trash2 size={22} />
          </button>
        )}
      </div>
    );
  };
  return (
    <div className="pantalla">
      <Cabecera titulo="Mis lugares" onVolver={onVolver} />
      <div className="cuerpo">
        <div className="lista">{nombres.map(renglon)}</div>
        <button type="button" className="boton" onClick={() => setNombre('')}>
          <Plus size={22} />
          Agregar otro lugar
        </button>
        <p className="suave">Sus lugares se guardan solo en este celular.</p>
      </div>
      {nombre !== null && (
        <Hoja titulo="¿Cómo se llama el lugar?" onCerrar={() => setNombre(null)}>
          <form
            className="apilado"
            onSubmit={(e) => {
              e.preventDefault();
              if (nombre.trim()) onPoner(nombre.trim());
            }}
          >
            <input className="campo" autoFocus value={nombre} onChange={(e) => setNombre(e.target.value)} placeholder="Donde mi mamá" aria-label="Nombre del lugar" maxLength={30} />
            <button type="submit" className="boton principal" disabled={!nombre.trim()}>
              Escoger dónde queda
            </button>
          </form>
        </Hoja>
      )}
      {quitar && (
        <Hoja titulo={`¿Quitar ${quitar}?`} onCerrar={() => setQuitar(null)}>
          <button type="button" className="boton principal" onClick={() => setQuitar(null)}>
            No, dejarlo
          </button>
          <button
            type="button"
            className="boton rojo"
            onClick={() => {
              quitarLugar(quitar);
              setQuitar(null);
            }}
          >
            Quitar
          </button>
        </Hoja>
      )}
    </div>
  );
}
