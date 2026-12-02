/**
 * CardApp Renderer Bridge - connects Luker's message pipeline to CardApp's renderer.
 *
 * Listens to message events and pushes rendered HTML to the CardApp's registered renderer.
 * Uses messageFormatting() directly instead of a hidden container approach,
 * since the formatting pipeline is a pure function.
 */

const __ctx = Luker.getContext();
const eventSource = __ctx.eventSource;
const event_types = __ctx.eventTypes;
const chat = __ctx.chat;
const messageFormatting = __ctx.messageFormatting;

const MODULE_NAME = 'card-app/renderer';

/** @type {object|null} Current context reference */
let activeCtx = null;

/** @type {Set<Function>} Registered event handlers for cleanup */
const registeredHandlers = new Map();

/**
 * Last payload rendered for each message.  A final-render notification can
 * follow CHARACTER_MESSAGE_RENDERED (and a resume can replay both), so the
 * bridge must not execute a CardApp renderer twice for the same content.
 * @type {Map<number, { fingerprint: string, isStreaming: boolean, renderer: object, pending?: Promise<unknown> }>}
 */
const lastRenderedMessages = new Map();

/**
 * Produce a deterministic, cycle-safe representation for renderer dedupe.
 * `extra` is extension-owned data and may contain different insertion orders
 * (or, defensively, a cycle), so plain JSON.stringify is not sufficient.
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @returns {string}
 */
function stableFingerprint(value, seen = new WeakSet()) {
    if (value === null || typeof value !== 'object') {
        return `${typeof value}:${JSON.stringify(String(value))}`;
    }
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    let result;
    if (Array.isArray(value)) {
        result = `[${value.map(item => stableFingerprint(item, seen)).join(',')}]`;
    } else {
        result = `{${Object.keys(value).sort().map(key => `${stableFingerprint(key)}:${stableFingerprint(value[key], seen)}`).join(',')}}`;
    }
    seen.delete(value);
    return result;
}

function renderFingerprint(data) {
    return [
        data.html,
        data.raw,
        data.isUser,
        stableFingerprint(data.extra),
        stableFingerprint(data.swipes),
    ].map(value => stableFingerprint(value)).join('|');
}

/**
 * Build the data object to pass to renderMessage.
 * @param {number} messageId - Message index in chat array
 * @param {boolean} renderOnly - Avoid writing variables when rendering again after readiness or resume
 * @returns {object|null} Render data or null if message doesn't exist
 */
function buildRenderData(messageId, renderOnly) {
    const message = chat[messageId];
    if (!message) return null;

    const html = messageFormatting(
        renderOnly ? message.extra?.display_text ?? message.mes : message.mes,
        message.name,
        message.is_system,
        message.is_user,
        messageId,
        renderOnly && message.extra?.uses_system_ui ? { MESSAGE_ALLOW_SYSTEM_UI: true } : {},
        false,
        { renderOnly },
    );

    return {
        html,
        raw: message.mes,
        isUser: !!message.is_user,
        messageId,
        extra: message.extra || {},
        swipes: {
            count: message.swipes?.length || 1,
            current: message.swipe_id || 0,
        },
        isStreaming: false,
    };
}

/**
 * Push a message to the CardApp renderer.
 * @param {number} messageId
 * @param {boolean} [isStreaming=false]
 * @param {boolean} [renderOnly=false]
 */
function pushToRenderer(messageId, isStreaming = false, renderOnly = true) {
    if (!activeCtx) return;

    const renderer = activeCtx.getRenderer();
    if (!renderer) return;

    const data = buildRenderData(messageId, renderOnly);
    if (!data) return;

    data.isStreaming = isStreaming;

    const fingerprint = renderFingerprint(data);
    const previous = lastRenderedMessages.get(messageId);
    // A stream-to-final transition is meaningful to CardApp (the renderer may
    // replace a live preview with a committed message), even when the final
    // HTML is byte-for-byte equal. Repeated final notifications are ignored.
    if (previous?.fingerprint === fingerprint && previous.isStreaming === isStreaming && previous.renderer === renderer) {
        return previous.pending;
    }

    const committed = { fingerprint, isStreaming, renderer };
    // Register before invoking extension code: a renderer can synchronously
    // emit MESSAGE_UPDATED while processing its payload.
    lastRenderedMessages.set(messageId, committed);
    const onError = err => {
        if (lastRenderedMessages.get(messageId) === committed) {
            if (previous) lastRenderedMessages.set(messageId, previous);
            else lastRenderedMessages.delete(messageId);
        }
        console.error(`[${MODULE_NAME}] renderMessage error:`, err);
    };
    try {
        const result = renderer.renderMessage(messageId, data);
        if (result && typeof result.then === 'function') {
            committed.pending = Promise.resolve(result).catch(onError);
            return committed.pending;
        }
    } catch (err) {
        onError(err);
    }
}

/**
 * Handle CHARACTER_MESSAGE_RENDERED event.
 * Fired when a character message is fully rendered (non-streaming) or after streaming ends.
 * Skipped for type='first_message' — that emit is a post-render notification
 * from getChat() (so op-log / regex listeners process the freshly created
 * first_mes), not a "new message arrived" signal. CardApps must seed history
 * through ctx.getHistory() on init, so forwarding this event would render
 * first_mes a second time.
 * @param {number} messageId
 * @param {string} [type]
 */
function onCharacterMessageRendered(messageId, type) {
    if (type === 'first_message') return;
    return pushToRenderer(messageId, false);
}

/**
 * Handle USER_MESSAGE_RENDERED event.
 * Fired when a user message is rendered.
 * @param {number} messageId
 */
function onUserMessageRendered(messageId) {
    return pushToRenderer(messageId, false);
}

/**
 * Handle MESSAGE_UPDATED event.
 * Fired when a message is edited or updated by plugins (e.g., SD inserting images).
 * @param {number} messageId
 */
function onMessageUpdated(messageId) {
    return pushToRenderer(messageId, false);
}

/**
 * Handle MESSAGE_DELETED event.
 * @param {number} messageCount - New chat length after deletion
 */
function onMessageDeleted(messageCount) {
    if (!activeCtx) return;

    const renderer = activeCtx.getRenderer();
    if (!renderer || typeof renderer.removeMessage !== 'function') return;

    // MESSAGE_DELETED passes the new chat length, not the deleted message ID.
    // The deleted message was at index = messageCount (since array shrunk by 1).
    lastRenderedMessages.delete(messageCount);
    try {
        renderer.removeMessage(messageCount);
    } catch (err) {
        console.error(`[${MODULE_NAME}] removeMessage error:`, err);
    }
}

/**
 * Handle STREAM_TOKEN_RECEIVED event.
 * Fired on each streaming token. Push updated content to renderer.
 */
function onStreamToken() {
    if (!activeCtx) return;

    // During streaming, the last message in chat is being updated
    const messageId = chat.length - 1;
    if (messageId < 0) return;

    return pushToRenderer(messageId, true);
}

/**
 * Handle MESSAGE_SWIPED event.
 * @param {number} messageId
 */
function onMessageSwiped(messageId) {
    return pushToRenderer(messageId, false);
}

/**
 * Handle the core's idempotent final-render notification. The payload is an
 * object so future render metadata (renderId/domChanged) can evolve without
 * changing this bridge's compatibility surface.
 * @param {object|number} payload
 */
function onMessageRenderedFinal(payload) {
    const messageId = typeof payload === 'object' && payload !== null
        ? Number(payload.messageId)
        : Number(payload);
    if (!Number.isInteger(messageId) || messageId < 0) return;
    return pushToRenderer(messageId, false, true);
}

/**
 * Activate the renderer bridge for a CardApp context.
 * @param {object} ctx - The CardApp context object
 */
export function activateRendererBridge(ctx) {
    if (activeCtx) {
        deactivateRendererBridge();
    }

    activeCtx = ctx;
    lastRenderedMessages.clear();

    // Register event handlers
    const handlers = [
        [event_types.CHARACTER_MESSAGE_RENDERED, onCharacterMessageRendered],
        [event_types.USER_MESSAGE_RENDERED, onUserMessageRendered],
        [event_types.MESSAGE_UPDATED, onMessageUpdated],
        [event_types.MESSAGE_DELETED, onMessageDeleted],
        [event_types.STREAM_TOKEN_RECEIVED, onStreamToken],
        [event_types.MESSAGE_SWIPED, onMessageSwiped],
    ];

    // Newer cores emit MESSAGE_RENDERED_FINAL after readiness barriers and
    // resume recovery. Older cores do not expose the constant; their existing
    // message events remain fully supported.
    if (typeof event_types.MESSAGE_RENDERED_FINAL === 'string' && event_types.MESSAGE_RENDERED_FINAL) {
        handlers.push([event_types.MESSAGE_RENDERED_FINAL, onMessageRenderedFinal]);
    }

    for (const [event, handler] of handlers) {
        eventSource.on(event, handler);
        registeredHandlers.set(handler, event);
    }

    console.log(`[${MODULE_NAME}] Renderer bridge activated`);
}

/**
 * Deactivate the renderer bridge.
 */
export function deactivateRendererBridge() {
    // Remove all registered event handlers
    for (const [handler, event] of registeredHandlers) {
        eventSource.removeListener(event, handler);
    }
    registeredHandlers.clear();
    lastRenderedMessages.clear();

    activeCtx = null;
    console.log(`[${MODULE_NAME}] Renderer bridge deactivated`);
}
