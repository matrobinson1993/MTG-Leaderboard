// Caches the app shell so it opens offline. Live times always come from the network.
const CACHE = 'crew-times-v34';
const SHELL = ['./', 'index.html', 'sync.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'favicon.ico', 'favicon-32.png', 'apple-touch-icon.png', 'avatars/matrob.jpg', 'avatars/jtrain.jpg', 'avatars/redvelvet.jpg', 'avatars/matrob-sad.jpg', 'avatars/jtrain-sad.jpg', 'avatars/redvelvet-sad.jpg', 'avatars/matrob-up.jpg', 'avatars/jtrain-up.jpg', 'avatars/redvelvet-up.jpg', 'avatars/matrob-side.jpg', 'avatars/jtrain-side.jpg', 'avatars/redvelvet-side.jpg'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;   // leave the data feed alone
  e.respondWith(fetch(e.request).then(r => {
    const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r;
  }).catch(() => caches.match(e.request)));
});
