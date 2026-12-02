import fs from 'node:fs';
import path from 'node:path';

const summaries = new Map();
let cacheBytes = 0;
const MAX_BYTES = 4 * 1024 * 1024;

export function invalidateWorldSummary(filePath) {
    const key = path.resolve(filePath), previous = summaries.get(key);
    if (previous) cacheBytes -= previous.bytes;
    summaries.delete(key);
}

export function pruneWorldSummaries(directory, filenames) {
    const root = path.resolve(directory), existing = new Set(filenames.map(name => path.join(root, name)));
    for (const key of summaries.keys()) if (path.dirname(key) === root && !existing.has(key)) invalidateWorldSummary(key);
}

/** Bounded metadata only; malformed JSON keeps the legacy filename/empty-extensions fallback. */
export function readWorldSummary(filePath) {
    const key = path.resolve(filePath), stat = fs.statSync(key, { bigint: true });
    const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const cached = summaries.get(key);
    if (cached?.signature === signature) return JSON.parse(cached.json);
    invalidateWorldSummary(key);
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(key, 'utf8')); } catch { parsed = null; }
    const safe = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    const json = JSON.stringify({
        name: safe.name || path.parse(key).name,
        extensions: safe.extensions && typeof safe.extensions === 'object' && !Array.isArray(safe.extensions) ? safe.extensions : {},
    });
    const bytes = Buffer.byteLength(json) + Buffer.byteLength(key) + 128;
    if (bytes <= MAX_BYTES) {
        while (summaries.size && (cacheBytes + bytes > MAX_BYTES || summaries.size >= 1024)) invalidateWorldSummary(summaries.keys().next().value);
        summaries.set(key, { signature, json, bytes });
        cacheBytes += bytes;
    }
    return JSON.parse(json);
}
