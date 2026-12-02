// 假的 OpenAI 兼容上游：按队列依次返回指定的故障，用来实机测试插件。
// POST /control {"queue":["429","ok"]}  设置接下来几次请求的行为
// GET  /log                              查看收到的请求时间
import http from 'node:http';

const port = Number(process.argv[2] || 5055);
let queue = [];
let log = [];

const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

function sseReply(res, chunks, { delayMs = 30 } = {}) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    let i = 0;
    const tick = () => {
        if (i >= chunks.length) return res.end();
        const c = chunks[i++];
        res.write(`data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`);
        setTimeout(tick, delayMs);
    };
    tick();
}

const delta = (content) => ({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content } }] });

http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};

    if (req.url === '/control') {
        queue = body.queue || [];
        log = [];
        return send(res, 200, { ok: true, queue });
    }
    if (req.url === '/log') return send(res, 200, { log, queue });
    if (req.url.endsWith('/models')) return send(res, 200, { object: 'list', data: [{ id: 'mock-model', object: 'model' }] });

    if (req.url.endsWith('/chat/completions')) {
        const mode = queue.shift() || 'ok';
        log.push({ t: Date.now(), mode, stream: !!body.stream });
        console.log(new Date().toISOString(), mode, body.stream ? 'stream' : 'json');
        const n = log.length;
        const text = `这是第 ${n} 次请求的回复（模式 ${mode}）。`;

        switch (mode) {
            case '429':
                return send(res, 429, { error: { message: 'Rate limit reached for requests', type: 'requests' } }, { 'Retry-After': '1' });
            case '503':
                return send(res, 503, { error: { message: 'The server is overloaded' } });
            case '401':
                return send(res, 401, { error: { message: 'Incorrect API key provided' } });
            case 'empty':
                if (body.stream) return sseReply(res, [{ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }, '[DONE]']);
                return send(res, 200, { choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] });
            case 'stream-error':
                return sseReply(res, [{ error: { message: 'Resource has been exhausted (e.g. check quota).', code: 429 } }]);
            case 'text-429a':
            case 'text-429b': {
                // 模拟中转把上游 429 当成正常回复返回
                const msg = mode === 'text-429a'
                    ? 'Custom OpenAI endpoint failed with status 429: No capacity available for model gemini-3.8-flash on the server'
                    : 'Custom OpenAI endpoint failed with status 429: You have exhausted your capacity on this model. Your quota will reset after 3s.';
                if (body.stream) return sseReply(res, [{ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }, ...msg.match(/.{1,8}/g).map(delta), '[DONE]'], { delayMs: 5 });
                return send(res, 200, { choices: [{ index: 0, message: { role: 'assistant', content: msg }, finish_reason: 'stop' }] });
            }
            case 'hang':
                return; // 永不回应
            case 'ok':
            default:
                if (body.stream) {
                    return sseReply(res, [{ choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }, ...[...text].map(delta), '[DONE]']);
                }
                return send(res, 200, { id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
        }
    }
    send(res, 404, { error: 'not found' });
}).listen(port, '127.0.0.1', () => console.log(`mock upstream on http://127.0.0.1:${port}`));
