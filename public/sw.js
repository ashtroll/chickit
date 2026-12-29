// Service worker: shows new-order alerts on the butcher's phone even when
// Chickit is closed. It only handles push messages and taps on them; it never
// intercepts page loads, so the shop works exactly as without it.
'use strict';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

const isButcherPage = (client) => {
  try {
    return new URL(client.url).hash.startsWith('#butcher');
  } catch {
    return false;
  }
};

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Chickit', body: event.data ? event.data.text() : '' };
  }
  event.waitUntil(
    (async () => {
      // The open, visible butcher panel already rings and shows the order itself.
      // Safari (iPhone, Mac) must show something for every push or it ends the
      // subscription, so there the alert always shows.
      const ua = self.navigator.userAgent || '';
      const safari = /Safari/.test(ua) && !/Chrome|Chromium|CriOS|Android|Edg/.test(ua);
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (!safari && windows.some((c) => isButcherPage(c) && c.visibilityState === 'visible' && c.focused)) return;
      await self.registration.showNotification(data.title || 'New order', {
        body: data.body || '',
        tag: data.tag || 'chickit-order',
        renotify: true, // ring again even if an older alert is still showing
        requireInteraction: true, // stays until the butcher taps or swipes it
        vibrate: [300, 120, 300, 120, 600],
        icon: '/img/icon-192.png',
        badge: '/img/favicon-64.png',
        data: { url: data.url || '/#butcher' },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/#butcher', self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = windows.find(isButcherPage) || windows[0];
      if (open) {
        if (!isButcherPage(open) && 'navigate' in open) await open.navigate(target).catch(() => {});
        return open.focus();
      }
      return self.clients.openWindow(target);
    })(),
  );
});
