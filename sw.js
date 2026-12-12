/* ═══════════════════════════════════════════════════════════════════ */
/* sw.js — Service Worker de Mejora 2                                 */
/* Ubicación obligatoria: raíz del repo.                              */
/*                                                                    */
/* Contrato con el resto de la app:                                   */
/*   · Notif._intentarRegistrarSW() lo detecta por HEAD y lo registra. */
/*   · Notif usa ServiceWorkerRegistration.showNotification() en      */
/*     Chrome Android; el clic se resuelve acá.                       */
/*   · VersionChecker consulta version.json con no-store; este SW     */
/*     NO debe cachear version.json ni servir HTML viejo.             */
/* ═══════════════════════════════════════════════════════════════════ */

'use strict';

const SW_VERSION = '2026-12-13-1';
const CACHE_NAME = `mejora2-shell-${SW_VERSION}`;

const ROOT_URL = new URL('./', self.location.href).href;
const INDEX_URL = new URL('./index.html', self.location.href).href;

/* Precache del shell + íconos PWA de la carpeta icons/. El manifest
 * y el link de apple-touch-icon del HTML apuntan todos a icons/. */
const PRECACHE_URLS = [
  ROOT_URL,
  INDEX_URL,
  new URL('./manifest.json', self.location.href).href,
  new URL('./icons/icon-192.png', self.location.href).href,
  new URL('./icons/icon-512.png', self.location.href).href,
  new URL('./icons/icon-192-maskable.png', self.location.href).href,
  new URL('./icons/icon-512-maskable.png', self.location.href).href,
  new URL('./icons/apple-touch-icon.png', self.location.href).href
];

const OFFLINE_HTML = `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Mejora 2 — Sin conexión</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
           background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
           color: #fff; min-height: 100vh; margin: 0;
           display: flex; align-items: center; justify-content: center; padding: 24px; }
    .card { background: rgba(255,255,255,0.12); border: 1px solid rgba(255,255,255,0.25);
            border-radius: 20px; padding: 28px; max-width: 420px; text-align: center; }
    h1 { margin: 0 0 12px; font-size: 22px; }
    p { margin: 0; line-height: 1.5; opacity: 0.9; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Sin conexión</h1>
    <p>Mejora 2 no pudo cargar la aplicación en este momento. Revisá tu conexión y volvé a intentar.</p>
  </div>
</body>
</html>`;

/* ─────────────────────────────────────────────────────────────── */
/* INSTALL                                                         */
/* ─────────────────────────────────────────────────────────────── */
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);

    /* allSettled: si un recurso falla (red, deploy a medias), no rompe
     * la instalación del SW ni el precache de los demás archivos. */
    await Promise.allSettled(
      PRECACHE_URLS.map((url) =>
        cache.add(new Request(url, { cache: 'reload' }))
      )
    );

    await self.skipWaiting();
  })());
});

/* ─────────────────────────────────────────────────────────────── */
/* ACTIVATE                                                        */
/* ─────────────────────────────────────────────────────────────── */
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();

    await Promise.all(
      keys.map((key) => {
        if (key.startsWith('mejora2-shell-') && key !== CACHE_NAME) {
          return caches.delete(key);
        }
        return Promise.resolve(false);
      })
    );

    await self.clients.claim();
  })());
});

/* ─────────────────────────────────────────────────────────────── */
/* MENSAJES DESDE LA APP                                           */
/* ─────────────────────────────────────────────────────────────── */
self.addEventListener('message', (event) => {
  const data = event.data || {};

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'CLEAR_CACHE') {
    event.waitUntil((async () => {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    })());
  }
});

/* ─────────────────────────────────────────────────────────────── */
/* HELPERS DE CACHÉ                                                */
/* ─────────────────────────────────────────────────────────────── */

function cacheKeyFor(request) {
  const url = new URL(request.url);
  url.search = '';
  url.hash = '';
  return url.href;
}

async function networkFirstHTML(request) {
  const cache = await caches.open(CACHE_NAME);
  const key = cacheKeyFor(request);

  try {
    const fresh = await fetch(request);

    if (fresh && fresh.ok) {
      cache.put(key, fresh.clone()).catch(() => {});
    }

    return fresh;
  } catch (e) {
    const cached =
      (await cache.match(key)) ||
      (await cache.match(INDEX_URL)) ||
      (await cache.match(ROOT_URL));

    if (cached) return cached;

    return new Response(OFFLINE_HTML, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' }
    });
  }
}

async function cacheFirstAsset(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request, { ignoreSearch: true });

  if (cached) return cached;

  try {
    const fresh = await fetch(request);

    if (fresh && (fresh.ok || fresh.type === 'opaque')) {
      cache.put(request, fresh.clone()).catch(() => {});
    }

    return fresh;
  } catch (e) {
    return Response.error();
  }
}

/* ─────────────────────────────────────────────────────────────── */
/* FETCH                                                           */
/* ─────────────────────────────────────────────────────────────── */
self.addEventListener('fetch', (event) => {
  const request = event.request;

  /* Solo GET. POST/PUT/DELETE de Firestore/Auth no se tocan. */
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  /* No interceptar otros orígenes: Firebase, gstatic, cdnjs, fuentes,
   * SheetJS, Open Food Facts, etc. Los maneja el navegador. */
  if (url.origin !== self.location.origin) return;

  /* El propio SW no se cachea desde el fetch handler. */
  if (url.pathname.endsWith('/sw.js')) return;

  /* version.json SIEMPRE red. Nunca cache. */
  if (url.pathname.endsWith('/version.json')) {
    event.respondWith(fetch(request, { cache: 'no-store' }));
    return;
  }

  /* Navegación y HTML: network-first para no servir index.html viejo
   * cuando VersionChecker fuerza recarga con ?v=...&t=... */
  const accept = request.headers.get('accept') || '';
  if (request.mode === 'navigate' || accept.includes('text/html')) {
    event.respondWith(networkFirstHTML(request));
    return;
  }

  /* Assets same-origin: manifest, íconos, CSS/JS locales si algún día
   * se agregan. Cache-first simple. */
  if (
    url.pathname.endsWith('/manifest.json') ||
    /\.(?:png|svg|ico|webp|jpg|jpeg|gif|woff2?|ttf|otf|css|js)$/i.test(url.pathname)
  ) {
    event.respondWith(cacheFirstAsset(request));
  }
});

/* ─────────────────────────────────────────────────────────────── */
/* NOTIFICACIONES — clic                                           */
/* ─────────────────────────────────────────────────────────────── */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const data = event.notification.data || {};
  const target = data.url || './';

  event.waitUntil((async () => {
    const targetUrl = new URL(target, self.location.origin).href;

    const clientList = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true
    });

    /* Si ya hay una ventana de Mejora 2 abierta, enfocarla.
     * No navegamos a targetUrl para no romper query params vivos
     * (por ejemplo ?mode=verifyEmail&oobCode=...). */
    for (const client of clientList) {
      if ('focus' in client) {
        try {
          await client.focus();
          return;
        } catch (e) {
          /* seguir con el siguiente cliente */
        }
      }
    }

    if (self.clients.openWindow) {
      return self.clients.openWindow(targetUrl);
    }
  })());
});
