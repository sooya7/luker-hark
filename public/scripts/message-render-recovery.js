import { resolveDisplayMacros } from './variable-op-log/resolver.js';

// Reconciliation must not execute variable writes, custom script macros or
// their nested arguments a second time. Unknown macro functions stay inert.
export function resolveRenderMacros(text, env) {
    function strip(source) {
        let output = '';
        for (let i = 0; i < source.length;) {
            if (source[i] !== '{' || source[i + 1] !== '{' || source[i - 1] === '\\') {
                output += source[i++];
                continue;
            }
            let depth = 1;
            let end = i + 2;
            for (; end < source.length - 1 && depth; end++) {
                if (source.slice(end, end + 2) === '{{') { depth++; end++; } else if (source.slice(end, end + 2) === '}}') { depth--; if (depth) end++; }
            }
            if (depth) { output += source.slice(i); break; }
            const inner = source.slice(i + 2, end - 1);
            const head = inner.trim().split('::', 1)[0].toLowerCase();
            const isWrite = /^(?:set|add|inc|dec|delete|push|pop)(?:global)?var$/.test(head)
                || /^[.$][\w.-]+\s*(?:\+\+|--|\?\?=|[+\-*/]?=)/.test(inner.trim());
            if (!isWrite) output += '{{' + strip(inner) + '}}';
            i = end + 1;
        }
        return output;
    }
    return resolveDisplayMacros(strip(String(text ?? '')), env);
}

/** Rendering-only reconciliation. It never writes messages or replays arrival events. */
export function renderFingerprint(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return (hash >>> 0).toString(36);
}

/** Scan the complete source, including tags in the middle of long status blocks. */
export function collectImageTags(raw, scope) {
    const occurrences = new Map();
    return Array.from(String(raw ?? '').matchAll(/\[image\]([\s\S]*?)\[\/image\]/gi), match => {
        const prompt = match[1].trim();
        const occurrence = occurrences.get(prompt) || 0;
        occurrences.set(prompt, occurrence + 1);
        return { key: `${scope}:${renderFingerprint(prompt)}:${occurrence}`, prompt, index: match.index };
    }).filter(tag => tag.prompt);
}

/**
 * Synchronous, bounded claim storage for consumers that start side effects
 * from MESSAGE_RENDERED_FINAL. The browser storage contains only claim keys;
 * callers still claim before starting work and may release a failed claim.
 */
export function createPersistentImageTagClaims({
    storage = () => globalThis.localStorage,
    scope = () => '',
    storageKey = 'luker:rendered-image-claims:v1',
    maxEntries = 4096,
} = {}) {
    const capacity = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 4096;
    const claimed = new Set();
    let loaded = false;

    function storageToken(key) {
        const account = scope();
        // Preserve claims created before account scoping for single-user installs.
        if (account && account !== 'default-user') key = JSON.stringify([account, key]);
        let first = 2166136261;
        let second = 2246822519;
        for (let index = 0; index < key.length; index++) {
            const code = key.charCodeAt(index);
            first = Math.imul(first ^ code, 16777619);
            second = Math.imul(second ^ (code + index), 3266489917);
        }
        return `${(first >>> 0).toString(36)}${(second >>> 0).toString(36)}`;
    }

    function load() {
        if (loaded) return;
        loaded = true;
        try {
            const source = typeof storage === 'function' ? storage() : storage;
            const entries = JSON.parse(source?.getItem(storageKey) || '[]');
            if (Array.isArray(entries)) {
                for (const entry of entries.slice(-capacity)) {
                    if (typeof entry === 'string' && entry) claimed.add(entry);
                }
            }
        } catch { /* storage can be disabled or unavailable */ }
    }

    function persist(source) {
        try {
            source?.setItem(storageKey, JSON.stringify([...claimed].slice(-capacity)));
        } catch { /* retain the in-memory claim if durable storage is full */ }
    }

    return {
        claim(key) {
            if (typeof key !== 'string' || !key) return false;
            load();
            const token = storageToken(key);
            if (claimed.has(token)) return false;
            claimed.add(token);
            while (claimed.size > capacity) claimed.delete(claimed.values().next().value);
            const source = (() => { try { return typeof storage === 'function' ? storage() : storage; } catch { return null; } })();
            persist(source);
            return true;
        },
        release(key) {
            load();
            if (!claimed.delete(storageToken(String(key ?? '')))) return false;
            const source = (() => { try { return typeof storage === 'function' ? storage() : storage; } catch { return null; } })();
            persist(source);
            return true;
        },
    };
}

/**
 * All callbacks are injected so the race/identity/readiness rules can be tested
 * without loading the app. snapshot() returns {key, message, element, version, raw}.
 */
export function createMessageRenderRecovery({ snapshot, canRender, prepare, render, complete, onError = console.error, readyTimeoutMs = 15000 }) {
    let enabled = true;
    let queue = Promise.resolve();
    let dependencyRevision = 0;
    let retryNeeded = false;
    const barriers = new Map();
    const rendered = new Map();

    const sameTarget = (a, b) => a && b && a.key === b.key && a.message === b.message && a.element === b.element;
    const isCurrent = (target) => sameTarget(target, snapshot());

    async function waitForReady() {
        // A resolving dependency may register another dependency; drain to a
        // stable revision, with a finite deadline for broken extension promises.
        const deadline = Date.now() + readyTimeoutMs;
        for (;;) {
            const revision = dependencyRevision;
            const pending = [...barriers.values()];
            if (!pending.length) return true;
            let timer;
            const states = await Promise.race([
                Promise.all(pending),
                new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())); }),
            ]);
            clearTimeout(timer);
            if (!states || states.some(state => !state)) return false;
            if (revision === dependencyRevision) return true;
            if (Date.now() >= deadline) return false;
        }
    }

    async function reconcile(target, reason) {
        if (!enabled || !target || !isCurrent(target)) return false;
        if (!canRender()) { retryNeeded = true; return false; }
        if (!await waitForReady()) { retryNeeded = true; return false; }
        if (!enabled || !isCurrent(target) || !canRender()) { retryNeeded = true; return false; }
        await prepare({ messageId: target.messageId, chatId: target.chatId, reason });
        if (!await waitForReady() || !enabled || !isCurrent(target) || !canRender()) { retryNeeded = true; return false; }
        // Async variable commits may have changed the source while preparing.
        // Use the live version, but never apply a previous chat's work to a new one.
        target = snapshot();
        const version = target.version;
        const previous = rendered.get(target.key);
        if (previous?.element === target.element && previous.version === version && previous.revision === dependencyRevision) {
            retryNeeded = false;
            return true;
        }
        const revision = dependencyRevision;
        const result = await render(target);
        if (!result || !enabled || !isCurrent(target) || snapshot()?.version !== version || !canRender()) {
            retryNeeded = true;
            return false;
        }
        const renderId = `${target.key}:${renderFingerprint(version)}`;
        // Commit before notifying consumers; reentrant requests cannot replay the
        // same final revision. Roll back on failure so a later resume can retry.
        const record = { element: target.element, version, revision };
        rendered.set(target.key, record);
        if (rendered.size > 128) rendered.delete(rendered.keys().next().value);
        try {
            await complete({
                ...target, ...result, reason, renderId,
                imageTags: collectImageTags(target.raw, `${target.key}:${target.swipeId}`),
            });
        } catch (error) {
            if (rendered.get(target.key) === record) rendered.delete(target.key);
            throw error;
        }
        retryNeeded = false;
        return true;
    }

    const api = {
        get enabled() { return enabled; },
        configure(value) { enabled = Boolean(value); },
        /** Call synchronously before starting asynchronous script/variable setup. */
        defer(name, ready) {
            if (!name || !ready || typeof ready.then !== 'function') throw new TypeError('Expected a named readiness promise');
            dependencyRevision++;
            const settled = Promise.resolve(ready).then(() => true, error => { onError('[MessageRender] Readiness failed', name, error); return false; });
            barriers.set(name, settled);
            void settled.then(ok => {
                if (barriers.get(name) !== settled) return;
                if (ok) {
                    barriers.delete(name);
                    dependencyRevision++;
                    void api.request(`ready:${name}`);
                }
            });
            return settled;
        },
        /** Notify after an already-completed regex/script/variable commit. */
        notifyReady(reason = 'dependency-ready') {
            dependencyRevision++;
            return api.request(reason);
        },
        request(reason = 'reconcile') {
            const target = snapshot();
            if (!enabled || !target) return Promise.resolve(false);
            const work = queue.catch(() => {}).then(() => reconcile(target, reason));
            queue = work.catch(error => { retryNeeded = true; onError('[MessageRender] Reconciliation failed', error); return false; });
            return queue;
        },
        retry(reason = 'retry') { return retryNeeded ? api.request(reason) : Promise.resolve(false); },
        whenIdle() { return queue; },
    };
    return api;
}

/** Native lifecycle notifications are coalesced by the reconciliation queue. */
export function installRenderRecoveryLifecycle(recovery, { document: doc = document, window: win = window } = {}) {
    let suspended = false;
    const suspend = () => { suspended = true; };
    const resume = () => {
        if (doc.visibilityState === 'hidden' || !suspended) return;
        suspended = false;
        void recovery.request('page-resume');
    };
    const visibility = () => doc.visibilityState === 'hidden' ? suspend() : resume();
    const pageshow = event => { if (event.persisted) suspended = true; resume(); };
    doc.addEventListener('visibilitychange', visibility);
    doc.addEventListener('freeze', suspend);
    doc.addEventListener('resume', resume);
    win.addEventListener('pagehide', suspend);
    win.addEventListener('pageshow', pageshow);
    return () => {
        doc.removeEventListener('visibilitychange', visibility);
        doc.removeEventListener('freeze', suspend);
        doc.removeEventListener('resume', resume);
        win.removeEventListener('pagehide', suspend);
        win.removeEventListener('pageshow', pageshow);
    };
}
