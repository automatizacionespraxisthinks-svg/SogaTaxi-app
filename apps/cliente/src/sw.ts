import { precacheAndRoute } from 'workbox-precaching';

/**
 * Service worker de la aplicación del cliente: la guarda para que abra al
 * instante y muestra los avisos del taxi con ella cerrada (15/12/2026).
 */

// Los tipos del worker chocan con los del DOM: se declara solo lo que se usa.
interface Espera {
  waitUntil(promesa: Promise<unknown>): void;
}
interface AlcanceDelWorker {
  addEventListener(tipo: string, hacer: (evento: never) => void): void;
  registration: { showNotification(titulo: string, opciones?: NotificationOptions): Promise<void> };
  clients: {
    matchAll(o?: { type?: string; includeUncontrolled?: boolean }): Promise<{ url: string; focus(): Promise<unknown> }[]>;
    openWindow(url: string): Promise<unknown>;
    claim(): Promise<void>;
  };
  skipWaiting(): Promise<void>;
}

const worker = self as unknown as AlcanceDelWorker;

// MapLibre pide su worker con la versión en la dirección (`?v=6.15.0`). Sin
// esto lo guardado no se reconocía y se volvía a pedir siempre (31/12/2026).
precacheAndRoute(self.__WB_MANIFEST, { ignoreURLParametersMatching: [/^utm_/, /^fbclid$/, /^v$/] });

worker.addEventListener('install', (() => void worker.skipWaiting()) as never);
worker.addEventListener('activate', ((e: Espera) => e.waitUntil(worker.clients.claim())) as never);

worker.addEventListener('push', ((e: Espera & { data: { json(): unknown } | null }) => {
  let aviso: { clave?: string; titulo?: string; cuerpo?: string } = {};
  try {
    aviso = (e.data?.json() ?? {}) as typeof aviso;
  } catch {
    // Ilegible: igual se muestra uno genérico. iPhone quita el permiso a quien recibe avisos y no los muestra.
  }
  e.waitUntil(
    worker.registration.showNotification(aviso.titulo ?? 'SOGATAXI', {
      body: aviso.cuerpo ?? 'Toque aquí para ver su viaje.',
      // El mismo viaje: «ya llegó» reemplaza a «va en camino» en vez de apilarse.
      tag: aviso.clave ?? 'sogataxi',
      renotify: true,
      vibrate: [300, 150, 300],
      icon: '/icon-192.png',
      badge: '/badge-96.png',
    } as NotificationOptions),
  );
}) as never);

worker.addEventListener('notificationclick', ((e: Espera & { notification: { close(): void } }) => {
  e.notification.close();
  e.waitUntil(
    worker.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (ventanas) => {
      // Un viaje compartido abierto no es la aplicación.
      const abierta = ventanas.find((v) => !new URL(v.url).pathname.startsWith('/v/'));
      await (abierta ? abierta.focus() : worker.clients.openWindow('/'));
    }),
  );
}) as never);

declare global {
  interface WindowOrWorkerGlobalScope {
    __WB_MANIFEST: { url: string; revision: string | null }[];
  }
}
