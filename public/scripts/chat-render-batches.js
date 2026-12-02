let configuredBatchSize = 0;
export function getChatRenderBatchSize() { return configuredBatchSize; }
export function setChatRenderBatchSize(value) {
    const number = Number(value);
    configuredBatchSize = Number.isFinite(number) && number > 0 ? Math.min(100, Math.floor(number)) : 0;
}

/** Count newer non-system messages without allocating a copy of the full chat. */
export function getChatMessageDepth(messages, messageId) {
    const index = Number(messageId);
    if (!Number.isInteger(index) || index < 0 || index >= messages.length || !messages[index] || messages[index].is_system) return undefined;
    let depth = 0;
    for (let i = index + 1; i < messages.length; i++) {
        if (messages[i] && !messages[i].is_system) depth++;
    }
    return depth;
}

/** Await completion before emitting normal lifecycle events; preserve every message ID. */
export async function renderMessageBatches({ messages, startIndex = 0, render, append, isCurrent = () => true, batchSize = configuredBatchSize, yieldTask = () => new Promise(resolve => setTimeout(resolve, 0)) }) {
    const size = batchSize > 0 ? Math.max(1, Math.floor(batchSize)) : Math.max(1, messages.length);
    let lastElement;
    for (let offset = 0; offset < messages.length; offset += size) {
        if (!isCurrent()) return { cancelled: true, lastElement };
        const elements = messages.slice(offset, offset + size).map((message, index) => render(message, startIndex + offset + index));
        if (!isCurrent()) return { cancelled: true, lastElement };
        if (elements.length) { append(elements); lastElement = elements.at(-1); }
        if (offset + size < messages.length) await yieldTask();
    }
    return { cancelled: false, lastElement };
}
