// 工具调用防截断：预设里开着 luker-tool-content 条目时，注册一个隐身工具 story_content。
// 模型把整段回复放进工具参数里输出，这里取出来写回成一条普通消息，不触发二次生成。
const TOOL = 'story_content';
const PID = 'luker-tool-content';
const TAG = '[tool-content]';

const ctx = () => SillyTavern.getContext();
let lastType = 'normal';

function isEnabled() {
    try {
        const orders = ctx().chatCompletionSettings?.prompt_order || [];
        const o = orders.find(x => String(x.character_id) === '100001') || orders[orders.length - 1];
        return !!o?.order?.find(x => x.identifier === PID)?.enabled;
    } catch {
        return false;
    }
}

async function applyOutputRegex(text) {
    try {
        const { getRegexedString, regex_placement } = await import('../../regex/engine.js');
        return getRegexedString(text, regex_placement.AI_OUTPUT);
    } catch (e) {
        console.warn(TAG, 'regex skipped', e);
        return text;
    }
}

async function deliver(content) {
    const c = ctx();
    const chat = c.chat;
    let text = String(content ?? '').trim();
    if (!text) return '';
    text = await applyOutputRegex(text);

    let id = chat.length - 1;
    let msg = chat[id];
    const now = new Date().toISOString();

    if (!msg || msg.is_user || msg.is_system) {
        const extra = { api: 'openai', model: c.chatCompletionSettings?.custom_model || '' };
        msg = {
            name: c.name2,
            is_user: false,
            is_system: false,
            send_date: now,
            mes: text,
            extra,
            swipes: [text],
            swipe_id: 0,
            swipe_info: [{ send_date: now, gen_started: now, gen_finished: now, extra: structuredClone(extra) }],
        };
        chat.push(msg);
        id = chat.length - 1;
        c.addOneMessage(msg);
    } else {
        const old = String(msg.mes ?? '');
        const blank = !old.trim() || old.trim() === '...';
        if (blank) msg.mes = text;
        else if (lastType === 'continue') msg.mes = old + text;
        else msg.mes = old.replace(/\s+$/, '') + '\n\n' + text;
        if (Array.isArray(msg.swipes)) msg.swipes[msg.swipe_id ?? 0] = msg.mes;
        msg.gen_finished = now;
        c.updateMessageBlock(id, msg);
    }

    const et = c.eventTypes || c.event_types;
    await c.eventSource.emit(et.MESSAGE_RECEIVED, id, lastType);
    await c.eventSource.emit(et.CHARACTER_MESSAGE_RENDERED, id, lastType);
    await c.saveChat();
    return '';
}

(function init() {
    const c = ctx();
    const et = c.eventTypes || c.event_types;
    c.eventSource.on(et.GENERATION_STARTED, (type, _params, dryRun) => {
        if (!dryRun) lastType = type || 'normal';
    });
    c.registerFunctionTool({
        name: TOOL,
        displayName: '正文输出',
        description: '把本次回复的全部内容（思考、正文和所有附加栏）原样放进 content 参数输出。',
        parameters: {
            type: 'object',
            properties: { content: { type: 'string', description: '本次回复的完整内容' } },
            required: ['content'],
        },
        action: async (args) => {
            try {
                return await deliver(args?.content);
            } catch (e) {
                console.error(TAG, e);
                globalThis.toastr?.error?.('工具防截断：写回正文失败，详情见控制台');
                return '';
            }
        },
        formatMessage: () => '',
        shouldRegister: () => isEnabled(),
        stealth: true,
    });
    console.log(TAG, 'ready');
})();
