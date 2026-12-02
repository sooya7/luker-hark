/** Build fetch hints only; importing/executing extensions still follows loading_order. */
export function extensionPreloadHints(manifests, { disabled = [], canActivate = () => true, locale = '' } = {}) {
    const result = [];
    for (const [name, manifest] of Object.entries(manifests)) {
        if (disabled.includes(name) || !manifest?.js || !canActivate(manifest)) continue;
        const prefix = '/scripts/extensions/' + name + '/';
        const add = (file, rel, as) => {
            if (typeof file !== 'string' || !file) return;
            const url = new URL(prefix + file, 'https://luker.invalid');
            // Hints should never fetch outside the extension's existing route.
            if (url.origin !== 'https://luker.invalid' || !url.pathname.startsWith(prefix)) return;
            result.push({ href: url.pathname + url.search, rel, ...(as ? { as } : {}) });
        };
        add(manifest.js, 'modulepreload');
        add(manifest.css, 'preload', 'style');
        add(manifest.i18n?.[locale], 'preload', 'fetch');
    }
    return result;
}
