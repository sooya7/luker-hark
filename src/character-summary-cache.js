import path from 'node:path';

const signature = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

/** Disposable list projections only. Chat statistics are deliberately never cached. */
export class CharacterSummaryCache {
    constructor({ maxBytes = 16 * 1024 * 1024, maxEntries = 2048 } = {}) {
        this.maxBytes = Math.max(0, Number(maxBytes) || 0);
        this.maxEntries = Math.max(0, Number(maxEntries) || 0);
        this.entries = new Map();
        this.bytes = 0;
    }

    delete(file) {
        const key = path.resolve(file);
        const old = this.entries.get(key);
        if (old) this.bytes -= old.bytes;
        this.entries.delete(key);
    }

    get(file, stat) {
        const key = path.resolve(file), entry = this.entries.get(key);
        if (!entry) return undefined;
        if (entry.version !== signature(stat)) { this.delete(key); return undefined; }
        this.entries.delete(key);
        this.entries.set(key, entry);
        return JSON.parse(entry.text);
    }

    set(file, stat, summary) {
        const key = path.resolve(file);
        this.delete(key);
        const text = JSON.stringify({ ...summary, chat_size: 0, date_last_chat: 0 });
        const bytes = Buffer.byteLength(text) + Buffer.byteLength(key) + 128;
        if (bytes > this.maxBytes || !this.maxEntries) return;
        this.entries.set(key, { version: signature(stat), text, bytes });
        this.bytes += bytes;
        while (this.bytes > this.maxBytes || this.entries.size > this.maxEntries) this.delete(this.entries.keys().next().value);
    }
}
