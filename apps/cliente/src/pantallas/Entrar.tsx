import { useState, type FormEvent } from 'react';
import { registroDelClienteSchema } from '@tax/shared';
import { guardar, leer } from '../api/almacen';
import { guardarSesion, idDeInstalacion, pedir, textoDelError, type Sesion } from '../api/red';
import { Falla } from '../piezas/piezas';
import { Instalar } from '../piezas/Instalar';

/** Solo la primera vez: nombre y celular, sin código (decisión del 15/12/2026). */
export function Entrar({ onEntrar }: { onEntrar: (s: Sesion) => void }) {
  const [nombre, setNombre] = useState(() => leer('nombre', ''));
  const [celular, setCelular] = useState(() => leer('celular', ''));
  const [falla, setFalla] = useState('');
  const [enviando, setEnviando] = useState(false);

  const enviar = async (e: FormEvent) => {
    e.preventDefault();
    const datos = registroDelClienteSchema.safeParse({ nombre, celular, instalacion: idDeInstalacion() });
    if (!datos.success) return setFalla(datos.error.issues[0]!.message);
    setFalla('');
    setEnviando(true);
    try {
      const sesion = await pedir<Sesion>('/v1/cliente/registro', { body: datos.data });
      guardarSesion(sesion);
      // Si entra otro número, no hereda la casa ni el trabajo de quien usó antes
      // este celular (24/12/2026). El mismo número los encuentra como los dejó.
      const deCasa = (n: string) => n.replace(/\D/g, '').slice(-10);
      if (deCasa(leer('celular', '')) !== deCasa(celular)) for (const k of ['medio', 'lugares', 'recientes']) guardar(k, null);
      guardar('nombre', nombre.trim());
      guardar('celular', celular.trim());
      onEntrar(sesion);
    } catch (error) {
      setFalla(textoDelError(error));
      setEnviando(false);
    }
  };

  return (
    <form className="pantalla blanca" onSubmit={enviar} noValidate>
      <div className="cuerpo">
        <img src="/icon-192.png" alt="SOGATAXI" className="logo" />
        <div className="centro">
          <h1 className="grande">Pida su taxi en Sogamoso</h1>
          <p className="suave">Servicio 24 horas, todos los días</p>
        </div>
        <label>
          <b>Su nombre</b>
          <input className="campo" value={nombre} onChange={(e) => setNombre(e.target.value)} autoComplete="name" autoCapitalize="words" maxLength={60} />
        </label>
        <label>
          <b>Su celular</b>
          <input
            className="campo numero"
            value={celular}
            onChange={(e) => setCelular(e.target.value)}
            type="tel"
            inputMode="tel"
            autoComplete="tel-national"
            placeholder="300 000 0000"
            maxLength={20}
          />
        </label>
        <Falla>{falla}</Falla>
        <Instalar />
      </div>
      <div className="pie">
        <button type="submit" className="boton principal" disabled={enviando}>
          {enviando ? 'Un momento…' : 'Empezar'}
        </button>
        <p className="suave centro chico">
          Al continuar acepta el{' '}
          <a href="/privacidad.html" target="_blank" rel="noreferrer">
            aviso de privacidad
          </a>
          .
        </p>
      </div>
    </form>
  );
}
