const VERSION = '29'; // keep in step with APP_VERSION in index.html
const CACHE = 'peons-v' + VERSION;
const SHELL = ['./', 'index.html', 'css/style.css', 'js/assets.js', 'js/rules.js', 'js/tiledata.js', 'js/worldgen.js', 'js/unitframes.js', 'js/units.js', 'js/teams.js', 'js/ai/base.js', 'js/ai/scripted.js', 'js/ai/commander.js', 'js/ai/registry.js', 'js/ai/panel.js', 'js/buildings.js', 'js/world.js', 'js/app.js',
  'assets/terrain.png', 'assets/peon.png', 'assets/footman.png', 'assets/archer.png', 'assets/knight.png', 'assets/ballista.png', 'assets/missiles.png', 'assets/icons.png', 'assets/mines.png', 'assets/buildings.png', 'assets/resources.png', 'assets/ui-texture.png', 'manifest.json', 'icons/icon-192.png', 'icons/icon-512.png'];
// install: always download fresh copies (never from the browser's HTTP cache)
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
// network first: the latest version online is always used; the cache is only a fallback offline
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then(res => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('index.html')))
  );
});
