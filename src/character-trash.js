import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertConfinedPath } from './storage/path-confinement.js';

const locks = new Map();
const TOKEN = /^\d{13}-[a-f0-9-]{36}$/;

function failure(message, status = 409) {
    return Object.assign(new Error(message), { status });
}

async function statOrNull(filePath) {
    try { return await fs.lstat(filePath); } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

// Reject traversal and symlinked ancestors before moving any user files.
async function checkedPath(root, relative) {
    const target = path.resolve(root, relative);
    assertConfinedPath({ boundary: root, absolutePath: target });
    const rel = path.relative(root, target);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
        throw failure('Invalid trash path.', 400);
    }
    let current = root;
    for (const part of rel.split(path.sep)) {
        current = path.join(current, part);
        if ((await statOrNull(current))?.isSymbolicLink()) throw failure('Symlinked trash paths are not supported.', 400);
    }
    return target;
}

export async function withCharacterTrashLock(userRoot, operation) {
    const key = path.resolve(userRoot);
    const previous = locks.get(key) || Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    locks.set(key, pending);
    try { return await pending; } finally {
        if (locks.get(key) === pending) locks.delete(key);
    }
}

async function writeManifest(directory, manifest) {
    const temp = path.join(directory, 'manifest.tmp');
    await fs.writeFile(temp, JSON.stringify(manifest), { flag: 'w' });
    await fs.rename(temp, path.join(directory, 'manifest.json'));
}

async function pruneTrash(root, limit, keepToken) {
    const trashRoot = await checkedPath(root, '_trash');
    const entries = await fs.readdir(trashRoot, { withFileTypes: true });
    const ready = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || !TOKEN.test(entry.name)) continue;
        await checkedPath(root, path.join('_trash', entry.name));
        try {
            const manifestPath = await checkedPath(root, path.join('_trash', entry.name, 'manifest.json'));
            const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
            // Incomplete operations are kept for manual recovery after a crash.
            if (manifest.status === 'ready' || manifest.status === 'restored') ready.push(entry.name);
        } catch { /* Preserve unknown data. */ }
    }
    ready.sort().reverse();
    const keep = new Set([keepToken, ...ready.filter(token => token !== keepToken).slice(0, limit - 1)]);
    for (const token of ready) {
        if (!keep.has(token)) await fs.rm(await checkedPath(root, path.join('_trash', token)), { recursive: true, force: true });
    }
}

/** Caller holds the user lock. Files and directories are renamed on the same filesystem. */
export async function trashCharacterFiles(userRoot, avatar, candidates, { limit = 5 } = {}) {
    const root = path.resolve(userRoot);
    const paths = [];
    for (const candidate of candidates) {
        const relative = path.relative(root, path.resolve(candidate));
        if (relative.split(path.sep)[0] === '_trash') throw failure('Cannot trash the trash directory.', 400);
        const absolute = await checkedPath(root, relative);
        if (await statOrNull(absolute)) paths.push(absolute);
    }
    // A selected gallery item may already be included by its parent directory.
    const sources = [...new Set(paths)].filter(source => !paths.some(parent => parent !== source && source.startsWith(parent + path.sep)));
    if (!sources.length) throw failure('Character files are missing.', 404);
    const token = `${Date.now()}-${randomUUID()}`;
    const directory = await checkedPath(root, path.join('_trash', token));
    await fs.mkdir(path.join(directory, 'files'), { recursive: true });
    const manifest = {
        version: 1, avatar, status: 'pending',
        moves: sources.map((source, index) => ({ source: path.relative(root, source), saved: String(index) })),
    };
    await writeManifest(directory, manifest);
    const moved = [];
    try {
        for (const move of manifest.moves) {
            await fs.rename(await checkedPath(root, move.source), path.join(directory, 'files', move.saved));
            moved.push(move);
        }
        manifest.status = 'ready';
        await writeManifest(directory, manifest);
    } catch (error) {
        let rolledBack = true;
        for (const move of moved.reverse()) {
            try {
                const target = await checkedPath(root, move.source);
                if (await statOrNull(target)) throw failure('Rollback target exists.');
                await fs.mkdir(path.dirname(target), { recursive: true });
                await fs.rename(path.join(directory, 'files', move.saved), target);
            } catch (rollbackError) {
                rolledBack = false;
                console.error('Character trash rollback needs manual recovery:', token, rollbackError);
            }
        }
        if (rolledBack) await fs.rm(directory, { recursive: true, force: true });
        throw error;
    }
    try { await pruneTrash(root, Math.max(1, Math.trunc(limit) || 5), token); } catch (error) {
        console.warn('Could not prune character trash:', error);
    }
    return token;
}

/** Refuse to overwrite any live card, chat, state or media on undo. */
export async function restoreCharacterFiles(userRoot, token, { allowedRoots = [] } = {}) {
    if (typeof token !== 'string' || !TOKEN.test(token)) throw failure('Invalid undo token.', 400);
    const root = path.resolve(userRoot);
    const directory = await checkedPath(root, path.join('_trash', token));
    if (!await statOrNull(directory)) throw failure('Undo entry expired or missing.', 404);
    const manifest = JSON.parse(await fs.readFile(await checkedPath(root, path.join('_trash', token, 'manifest.json')), 'utf8'));
    if (manifest.version !== 1 || manifest.status !== 'ready' || !Array.isArray(manifest.moves)) {
        throw failure('Trash entry is incomplete; manual recovery is required.');
    }
    if (typeof manifest.avatar !== 'string' || path.basename(manifest.avatar) !== manifest.avatar
        || !manifest.avatar.toLowerCase().endsWith('.png') || manifest.avatar === '.' || manifest.avatar === '..') {
        throw failure('Invalid character filename in trash manifest.', 400);
    }
    const sources = new Set(), slots = new Set();
    for (const move of manifest.moves) {
        if (!move || sources.has(move.source) || slots.has(move.saved)) throw failure('Duplicate trash manifest path.', 400);
        sources.add(move.source); slots.add(move.saved);
        if (typeof move.source !== 'string' || !/^\d+$/.test(move.saved) || move.source.split(path.sep)[0] === '_trash') {
            throw failure('Invalid trash manifest.', 400);
        }
        const target = await checkedPath(root, move.source);
        if (allowedRoots.length > 0 && !allowedRoots.some(allowedRoot => {
            const relative = path.relative(path.resolve(allowedRoot), target);
            return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
        })) throw failure('Trash manifest contains a path outside character data.', 400);
        if (await statOrNull(target)) throw failure('Restore target already exists.');
        const saved = await checkedPath(root, path.join('_trash', token, 'files', move.saved));
        if (!await statOrNull(saved)) throw failure('Trash file is missing.');
    }
    const restored = [];
    manifest.status = 'restoring';
    await writeManifest(directory, manifest);
    try {
        for (const move of manifest.moves) {
            const target = await checkedPath(root, move.source);
            if (await statOrNull(target)) throw failure('Restore target already exists.');
            await fs.mkdir(path.dirname(target), { recursive: true });
            await fs.rename(path.join(directory, 'files', move.saved), target);
            restored.push(move);
        }
        manifest.status = 'restored';
        await writeManifest(directory, manifest);
    } catch (error) {
        let rolledBack = true;
        for (const move of restored.reverse()) {
            try { await fs.rename(await checkedPath(root, move.source), path.join(directory, 'files', move.saved)); } catch (rollbackError) {
                rolledBack = false;
                console.error('Character restore rollback needs manual recovery:', token, rollbackError);
            }
        }
        manifest.status = rolledBack ? 'ready' : 'recovery-needed';
        await writeManifest(directory, manifest);
        throw error;
    }
    try { await fs.rm(directory, { recursive: true, force: true }); } catch (error) {
        console.warn('Could not remove restored trash manifest:', error);
    }
    return manifest.avatar;
}

/** Inspect only: the caller must revalidate inside its character/world/trash mutation locks. */
export async function inspectTrashedCharacter(userRoot, token, charactersDirectory) {
    if (typeof token !== 'string' || !TOKEN.test(token)) throw failure('Invalid undo token.', 400);
    const root = path.resolve(userRoot);
    await checkedPath(root, path.join('_trash', token));
    const manifest = JSON.parse(await fs.readFile(await checkedPath(root, path.join('_trash', token, 'manifest.json')), 'utf8'));
    if (manifest.version !== 1 || manifest.status !== 'ready' || !Array.isArray(manifest.moves)
        || typeof manifest.avatar !== 'string' || path.basename(manifest.avatar) !== manifest.avatar || !/\.png$/i.test(manifest.avatar)) throw failure('Invalid character trash entry.', 400);
    const relative = path.relative(root, path.join(charactersDirectory, manifest.avatar));
    const move = manifest.moves.find(item => item.source === relative && /^\d+$/.test(item.saved));
    if (!move) throw failure('Character image missing from trash manifest.', 400);
    const image = await fs.readFile(await checkedPath(root, path.join('_trash', token, 'files', move.saved)));
    return { avatar: manifest.avatar, image };
}
