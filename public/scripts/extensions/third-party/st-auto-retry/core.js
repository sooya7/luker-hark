// 纯逻辑：不依赖 SillyTavern / DOM，方便在 Node 里测试。

export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    mainOnly: true,        // 只管正文请求；别的拓展 / 脚本的后台请求原样放行
    maxRetries: 3,
    baseDelay: 2,          // 秒
    backoff: true,         // 指数退避
    maxDelay: 30,          // 秒，退避上限
    respectRetryAfter: true,
    rpm: 0,                // 0 = 不限
    timeout: 0,            // 秒；流式=首字超时，非流式=整体超时；0 = 关闭
    retryMode: 'all',      // all = 除排除项外都重试；match = 只重试命中项
    retryEmpty: true,
    retryReasoningOnly: true, // 回复结束了却只有思维链、没有正文，也重试
    retryNetwork: true,
    retryStatus: '408, 409, 425, 429, 500, 502, 503, 504, 520-529',
    skipStatus: '400, 401, 403, 404, 413, 422',
    retryKeywords: [
        'rate limit', 'rate_limit', 'too many requests', 'overloaded', 'resource_exhausted',
        'resource has been exhausted', 'unavailable', 'timeout', 'timed out', 'bad gateway',
        'gateway', 'internal server error', 'internal error', 'try again', 'econnreset',
        'socket hang up', 'fetch failed', 'terminated',
    ].join('\n'),
    skipKeywords: [
        'invalid api key', 'invalid_api_key', 'api key not valid', 'incorrect api key',
        'unauthorized', 'authentication', 'permission denied', 'insufficient_quota',
        'billing', 'context length', 'context_length_exceeded', 'maximum context',
        'request was aborted',
    ].join('\n'),
    // 有些中转把上游错误当成正常回复内容返回（HTTP 200），只能看文字
    contentCheck: true,
    peekChars: 100,
    contentPatterns: [
        String.raw`^\s*Custom OpenAI endpoint failed with status \d{3}`,
        String.raw`^\s*(?:Upstream|API|Request|Proxy|Gateway|Provider)\s+(?:request\s+)?(?:failed|error)\b.{0,60}?\b(?:429|5\d\d)\b`,
        String.raw`No capacity available for model`,
        String.raw`You have exhausted your capacity`,
        String.raw`Your quota will reset after`,
        String.raw`^\s*RESOURCE_EXHAUSTED`,
        String.raw`^\s*\{\s*"error"\s*:`,
        String.raw`^\s*(?:Error|错误)\s*[:：]?\s*(?:429|5\d\d)\b`,
    ].join('\n'),
    endpoints: { chat: true, text: true, kobold: true, novelai: true },
});

export const ENDPOINTS = Object.freeze({
    chat: '/api/backends/chat-completions/generate',
    text: '/api/backends/text-completions/generate',
    kobold: '/api/backends/kobold/generate',
    novelai: '/api/novelai/generate',
});

const RETRY_AFTER_CAP_MS = 120_000;
const RPM_WINDOW_MS = 60_000;

export function mergeSettings(saved) {
    const s = { ...DEFAULT_SETTINGS, ...(saved || {}) };
    s.endpoints = { ...DEFAULT_SETTINGS.endpoints, ...(saved?.endpoints || {}) };
    return s;
}

// ---------- 小工具 ----------

export function abortError(reason) {
    if (reason instanceof Error && reason.name === 'AbortError') return reason;
    return new DOMException('The operation was aborted.', 'AbortError');
}

export function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(abortError(signal.reason));
        const t = setTimeout(done, Math.max(0, ms));
        function done() {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }
        function onAbort() {
            clearTimeout(t);
            reject(abortError(signal.reason));
        }
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/** "429, 500-504" -> 判定函数 */
export function parseStatusList(text) {
    const ranges = [];
    for (const part of String(text || '').split(/[\s,;，]+/)) {
        if (!part) continue;
        const m = part.match(/^(\d{3})(?:-(\d{3}))?$/);
        if (m) ranges.push([Number(m[1]), Number(m[2] || m[1])]);
    }
    return (code) => ranges.some(([a, b]) => code >= a && code <= b);
}

export function parseKeywords(text) {
    return String(text || '').split(/\n|,|，/).map(x => x.trim().toLowerCase()).filter(Boolean);
}

function matchKeyword(message, keywords) {
    const m = String(message || '').toLowerCase();
    return keywords.find(k => m.includes(k)) || null;
}

function tryJson(text) {
    try { return JSON.parse(text); } catch { return undefined; }
}

/** 从各家返回体里抠出错误信息；不是错误返回 null */
export function extractError(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const err = data.error;
    if (err) {
        if (typeof err === 'string') return err;
        if (typeof err === 'object') {
            return err.message || err.status || err.type || err.code?.toString() || JSON.stringify(err).slice(0, 300);
        }
        return 'Unknown error';
    }
    if (data.type === 'error') return 'Unknown error';
    const looksLikeReply = 'choices' in data || 'candidates' in data || 'content' in data || 'results' in data || 'output' in data;
    if (!looksLikeReply) {
        if (typeof data.message === 'string' && data.message) return data.message;
        if (typeof data.detail === 'string' && data.detail) return data.detail;
        if (data.detail?.error?.message) return data.detail.error.message;
    }
    return null;
}

const CONTENT_KEYS = new Set([
    'content', 'text', 'reasoning', 'reasoning_content', 'thinking', 'token', 'response',
    'output', 'output_text', 'completion', 'generated_text',
]);
const ACTION_KEYS = new Set(['tool_calls', 'function_call', 'functionCall', 'inlineData', 'images']);

/** 返回体里有没有实际生成的内容（文本 / 思考 / 工具调用 / 图片） */
export function hasContent(value, depth = 0, underContentKey = false) {
    if (value == null || depth > 12) return false;
    if (typeof value === 'string') return underContentKey && value.trim().length > 0;
    if (Array.isArray(value)) return value.some(x => hasContent(x, depth + 1, underContentKey));
    if (typeof value !== 'object') return false;
    for (const [k, v] of Object.entries(value)) {
        if (k === 'error') continue;
        if (ACTION_KEYS.has(k)) {
            if (Array.isArray(v) ? v.length > 0 : !!v) return true;
            continue;
        }
        if (hasContent(v, depth + 1, CONTENT_KEYS.has(k))) return true;
    }
    return false;
}

/** 从响应头 / 错误正文里读取服务端建议的等待时间（毫秒） */
export function parseRetryAfter(headers, bodyText) {
    const h = headers?.get?.('retry-after');
    if (h) {
        const sec = Number(h);
        if (Number.isFinite(sec)) return sec * 1000;
        const date = Date.parse(h);
        if (Number.isFinite(date)) return Math.max(0, date - Date.now());
    }
    const text = String(bodyText || '');
    const m = text.match(/retryDelay"?\s*[:=]\s*"?(\d+(?:\.\d+)?)s/i)
        || text.match(/(?:retry|reset)(?: again)? (?:in|after) (\d+(?:\.\d+)?)\s*(?:s\b|sec|seconds)/i);
    return m ? Number(m[1]) * 1000 : null;
}

const TEXT_KEYS = new Set(['content', 'text', 'token', 'response', 'output', 'output_text', 'completion', 'generated_text']);

/** 抽出回复正文（不含思考内容），用于内容特征匹配 */
export function collectText(value, depth = 0, underTextKey = false, out = []) {
    if (value == null || depth > 12) return out;
    if (typeof value === 'string') {
        if (underTextKey) out.push(value);
    } else if (Array.isArray(value)) {
        for (const x of value) collectText(x, depth + 1, underTextKey, out);
    } else if (typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
            if (k === 'error' || k === 'thought') continue;
            if (value.thought === true) continue; // Gemini 思考片段
            collectText(v, depth + 1, TEXT_KEYS.has(k), out);
        }
    }
    return out;
}

const THINK_OPEN = /^\s*<(think|thinking|reasoning)>/i;

/**
 * 去掉正文开头的 <think>…</think> / <thinking>…</thinking> 思考块（有的中转把思维链直接塞进正文）。
 * 思考块还没闭合时返回空串。
 */
export function stripLeadingThink(text) {
    let t = String(text || '');
    for (let i = 0; i < 3; i++) {
        const m = t.match(THINK_OPEN);
        if (!m) break;
        const closeTag = `</${m[1].toLowerCase()}>`;
        const end = t.toLowerCase().indexOf(closeTag, m[0].length);
        if (end < 0) return '';
        t = t.slice(end + closeTag.length);
    }
    return t;
}

/** 返回体里有没有工具调用 / 图片这类“不是文字但也算正文”的产出 */
export function hasAction(value, depth = 0) {
    if (value == null || depth > 12 || typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.some(x => hasAction(x, depth + 1));
    if (value.type === 'tool_use') return true; // Claude
    for (const [k, v] of Object.entries(value)) {
        if (k === 'error') continue;
        if (ACTION_KEYS.has(k) && (Array.isArray(v) ? v.length > 0 : !!v)) return true;
        if (hasAction(v, depth + 1)) return true;
    }
    return false;
}

/** 有没有真正的正文（思考块以外的文字，或工具调用 / 图片） */
export function hasReply(text, action) {
    return !!action || stripLeadingThink(text).trim().length > 0;
}

const patternCache = { src: null, list: [] };

export function compilePatterns(text) {
    if (patternCache.src === text) return patternCache.list;
    const list = [];
    for (const line of String(text || '').split('\n')) {
        const src = line.trim();
        if (!src) continue;
        try {
            list.push(new RegExp(src, 'i'));
        } catch (e) {
            console.warn('[AutoRetry] 无效的正则，已忽略：', src, e.message);
        }
    }
    patternCache.src = text;
    patternCache.list = list;
    return list;
}

/** 回复文字命中错误特征则返回 Failure，否则 null */
export function matchContentError(text, s) {
    if (!s.contentCheck || !text) return null;
    const head = text.slice(0, Math.max(20, Number(s.peekChars) || 100) * 4);
    const hit = compilePatterns(s.contentPatterns).find(re => re.test(head));
    if (!hit) return null;
    const status = head.match(/\bstatus(?: code)?[\s:=]*(\d{3})\b/i) || head.match(/\b(429|5\d\d)\b/);
    return {
        kind: 'content',
        status: status ? Number(status[1]) : undefined,
        message: head.replace(/\s+/g, ' ').trim().slice(0, 300),
        retryAfterMs: parseRetryAfter(null, head),
    };
}

// ---------- RPM 限流（60 秒滑动窗口） ----------

export class RpmLimiter {
    constructor(now = () => Date.now()) {
        this.now = now;
        this.stamps = [];
    }

    prune() {
        const edge = this.now() - RPM_WINDOW_MS;
        while (this.stamps.length && this.stamps[0] <= edge) this.stamps.shift();
    }

    /** 最近 60 秒内已发出的请求数 */
    count() {
        this.prune();
        return this.stamps.length;
    }

    /** 下一个名额空出来还要等多久（毫秒）；0 = 马上可以发 */
    waitTime(rpm) {
        if (!rpm || rpm <= 0) return 0;
        this.prune();
        if (this.stamps.length < rpm) return 0;
        return this.stamps[this.stamps.length - rpm] + RPM_WINDOW_MS - this.now();
    }

    async acquire(rpm, signal, onWait) {
        for (;;) {
            if (signal?.aborted) throw abortError(signal.reason);
            const wait = this.waitTime(rpm);
            if (wait <= 0) {
                this.stamps.push(this.now());
                return;
            }
            onWait?.(wait);
            await sleep(wait + 5, signal);
        }
    }
}

// ---------- 错误判定 ----------

/**
 * @typedef {{kind:'status'|'body'|'content'|'empty'|'reasoning'|'network'|'timeout', status?:number, message:string, fatal?:boolean, retryAfterMs?:number|null}} Failure
 */

export function shouldRetry(failure, s) {
    if (failure.fatal) return { retry: false, why: '额度用尽' };
    if (failure.kind === 'network') return { retry: !!s.retryNetwork, why: '网络错误' };
    if (failure.kind === 'empty') return { retry: !!s.retryEmpty, why: '空回复' };
    if (failure.kind === 'reasoning') return { retry: !!s.retryReasoningOnly, why: '只有思维链没有正文' };
    if (failure.kind === 'timeout') return { retry: true, why: '超时' };

    const skipKw = matchKeyword(failure.message, parseKeywords(s.skipKeywords));
    if (skipKw) return { retry: false, why: `命中不重试关键词「${skipKw}」` };

    const retryKw = matchKeyword(failure.message, parseKeywords(s.retryKeywords));
    if (retryKw) return { retry: true, why: `命中关键词「${retryKw}」` };

    const status = failure.status || 0;
    if (status && parseStatusList(s.retryStatus)(status)) return { retry: true, why: `状态码 ${status}` };
    if (status && parseStatusList(s.skipStatus)(status)) return { retry: false, why: `状态码 ${status} 在不重试名单` };

    if (failure.kind === 'content') return { retry: true, why: '回复内容命中错误特征' };
    return s.retryMode === 'all'
        ? { retry: true, why: '未命中排除项' }
        : { retry: false, why: '未命中重试条件' };
}

export function computeDelay(attempt, failure, s) {
    const base = Math.max(0, Number(s.baseDelay) || 0) * 1000;
    const cap = Math.max(0, Number(s.maxDelay) || 0) * 1000;
    let ms = s.backoff ? base * 2 ** (attempt - 1) : base;
    if (cap) ms = Math.min(ms, cap);
    if (s.respectRetryAfter && failure.retryAfterMs != null) {
        ms = Math.max(ms, Math.min(failure.retryAfterMs, RETRY_AFTER_CAP_MS));
    }
    return Math.round(ms);
}

// ---------- 响应检查 ----------

function copyInit(resp) {
    return { status: resp.status, statusText: resp.statusText, headers: new Headers(resp.headers) };
}

async function readTextWithTimeout(resp, deadline, onTimeout) {
    if (!deadline) return resp.text();
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            onTimeout();
            reject(new TimeoutMarker());
        }, Math.max(0, deadline - Date.now()));
    });
    try {
        return await Promise.race([resp.text(), timeout]);
    } finally {
        clearTimeout(timer);
    }
}

class TimeoutMarker extends Error {
    constructor() {
        super('timeout');
        this.name = 'TimeoutMarker';
    }
}

/** 非流式：整段读完再判 */
async function inspectWhole(resp, s, deadline, abortAttempt) {
    const text = await readTextWithTimeout(resp, deadline, abortAttempt);
    const rebuilt = () => new Response(text, copyInit(resp));
    const data = tryJson(text);
    const retryAfterMs = parseRetryAfter(resp.headers, text);

    if (!resp.ok) {
        const message = extractError(data) || text.slice(0, 300) || resp.statusText || `HTTP ${resp.status}`;
        return { failure: { kind: 'status', status: resp.status, message, retryAfterMs, fatal: !!data?.quota_error }, response: rebuilt };
    }
    if (data === undefined) {
        // 不是 JSON：只看看是不是一段报错文字，否则放行
        const contentFailure = matchContentError(text, s);
        return contentFailure ? { failure: contentFailure, response: rebuilt } : { response: rebuilt };
    }
    const message = extractError(data);
    if (message) {
        return { failure: { kind: 'body', status: resp.status, message, retryAfterMs, fatal: !!data?.quota_error }, response: rebuilt };
    }
    const contentFailure = matchContentError(collectText(data).join(''), s);
    if (contentFailure) return { failure: contentFailure, response: rebuilt };
    if (s.retryEmpty && !hasContent(data)) {
        return { failure: { kind: 'empty', status: resp.status, message: '模型返回了空内容' }, response: rebuilt };
    }
    if (s.retryReasoningOnly && hasContent(data) && !hasReply(collectText(data).join(''), hasAction(data))) {
        return { failure: { kind: 'reasoning', status: resp.status, message: '回复只有思维链，没有正文' }, response: rebuilt };
    }
    return { response: rebuilt };
}

function* sseDataLines(lines) {
    for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith(':') || line.startsWith('event:') || line.startsWith('id:') || line.startsWith('retry:')) continue;
        yield line.startsWith('data:') ? line.slice(5).trim() : line;
    }
}

/**
 * 流式：先读到第一个有效内容为止（开了内容检查就多读到 peekChars 个字）。
 * 开头就报错 / 回复是一段报错文字 / 空流 / 首字超时 → 失败；
 * 否则把已读的部分和剩余流拼回去，原样交给 ST。
 */
async function inspectStream(resp, s, deadline, abortAttempt) {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    const chunks = [];
    const peekChars = s.contentCheck ? Math.max(1, Number(s.peekChars) || 100) : 0;
    let buffer = '';
    let failure = null;
    let hasAnyContent = false;
    let sawAction = false;
    let replyText = '';
    let contentSeen = false; // 可以放行了
    // 开了「只有思维链也重试」时，要等到正文真的出现才放行；思考阶段一直攒着
    const needReply = !!s.retryReasoningOnly;
    const replyStarted = () => !needReply || hasReply(replyText, sawAction);

    const buffered = () => new Response(new Blob(chunks), copyInit(resp));

    let timer;
    const timeout = deadline && new Promise(resolve => {
        timer = setTimeout(() => resolve({ timedOut: true }), Math.max(0, deadline - Date.now()));
    });

    try {
        while (!contentSeen && !failure) {
            // 超时只管"第一个字"，开始出字以后预读慢一点不算超时
            const next = timeout && !hasAnyContent ? await Promise.race([reader.read(), timeout]) : await reader.read();
            if (next.timedOut) {
                abortAttempt();
                reader.cancel().catch(() => {});
                return {
                    failure: { kind: 'timeout', message: `${s.timeout} 秒内没有收到首字` },
                    response: () => new Response(JSON.stringify({ error: { message: `Auto Retry: no first token within ${s.timeout}s` } }),
                        { status: 504, headers: { 'Content-Type': 'application/json' } }),
                };
            }
            const { done, value } = next;
            if (done) buffer += decoder.decode();
            else {
                chunks.push(value);
                buffer += decoder.decode(value, { stream: true });
            }

            const lines = buffer.split(/\r?\n/);
            buffer = done ? '' : lines.pop();
            for (const payload of sseDataLines(lines)) {
                if (payload === '[DONE]') continue;
                const data = tryJson(payload);
                if (data === undefined) continue;
                const message = extractError(data);
                if (message) {
                    failure = { kind: 'body', status: resp.status, message, retryAfterMs: parseRetryAfter(resp.headers, payload), fatal: !!data.quota_error };
                    break;
                }
                if (hasContent(data)) hasAnyContent = true;
                if (!sawAction && hasAction(data)) sawAction = true;
                replyText += collectText(data).join('');
                if (peekChars) {
                    failure = matchContentError(replyText, s);
                    if (failure) break;
                    if (replyText.trim().length >= peekChars && replyStarted()) {
                        contentSeen = true;
                        break;
                    }
                } else if (hasAnyContent && replyStarted()) {
                    contentSeen = true;
                    break;
                }
            }

            if (done && !contentSeen && !failure) {
                if (hasAnyContent || sawAction) {
                    // 整段读完：有正文就放行（回复很短），只有思维链就当失败
                    if (replyStarted()) contentSeen = true;
                    else failure = { kind: 'reasoning', status: resp.status, message: '流式回复只有思维链，没有正文' };
                } else if (s.retryEmpty) failure = { kind: 'empty', status: resp.status, message: '流式回复为空' };
                else return { response: buffered };
            }
        }
    } catch (e) {
        clearTimeout(timer);
        throw e;
    }
    clearTimeout(timer);

    if (failure?.kind === 'content') {
        // 命中了报错文字：把这段报错读完，才能拿到 "reset after 14s" 这类等待时间
        const tail = await drainTail(reader, decoder, chunks, buffer, replyText);
        failure = matchContentError(tail, s) || failure;
    }

    if (failure) {
        abortAttempt();
        reader.cancel().catch(() => {});
        return { failure, response: buffered };
    }

    // 有内容了：把已读部分 + 剩余流接起来
    const stream = new ReadableStream({
        start(controller) {
            for (const c of chunks) controller.enqueue(c);
        },
        async pull(controller) {
            try {
                const { done, value } = await reader.read();
                if (done) controller.close();
                else controller.enqueue(value);
            } catch (e) {
                controller.error(e);
            }
        },
        cancel(reason) {
            return reader.cancel(reason);
        },
    });
    return { response: () => new Response(stream, copyInit(resp)) };
}

async function drainTail(reader, decoder, chunks, buffer, text) {
    const MAX_CHARS = 600;
    const STALL_MS = 1500;
    while (text.length < MAX_CHARS) {
        let timer;
        const stall = new Promise(resolve => { timer = setTimeout(() => resolve({ stalled: true }), STALL_MS); });
        const next = await Promise.race([reader.read(), stall]).catch(() => ({ done: true }));
        clearTimeout(timer);
        if (next.stalled) break;
        if (!next.done) {
            chunks.push(next.value);
            buffer += decoder.decode(next.value, { stream: true });
        }
        const lines = buffer.split(/\r?\n/);
        buffer = next.done ? '' : lines.pop();
        for (const payload of sseDataLines(lines)) {
            const data = payload === '[DONE]' ? undefined : tryJson(payload);
            if (data !== undefined) text += collectText(data).join('');
        }
        if (next.done) break;
    }
    return text;
}

function isStreamResponse(resp, wantsStream) {
    const type = (resp.headers.get('content-type') || '').toLowerCase();
    if (type.includes('application/json')) return false;
    if (type.includes('event-stream') || type.includes('ndjson')) return true;
    return wantsStream;
}

/**
 * 是不是“正文”请求（发送 / 重新生成 / 滑动 / 继续 / 代写），而不是别的拓展或脚本在后台发的请求。
 * Chat Completion 的请求体带着 ST 的生成类型：正文是 normal / regenerate / swipe / continue / impersonate，
 * 后台任务是 quiet，拓展自己拼的请求没有 type。
 * 其他接口的请求体里没有类型，只能看当前是否正在生成正文（mainActive）。
 */
export function isMainRequest(endpoint, data, mainActive = false) {
    if (endpoint === 'chat') {
        const type = data && typeof data === 'object' ? data.type : undefined;
        return typeof type === 'string' && type !== '' && type !== 'quiet';
    }
    return !!mainActive;
}

// ---------- 主流程 ----------

function newJobId() {
    const c = globalThis.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
        const r = Math.random() * 16 | 0;
        return (ch === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
}

/**
 * Luker 的后台生成按 luker_generation.job_id 建任务。同一个 id 再发一次，服务端会复用旧任务，
 * 上一次失败留下的事件会在重新订阅时重放回来，导致每次重试都“秒失败”并把新请求中止。
 * 所以从第二次起换一个新的 job_id；Luker 前端会从响应头 x-luker-generation-id 读回实际 id。
 */
export function bodyForAttempt(bodyData, attempt, makeId = newJobId) {
    const job = bodyData && typeof bodyData === 'object' ? bodyData.luker_generation : null;
    if (attempt <= 1 || !job || typeof job !== 'object' || !job.job_id) return null;
    return JSON.stringify({ ...bodyData, luker_generation: { ...job, job_id: makeId() } });
}

/**
 * 返回一个包装后的 fetch。
 * @param {typeof fetch} baseFetch
 * @param {{getSettings:()=>any, limiter:RpmLimiter, hooks?:object, origin?:string, isMainActive?:()=>boolean}} opts
 */
export function createRetryFetch(baseFetch, { getSettings, limiter, hooks = {}, origin, isMainActive }) {
    const emit = (name, payload) => {
        try { hooks[name]?.(payload); } catch (e) { console.error('[AutoRetry] hook error', e); }
    };

    function matchEndpoint(input, init, s) {
        const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (method !== 'POST') return null;
        const url = input instanceof Request ? input.url : String(input);
        let path;
        try {
            path = new URL(url, origin || globalThis.location?.origin || 'http://localhost').pathname;
        } catch {
            return null;
        }
        for (const [key, p] of Object.entries(ENDPOINTS)) {
            if (path === p && s.endpoints[key]) return key;
        }
        return null;
    }

    return async function retryFetch(input, init) {
        const s = getSettings();
        const endpoint = s.enabled ? matchEndpoint(input, init, s) : null;
        if (!endpoint) return baseFetch(input, init);

        // 请求体必须能重复发送
        const template = input instanceof Request ? input.clone() : null;
        if (!template && init?.body != null && typeof init.body !== 'string') return baseFetch(input, init);

        let bodyText = typeof init?.body === 'string' ? init.body : null;
        if (bodyText == null && template) bodyText = await template.clone().text().catch(() => null);
        const bodyData = bodyText == null ? undefined : tryJson(bodyText);

        // 只管正文：后台请求不重试、不计入 RPM、不弹提示
        if (s.mainOnly && !isMainRequest(endpoint, bodyData, !!isMainActive?.())) return baseFetch(input, init);

        const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const wantsStream = !!(bodyData && (bodyData.stream === true || bodyData.streaming === true));
        const maxAttempts = Math.max(0, Math.floor(Number(s.maxRetries) || 0)) + 1;
        const rpm = Math.max(0, Math.floor(Number(s.rpm) || 0));
        const timeoutMs = Math.max(0, Number(s.timeout) || 0) * 1000;
        const requestId = Math.random().toString(36).slice(2, 8);

        for (let attempt = 1; ; attempt++) {
            await limiter.acquire(rpm, callerSignal, (waitMs) => emit('onRpmWait', { requestId, waitMs, rpm, endpoint }));
            emit('onAttempt', { requestId, attempt, maxAttempts, endpoint });

            const controller = new AbortController();
            const onCallerAbort = () => controller.abort(callerSignal.reason);
            if (callerSignal) {
                if (callerSignal.aborted) throw abortError(callerSignal.reason);
                callerSignal.addEventListener('abort', onCallerAbort, { once: true });
            }
            const abortAttempt = () => controller.abort(new DOMException('Auto Retry discarded this attempt', 'AbortError'));
            const deadline = timeoutMs ? Date.now() + timeoutMs : 0;

            const attemptInit = { ...init, signal: controller.signal };
            const freshBody = bodyForAttempt(bodyData, attempt);
            if (freshBody != null) attemptInit.body = freshBody;

            let result;
            try {
                const req = template ? template.clone() : input;
                let resp;
                if (deadline) {
                    let timer;
                    const timed = new Promise((_, reject) => {
                        timer = setTimeout(() => {
                            abortAttempt();
                            reject(new TimeoutMarker());
                        }, timeoutMs);
                    });
                    try {
                        resp = await Promise.race([baseFetch(req, attemptInit), timed]);
                    } finally {
                        clearTimeout(timer);
                    }
                } else {
                    resp = await baseFetch(req, attemptInit);
                }

                const streaming = resp.ok && resp.body && isStreamResponse(resp, wantsStream);
                result = streaming
                    ? await inspectStream(resp, s, deadline, abortAttempt)
                    : await inspectWhole(resp, s, deadline, abortAttempt);
            } catch (e) {
                if (callerSignal?.aborted) throw abortError(callerSignal.reason);
                if (e instanceof TimeoutMarker) {
                    result = {
                        failure: { kind: 'timeout', message: `${s.timeout} 秒内没有响应` },
                        response: () => new Response(JSON.stringify({ error: { message: `Auto Retry: no response within ${s.timeout}s` } }),
                            { status: 504, headers: { 'Content-Type': 'application/json' } }),
                    };
                } else {
                    result = { failure: { kind: 'network', message: e?.message || String(e) }, error: e };
                }
            }

            if (!result.failure) {
                emit('onSuccess', { requestId, attempt, endpoint });
                return result.response();
            }

            callerSignal?.removeEventListener('abort', onCallerAbort);
            const failure = result.failure;
            const decision = shouldRetry(failure, s);
            const canRetry = decision.retry && attempt < maxAttempts;

            if (!canRetry) {
                emit('onGiveUp', { requestId, attempt, maxAttempts, failure, reason: decision.retry ? '已达最大重试次数' : decision.why, endpoint });
                if (result.error) throw result.error;
                return result.response();
            }

            const delayMs = computeDelay(attempt, failure, s);
            emit('onRetry', { requestId, attempt, maxAttempts, failure, delayMs, why: decision.why, endpoint });
            await sleep(delayMs, callerSignal);
        }
    };
}
