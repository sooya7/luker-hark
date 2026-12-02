import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { assertConfinedPath } from './storage/path-confinement.js';

const hashOf = text => createHash('sha256').update(text).digest('hex');

/** Clone a bounded preview, keeping strings as strings for existing Inspector consumers. */
export function inspectorPreview(value, { maxChars = 4096, maxNodes = 2048, maxTotalChars = 16384 } = {}) {
    let remaining = maxTotalChars;
    let nodes = 0;
    let truncated = false;
    const seen = new WeakSet();
    const visit = (item, depth = 0) => {
        if (++nodes > maxNodes || depth > 32 || remaining <= 0) { truncated = true; return '[Inspector preview: omitted]'; }
        if (typeof item === 'string') {
            const limit = Math.max(0, Math.min(maxChars, remaining));
            remaining -= Math.min(item.length, limit);
            if (item.length <= limit) return item;
            truncated = true;
            const head = /^data:|^[A-Za-z0-9+/]{256}/.test(item) ? '' : item.slice(0, Math.min(limit, 256));
            return `[Inspector preview: length=${item.length}, sha256=${hashOf(item)}]${head ? '\n' + head : ''}`;
        }
        if (!item || typeof item !== 'object') return item;
        if (seen.has(item)) { truncated = true; return '[Inspector preview: circular]'; }
        seen.add(item);
        const out = Array.isArray(item) ? [] : {};
        // Preserve control/status metadata before optional, potentially enormous nested payloads.
        const keys = Object.keys(item);
        if (!Array.isArray(item)) keys.sort((a, b) => Number(item[a] !== null && typeof item[a] === 'object') - Number(item[b] !== null && typeof item[b] === 'object'));
        for (const key of keys) {
            if (nodes >= maxNodes || remaining <= 0) { truncated = true; break; }
            if (key.length > 256) { truncated = true; continue; }
            remaining -= key.length;
            Object.defineProperty(out, key, { value: visit(item[key], depth + 1), enumerable: true, writable: true, configurable: true });
        }
        seen.delete(item);
        return out;
    };
    return { value: visit(value), truncated };
}

/** Disposable full diagnostic fields live on disk; no full request snapshots stay resident. */
export class InspectorDetailStore {
    constructor({ enabled = true, userBytes = 8 * 1024 * 1024, globalBytes = 32 * 1024 * 1024, maxChars = 4096, userDiskBytes = 128 * 1024 * 1024, globalDiskBytes = 512 * 1024 * 1024 } = {}) {
        Object.assign(this, { enabled, userBytes, globalBytes, maxChars, userDiskBytes, globalDiskBytes });
        this.session = randomUUID();
        this.records = new Map();
        this.metadata = new WeakMap();
        this.cleaned = new Set();
    }

    capture(entry, field, value, root) {
        if (!this.enabled) return structuredClone(value);
        this.records.set(entry.id, entry);
        let meta = this.metadata.get(entry);
        if (!meta) { meta = { root, fields: new Map() }; this.metadata.set(entry, meta); }
        if (!meta.root && root) meta.root = root;
        const old = meta.fields.get(field);
        if (old && old.preview === value) return value;
        if (old?.file) { try { fs.unlinkSync(old.file); } catch { /* disposable */ } }
        meta.fields.delete(field);
        const preview = inspectorPreview(value, { maxChars: this.maxChars });
        if (!preview.truncated) { this.describe(entry, meta); return preview.value; }
        let file;
        const descriptor = { bytes: 0, sha256: '', available: false, preview: preview.value, ...(typeof value === 'string' ? { characters: value.length } : {}) };
        try {
            const text = JSON.stringify(value);
            descriptor.bytes = Buffer.byteLength(text);
            descriptor.sha256 = hashOf(text);
            if (!meta.root) throw new Error('No user cache directory');
            const directory = path.join(meta.root, '_cache', 'request-inspector');
            assertConfinedPath({ boundary: meta.root, absolutePath: directory });
            fs.mkdirSync(directory, { recursive: true });
            this.cleanupOldSessions(directory);
            const totals = this.diskUsage(entry.handle);
            if (descriptor.bytes + totals.user > this.userDiskBytes || descriptor.bytes + totals.global > this.globalDiskBytes) throw new Error('Inspector disk budget exceeded');
            file = path.join(directory, `${this.session}-${entry.id}-${hashOf(field).slice(0, 12)}.json`);
            fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
            descriptor.file = file;
            descriptor.available = true;
        } catch (error) {
            if (file) { try { fs.unlinkSync(file); } catch { /* partial write */ } }
            descriptor.error = String(error.message).includes('budget') ? 'disk_budget_exceeded' : 'detail_write_failed';
        }
        meta.fields.set(field, descriptor);
        this.describe(entry, meta);
        return preview.value;
    }

    describe(entry, meta) {
        if (!meta.fields.size) { delete entry.inspectorDetails; return; }
        entry.inspectorDetails = {
            mode: 'preview',
            fields: Object.fromEntries([...meta.fields].map(([field, { bytes, sha256, characters, available, error }]) => [field, { bytes, sha256, available, ...(characters === undefined ? {} : { characters }), ...(error ? { error } : {}) }])),
        };
    }

    diskUsage(handle) {
        let user = 0, global = 0;
        for (const entry of this.records.values()) for (const descriptor of this.metadata.get(entry)?.fields.values() || []) {
            if (!descriptor.available) continue;
            global += descriptor.bytes;
            if (entry.handle === handle) user += descriptor.bytes;
        }
        return { user, global };
    }

    cleanupOldSessions(directory) {
        if (this.cleaned.has(directory)) return;
        this.cleaned.add(directory);
        if (this.cleaned.size > 1024) this.cleaned.delete(this.cleaned.values().next().value);
        for (const name of fs.readdirSync(directory)) {
            if (!/^[0-9a-f-]{36}-[0-9a-f-]{36}-[0-9a-f]{12}\.json$/.test(name) || name.startsWith(this.session)) continue;
            const file = path.join(directory, name);
            try { if (Date.now() - fs.statSync(file).mtimeMs > 6 * 60 * 60 * 1000) fs.unlinkSync(file); } catch { /* best effort */ }
        }
    }

    hydrateField(entry, field) {
        const descriptor = this.metadata.get(entry)?.fields.get(field);
        if (!descriptor) return entry[field];
        try {
            if (!descriptor.available) return entry[field];
            const text = fs.readFileSync(descriptor.file, 'utf8');
            if (hashOf(text) !== descriptor.sha256) return entry[field];
            return JSON.parse(text);
        } catch { return entry[field]; }
    }

    hydrate(entry) {
        const out = { ...entry };
        const missing = [];
        for (const [field, descriptor] of this.metadata.get(entry)?.fields || []) {
            try {
                if (!descriptor.available) throw new Error('Unavailable detail');
                const text = fs.readFileSync(descriptor.file, 'utf8');
                if (hashOf(text) !== descriptor.sha256) throw new Error('Invalid detail checksum');
                out[field] = JSON.parse(text);
            } catch { missing.push(field); }
        }
        if (entry.inspectorDetails) out.inspectorDetails = { ...entry.inspectorDetails, mode: 'full', missingFields: missing };
        return out;
    }

    remove(entry) {
        for (const descriptor of this.metadata.get(entry)?.fields.values() || []) {
            if (descriptor.file) { try { fs.unlinkSync(descriptor.file); } catch { /* disposable */ } }
        }
        this.records.delete(entry.id);
        this.metadata.delete(entry);
    }

    enforce(buffers, remove) {
        if (!this.enabled) return;
        const entries = [];
        const users = new Map();
        let total = 0;
        for (const buffer of buffers.values()) for (const entry of buffer) {
            this.records.set(entry.id, entry);
            const bytes = Buffer.byteLength(JSON.stringify(entry));
            total += bytes;
            users.set(entry.handle, (users.get(entry.handle) || 0) + bytes);
            entries.push({ entry, bytes });
        }
        entries.sort((a, b) => Number(a.entry.status === 'running') - Number(b.entry.status === 'running') || a.entry.timestamp - b.entry.timestamp);
        for (const { entry, bytes } of entries) {
            if (entry.status === 'running') continue;
            if (total <= this.globalBytes && users.get(entry.handle) <= this.userBytes) continue;
            remove(entry.handle, entry);
            total -= bytes;
            users.set(entry.handle, users.get(entry.handle) - bytes);
        }
    }
}
