const PREFIX = '/scripts/extensions/';
const FILE = /\.(?:m?js|css|json|html|svg|png|jpe?g|webp|gif|woff2?|ttf|wasm)$/i;
export const CACHE_PREFIX = 'luker-extension-static-v1:';

/** Only same-origin extension files with an authenticated, versioned scope. */
export function extensionCacheName(request, configuration, origin) {
    if (request.method !== 'GET' || !/^[a-f0-9]{64}$/.test(configuration?.scope || '')) return null;
    const url = new URL(request.url);
    if (url.origin !== origin || !url.pathname.startsWith(PREFIX) || /%|\\/.test(url.pathname) || !FILE.test(url.pathname)) return null;
    const parts = url.pathname.slice(PREFIX.length).split('/');
    if (parts.some(part => !part || part.startsWith('.') || part === 'node_modules')) return null;
    const name = parts[0] === 'third-party' ? parts.slice(0, 2).join('/') : parts[0];
    const revision = configuration.versions?.[name];
    if (!/^[a-f0-9]{32,64}$/.test(revision || '')) return null;
    const relative = parts.slice(name.startsWith('third-party/') ? 2 : 1).join('/');
    if (!configuration.files?.[name]?.includes(relative)) return null;
    return `${CACHE_PREFIX}${configuration.scope}:${encodeURIComponent(name)}:${revision}`;
}
