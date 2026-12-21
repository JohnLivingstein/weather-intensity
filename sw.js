// Service worker: keeps the app on the phone so it opens instantly and works
// offline. Each release is one versioned set of files: run `npm run bump`
// whenever any file the app loads changes (it raises VERSION here and
// APP_VERSION in js/version.js together). The page reloads itself once when a new
// version takes over (see js/app.js), so updates show on the first open.
// Weather data is never cached here (the app saves its last result itself);
// API requests go straight to the network.
const VERSION = 'wi-shell-v43';
const SHELL = [
  './',
  'index.html',
  'css/app.css',
  'js/airnow.js',
  'js/app.js',
  'js/car.js',
  'js/chart.js',
  'js/climate.js',
  'js/data.js',
  'js/explain.js',
  'js/report.js',
  'js/roads.js',
  'js/scoring.js',
  'js/uncertainty.js',
  'js/version.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  // cache: 'reload' skips the browser's HTTP cache, so a new version never
  // stores a stale copy of a file from the previous one.
  event.waitUntil(
    caches.open(VERSION)
      .then((c) => c.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// App files: answer from this version's cache (all files from the same release).
// Anything else on this site (e.g. METHODOLOGY.html): network first, cache as fallback.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // weather APIs: network only

  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const cached = await cache.match(req, { ignoreSearch: true }) ||
      (req.mode === 'navigate' ? await cache.match('index.html') : undefined);
    if (cached) return cached;
    try {
      return await fetch(req);
    } catch {
      return new Response('Offline', { status: 503, statusText: 'Offline' });
    }
  })());
});
