/** A version-bound partial view; every write upgrades it to a verified full snapshot. */
export function createChatHistoryWindow({ key, readFull, installFull, onError = () => {} }) {
    let state = { partial: false, fromIndex: 0, totalMessages: 0, integrity: '', key: '', generation: 0, lifecycle: null, lifecycleStarted: false, pending: null };
    const api = {
        get partial() { return state.partial; },
        get fromIndex() { return state.fromIndex; },
        get integrity() { return state.integrity; },
        get totalMessages() { return state.totalMessages; },
        reset() { state = { partial: false, fromIndex: 0, totalMessages: 0, integrity: '', key: '', generation: state.generation + 1, lifecycle: null, lifecycleStarted: false, pending: null }; },
        begin({ fromIndex, totalMessages, integrity, lifecycle }) {
            api.reset();
            Object.assign(state, { partial: fromIndex > 0, fromIndex, totalMessages, integrity, key: key(), lifecycle });
        },
        setLifecycle(lifecycle) { state.lifecycle = lifecycle; },
        acceptOlder(fromIndex, integrity, totalMessages) {
            if (!state.partial || key() !== state.key || integrity !== state.integrity || totalMessages !== state.totalMessages) return false;
            state.fromIndex = fromIndex;
            return true;
        },
        async ensureLoaded({ priority = 'high' } = {}) {
            if (!state.partial) return true;
            if (state.pending) return state.pending;
            const owned = state;
            owned.pending = (async () => {
                try {
                    const data = await readFull({ priority, integrity: owned.integrity });
                    if (state !== owned || key() !== owned.key) return false;
                    if (!Array.isArray(data) || !data[0] || data.length - 1 !== owned.totalMessages || data[0].chat_metadata?.integrity !== owned.integrity) throw new Error('Chat history changed while loading; reload the chat.');
                    installFull(data, owned);
                    owned.fromIndex = 0;
                    owned.partial = false;
                    return true;
                } catch (error) {
                    if (state === owned && key() === owned.key) onError(error);
                    return false;
                } finally { if (state === owned) owned.pending = null; }
            })();
            return owned.pending;
        },
        async ensureReady(options) {
            const owned = state;
            if (!await api.ensureLoaded(options) || state !== owned || (owned.key && key() !== owned.key)) return false;
            // Lifecycle listeners can themselves save variables. Mark it started
            // before dispatch so those reentrant writes cannot deadlock this queue.
            if (owned.lifecycle && !owned.lifecycleStarted) {
                owned.lifecycleStarted = true;
                try { await owned.lifecycle(); } catch (error) { owned.lifecycleStarted = false; onError(error); return false; }
            }
            return state === owned && (!owned.key || key() === owned.key);
        },
    };
    return api;
}

/** Reject malformed windows before changing the live array or write snapshots. */
export function parseChatTailPayload(data) {
    if (!data || data.tail !== true) return null;
    const total = data.total_messages, start = data.from_index;
    if (!Number.isSafeInteger(total) || total < 0 || total >= 2 ** 32 || !Number.isSafeInteger(start) || start < 0 || start > total
        || !Array.isArray(data.chat) || data.chat.length !== total - start || !data.header || Array.isArray(data.header)
        || typeof data.integrity !== 'string' || !data.integrity || data.header.chat_metadata?.integrity !== data.integrity
        || data.chat.some(message => !message || typeof message !== 'object' || Array.isArray(message))) {
        throw new Error('Unexpected chat tail payload');
    }
    return data;
}

/** Preserve local edits to verified loaded floors while seeding raw server snapshots separately. */
export function mergeVerifiedChatHistory(messages, partial, { fromIndex, totalMessages }) {
    if (messages.length !== totalMessages || partial.length !== totalMessages) throw new Error('Partial chat shape changed before history verification.');
    const merged = messages.slice();
    for (let index = fromIndex; index < totalMessages; index++) {
        if (!partial[index] || typeof partial[index] !== 'object' || Array.isArray(partial[index])) throw new Error('A loaded chat floor moved or disappeared before history verification.');
        merged[index] = partial[index];
    }
    return merged;
}
