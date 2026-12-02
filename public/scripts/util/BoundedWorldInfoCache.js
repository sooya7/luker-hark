import { StructuredCloneMap } from './StructuredCloneMap.js';

/** LRU budget applies to clean books; drafts and active editor values stay pinned. */
export class BoundedWorldInfoCache extends StructuredCloneMap {
    constructor({ maxEntries = 16, maxBytes = 32 * 1024 * 1024, isPinned = () => false, onEvict = () => {} } = {}) {
        // Preserve 2.9's public get/set isolation contract for extensions.
        super({ cloneOnGet: true, cloneOnSet: true });
        Object.assign(this, { maxEntries, maxBytes, isPinned, onEvict });
        this.weights = new Map();
        this.pending = new Set();
        this.bytes = 0;
    }
    set(key, value) { this.pending.add(key); return this.store(key, value); }
    setClean(key, value) { this.pending.delete(key); return this.store(key, value); }
    isPending(key) { return this.pending.has(key); }
    store(key, value) {
        let weight;
        try { weight = new TextEncoder().encode(JSON.stringify(value)).byteLength; } catch { weight = this.maxBytes || 0; }
        const previous = this.weights.get(key) || 0;
        // Clone before replacing the entry so clone errors cannot lose a draft.
        const detached = structuredClone(value);
        Map.prototype.delete.call(this, key);
        Map.prototype.set.call(this, key, detached);
        this.weights.set(key, weight);
        this.bytes += weight - previous;
        this.trim();
        return this;
    }
    peek(key) {
        if (!this.has(key)) return undefined;
        const raw = Map.prototype.get.call(this, key);
        Map.prototype.delete.call(this, key);
        Map.prototype.set.call(this, key, raw);
        return raw;
    }
    get(key) { return structuredClone(this.peek(key)); }
    delete(key) {
        this.bytes -= this.weights.get(key) || 0;
        this.weights.delete(key);
        this.pending.delete(key);
        const removed = super.delete(key);
        if (removed) this.onEvict(key);
        return removed;
    }
    clear() { for (const key of [...this.keys()]) this.delete(key); }
    trim() {
        for (const key of this.keys()) {
            if ((!this.maxEntries || this.size <= this.maxEntries) && (!this.maxBytes || this.bytes <= this.maxBytes)) break;
            if (!this.pending.has(key) && !this.isPinned(key)) this.delete(key);
        }
    }
}

export function worldInfoCacheTuning(storage = globalThis.localStorage) {
    const number = (key, fallback) => {
        try {
            const raw = storage?.getItem(key);
            const value = raw == null ? fallback : Number(raw);
            return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
        } catch { return fallback; }
    };
    return { maxEntries: number('luker.worldInfoCacheMaxEntries', 16), maxBytes: number('luker.worldInfoCacheMaxBytes', 32 * 1024 * 1024) };
}
