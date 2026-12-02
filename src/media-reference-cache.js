import { promises as fs } from 'node:fs';

/** References only, not chat bodies. Database modes must not use file fingerprints. */
export class MediaReferenceCache {
    constructor({ maxBytes = 4 * 1024 * 1024, maxEntries = 512 } = {}) {
        this.maxBytes = maxBytes; this.maxEntries = maxEntries; this.bytes = 0; this.entries = new Map();
    }
    delete(key) {
        const old = this.entries.get(key);
        if (old) this.bytes -= old.bytes;
        this.entries.delete(key);
    }
    async signature(...files) {
        try {
            const stamps = [];
            for (const file of files) {
                const stat = await fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
                if (stat && !stat.isFile()) return null;
                stamps.push(stat ? [stat.dev, stat.ino, stat.mode, stat.mtimeMs, stat.ctimeMs, stat.size].join(':') : '-');
            }
            return stamps.join('|');
        } catch { return null; }
    }
    get(key, signature) {
        const entry = this.entries.get(key);
        if (entry?.signature !== signature) { this.delete(key); return undefined; }
        this.entries.delete(key); this.entries.set(key, entry);
        return entry.paths.slice();
    }
    set(key, signature, paths) {
        this.delete(key);
        const bytes = Buffer.byteLength(JSON.stringify(paths)) + Buffer.byteLength(key) + 128;
        if (bytes > this.maxBytes || this.maxEntries <= 0) return;
        while (this.entries.size && (this.bytes + bytes > this.maxBytes || this.entries.size >= this.maxEntries)) this.delete(this.entries.keys().next().value);
        this.entries.set(key, { signature, paths: paths.slice(), bytes }); this.bytes += bytes;
    }
}
