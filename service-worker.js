const CACHE = 'peons-v15b';
const SHELL = ['./', 'index.html', 'css/style.css', 'js/assets.js', 'js/rules.js', 'js/tiledata.js', 'js/worldgen.js', 'js/unitframes.js', 'js/units.js', 'js/teams.js', 'js/ai.js', 'js/buildings.js', 'js/app.js',
  'assets/terrain.png', 'assets/peon.png', 'assets/footman.png', 'assets/archer.png', 'assets/knight.png', 'assets/missiles.png', 'assets/icons.png', 'assets/mines.png', 'assets/buildings.png', 'assets/resources.png', 'assets/ui-texture.png', 'manifest.json', 'icons/icon-192.png', 'icons/icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(caches.match(e.request).then(r => r || fetch(e.request)));
});
