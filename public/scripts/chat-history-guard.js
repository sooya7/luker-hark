/** Gate explicit full-history operations; keep per-message consumers on the loaded tail. */
export async function ensureChatHistory(context, { priority = 'high' } = {}) {
    if (typeof context?.ensureChatHistoryLoaded !== 'function') return true;
    const identity = () => JSON.stringify([context.groupId, context.characterId, context.chatId]);
    const before = identity();
    return await context.ensureChatHistoryLoaded({ priority }) === true && before === identity();
}
