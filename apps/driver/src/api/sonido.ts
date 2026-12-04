/**
 * Sonido de oferta (17/11/2026).
 *
 * La pantalla de espera dice «te avisamos con sonido y vibración», y con la
 * aplicación abierta no sonaba nada: solo vibraba, y en iPhone ni eso. Este
 * es el sonido de SogaTaxi («pi-pi» de bocina y una campanita,
 * `public/oferta.wav`, hecho con `scripts/generar-sonido.mjs`), el mismo
 * de la app de Android. Va precacheado por el service worker; si todavía no
 * cargó, suenan tres tonos sintéticos.
 *
 * Los navegadores no dejan sonar nada hasta que la persona toca la página una
 * vez. Por eso el contexto de audio se prepara con el primer toque (entrar,
 * iniciar turno) y la oferta, que llega sin toque, ya lo encuentra abierto.
 */

let contexto: AudioContext | undefined;
let sonido: AudioBuffer | undefined;
let cargando: Promise<void> | undefined;

/** Descarga y decodifica `oferta.wav` una sola vez. */
function cargar(ctx: AudioContext): Promise<void> {
  cargando ??= fetch('/oferta.wav')
    .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
    .then((datos) => ctx.decodeAudioData(datos))
    .then((buffer) => {
      sonido = buffer;
    })
    .catch(() => {
      // Se reintenta en la próxima oferta.
      cargando = undefined;
    });
  return cargando;
}

/**
 * En iPhone (Safari 17 o más), el audio de «reproducción» suena aunque el
 * interruptor de silencio esté puesto (04/12/2026). Sin esto la oferta, que
 * en iPhone tampoco vibra, llegaba solo en pantalla. Donde no existe, nada.
 */
function sonarAunEnSilencio(): void {
  try {
    const sesion = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (sesion && sesion.type !== 'playback') sesion.type = 'playback';
  } catch {
    // Navegador sin sesión de audio: no cambia nada.
  }
}

function abrir(): AudioContext | undefined {
  try {
    sonarAunEnSilencio();
    contexto ??= new AudioContext();
    // Todo lo que no sea 'running' (03/12/2026): en iPhone, tras una llamada
    // o con otra app usando el audio, queda en 'interrupted' (no en
    // 'suspended'), y antes no se reanudaba nunca: las ofertas llegaban mudas.
    if (contexto.state !== 'running') void contexto.resume().catch(() => undefined);
    return contexto;
  } catch {
    return undefined;
  }
}

/**
 * Deja el audio listo con cada toque en cualquier parte de la página.
 *
 * Con cada uno y no solo el primero (03/12/2026): si una llamada o el
 * bloqueo del teléfono interrumpen el audio, Safari solo deja reanudarlo
 * dentro de un toque. Quitando la escucha tras el primero, el contexto se
 * quedaba parado el resto del turno. Reanudar uno que ya suena no cuesta nada.
 */
export function prepararSonido(): () => void {
  const alTocar = () => {
    const ctx = abrir();
    if (ctx && !sonido) void cargar(ctx);
  };
  window.addEventListener('pointerdown', alTocar);
  return () => window.removeEventListener('pointerdown', alTocar);
}

/**
 * Cuánto suena cada oferta: tres segundos y se calla (28/11/2026; fueron dos
 * desde el 26/11). Antes daba tres vueltas (unos 7 s) y, con tantas carreras
 * llegando, cansaba.
 */
const SEGUNDOS_DE_SONIDO = 3;

/**
 * Suena la oferta y devuelve con qué callarla (al aceptar, rechazar o
 * vencer). Se llama al montar la pantalla de la oferta.
 */
export function sonarOferta(): () => void {
  const ctx = abrir();
  if (!ctx) return () => {};
  if (ctx.state !== 'running') {
    /*
     * El audio estaba parado (llamada, teléfono bloqueado): `abrir` pidió
     * reanudarlo, pero eso tarda un instante (04/12/2026). Antes la oferta se
     * daba por perdida y salía muda; ahora suena en cuanto vuelve, salvo que
     * ya la hayan contestado.
     */
    let callar: (() => void) | undefined;
    let cancelada = false;
    void esperarAudio(ctx).then((listo) => {
      if (listo && !cancelada) callar = sonarYa(ctx);
    });
    return () => {
      cancelada = true;
      callar?.();
    };
  }
  return sonarYa(ctx);
}

/** Espera hasta 1,5 s a que el audio vuelva a estar activo. */
function esperarAudio(ctx: AudioContext): Promise<boolean> {
  if (ctx.state === 'running') return Promise.resolve(true);
  return Promise.race([
    ctx.resume().then(
      () => ctx.state === 'running',
      () => false,
    ),
    new Promise<boolean>((r) => setTimeout(() => r(false), 1500)),
  ]);
}

function sonarYa(ctx: AudioContext): () => void {
  if (!sonido) {
    void cargar(ctx);
    tonosDeRespaldo(ctx);
    return () => {};
  }
  const fuente = ctx.createBufferSource();
  fuente.buffer = sonido;
  // Baja el volumen en el último cuarto de segundo: cortado en seco suena a falla.
  const volumen = ctx.createGain();
  fuente.connect(volumen).connect(ctx.destination);
  const inicio = ctx.currentTime + 0.02;
  const fin = inicio + Math.min(SEGUNDOS_DE_SONIDO, sonido.duration);
  volumen.gain.setValueAtTime(1, Math.max(inicio, fin - 0.25));
  volumen.gain.linearRampToValueAtTime(0.0001, fin);
  fuente.start(inicio);
  fuente.stop(fin);
  return () => {
    try {
      fuente.stop();
    } catch {
      // Ya había terminado.
    }
  };
}

/** Tres tonos ascendentes, por si `oferta.wav` todavía no cargó. */
function tonosDeRespaldo(ctx: AudioContext): void {
  const inicio = ctx.currentTime + 0.02;
  [880, 1175, 1480].forEach((frecuencia, i) => {
    const oscilador = ctx.createOscillator();
    const volumen = ctx.createGain();
    oscilador.type = 'square';
    oscilador.frequency.value = frecuencia;
    const t = inicio + i * 0.18;
    volumen.gain.setValueAtTime(0.0001, t);
    volumen.gain.exponentialRampToValueAtTime(0.35, t + 0.02);
    volumen.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
    oscilador.connect(volumen).connect(ctx.destination);
    oscilador.start(t);
    oscilador.stop(t + 0.17);
  });
}

/**
 * Tono de un mensaje de la oficina (02/12/2026): tres notas cortas que
 * suben. No se parece a la oferta (sirena que insiste) ni al cambio de
 * dirección (dos notas que bajan): el conductor sabe sin mirar qué llegó.
 */
export function sonarMensaje(): void {
  const ctx = abrir();
  if (!ctx) return;
  // Igual que la oferta: si el audio estaba parado, suena al reanudarse.
  if (ctx.state !== 'running') {
    void esperarAudio(ctx).then((listo) => listo && sonarMensaje());
    return;
  }
  const inicio = ctx.currentTime + 0.02;
  [659, 784, 988].forEach((frecuencia, i) => {
    const oscilador = ctx.createOscillator();
    const volumen = ctx.createGain();
    oscilador.type = 'triangle';
    oscilador.frequency.value = frecuencia;
    const t = inicio + i * 0.14;
    volumen.gain.setValueAtTime(0.0001, t);
    volumen.gain.exponentialRampToValueAtTime(0.45, t + 0.02);
    volumen.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
    oscilador.connect(volumen).connect(ctx.destination);
    oscilador.start(t);
    oscilador.stop(t + 0.22);
  });
}

/**
 * Tono del aviso de cambio de dirección (30/11/2026): dos notas suaves
 * que bajan, distinto de la oferta para que el conductor sepa sin mirar que
 * no es una carrera nueva sino que el cliente cambió algo.
 */
export function sonarCambio(): void {
  const ctx = abrir();
  if (!ctx) return;
  if (ctx.state !== 'running') {
    void esperarAudio(ctx).then((listo) => listo && sonarCambio());
    return;
  }
  const inicio = ctx.currentTime + 0.02;
  [1047, 784].forEach((frecuencia, i) => {
    const oscilador = ctx.createOscillator();
    const volumen = ctx.createGain();
    oscilador.type = 'sine';
    oscilador.frequency.value = frecuencia;
    const t = inicio + i * 0.32;
    volumen.gain.setValueAtTime(0.0001, t);
    volumen.gain.exponentialRampToValueAtTime(0.5, t + 0.03);
    volumen.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
    oscilador.connect(volumen).connect(ctx.destination);
    oscilador.start(t);
    oscilador.stop(t + 0.46);
  });
}
