// 锁屏通知（Luker Push）
// 生成完成 / 失败时，如果 Luker 不在前台，由服务器发一条系统通知（iPhone 需要把 Luker 添加到主屏幕后从主屏幕打开）。
// 配合服务端插件 plugins/luker-push.mjs。
const API = '/api/plugins/luker-push';
const ctx = () => globalThis.SillyTavern?.getContext?.() ?? {};
const headers = () => (ctx().getRequestHeaders?.() ?? { 'Content-Type': 'application/json' });
const clientId = (crypto.randomUUID?.() || String(Math.random()).slice(2)) ;

async function post(path, body, keepalive = false) {
    const res = await fetch(API + path, { method: 'POST', headers: headers(), body: JSON.stringify(body || {}), keepalive });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json().catch(() => ({}));
}

function supported() {
    return window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

function keyBytes(b64u) {
    const pad = '='.repeat((4 - b64u.length % 4) % 4);
    const raw = atob((b64u + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, c => c.charCodeAt(0));
}

async function registration() {
    let reg = await navigator.serviceWorker.getRegistration('/');
    if (!reg) reg = await navigator.serviceWorker.register('/luker-extension-cache-sw.js', { scope: '/' });
    return await navigator.serviceWorker.ready || reg;
}

function setStatus(text) {
    const el = document.getElementById('lkpush_status');
    if (el) el.textContent = text;
}

async function refreshStatus() {
    if (!supported()) {
        const ios = /iPhone|iPad/.test(navigator.userAgent);
        setStatus(ios ? '当前不支持：请先把 Luker「添加到主屏幕」，再从主屏幕图标打开（iOS 16.4+）。' : '这个浏览器不支持推送通知。');
        return;
    }
    try {
        const reg = await registration();
        const sub = await reg.pushManager.getSubscription();
        const perm = Notification.permission;
        if (perm === 'denied') setStatus('通知被系统拒绝了：去 设置 › 通知 › Luker 里打开。');
        else setStatus(sub ? '已开启：Luker 在后台时，生成完成或失败会弹锁屏通知。' : '未开启。');
    } catch (error) {
        setStatus('状态读取失败：' + (error?.message || error));
    }
}

async function enable() {
    try {
        if (!supported()) return refreshStatus();
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') { setStatus('没有获得通知权限。'); return; }
        const reg = await registration();
        const { publicKey } = await (await fetch(API + '/public-key', { headers: headers() })).json();
        let sub = await reg.pushManager.getSubscription();
        if (sub) {
            const current = sub.options?.applicationServerKey;
            const same = current && btoa(String.fromCharCode(...new Uint8Array(current))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') === publicKey;
            if (!same) { await sub.unsubscribe(); sub = null; }
        }
        if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
        await post('/subscribe', { subscription: sub.toJSON() });
        await refreshStatus();
        toastr?.success?.('锁屏通知已开启');
    } catch (error) {
        setStatus('开启失败：' + (error?.message || error));
    }
}

async function disable() {
    try {
        const reg = await registration();
        const sub = await reg.pushManager.getSubscription();
        if (sub) { await post('/unsubscribe', { endpoint: sub.endpoint }); await sub.unsubscribe(); }
        await refreshStatus();
    } catch (error) { setStatus('关闭失败：' + (error?.message || error)); }
}

async function test() {
    try {
        setStatus('测试通知已发送，5 秒内切到后台或锁屏看看…');
        await new Promise(r => setTimeout(r, 5000));
        const result = await post('/test');
        setStatus(result.ok ? '测试推送成功送达推送服务。' : '测试推送失败：' + JSON.stringify(result.results || []).slice(0, 200));
    } catch (error) { setStatus('测试失败：' + (error?.message || error)); }
}

// 告诉服务器“我在看”，在看的时候不推送
let beat = null;
function reportPresence() {
    const visible = document.visibilityState === 'visible';
    post('/presence', { clientId, visible }, true).catch(() => {});
    clearInterval(beat);
    if (visible) beat = setInterval(() => post('/presence', { clientId, visible: true }).catch(() => {}), 30000);
}
document.addEventListener('visibilitychange', reportPresence);
window.addEventListener('pagehide', () => post('/presence', { clientId, visible: false }, true).catch(() => {}));

function mountUi() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host || document.getElementById('lkpush_settings')) return;
    host.insertAdjacentHTML('beforeend', `
<div id="lkpush_settings" class="inline-drawer">
  <div class="inline-drawer-toggle inline-drawer-header"><b>锁屏通知</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
  <div class="inline-drawer-content">
    <small>Luker 在后台 / 锁屏时，回复生成完成或失败会弹系统通知。iPhone 要从主屏幕图标打开 Luker 才能用。</small>
    <div class="lkpush-row">
      <div id="lkpush_enable" class="menu_button">开启</div>
      <div id="lkpush_test" class="menu_button">发测试通知</div>
      <div id="lkpush_disable" class="menu_button">关闭</div>
    </div>
    <div id="lkpush_status">…</div>
  </div>
</div>`);
    document.getElementById('lkpush_enable').addEventListener('click', enable);
    document.getElementById('lkpush_test').addEventListener('click', test);
    document.getElementById('lkpush_disable').addEventListener('click', disable);
    refreshStatus();
}

jQuery(() => {
    mountUi();
    reportPresence();
    // 已开启的设备，每次打开时把订阅同步给服务器（防止服务器重装后丢失）
    if (supported() && Notification.permission === 'granted') {
        registration().then(reg => reg.pushManager.getSubscription()).then(sub => sub && post('/subscribe', { subscription: sub.toJSON() })).catch(() => {});
    }
});
