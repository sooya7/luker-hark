let initialization;

/** Static extension cache only: no chat, settings, thumbnails, or other APIs. */
export function initializeExtensionResourceCache() {
    if (initialization) return initialization;
    initialization = (async () => {
        if (!navigator.serviceWorker || !globalThis.isSecureContext) return;
        const response = await fetch('/api/extensions/asset-cache', { cache: 'no-store' });
        if (!response.ok) return;
        const configuration = await response.json();
        if (configuration.enabled === false) {
            navigator.serviceWorker.controller?.postMessage({ type: 'luker-extension-cache-config', configuration: null });
            // The registration is exclusively owned by this feature.
            const registration = await navigator.serviceWorker.getRegistration('/');
            if (registration?.active?.scriptURL.endsWith('/luker-extension-cache-sw.js')) await registration.unregister();
            return;
        }
        const existing = await navigator.serviceWorker.getRegistration('/');
        if (existing?.active && !existing.active.scriptURL.endsWith('/luker-extension-cache-sw.js')) return;
        const registration = await navigator.serviceWorker.register('/luker-extension-cache-sw.js', { type: 'module', updateViaCache: 'none', scope: '/' });
        const active = registration.active || (await navigator.serviceWorker.ready).active;
        if (!active) return;
        const configure = worker => worker && new Promise(resolve => {
            const channel = new MessageChannel();
            const timeout = setTimeout(() => { channel.port1.close(); resolve(); }, 1500);
            channel.port1.onmessage = () => { clearTimeout(timeout); channel.port1.close(); resolve(); };
            worker.postMessage({ type: 'luker-extension-cache-config', configuration }, [channel.port2]);
        });
        // skipWaiting/claim can switch controllers after register() resolves.
        navigator.serviceWorker.addEventListener('controllerchange', () => { void configure(navigator.serviceWorker.controller); });
        await configure(active);
        if (navigator.serviceWorker.controller && navigator.serviceWorker.controller !== active) await configure(navigator.serviceWorker.controller);
        (navigator.serviceWorker.controller || active).postMessage({ type: 'luker-extension-cache-prune' });
    })().catch(error => { initialization = undefined; console.debug('[extension cache] unavailable', error); });
    return initialization;
}
