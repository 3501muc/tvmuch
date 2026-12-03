// Service worker: shows pushed alerts and opens the matching chart when one is tapped.
// No offline caching: the terminal is only useful with live data.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data;
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data?.text() };
  }
  // Every push must show a notification (iOS revokes subscriptions that push silently).
  event.waitUntil(self.registration.showNotification(data.title || 'Chart Terminal', {
    body: data.body || '',
    tag: data.tag,
    icon: '/icons/icon-192.png',
    data: { url: data.url || '/' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin !== self.location.origin) continue;
      await client.focus();
      if ('navigate' in client) await client.navigate(url).catch(() => {});
      return;
    }
    await self.clients.openWindow(url);
  })());
});
