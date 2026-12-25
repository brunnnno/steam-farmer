'use strict';
// Service worker mínimo: solo notificaciones push. No cachea nada (evita servir versiones viejas del panel).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : '' }; }
  const title = String(data.title || 'SteamFarmer').slice(0, 120);
  const url = typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/';
  event.waitUntil(self.registration.showNotification(title, {
    body: String(data.body || '').slice(0, 400),
    tag: typeof data.tag === 'string' ? data.tag.slice(0, 64) : undefined,
    renotify: Boolean(data.tag),
    icon: '/logo.svg',
    badge: '/logo.svg',
    data: { url }
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = event.notification.data?.url || '/';
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const client of list) {
      if ('focus' in client) {
        const focused = () => client.focus();
        if (typeof client.navigate === 'function' && url && url !== '/') {
          return client.navigate(url).then(focused, focused);
        }
        return focused();
      }
    }
    return self.clients.openWindow(url);
  }));
});
