import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { etapaViva, type CuentaDelCliente, type PedidoDelCliente, type ViajeDelCliente } from '@tax/shared';
import { vigilarActualizaciones } from '@conductor/api/actualizacion';
import { guardar, leer } from './api/almacen';
import { activarAvisos, apagarAvisos } from './api/avisos';
import { ErrorDeRed, guardarSesion, pedir, sesionGuardada, textoDelError, type Sesion } from './api/red';
import { Cierre } from './pantallas/Cierre';
import { Confirmar } from './pantallas/Confirmar';
import { Entrar } from './pantallas/Entrar';
import { Escoger } from './pantallas/Escoger';
import { Escribir, iconoDelLugar } from './pantallas/Escribir';
import { Menu, MisLugares, MisViajes, UnViaje, useHistorial } from './pantallas/Menu';
import { Varios, Viaje } from './pantallas/Viaje';
import { Cabecera } from './piezas/piezas';
import { deLugar, useLugares, usePantallas, useRecogida, useViajes } from './piezas/estado';

export function App() {
  const [sesion, setSesion] = useState<Sesion | null>(sesionGuardada);
  /** Está armando un pedido: si sale a copiar la dirección, al volver sigue ahí (27/12/2026). */
  const armando = useRef(false);

  // Una versión nueva entra cuando la persona deja la aplicación, nunca en la mitad de un pedido.
  useEffect(() => {
    let hayNueva = false;
    const recargar = () => {
      if (hayNueva && !armando.current && document.visibilityState === 'hidden') window.location.reload();
    };
    document.addEventListener('visibilitychange', recargar);
    const parar = vigilarActualizaciones(() => {
      hayNueva = true;
      recargar();
    });
    return () => {
      document.removeEventListener('visibilitychange', recargar);
      parar();
    };
  }, []);

  const cambiarSesion = useCallback((s: Sesion | null) => {
    guardarSesion(s);
    setSesion(s);
  }, []);

  if (!sesion) return <Entrar onEntrar={setSesion} />;
  return <Adentro key={sesion.token} sesion={sesion} onSesion={cambiarSesion} armando={armando} />;
}

function Adentro({ sesion, onSesion, armando }: { sesion: Sesion; onSesion: (s: Sesion | null) => void; armando: RefObject<boolean> }) {
  const { cuenta } = sesion;
  const { pantalla, ir, volver, alInicio } = usePantallas();
  const recogida = useRecogida();
  const paraLugar = useRecogida();
  const lugares = useLugares();
  const { viajes, sinRed, poner, actualizar, averiguando } = useViajes(true, () => onSesion(null));
  const historial = useHistorial(pantalla.p === 'viajes' || pantalla.p === 'viaje');
  const [vistos, setVistos] = useState<string[]>(() => leer('vistos', []));
  const [enviando, setEnviando] = useState(false);
  const [falla, setFalla] = useState('');
  // La misma clave si repite tras un corte de red: así no salen dos taxis.
  const intento = useRef<{ cuerpo: string; clave: string } | null>(null);

  useEffect(() => {
    void activarAvisos(false);
    // Los números de la oficina pueden haber cambiado.
    pedir<CuentaDelCliente>('/v1/cliente/cuenta').then(
      (c) => JSON.stringify(c) !== JSON.stringify(cuenta) && onSesion({ ...sesion, cuenta: c }),
      () => undefined,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // El mensaje de un pedido que falló no se queda al cambiar de pantalla.
  useEffect(() => setFalla(''), [pantalla]);

  const verYa = (ids: string[]) =>
    setVistos((antes) => {
      const nuevos = [...ids, ...antes].slice(0, 60);
      guardar('vistos', nuevos);
      return nuevos;
    });

  const encargar = async (p: PedidoDelCliente, ademas: string[] = []) => {
    // Primero el permiso: iPhone solo pregunta dentro del toque.
    void activarAvisos(true);
    const cuerpo = JSON.stringify(p);
    if (intento.current?.cuerpo !== cuerpo) intento.current = { cuerpo, clave: crypto.randomUUID() };
    setEnviando(true);
    setFalla('');
    try {
      const r = await pedir<{ viajes: ViajeDelCliente[] }>('/v1/cliente/viajes', { body: p, clave: intento.current.clave });
      intento.current = null;
      guardar('medio', p.medioPago ?? 'efectivo');
      verYa(ademas);
      poner(r.viajes);
      recogida.poner(null);
      alInicio();
    } catch (e) {
      if (e instanceof ErrorDeRed && e.status === 401) return onSesion(null);
      // Rechazado de verdad: el siguiente intento es otro pedido.
      if (e instanceof ErrorDeRed && e.status !== 0 && e.status < 500) intento.current = null;
      setFalla(textoDelError(e));
      // Si se perdió la respuesta pero el taxi sí quedó pedido, se le muestra
      // (24/12/2026) en vez de dejarlo en «No hay conexión».
      const ya = new Set((viajes ?? []).map((v) => v.id));
      const ahora = await actualizar();
      if (ahora?.some((v) => etapaViva(v.etapa) && !ya.has(v.id))) {
        intento.current = null;
        verYa(ademas);
        recogida.poner(null);
        alInicio();
      }
    } finally {
      setEnviando(false);
    }
  };

  const cancelar = async (v: ViajeDelCliente, motivo: string): Promise<string | null> => {
    try {
      const r = await pedir<{ viajes: ViajeDelCliente[] }>(`/v1/cliente/viajes/${v.id}/cancelar`, { body: { motivo } });
      verYa([v.id]);
      poner(r.viajes);
      if (pantalla.p === 'taxi') volver();
      return null;
    } catch (e) {
      void actualizar();
      return textoDelError(e);
    }
  };

  const irseDeAqui = async (borrar: boolean) => {
    await pedir(borrar ? '/v1/cliente/cuenta' : '/v1/cliente/salir', { method: borrar ? 'DELETE' : 'POST' }).catch((e: unknown) => {
      if (!(e instanceof ErrorDeRed && e.status === 401)) throw e;
    });
    await apagarAvisos();
    guardar('vistos', null);
    guardar('con-taxi', null);
    if (borrar) {
      lugares.olvidarTodo();
      for (const k of ['nombre', 'celular', 'medio', 'lugares', 'recientes']) guardar(k, null);
    }
    alInicio();
    onSesion(null);
  };

  const pendientes = (viajes ?? []).filter((v) => !vistos.includes(v.id) && !(v.etapa === 'cancelado' && v.canceladoPor === 'customer'));
  const vivos = pendientes.filter((v) => etapaViva(v.etapa));
  const abrirMenu = () => ir({ p: 'menu' });

  // Se perdió la respuesta y el taxi sí quedó pedido (27/12/2026): al volver la
  // señal se le muestra, en vez de dejarlo en «No hay conexión, intente otra vez».
  const yaPidio = pantalla.p === 'confirmar' && !enviando && vivos.length > 0;
  useEffect(() => {
    if (!yaPidio) return;
    intento.current = null;
    recogida.poner(null);
    alInicio();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [yaPidio]);

  const { p } = pantalla;
  const enPedido = enviando || p === 'escribir' || p === 'confirmar' || p === 'lugar' || Boolean(recogida.valor?.conNombre ?? recogida.valor?.escrita);
  useEffect(() => {
    armando.current = enPedido;
    return () => {
      armando.current = false;
    };
  }, [enPedido, armando]);

  switch (pantalla.p) {
    case 'menu':
      return (
        <Menu
          cuenta={cuenta}
          onViajes={() => ir({ p: 'viajes' })}
          onLugares={() => ir({ p: 'lugares' })}
          onSalir={() => irseDeAqui(false)}
          onBorrar={() => irseDeAqui(true)}
          onVolver={volver}
        />
      );
    case 'viajes':
      return <MisViajes {...historial} onAbrir={(id) => ir({ p: 'viaje', id })} onVolver={volver} />;
    case 'viaje': {
      const v = historial.viajes?.find((x) => x.id === pantalla.id);
      if (!v) return <MisViajes {...historial} onAbrir={(id) => ir({ p: 'viaje', id })} onVolver={volver} />;
      return (
        <UnViaje
          viaje={v}
          cuenta={cuenta}
          onVolver={volver}
          onRepetir={() => {
            // Si no, seguía saliendo «Gracias por viajar» y el botón parecía no hacer nada (27/12/2026).
            verYa(pendientes.filter((x) => !etapaViva(x.etapa)).map((x) => x.id));
            recogida.poner({
              direccion: v.recogida,
              barrio: null,
              punto: v.punto!,
              fuera: null,
              conNombre: v.punto!,
              indicacion: v.indicacion ?? undefined,
            });
            alInicio();
          }}
        />
      );
    }
    case 'lugares':
      return (
        <MisLugares
          lugares={lugares}
          onVolver={volver}
          onPoner={(nombre) => {
            const ya = lugares.lugares.find((l) => l.nombre === nombre);
            paraLugar.poner(ya ? deLugar(ya) : null);
            ir({ p: 'lugar', nombre });
          }}
        />
      );
    case 'lugar':
      return (
        <Escoger
          key="lugar"
          recogida={paraLugar}
          titulo={pantalla.nombre}
          pregunta="¿Dónde queda?"
          letrero={pantalla.nombre}
          boton={`Guardar ${pantalla.nombre}`}
          onVolver={volver}
          onEscribir={() => ir({ p: 'escribir', para: 'lugar' })}
          onListo={() => {
            const r = paraLugar.valor!;
            lugares.guardarLugar({ nombre: pantalla.nombre, direccion: r.direccion, barrio: r.barrio, punto: r.punto });
            volver();
          }}
        />
      );
    case 'escribir': {
      const de = pantalla.para === 'lugar' ? paraLugar : recogida;
      return (
        <Escribir
          lugares={lugares.lugares}
          recientes={lugares.recientes}
          indicacion={de.valor?.indicacion}
          onVolver={volver}
          onEnElMapa={volver}
          onUbicarme={() => {
            de.ubicarme();
            volver();
          }}
          onEscoger={(r) => {
            de.poner(r);
            volver();
          }}
        />
      );
    }
    case 'confirmar':
      if (!recogida.valor) break;
      return (
        <Confirmar
          recogida={recogida.valor}
          enviando={enviando}
          falla={falla}
          onVolver={volver}
          onCambiar={volver}
          onPedir={(p) => {
            lugares.recordar({ ...recogida.valor!, nombre: recogida.valor!.direccion, indicacion: p.indicacion });
            void encargar(p);
          }}
        />
      );
    case 'taxi': {
      const v = vivos.find((x) => x.id === pantalla.id);
      if (!v) break;
      return <Viaje key={v.id} viaje={v} cuenta={cuenta} sinRed={sinRed} onVolver={volver} onCancelar={(m) => cancelar(v, m)} />;
    }
  }

  // Dejó un taxi pedido y todavía no se sabe de él (24/12/2026): se dice, en vez
  // de mostrar «¿Dónde lo recogemos?» como si lo hubiera olvidado.
  if (averiguando) {
    return (
      <div className="pantalla">
        <Cabecera onMenu={abrirMenu} />
        {/* Sin mapa detrás, no va montada sobre él: tapaba la franja de arriba. */}
        <div className="hoja" style={{ marginTop: 0, borderRadius: 0 }}>
          <h2 className="grande">{sinRed ? 'Sin conexión' : 'Consultando su viaje…'}</h2>
          <p>{sinRed ? 'Su taxi sigue pedido. Revise su internet para ver cómo va.' : 'Un momento, por favor.'}</p>
          <button type="button" className="boton principal" onClick={() => void actualizar()}>
            Intentar de nuevo
          </button>
        </div>
      </div>
    );
  }

  /* El inicio: si hay un taxi pedido, eso es lo primero que se ve. */
  if (vivos.length > 0 && pendientes.length > 1) {
    return <Varios viajes={pendientes} sinRed={sinRed} onAbrir={(id) => ir({ p: 'taxi', id })} onMenu={abrirMenu} />;
  }
  if (vivos[0]) {
    const v = vivos[0];
    return <Viaje key={v.id} viaje={v} cuenta={cuenta} sinRed={sinRed} onMenu={abrirMenu} onCancelar={(m) => cancelar(v, m)} />;
  }
  if (pendientes.length > 0) {
    const v = pendientes.find((x) => x.etapa === 'terminado') ?? pendientes.find((x) => x.etapa === 'sin_taxi') ?? pendientes[0]!;
    const todos = pendientes.map((x) => x.id);
    return (
      <Cierre
        viaje={v}
        cuenta={cuenta}
        enviando={enviando}
        falla={falla}
        onMenu={abrirMenu}
        onListo={() => verYa(todos)}
        onRepetir={(efectivo) =>
          void encargar(
            {
              direccion: v.recogida,
              indicacion: v.indicacion ?? undefined,
              punto: v.punto!,
              medioPago: efectivo || v.medioPago === 'electronico' ? 'efectivo' : v.medioPago,
              servicio: v.servicio ?? undefined,
              cantidad: 1,
            },
            todos,
          )
        }
      />
    );
  }

  const otro = lugares.lugares.find((l) => l.nombre !== 'Casa' && l.nombre !== 'Trabajo');
  return (
    <Escoger
      key="recogida"
      recogida={recogida}
      pregunta="¿Dónde lo recogemos?"
      letrero="Lo recogemos aquí"
      boton="Continuar"
      aviso={sinRed ? 'Sin conexión. Revise su internet.' : null}
      onMenu={abrirMenu}
      onEscribir={() => ir({ p: 'escribir', para: 'recogida' })}
      onListo={() => ir({ p: 'confirmar' })}
      chips={
        <div className="fichas">
          {['Casa', 'Trabajo', ...(otro ? [otro.nombre] : [])].map((n) => {
            const l = lugares.lugares.find((x) => x.nombre === n);
            return (
              <button
                key={n}
                type="button"
                onClick={() => {
                  if (l) return recogida.poner(deLugar(l));
                  paraLugar.poner(null);
                  ir({ p: 'lugar', nombre: n });
                }}
              >
                {iconoDelLugar(n)}
                <span>{n}</span>
              </button>
            );
          })}
        </div>
      }
    />
  );
}
