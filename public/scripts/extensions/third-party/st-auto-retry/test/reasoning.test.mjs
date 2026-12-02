// 只有思维链、没有正文时的重试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RpmLimiter, createRetryFetch, mergeSettings, stripLeadingThink } from '../core.js';

const CHAT = 'http://st.local/api/backends/chat-completions/generate';
const OK_JSON = { choices: [{ message: { role: 'assistant', content: '你好' } }] };

const json = (data, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

function sse(events) {
    const enc = new TextEncoder();
    return new Response(new ReadableStream({
        start(c) {
            for (const e of events) c.enqueue(enc.encode(`data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`));
            c.close();
        },
    }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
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
    return { f, calls, events };
}

const post = (body = { stream: false }) => ({ method: 'POST', body: JSON.stringify({ type: 'normal', ...body }) });
const rDelta = (reasoning_content) => ({ choices: [{ index: 0, delta: { reasoning_content } }] });
const cDelta = (content) => ({ choices: [{ index: 0, delta: { content } }] });
const REASONING_ONLY_JSON = { choices: [{ message: { role: 'assistant', content: '', reasoning_content: '让我想想' } }] };
const LONG = '正文'.repeat(80);
const kindOf = (events, name) => events.find(e => e.name === name)?.failure?.kind;

test('stripLeadingThink', () => {
    assert.equal(stripLeadingThink('<think>a</think>b'), 'b');
    assert.equal(stripLeadingThink('  <Thinking>a</thinking>\nb'), '\nb');
    assert.equal(stripLeadingThink('<think>还没想完'), '');
    assert.equal(stripLeadingThink('正文里提到 <think> 标签'), '正文里提到 <think> 标签');
});

test('非流式：只有 reasoning_content → 重试', async () => {
    const { f, calls, events } = setup([json(REASONING_ONLY_JSON), json(OK_JSON)]);
    const r = await f(CHAT, post());
    assert.equal(calls.length, 2);
    assert.deepEqual(await r.json(), OK_JSON);
    assert.equal(kindOf(events, 'onRetry'), 'reasoning');
});

test('非流式：Claude 只有 thinking 块 → 重试；thinking + text 放行', async () => {
    const onlyThink = { content: [{ type: 'thinking', thinking: '嗯', signature: 'x' }, { type: 'text', text: '' }] };
    const withText = { content: [{ type: 'thinking', thinking: '嗯', signature: 'x' }, { type: 'text', text: '好的' }] };
    const { f, calls } = setup([json(onlyThink), json(withText)]);
    const r = await f(CHAT, post());
    assert.equal(calls.length, 2);
    assert.deepEqual(await r.json(), withText);
});

test('非流式：Gemini 只有 thought 片段 → 重试', async () => {
    const onlyThought = { candidates: [{ content: { parts: [{ text: '思考中', thought: true }] } }] };
    const { f, calls } = setup([json(onlyThought), json(OK_JSON)]);
    await f(CHAT, post());
    assert.equal(calls.length, 2);
});

test('非流式：正文只有 <thinking> 块 → 重试；块后有正文放行', async () => {
    const onlyTag = { choices: [{ message: { content: '<thinking>想一想</thinking>\n  ' } }] };
    const tagged = { choices: [{ message: { content: '<thinking>想一想</thinking>\n你好' } }] };
    const { f, calls } = setup([json(onlyTag), json(tagged)]);
    const r = await f(CHAT, post());
    assert.equal(calls.length, 2);
    assert.deepEqual(await r.json(), tagged);
});

test('非流式：只有工具调用不算只有思维链', async () => {
    const tool = { choices: [{ message: { content: null, reasoning_content: '查一下', tool_calls: [{ id: '1', type: 'function', function: { name: 'x', arguments: '{}' } }] } }] };
    const { f, calls } = setup([json(tool)]);
    await f(CHAT, post());
    assert.equal(calls.length, 1);
});

test('关掉 retryReasoningOnly 后只有思维链也放行（流式 + 非流式）', async () => {
    const a = setup([json(REASONING_ONLY_JSON)], { retryReasoningOnly: false });
    await a.f(CHAT, post());
    assert.equal(a.calls.length, 1);
    const b = setup([sse([rDelta('想'), '[DONE]'])], { retryReasoningOnly: false });
    await (await b.f(CHAT, post({ stream: true }))).text();
    assert.equal(b.calls.length, 1);
});

for (const contentCheck of [true, false]) {
    test(`流式（contentCheck=${contentCheck}）：只有思维链就结束 → 重试，第二次拿到全文`, async () => {
        const { f, calls, events } = setup([
            sse([rDelta('思考'), rDelta('继续思考'), cDelta(''), '[DONE]']),
            sse([rDelta('思考'), cDelta('你好'), cDelta('呀'), '[DONE]']),
        ], { contentCheck });
        const text = await (await f(CHAT, post({ stream: true }))).text();
        assert.equal(calls.length, 2);
        assert.ok(text.includes('你好') && text.includes('呀') && text.includes('[DONE]'));
        assert.equal(kindOf(events, 'onRetry'), 'reasoning');
    });

    test(`流式（contentCheck=${contentCheck}）：思维链后有长正文 → 不重试、完整透传`, async () => {
        const { f, calls } = setup([sse([rDelta('想'.repeat(300)), cDelta(LONG), cDelta('尾巴'), '[DONE]'])], { contentCheck });
        const text = await (await f(CHAT, post({ stream: true }))).text();
        assert.equal(calls.length, 1);
        assert.ok(text.includes('尾巴'));
    });
}

test('流式：Claude 只有 thinking_delta → 重试', async () => {
    const think = { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '嗯嗯' } };
    const text = { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '好的' } };
    const { f, calls } = setup([sse([think, { type: 'message_stop' }]), sse([think, text, { type: 'message_stop' }])]);
    const out = await (await f(CHAT, post({ stream: true }))).text();
    assert.equal(calls.length, 2);
    assert.ok(out.includes('好的'));
});

test('流式：<think> 块没闭合就结束 → 重试；闭合后有正文 → 放行', async () => {
    const { f, calls } = setup([
        sse([cDelta('<think>'), cDelta('想啊想'), '[DONE]']),
        sse([cDelta('<think>想啊想</think>'), cDelta('正式回复'), '[DONE]']),
    ]);
    const out = await (await f(CHAT, post({ stream: true }))).text();
    assert.equal(calls.length, 2);
    assert.ok(out.includes('正式回复'));
});

test('流式：短正文（少于预读字数）照常放行', async () => {
    const { f, calls } = setup([sse([rDelta('想'), cDelta('嗯'), '[DONE]'])]);
    const out = await (await f(CHAT, post({ stream: true }))).text();
    assert.equal(calls.length, 1);
    assert.ok(out.includes('嗯'));
});

test('流式：只有思维链且重试用完 → 放弃并把最后一次原样交回', async () => {
    const { f, calls, events } = setup([sse([rDelta('想'), '[DONE]'])], { maxRetries: 2 });
    const out = await (await f(CHAT, post({ stream: true }))).text();
    assert.equal(calls.length, 3);
    assert.ok(out.includes('想'));
    assert.equal(kindOf(events, 'onGiveUp'), 'reasoning');
});
