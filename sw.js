// ইন্টারনেট থাকলে নতুনটা আনে, না থাকলে জমানো কপি দেয়
const C = 'lorai-1';
const THREE = 'https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js';
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(C).then(c => c.addAll(['/', THREE]))); });
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  const page = u.origin === location.origin && u.pathname === '/';
  if (!page && u.href !== THREE) return;
  const key = page ? '/' : THREE;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); caches.open(C).then(c => c.put(key, copy)); }
    return r;
  }).catch(() => caches.match(key)));
});
