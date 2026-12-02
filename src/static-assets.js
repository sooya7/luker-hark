import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import writeFileAtomic from 'write-file-atomic';

export const STATIC_PREFIX = '/_luker-static/';
const MANIFEST_FILE = 'manifest.json';
const CACHE_CONTROL = 'public, max-age=31536000, immutable';
const VIRTUAL_ORIGIN = 'https://luker-static.invalid';
const STATIC_FILE = /\.(?:m?js|css|woff2?|ttf|otf|eot|svg|png|webp|jpe?g|gif|ico|avif)$/i;

export function isPublicAsset(name) {
    return /^\/[\w./-]+$/.test(name) && !name.split('/').some(part => part === '.' || part === '..')
        && STATIC_FILE.test(name)
        && name !== '/css/user.css'
        && !/^\/(?:lib\/tokenizers\/|scripts\/(?:extensions|workers)\/)/.test(name)
        && /^\/(?:scripts\/|css\/|img\/|lib\/|webfonts\/|(?:init|lib|script|style|favicon|st|st-launcher)\.|(?:lib\.[\w.-]+|codemirror)\.bundle\.js$)/.test(name);
}

function listPublicAssets(root, directory = root) {
    const files = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const fullPath = path.join(directory, entry.name);
        const name = '/' + path.relative(root, fullPath).split(path.sep).join('/');
        if (entry.isDirectory() && (directory !== root || /^(?:scripts|css|img|lib|webfonts)$/.test(entry.name))
            && !/^\/(?:scripts\/(?:extensions|workers)|lib\/tokenizers)$/.test(name)) {
            files.push(...listPublicAssets(root, fullPath));
        } else if (entry.isFile() && isPublicAsset(name)) {
            files.push([name, fullPath]);
        }
    }
    return files;
}

function insertHash(name, hash) {
    const extension = path.posix.extname(name);
    return name.slice(0, -extension.length) + '.' + hash + extension;
}

function normalizeReference(reference, parent) {
    if (!reference || /^(?:[a-z][\w+.-]*:|\/\/|#|\?)/i.test(reference)) return null;
    const url = new URL(reference, VIRTUAL_ORIGIN + parent);
    return url.origin === VIRTUAL_ORIGIN ? url : null;
}

/** Build releasable assets without modifying source or application data. */
export function buildStaticAssets({ publicRoot, bundlesRoot, bundleFiles, outputRoot }) {
    const sources = new Map(listPublicAssets(publicRoot));
    for (const file of bundleFiles) {
        const filePath = path.join(bundlesRoot, file);
        if (!isPublicAsset('/' + file) || !fs.statSync(filePath).isFile()) throw new Error(`Missing frontend bundle: ${file}`);
        sources.set('/' + file, filePath);
    }

    const assets = new Map();
    const visiting = new Set();
    const incomplete = new Set();
    function emit(name) {
        if (assets.has(name)) return assets.get(name);
        if (!sources.has(name) || incomplete.has(name)) return null;
        if (visiting.has(name)) throw new Error(`Cyclic CSS imports: ${name}`);
        visiting.add(name);
        let bytes = fs.readFileSync(sources.get(name));
        if (/\.m?js$/.test(name)) {
            // import maps handle module imports, but not new URL(..., import.meta.url).
            // Keep 2.9 workers and runtime stylesheets on the authenticated app
            // origin: Workers cannot be constructed directly from a cross-origin CDN.
            bytes = Buffer.from(bytes.toString('utf8').replace(
                /new URL\(\s*(['"])([^'"\r\n]+)\1\s*,\s*import\.meta\.url\s*\)/g,
                (original, quote, reference) => {
                    const ref = normalizeReference(reference, name);
                    return ref ? `new URL(${JSON.stringify(ref.pathname + ref.search + ref.hash)}, globalThis.location.origin)` : original;
                },
            ));
        }
        if (name.endsWith('.css')) {
            let allDependenciesAvailable = true;
            // Keep local CSS imports and font/image URLs on the static host, with
            // relative hashed names so the same bytes work on either host.
            const css = bytes.toString('utf8').replace(
                /url\(\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s)"']+))\s*\)|(@import\s+)(["'])([^"'\r\n]+)\5/gi,
                (original, double, single, bare, directive, quote, quoted) => {
                    const ref = normalizeReference(double ?? single ?? bare ?? quoted, name);
                    if (!ref) return original;
                    const output = emit(ref.pathname);
                    if (!output) {
                        allDependenciesAvailable = false;
                        return original;
                    }
                    const relative = path.posix.relative(STATIC_PREFIX.slice(0, -1) + path.posix.dirname(name), output);
                    const value = relative + ref.search + ref.hash;
                    return directive ? `${directive}${quote}${value}${quote}` : `url("${value}")`;
                },
            );
            if (!allDependenciesAvailable) {
                // Keep references to missing or application-owned files under
                // the same origin as the original stylesheet.
                visiting.delete(name);
                incomplete.add(name);
                return null;
            }
            bytes = Buffer.from(css);
        }
        const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 20);
        const url = STATIC_PREFIX.slice(0, -1) + insertHash(name, hash);
        const target = path.join(outputRoot, 'assets', url.slice(1));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        try {
            fs.writeFileSync(target, bytes, { flag: 'wx' });
        } catch (error) {
            if (error.code !== 'EEXIST' || !fs.readFileSync(target).equals(bytes)) throw error;
        }
        visiting.delete(name);
        assets.set(name, url);
        return url;
    }

    for (const name of [...sources.keys()].sort()) emit(name);
    const manifest = Object.fromEntries([...assets].sort(([a], [b]) => a.localeCompare(b, 'en')));
    // Only the assets directory is uploaded. Keep the app's manifest with the app release.
    fs.writeFileSync(path.join(outputRoot, 'assets', '_headers'), `${STATIC_PREFIX}*\n  Cache-Control: ${CACHE_CONTROL}\n  Access-Control-Allow-Origin: *\n  Cross-Origin-Resource-Policy: cross-origin\n  Timing-Allow-Origin: *\n  X-Content-Type-Options: nosniff\n`);
    writeFileAtomic.sync(path.join(outputRoot, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + '\n');
    return manifest;
}

function normalizeBase(value) {
    if (!value) return '';
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash) {
        throw new Error('performance.staticAssetBaseUrl must be HTTPS without credentials, query or fragment');
    }
    return url.href.replace(/\/+$/, '');
}

export function loadStaticAssets({ directory, baseUrl = '' }) {
    const base = normalizeBase(baseUrl);
    const root = path.resolve(directory, 'assets');
    const manifest = new Map(Object.entries(JSON.parse(fs.readFileSync(path.join(directory, MANIFEST_FILE), 'utf8'))));
    const imports = Object.create(null);
    const scoped = Object.create(null);
    const fallbackPrefix = base + STATIC_PREFIX;
    const remoteOrigin = base ? new URL(base).origin : '';
    scoped[fallbackPrefix] = '/';
    if (remoteOrigin) {
        // Root-relative imports in a module are relative to the module's host.
        scoped[remoteOrigin + '/'] = '/';
    }

    for (const [name, url] of manifest) {
        const extension = path.posix.extname(name);
        const expected = STATIC_PREFIX.slice(0, -1) + insertHash(name, 'HASH');
        if (!isPublicAsset(name) || typeof url !== 'string' || !/^[\w./-]+$/.test(url)
            || url.replace(/\.[a-f0-9]{20}(?=\.[^./]+$)/, '.HASH') !== expected) {
            throw new Error(`Invalid versioned static asset: ${name}`);
        }
        if (!fs.statSync(path.join(root, url.slice(1))).isFile()) throw new Error(`Missing static artifact: ${url}`);
        if (extension === '.js' || extension === '.mjs') {
            imports[name] = base + url;
            scoped[base + STATIC_PREFIX.slice(0, -1) + name] = base + url;
            if (remoteOrigin) scoped[remoteOrigin + name] = base + url;
        }
    }
    if (!['/init.js', '/script.js', '/lib.js', '/lib.core.bundle.js'].every(name => manifest.has(name))) {
        throw new Error('Static asset manifest is incomplete');
    }
    return { base, manifest, imports, scopes: { [fallbackPrefix]: scoped }, root };
}

export function renderVersionedIndex(html, { base, manifest, imports, scopes }) {
    const map = JSON.stringify({ imports, scopes }).replaceAll('<', '\\u003c');
    const preconnect = base ? `\n    <link rel="preconnect" href="${new URL(base).origin}" crossorigin>` : '';
    const result = html.replace(/<(?:link|script|img)\b[^>]*>/gi, (tag) => {
        // Classic scripts can set crossorigin too, but preserve script order.
        if (/\bcrossorigin\b/i.test(tag)) return tag;
        const rewritten = tag.replace(/\b(src|href)="([^"]+)"/i, (original, attribute, reference) => {
            const url = normalizeReference(reference, '/');
            const hashed = url && manifest.get(url.pathname);
            return hashed ? `${attribute}="${base}${hashed}${url.search}${url.hash}"` : original;
        });
        return rewritten === tag ? tag : rewritten.replace(/^<(link|script|img)\b/i, '<$1 crossorigin="anonymous"');
    });
    return result.replace(/<meta\s+charset=[^>]*>/i, tag => `${tag}${preconnect}\n    <script type="importmap">${map}</script>`);
}

export function serveVersionedAssets({ root }) {
    return (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        // Allow retained release files for already-open tabs whose import map
        // still points at an earlier build.
        if (!req.path.startsWith(STATIC_PREFIX)) return next();
        const hashed = req.path.slice(STATIC_PREFIX.length - 1);
        const original = hashed.replace(/\.[a-f0-9]{20}(?=\.[^./]+$)/, '');
        if (original === hashed || !isPublicAsset(original)) return next();
        res.set({
            'Cache-Control': CACHE_CONTROL,
            'Access-Control-Allow-Origin': '*',
            'Cross-Origin-Resource-Policy': 'cross-origin',
            'Timing-Allow-Origin': '*',
        });
        res.sendFile(req.path.slice(1), { root }, (error) => {
            if (error && !res.headersSent) {
                res.set('Cache-Control', 'no-store');
                if (error.status === 404) next();
                else next(error);
            }
        });
    };
}
