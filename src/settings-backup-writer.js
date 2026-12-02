import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
const digest = text => createHash('sha256').update(text).digest('hex');
const version = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');

/** Async per-root disk queue; retain only content hashes and file identity after backup completion. */
export class SettingsBackupWriter {
    constructor() { this.pending = new Map(); this.latest = new Map(); }
    async run(key, task) {
        const previous = this.pending.get(key) || Promise.resolve();
        const pending = previous.catch(() => {}).then(task);
        this.pending.set(key, pending);
        try { return await pending; } finally { if (this.pending.get(key) === pending) this.pending.delete(key); }
    }
    async write({ directory, prefix, doc, preventDuplicates, timestamp }) {
        await fs.mkdir(directory, { recursive: true });
        const text = JSON.stringify(doc, null, 4), hash = digest(text);
        const names = (await fs.readdir(directory)).filter(name => name.startsWith(prefix) && name.endsWith('.json'));
        let latest;
        for (const name of names) {
            const file = path.join(directory, name), stat = await fs.stat(file).catch(() => null);
            if (stat?.isFile() && (!latest || stat.ctimeMs > latest.stat.ctimeMs)) latest = { file, stat };
        }
        if (preventDuplicates && latest) {
            let cached = this.latest.get(latest.file);
            if (!cached || cached.version !== version(latest.stat)) cached = { version: version(latest.stat), hash: digest(await fs.readFile(latest.file, 'utf8')) };
            if (cached.hash === hash) { this.remember(latest.file, cached); return null; }
        }
        const file = path.join(directory, `${prefix}${timestamp}_${randomUUID()}.json`);
        try { await fs.writeFile(file, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 }); } catch (error) { if (error.code !== 'EEXIST') await fs.unlink(file).catch(() => {}); throw error; }
        this.remember(file, { version: version(await fs.stat(file)), hash });
        return file;
    }
    remember(file, entry) {
        this.latest.delete(file); this.latest.set(file, entry);
        while (this.latest.size > 1024) this.latest.delete(this.latest.keys().next().value);
    }
}
