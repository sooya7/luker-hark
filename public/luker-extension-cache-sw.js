import { CACHE_PREFIX, extensionCacheName } from './scripts/extension-cache-policy.js';

// Scope belongs to a particular WindowClient, never to the whole origin. A new
// page must authenticate and configure itself before it can receive cached files.
const clientsConfiguration = new Map();
const MAX_ENTRIES = 512;
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {
    if (event.data?.type !== 'luker-extension-cache-config' || !event.source?.id) return;
    const configuration = event.data.configuration;
    if (/^[a-f0-9]{64}$/.test(configuration?.scope || '') && configuration.versions && typeof configuration.versions === 'object') {
        clientsConfiguration.set(event.source.id, { scope: configuration.scope, versions: { ...configuration.versions }, files: { ...configuration.files } });
    } else {
        clientsConfiguration.delete(event.source.id);
    }
    event.ports[0]?.postMessage({ ok: true });
    // Remove dead clients, but never delete another live account's cache.
    event.waitUntil(self.clients.matchAll({ includeUncontrolled: true }).then(live => {
        const ids = new Set(live.map(client => client.id));
        for (const id of clientsConfiguration.keys()) if (!ids.has(id)) clientsConfiguration.delete(id);
    }));
});
self.addEventListener('fetch', event => {
    const configuration = clientsConfiguration.get(event.clientId);
    const name = extensionCacheName(event.request, configuration, self.location.origin);
    if (!name) return;
    event.respondWith((async () => {
        const cache = await caches.open(name);
        const hit = await cache.match(event.request);
        if (hit) return hit;
        const response = await fetch(event.request);
        if (response.ok && response.type === 'basic' && !/no-store/i.test(response.headers.get('Cache-Control') || '')
            && Number(response.headers.get('Content-Length') || 0) <= 10 * 1024 * 1024) {
            await cache.put(event.request, response.clone());
            const entries = await cache.keys();
            for (const request of entries.slice(0, Math.max(0, entries.length - MAX_ENTRIES))) await cache.delete(request);
        }
        return response;
    })().catch(() => fetch(event.request)));
});
// Expired release caches are cleaned only for this authenticated scope. Keep
// every currently configured live client's version; HTTP cache handles core JS.
self.addEventListener('message', event => {
    if (event.data?.type !== 'luker-extension-cache-prune' || !event.source?.id) return;
    const configuration = clientsConfiguration.get(event.source.id);
    if (!configuration) return;
    event.waitUntil((async () => {
        const live = await self.clients.matchAll();
        const active = new Set();
        for (const client of live) {
            const config = clientsConfiguration.get(client.id);
            if (config?.scope !== configuration.scope) continue;
            for (const [name, revision] of Object.entries(config.versions)) active.add(`${CACHE_PREFIX}${config.scope}:${encodeURIComponent(name)}:${revision}`);
        }
        for (const key of await caches.keys()) if (key.startsWith(CACHE_PREFIX + configuration.scope + ':') && !active.has(key)) await caches.delete(key);
    })());
});
