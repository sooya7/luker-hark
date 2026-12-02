import fs from 'node:fs';
import path from 'node:path';
import { PUBLIC_DIRECTORIES } from './constants.js';
import { isStagingEntryName } from './sync/staging.js';

/** Shared discovery order: built-ins, this account's overrides, then global extensions. */
export function discoverExtensionRecords(request, {
    systemDirectory = PUBLIC_DIRECTORIES.extensions,
    globalDirectory = PUBLIC_DIRECTORIES.globalExtensions,
    warn = message => console.warn(message),
} = {}) {
    const localDirectory = request.user.directories.extensions;
    fs.mkdirSync(localDirectory, { recursive: true });
    fs.mkdirSync(globalDirectory, { recursive: true });
    const seen = new Set(), records = [];
    for (const root of [
        { directory: systemDirectory, type: 'system', prefix: '' },
        { directory: localDirectory, type: 'local', prefix: 'third-party/' },
        { directory: globalDirectory, type: 'global', prefix: 'third-party/' },
    ]) {
        const folders = fs.existsSync(root.directory) ? fs.readdirSync(root.directory) : [];
        for (const folder of folders) {
            if (isStagingEntryName(folder) || (root.type === 'system' && folder === 'third-party')) continue;
            const name = root.prefix + folder, directory = path.join(root.directory, folder);
            if (seen.has(name)) continue;
            let stat;
            try { stat = fs.statSync(directory); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
            if (!stat.isDirectory()) continue;
            const manifestPath = path.join(directory, 'manifest.json');
            if (!fs.existsSync(manifestPath)) {
                warn(`Extension folder "${directory}" has no manifest.json and was skipped. Remove the folder to get rid of this warning.`);
                continue;
            }
            seen.add(name);
            records.push({ name, type: root.type, manifestPath });
        }
    }
    return records;
}

/** No account-crossing cache: every snapshot uses only the authenticated request's local root. */
export async function getExtensionStartupSnapshot(request, options) {
    const records = discoverExtensionRecords(request, options);
    const manifests = Object.create(null);
    // Bounded startup I/O; activation/loading_order remains entirely the v2.9 frontend's job.
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(2, records.length) }, async () => {
        for (;;) {
            const record = records[next++];
            if (!record) return;
            try {
                const manifest = JSON.parse(await fs.promises.readFile(record.manifestPath, 'utf8'));
                if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) manifests[record.name] = manifest;
            } catch { /* Same failure shape as discovery followed by a failed manifest fetch. */ }
        }
    }));
    return { extensions: records.map(({ name, type }) => ({ name, type })), manifests };
}

const PUBLIC_EXTENSION_ASSET = /\.(?:m?js|css|json|html|png|jpe?g|webp|svg|gif|ico|woff2?|ttf|otf|wasm|mp3|ogg|wav|mp4|webm)$/i;

/** Public extension files only: no core/user data traversal or contents enter revision responses. */
export async function getExtensionAssetRevisions(request, options) {
    const { createHash } = await import('node:crypto');
    const userRoot = path.resolve(request.user.directories.root || globalThis.DATA_ROOT || path.dirname(request.user.directories.extensions));
    const scope = createHash('sha256').update(JSON.stringify([String(request.user.profile.handle), userRoot])).digest('hex');
    const versions = Object.create(null), files = Object.create(null);
    const records = discoverExtensionRecords(request, options);
    for (const record of records) {
        const directory = path.dirname(record.manifestPath);
        if (path.basename(directory).startsWith('.') || path.basename(directory) === 'node_modules') continue;
        const rootStat = await fs.promises.lstat(directory).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) continue;
        // A symlink anywhere in a configured extension root must not be traversed for cache revisions.
        let parent = path.resolve(directory), safe = true;
        for (;;) {
            const stat = await fs.promises.lstat(parent);
            if (stat.isSymbolicLink()) { safe = false; break; }
            const nextParent = path.dirname(parent);
            if (nextParent === parent) break;
            parent = nextParent;
        }
        if (!safe) continue;
        const hash = createHash('sha256').update(JSON.stringify([record.type, record.name]));
        const cacheable = [];
        const walk = async (current, relative = '') => {
            const entries = await fs.promises.readdir(current, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
                if (entry.name.startsWith('.') || entry.name === 'node_modules' || isStagingEntryName(entry.name) || entry.isSymbolicLink()) continue;
                const absolute = path.join(current, entry.name), name = relative ? `${relative}/${entry.name}` : entry.name;
                const stat = await fs.promises.lstat(absolute, { bigint: true }).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
                if (!stat || stat.isSymbolicLink()) continue;
                if (stat.isDirectory()) await walk(absolute, name);
                else if (stat.isFile() && PUBLIC_EXTENSION_ASSET.test(entry.name)) {
                    cacheable.push(name);
                    hash.update(JSON.stringify([name, String(stat.dev), String(stat.ino), String(stat.mode), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]));
                }
            }
        };
        await walk(directory);
        versions[record.name] = hash.digest('hex');
        files[record.name] = cacheable;
    }
    return { scope, versions, files };
}
