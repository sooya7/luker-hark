import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    RpmLimiter, createRetryFetch, mergeSettings, parseRetryAfter, shouldRetry, hasContent, extractError, computeDelay,
    isMainRequest,
} from '../core.js';

const CHAT = 'http://st.local/api/backends/chat-completions/generate';
const OK_JSON = { choices: [{ message: { role: 'assistant', content: '你好' } }] };

const json = (data, status = 200, headers = {}) =>
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function sse(events, { delayMs = 0, status = 200 } = {}) {
    const enc = new TextEncoder();
    return new Response(new ReadableStream({
        async start(c) {
            for (const e of events) {
                if (delayMs) await new Promise(r => setTimeout(r, delayMs));
                c.enqueue(enc.encode(`data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`));
            }
            c.close();
        },
    }), { status, headers: { 'Content-Type': 'text/event-stream' } });
}

function setup(responders, overrides = {}) {
    const calls = [];
    const events = [];
    const s = mergeSettings({ baseDelay: 0.01, maxDelay: 1, ...overrides });
    const base = async (input, init) => {
        const i = calls.length;
        calls.push({ input, init });
        const r = responders[Math.min(i, responders.length - 1)];
        return typeof r === 'function' ? r(init) : r.clone();
    };
    const hooks = new Proxy({}, { get: (_, name) => (p) => events.push({ name, ...p }) });
    const f = createRetryFetch(base, { getSettings: () => s, limiter: new RpmLimiter(), hooks, origin: 'http://st.local' });
    return { f, calls, events, s };
}

// 默认带上 type: 'normal'，模拟正文请求（mainOnly 默认开启）
const post = (body = { stream: false }, signal) => ({ method: 'POST', body: JSON.stringify({ type: 'normal', ...body }), signal });
const rawPost = (body) => ({ method: 'POST', body: JSON.stringify(body) });
const HI_JSON = { choices: [{ message: { role: 'assistant', content: 'hi' } }] };

test('HTTP 500 两次后成功', async () => {
    const { f, calls } = setup([json({ error: { message: 'boom' } }, 500), json({ error: true }, 502), json(OK_JSON)]);
    const r = await f(CHAT, post());
    assert.equal(calls.length, 3);
    assert.deepEqual(await r.json(), OK_JSON);
});

test('ST 把上游 429 包成 200 + error 也能识别', async () => {
    const { f, calls } = setup([json({ error: { message: 'Too Many Requests' }, quota_error: false }), json(OK_JSON)]);
    const r = await f(CHAT, post());
    assert.equal(calls.length, 2);
    assert.equal((await r.json()).choices[0].message.content, '你好');
});

test('无效 key 不重试，原样返回错误', async () => {
    const { f, calls, events } = setup([json({ error: { message: 'Invalid API key provided' } }, 400)]);
    const r = await f(CHAT, post());
    assert.equal(calls.length, 1);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.message, 'Invalid API key provided');
    assert.equal(events.find(e => e.name === 'onGiveUp').reason.includes('不重试关键词'), true);
});

test('quota_error 不重试', async () => {
    const { f, calls } = setup([json({ error: { message: 'Too Many Requests' }, quota_error: true })]);
    await f(CHAT, post());
    assert.equal(calls.length, 1);
});

test('空回复重试；关闭后不重试', async () => {
    const empty = json({ choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] });
    let t = setup([empty, json(OK_JSON)]);
    await t.f(CHAT, post());
    assert.equal(t.calls.length, 2);

    t = setup([empty, json(OK_JSON)], { retryEmpty: false });
    await t.f(CHAT, post());
    assert.equal(t.calls.length, 1);
});

test('次数用完返回最后一次的错误响应', async () => {
    const { f, calls, events } = setup([json({ error: { message: 'overloaded' } }, 529)], { maxRetries: 2 });
    const r = await f(CHAT, post());
    assert.equal(calls.length, 3);
    assert.equal(r.status, 529);
    assert.equal(events.filter(e => e.name === 'onRetry').length, 2);
    assert.equal(events.at(-1).name, 'onGiveUp');
});

test('流式：首个事件是错误 → 重试；成功后内容一字不差透传', async () => {
    const good = [
        { choices: [{ delta: { role: 'assistant', content: '' } }] },
        { choices: [{ delta: { content: '第一' } }] },
        { choices: [{ delta: { content: '第二' } }] },
        '[DONE]',
    ];
    const { f, calls } = setup([
        sse([{ error: { message: 'Resource has been exhausted' } }]),
        sse(good, { delayMs: 5 }),
    ]);
    const r = await f(CHAT, post({ stream: true }));
    assert.equal(calls.length, 2);
    const text = await r.text();
    const expected = good.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
    assert.equal(text, expected);
});

test('流式：只有 [DONE] 的空流 → 重试', async () => {
    const { f, calls } = setup([sse(['[DONE]']), sse([{ choices: [{ delta: { content: 'x' } }] }, '[DONE]'])]);
    await (await f(CHAT, post({ stream: true }))).text();
    assert.equal(calls.length, 2);
});

test('流式：上游非 2xx（状态码透传）→ 重试', async () => {
    const { f, calls } = setup([
        new Response('{"error":{"message":"Service Unavailable"}}', { status: 503 }),
        sse([{ choices: [{ delta: { content: 'ok' } }] }]),
    ]);
    await (await f(CHAT, post({ stream: true }))).text();
    assert.equal(calls.length, 2);
});

test('流式首字超时 → 放弃这次并重试', async () => {
    const slow = () => sse([{ choices: [{ delta: { content: '太慢' } }] }], { delayMs: 400 });
    const { f, calls, events } = setup([slow, sse([{ choices: [{ delta: { content: '快' } }] }])], { timeout: 0.1 });
    const r = await f(CHAT, post({ stream: true }));
    assert.match(await r.text(), /快/);
    assert.equal(calls.length, 2);
    assert.equal(events.find(e => e.name === 'onRetry').failure.kind, 'timeout');
    assert.equal(calls[0].init.signal.aborted, true, '超时那次的请求要被中断');
});

test('网络错误重试；关闭后直接抛出', async () => {
    const boom = () => { throw new TypeError('Failed to fetch'); };
    let t = setup([boom, json(OK_JSON)]);
    await t.f(CHAT, post());
    assert.equal(t.calls.length, 2);

    t = setup([boom], { retryNetwork: false });
    await assert.rejects(t.f(CHAT, post()), /Failed to fetch/);
});

test('等待重试期间点停止 → 立刻抛 AbortError，不再发请求', async () => {
    const ac = new AbortController();
    const { f, calls } = setup([json({ error: { message: 'overloaded' } }, 503)], { baseDelay: 5 });
    const p = f(CHAT, post({}, ac.signal));
    setTimeout(() => ac.abort(), 50);
    const t0 = Date.now();
    await assert.rejects(p, e => e.name === 'AbortError');
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(calls.length, 1);
});

test('调用方中断会传到底层请求', async () => {
    const ac = new AbortController();
    const { f } = setup([(init) => new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })]);
    const p = f(CHAT, post({}, ac.signal));
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(p, e => e.name === 'AbortError');
});

test('不相关的接口 / GET 请求 / 关闭插件时直接放行', async () => {
    const { f, calls, s } = setup([json({ error: { message: 'boom' } }, 500)]);
    await f('http://st.local/api/characters/all', post());
    await f(CHAT, { method: 'GET' });
    s.enabled = false;
    await f(CHAT, post());
    s.enabled = true;
    s.endpoints.chat = false;
    await f(CHAT, post());
    assert.equal(calls.length, 4);
});

test('match 模式只重试命中项', () => {
    const s = mergeSettings({ retryMode: 'match' });
    assert.equal(shouldRetry({ kind: 'body', message: 'something weird' }, s).retry, false);
    assert.equal(shouldRetry({ kind: 'body', message: 'Model is overloaded' }, s).retry, true);
    assert.equal(shouldRetry({ kind: 'status', status: 503, message: '' }, s).retry, true);
    assert.equal(shouldRetry({ kind: 'status', status: 400, message: 'bad' }, mergeSettings()).retry, false);
    assert.equal(shouldRetry({ kind: 'status', status: 418, message: 'teapot' }, mergeSettings()).retry, true);
});

test('Retry-After / Gemini retryDelay 解析与退避计算', () => {
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': '7' }), ''), 7000);
    assert.equal(parseRetryAfter(new Headers(), 'Quota exceeded. Please retry in 3.5s.'), 3500);
    assert.equal(parseRetryAfter(new Headers(), '"retryDelay": "41s"'), 41000);
    assert.equal(parseRetryAfter(new Headers(), 'nothing'), null);

    const s = mergeSettings({ baseDelay: 2, maxDelay: 10, backoff: true });
    assert.deepEqual([1, 2, 3, 4].map(n => computeDelay(n, {}, s)), [2000, 4000, 8000, 10000]);
    assert.equal(computeDelay(1, { retryAfterMs: 41000 }, s), 41000);
    assert.equal(computeDelay(1, { retryAfterMs: 999_000 }, s), 120000);
    assert.equal(computeDelay(3, {}, mergeSettings({ baseDelay: 2, backoff: false })), 2000);
});

test('RPM 滑动窗口', async () => {
    let now = 0;
    const lim = new RpmLimiter(() => now);
    await lim.acquire(2);
    now = 10_000;
    await lim.acquire(2);
    assert.equal(lim.waitTime(2), 50_000);
    now = 60_001;
    assert.equal(lim.waitTime(2), 0);
    assert.equal(lim.count(), 1);
    assert.equal(lim.waitTime(0), 0, '0 = 不限');
});

test('RPM 满了真的会等', async () => {
    const lim = new RpmLimiter();
    const waits = [];
    lim.stamps.push(Date.now() - 60_000 + 150); // 150ms 后空出名额
    const t0 = Date.now();
    await lim.acquire(1, undefined, ms => waits.push(ms));
    assert.equal(waits.length, 1);
    assert.ok(Date.now() - t0 >= 140);
});

const MSG_A = 'Custom OpenAI endpoint failed with status 429: No capacity available for model gemini-3.8-flash on the server';
const MSG_B = 'Custom OpenAI endpoint failed with status 429: You have exhausted your capacity on this model. Your quota will reset after 14s.';
const reply = (content) => json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });
const streamOf = (text, step = 7) => {
    const parts = [{ choices: [{ delta: { role: 'assistant', content: '' } }] }];
    for (let i = 0; i < text.length; i += step) parts.push({ choices: [{ delta: { content: text.slice(i, i + step) } }] });
    return sse([...parts, '[DONE]']);
};

test('中转把 429 当正文返回（非流式）→ 识别并重试', async () => {
    for (const msg of [MSG_A, MSG_B]) {
        const { f, calls, events } = setup([reply(msg), json(OK_JSON)]);
        const r = await f(CHAT, post());
        assert.equal(calls.length, 2, msg);
        assert.equal((await r.json()).choices[0].message.content, '你好');
        const retry = events.find(e => e.name === 'onRetry');
        assert.equal(retry.failure.kind, 'content');
        assert.equal(retry.failure.status, 429);
    }
});

test('中转把 429 当正文返回（流式，拆成小块）→ 识别并重试', async () => {
    for (const msg of [MSG_A, MSG_B]) {
        const { f, calls } = setup([() => streamOf(msg), () => streamOf('正常的回复内容。')]);
        const r = await f(CHAT, post({ stream: true }));
        assert.match(await r.text(), /正常的/);
        assert.equal(calls.length, 2, msg);
    }
});

test('"reset after 14s" 按 14 秒等待（流式 / 非流式都能取到）', async () => {
    let t = setup([reply(MSG_B), json(OK_JSON)], { respectRetryAfter: false });
    await t.f(CHAT, post());
    assert.equal(t.events.find(e => e.name === 'onRetry').failure.retryAfterMs, 14000);

    t = setup([() => streamOf(MSG_B, 5), () => streamOf('ok')], { respectRetryAfter: false });
    await (await t.f(CHAT, post({ stream: true }))).text();
    assert.equal(t.events.find(e => e.name === 'onRetry').failure.retryAfterMs, 14000);
    assert.match(t.events.find(e => e.name === 'onRetry').failure.message, /reset after 14s/);

    assert.equal(computeDelay(1, { retryAfterMs: 14000 }, mergeSettings({ baseDelay: 2 })), 14000);
});

test('正文里的 401 报错不重试', async () => {
    const { f, calls } = setup([reply('Custom OpenAI endpoint failed with status 401: Incorrect API key provided')]);
    await f(CHAT, post());
    assert.equal(calls.length, 1);
});

test('正常剧情提到 429 / Error 不误判，流式内容完整透传', async () => {
    const story = '她看着门牌号 429，低声说："Error 不在你，而在我。"然后转身离开了走廊，灯光一盏盏熄灭。'.repeat(3);
    const { f, calls } = setup([() => streamOf(story)]);
    const r = await f(CHAT, post({ stream: true }));
    const text = await r.text();
    assert.equal(calls.length, 1);
    const joined = text.split('\n\n').filter(Boolean).map(l => l.slice(6)).filter(p => p !== '[DONE]')
        .map(p => JSON.parse(p).choices[0].delta.content).join('');
    assert.equal(joined, story);
    assert.ok(text.endsWith('data: [DONE]\n\n'));
});

test('关闭内容检查后不看正文', async () => {
    const { f, calls } = setup([reply(MSG_A)], { contentCheck: false });
    await f(CHAT, post());
    assert.equal(calls.length, 1);
});

test('内容 / 错误识别覆盖各家格式', () => {
    assert.equal(hasContent({ choices: [{ delta: { role: 'assistant', content: '' } }] }), false);
    assert.equal(hasContent({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } }), true);
    assert.equal(hasContent({ content: [{ type: 'text', text: 'hi' }] }), true);
    assert.equal(hasContent({ candidates: [{ content: { parts: [{ text: 'x' }] } }] }), true);
    assert.equal(hasContent({ candidates: [{ finishReason: 'SAFETY' }], promptFeedback: { blockReason: 'OTHER' } }), false);
    assert.equal(hasContent({ results: [{ text: 'kobold' }] }), true);
    assert.equal(hasContent({ output: 'nai' }), true);
    assert.equal(hasContent({ choices: [{ delta: { tool_calls: [{ id: 1 }] } }] }), true);
    assert.equal(hasContent({ choices: [{ delta: { reasoning: '想想' } }] }), true);

    assert.equal(extractError({ error: { message: 'x' } }), 'x');
    assert.equal(extractError({ error: true }), 'Unknown error');
    assert.equal(extractError({ detail: 'nope' }), 'nope');
    assert.equal(extractError({ message: { role: 'assistant', content: 'hi' } }), null, 'Ollama 式 message 对象不是错误');
    assert.equal(extractError(OK_JSON), null);
});

test('只管正文：请求类型判定', () => {
    for (const type of ['normal', 'regenerate', 'swipe', 'continue', 'impersonate']) {
        assert.equal(isMainRequest('chat', { type }), true, type);
    }
    assert.equal(isMainRequest('chat', { type: 'quiet' }), false);
    assert.equal(isMainRequest('chat', { messages: [] }), false);
    assert.equal(isMainRequest('chat', undefined), false);
    assert.equal(isMainRequest('chat', { type: 'quiet' }, true), false);
    assert.equal(isMainRequest('text', {}, false), false);
    assert.equal(isMainRequest('text', {}, true), true);
});

test('只管正文：quiet / 没有 type 的后台请求原样放行，不重试、不计 RPM、不触发提示', async () => {
    const { f, calls, events } = setup([json({ error: { message: 'boom' } }, 500), json(OK_JSON)], { rpm: 1 });
    const r1 = await f(CHAT, rawPost({ type: 'quiet', stream: false }));
    assert.equal(r1.status, 500);
    const r2 = await f(CHAT, rawPost({ stream: false }));
    assert.deepEqual(await r2.json(), OK_JSON);
    assert.equal(calls.length, 2);
    assert.equal(events.length, 0);
});

test('只管正文：正文类型照常重试；关掉开关后后台请求也重试', async () => {
    for (const type of ['normal', 'regenerate', 'swipe', 'continue', 'impersonate']) {
        const { f, calls } = setup([json({ error: { message: 'boom' } }, 500), json(HI_JSON)]);
        const r = await f(CHAT, rawPost({ type, stream: false }));
        assert.equal(calls.length, 2, type);
        assert.deepEqual(await r.json(), HI_JSON);
    }
    const { f, calls } = setup([json({ error: { message: 'boom' } }, 500), json(HI_JSON)], { mainOnly: false });
    await f(CHAT, rawPost({ type: 'quiet', stream: false }));
    assert.equal(calls.length, 2);
});

test('只管正文：没有类型的接口看当前是否在生成正文', async () => {
    const TEXT = 'http://st.local/api/backends/text-completions/generate';
    const responders = [json({ error: { message: 'boom' } }, 500), json({ results: [{ text: 'hi' }] })];
    const s = mergeSettings({ baseDelay: 0.01 });
    let active = false;
    let n = 0;
    const base = async () => responders[Math.min(n++, 1)].clone();
    const f = createRetryFetch(base, { getSettings: () => s, limiter: new RpmLimiter(), origin: 'http://st.local', isMainActive: () => active });
    assert.equal((await f(TEXT, rawPost({ prompt: 'x' }))).status, 500); // 后台：放行
    assert.equal(n, 1);
    n = 0;
    active = true;
    assert.equal((await f(TEXT, rawPost({ prompt: 'x' }))).status, 200); // 正文：重试后成功
    assert.equal(n, 2);
});

test('Luker 后台生成：重试时换新的 job_id，第一次保留原 id，其他字段不变', async () => {
    const { f, calls } = setup([json({ error: { message: 'boom' } }, 500), json({ error: true }, 502), json(OK_JSON)]);
    const lg = { job_id: 'orig-id', persist_target: { avatar_url: 'a.png', file_name: 'c' }, request_timeout_ms: 5000 };
    const r = await f(CHAT, post({ stream: false, luker_generation: lg, model: 'm' }));
    assert.deepEqual(await r.json(), OK_JSON);
    const bodies = calls.map(c => JSON.parse(c.init.body));
    const ids = bodies.map(b => b.luker_generation.job_id);
    assert.equal(ids[0], 'orig-id');
    assert.equal(new Set(ids).size, 3);
    for (const b of bodies) {
        assert.equal(b.model, 'm');
        assert.equal(b.type, 'normal');
        assert.deepEqual(b.luker_generation.persist_target, lg.persist_target);
        assert.equal(b.luker_generation.request_timeout_ms, 5000);
    }
});

test('没有 luker_generation 的请求体重试时原样重发', async () => {
    const { f, calls } = setup([json({ error: { message: 'boom' } }, 500), json(OK_JSON)]);
    const init = post({ stream: false });
    await f(CHAT, init);
    assert.equal(calls[0].init.body, init.body);
    assert.equal(calls[1].init.body, init.body);
});
