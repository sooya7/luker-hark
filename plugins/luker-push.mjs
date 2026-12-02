// 锁屏推送（Luker 服务端插件）
// iPhone 主屏幕 PWA 放后台时页面会被挂起，页面里的通知弹不出来。
// 这里在服务器上生成完成 / 失败时，用 Web Push 直接推到手机（不依赖页面活着）。
// 只在你所有页面都不在前台时推送；页面开着时不打扰。
// 配合扩展 extensions/luker-push 使用（在 扩展 › 锁屏通知 里开启）。
// 停用：删掉本文件和 extensions/luker-push，重启 Luker。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const info = {
    id: 'luker-push',
    name: 'Luker lock-screen push',
    description: 'Sends Web Push notifications when a background generation finishes or fails.',
};

const STATE_FILE = path.join(process.cwd(), 'plugins', '.luker-push-state.json');
const VISIBLE_FRESH_MS = 90 * 1000; // 前台页面每 30 秒报一次，90 秒内有报就算“在看”
const SUBJECT = 'https://luker.117.72.216.74.sslip.io';

let state = { vapid: null, subs: {} };
const presence = new Map(); // handle -> Map(clientId -> { visible, ts })

const b64u = buf => Buffer.from(buf).toString('base64url');
const fromB64u = str => Buffer.from(String(str || ''), 'base64url');

function load() {
    try { state = { vapid: null, subs: {}, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch { /* first run */ }
    if (!state.vapid) {
        const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const jwk = publicKey.export({ format: 'jwk' });
        state.vapid = {
            publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)])),
            privateJwk: privateKey.export({ format: 'jwk' }),
        };
        save();
    }
}
function save() {
    try {
        fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state));
        fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
    } catch (error) { console.warn('[luker-push] save failed:', error?.message || error); }
}

function vapidHeader(endpoint) {
    const aud = new URL(endpoint).origin;
    const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const claims = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUBJECT }));
    const key = crypto.createPrivateKey({ key: state.vapid.privateJwk, format: 'jwk' });
    const sig = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
    return `vapid t=${header}.${claims}.${b64u(sig)}, k=${state.vapid.publicKey}`;
}

// RFC 8291 aes128gcm
function encrypt(sub, payload) {
    const uaPublic = fromB64u(sub.keys.p256dh);
    const authSecret = fromB64u(sub.keys.auth);
    const ecdh = crypto.createECDH('prime256v1');
    const asPublic = ecdh.generateKeys();
    const shared = ecdh.computeSecret(uaPublic);
    const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
    const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
    const salt = crypto.randomBytes(16);
    const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
    const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
    const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
    return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

async function sendOne(handle, sub, message) {
    try {
        const response = await fetch(sub.endpoint, {
            method: 'POST',
            headers: {
                Authorization: vapidHeader(sub.endpoint),
                TTL: '86400',
                Urgency: 'high',
                'Content-Encoding': 'aes128gcm',
                'Content-Type': 'application/octet-stream',
            },
            body: encrypt(sub, JSON.stringify(message)),
            signal: AbortSignal.timeout(15000),
        });
        if (response.status === 404 || response.status === 410) {
            state.subs[handle] = (state.subs[handle] || []).filter(item => item.endpoint !== sub.endpoint);
            save();
            return { ok: false, status: response.status, removed: true };
        }
        if (!response.ok) console.warn(`[luker-push] push ${response.status}: ${(await response.text()).slice(0, 200)}`);
        return { ok: response.ok, status: response.status };
    } catch (error) {
        console.warn('[luker-push] push failed:', error?.message || error);
        return { ok: false, error: String(error?.message || error) };
    }
}

async function sendToHandle(handle, message) {
    const subs = state.subs[handle] || [];
    return await Promise.all(subs.map(sub => sendOne(handle, sub, message)));
}

function someoneWatching(handle) {
    const clients = presence.get(handle);
    if (!clients) return false;
    const now = Date.now();
    for (const [id, entry] of clients) {
        if (now - entry.ts > VISIBLE_FRESH_MS) { clients.delete(id); continue; }
        if (entry.visible) return true;
    }
    return false;
}

function snippet(text, max = 110) {
    const clean = String(text || '')
        .replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/[*_`#>]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    return clean.length > max ? clean.slice(0, max) + '…' : clean;
}

// 由 luker-generation.js 在生成完成 / 失败时调用
function notify(job, kind) {
    try {
        if (!job || !job.persistTarget) return; // 只管聊天回复，不管后台小任务
        const handle = String(job.handle || '');
        if (!handle || !(state.subs[handle] || []).length) return;
        if (someoneWatching(handle)) return;
        const name = job.requestMeta?.char_name || 'Luker';
        const message = kind === 'failed'
            ? { title: `${name} · 生成失败`, body: snippet(job.error || '请求出错', 140), tag: `luker-${job.id}` }
            : { title: name, body: snippet(job.text) || '回复已生成', tag: `luker-${job.id}` };
        message.url = '/';
        void sendToHandle(handle, message);
    } catch (error) {
        console.warn('[luker-push] notify error:', error?.message || error);
    }
}

export async function init(router) {
    load();
    globalThis.__lukerPush = { notify };

    const handleOf = req => String(req.user?.profile?.handle || '');

    router.get('/public-key', (req, res) => res.json({ publicKey: state.vapid.publicKey }));

    router.post('/subscribe', (req, res) => {
        const handle = handleOf(req);
        const sub = req.body?.subscription;
        if (!handle || !sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return res.status(400).json({ error: 'bad subscription' });
        if (!/^https:\/\//.test(sub.endpoint)) return res.status(400).json({ error: 'bad endpoint' });
        const list = (state.subs[handle] || []).filter(item => item.endpoint !== sub.endpoint);
        list.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, ua: String(req.headers['user-agent'] || '').slice(0, 160), at: Date.now() });
        state.subs[handle] = list.slice(-10);
        save();
        res.json({ ok: true, count: state.subs[handle].length });
    });

    router.post('/unsubscribe', (req, res) => {
        const handle = handleOf(req);
        const endpoint = String(req.body?.endpoint || '');
        state.subs[handle] = (state.subs[handle] || []).filter(item => item.endpoint !== endpoint);
        save();
        res.json({ ok: true });
    });

    router.post('/presence', (req, res) => {
        const handle = handleOf(req);
        const clientId = String(req.body?.clientId || '').slice(0, 64);
        if (handle && clientId) {
            if (!presence.has(handle)) presence.set(handle, new Map());
            const clients = presence.get(handle);
            if (req.body?.visible) clients.set(clientId, { visible: true, ts: Date.now() });
            else clients.delete(clientId);
        }
        res.json({ ok: true });
    });

    router.post('/test', async (req, res) => {
        const handle = handleOf(req);
        const results = await sendToHandle(handle, { title: 'Luker', body: '锁屏通知已开启 ✓', tag: 'luker-test', url: '/' });
        res.json({ ok: results.some(item => item.ok), results });
    });

    console.log('[luker-push] ready');
}

export async function exit() {
    delete globalThis.__lukerPush;
}
