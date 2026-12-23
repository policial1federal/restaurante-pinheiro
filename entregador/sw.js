/* Service worker do app do entregador: guarda a tela no celular para abrir rápido
   e mostrar o app mesmo com internet ruim. Os pedidos sempre vêm da internet. */
const CACHE = 'pinheiro-entregas-v2';
const ARQUIVOS = ['./', './index.html', './manifest.webmanifest', './icone.svg', './icone-192.png', './icone-512.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ARQUIVOS))); self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // API e fontes: direto da internet
  // Tela do app: tenta a internet primeiro (pega versão nova); sem internet, usa a guardada
  e.respondWith(fetch(e.request).then((r) => { const c = r.clone(); caches.open(CACHE).then((k) => k.put(e.request, c)); return r; }).catch(() => caches.match(e.request)));
});
// Notificação que vem da API (entrega nova), mesmo com o app fechado
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { texto: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.titulo || 'Pinheiro Entregas', {
    body: d.texto || 'Tem entrega nova para você.',
    icon: 'icone-192.png',
    badge: 'icone-192.png',
    tag: d.tag || 'entrega',
    renotify: true,
    vibrate: [300, 150, 300, 150, 300],
    requireInteraction: true
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((cs) => (cs[0] ? cs[0].focus() : self.clients.openWindow('./'))));
});
