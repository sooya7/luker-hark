// 省电（Luker Power Saver）
// 手机发热的两处：
//   1. 生成时酒馆每秒把整条回复重新排版 30 次 —— 这里改成最快每秒 5 次，画一次花得越久歇得越久。
//   2. 卡片状态栏这类界面里的循环动画（呼吸光晕、闪光条）一直在放 —— 不在屏幕里、或者 20 秒没操作就暂停，点一下恢复。
// 只暂停 CSS 动画，不碰卡片的脚本和定时器；不改酒馆本体的文件。在 扩展 › 省电 里可以分别关掉。

const MODULE = 'powerSaver';
const VERSION = '1.0.0';
const DEFAULTS = Object.freeze({ paceStream: true, pauseIdle: true });

const TEST = globalThis.__lkpsTest || {};
const IDLE_MS = Number(TEST.idleMs) || 20000; // 这么久没有触摸 / 按键就算“静止”
const GEN_GRACE_MS = Number(TEST.genGraceMs) || 120000; // 点了发送、还没出字的这段时间不算静止
const PACE_MIN = 200; // 两次重画最少间隔（毫秒）
const PACE_MAX = 1000; // 再慢也不超过这个间隔
const PACE_REST = 6; // 画一次花 t 毫秒，就至少歇 6t
const DIAG_EVERY_MS = Number(TEST.diagEveryMs) || 5 * 60 * 1000;

const FRAME_STYLE_ID = 'lkps-style';
const FRAME_ATTR = 'data-lkps-paused';
const FRAME_CSS = `html[${FRAME_ATTR}] *, html[${FRAME_ATTR}] *::before, html[${FRAME_ATTR}] *::after { animation-play-state: paused !important; }`;

const ctx = globalThis.SillyTavern?.getContext?.() ?? {};
const eventSource = ctx.eventSource;
const eventTypes = ctx.eventTypes || ctx.event_types || {};

const settings = loadSettings();
const stats = {
    pace: 'off',
    gen: null, // 正在进行的这次生成
    last: null, // 上一次生成的结果
    frames: { ok: 0, blocked: 0 },
    idleCount: 0,
    anim: null,
};

function loadSettings() {
    const store = ctx.extensionSettings || {};
    const saved = store[MODULE] && typeof store[MODULE] === 'object' ? store[MODULE] : {};
    const merged = { ...DEFAULTS, ...saved };
    merged.paceStream = merged.paceStream !== false;
    merged.pauseIdle = merged.pauseIdle !== false;
    store[MODULE] = merged;
    return merged;
}

function save() {
    try { ctx.saveSettingsDebounced?.(); } catch { /* 设置存不上不影响功能 */ }
}

// ---------- 1. 流式重画的节奏 ----------

function newGen() {
    return { paints: 0, ticks: 0, hidden: 0, cost: 0, costMax: 0, frame: 0, frameN: 0, start: Date.now() };
}

async function installPacer() {
    let Stopwatch;
    try {
        ({ Stopwatch } = await import(new URL('../../../utils.js', import.meta.url).href));
    } catch (error) {
        stats.pace = 'import-failed';
        console.warn('[省电] 读不到酒馆的 utils.js，流式重画的节奏没有接管', error);
        return;
    }
    const proto = Stopwatch?.prototype;
    if (!proto || typeof proto.tick !== 'function') {
        stats.pace = 'no-stopwatch';
        console.warn('[省电] 这个版本的酒馆没有 Stopwatch.tick，流式重画的节奏没有接管');
        return;
    }
    if (proto.__lkpsOriginalTick) {
        stats.pace = 'ok';
        return;
    }
    const original = proto.tick;
    proto.__lkpsOriginalTick = original;
    proto.tick = async function (action) {
        if (!settings.paceStream || typeof action !== 'function') {
            return original.call(this, action);
        }
        const gen = stats.gen || (stats.gen = newGen());
        gen.ticks++;
        // 页面在后台就不画；生成结束时酒馆自己会把完整的一条画出来，回到前台后下一个字也会补画。
        if (document.hidden) {
            gen.hidden++;
            return;
        }
        const now = Date.now();
        const floor = Math.max(Number(this.interval) || 0, PACE_MIN);
        if (now - this.lastAction < floor) return;
        if (this.__lkpsNext && now < this.__lkpsNext) return;

        const started = performance.now();
        try {
            await action();
        } finally {
            const cost = performance.now() - started;
            this.lastAction = Date.now();
            this.__lkpsNext = this.lastAction + Math.min(PACE_MAX, cost * PACE_REST);
            gen.paints++;
            gen.cost += cost;
            if (cost > gen.costMax) gen.costMax = cost;
            // 排版和上屏发生在脚本跑完之后，等这一帧画完再量一次，按更完整的耗时决定歇多久。
            const self = this;
            requestAnimationFrame(() => setTimeout(() => {
                const full = performance.now() - started;
                if (!(full > 0) || full > 5000) return;
                gen.frame += full;
                gen.frameN++;
                const next = Date.now() + Math.min(PACE_MAX, full * PACE_REST);
                if (next > (self.__lkpsNext || 0)) self.__lkpsNext = next;
            }, 0));
        }
    };
    stats.pace = 'ok';
}

function finishGen() {
    const gen = stats.gen;
    stats.gen = null;
    if (!gen || !gen.ticks) return;
    const seconds = Math.max(0.001, (Date.now() - gen.start) / 1000);
    stats.last = {
        at: new Date().toISOString(),
        sec: Math.round(seconds),
        ticks: gen.ticks,
        paints: gen.paints,
        hidden: gen.hidden,
        costAvg: gen.paints ? Math.round(gen.cost / gen.paints) : 0,
        costMax: Math.round(gen.costMax),
        frameAvg: gen.frameN ? Math.round(gen.frame / gen.frameN) : 0,
        perSec: Math.round(gen.paints / seconds * 10) / 10,
    };
    showStat();
    saveDiag(false);
}

// ---------- 2. 静止 / 不在屏幕里时暂停循环动画 ----------

let idle = false;
let lastActive = Date.now();
let genUntil = 0;
let idleTimer = 0;
const frames = new Set();
const frameState = new WeakMap();
let observer = null;
let scanTimer = 0;

function armIdleTimer(delay) {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(checkIdle, Math.max(250, delay));
}

function checkIdle() {
    idleTimer = 0;
    if (!settings.pauseIdle) return;
    const now = Date.now();
    const quietFor = now - lastActive;
    if (now < genUntil) return armIdleTimer(Math.min(IDLE_MS, genUntil - now));
    if (quietFor < IDLE_MS) return armIdleTimer(IDLE_MS - quietFor);
    setIdle(true);
}

// 触摸、按键、出了新内容都算“有动静”。这里只记个时间，不动定时器，所以挂在触摸事件上也不费电。
function poke() {
    lastActive = Date.now();
    if (idle) setIdle(false);
    else if (!idleTimer && settings.pauseIdle) armIdleTimer(IDLE_MS);
}

function setIdle(value) {
    if (idle === value) return;
    idle = value;
    document.documentElement.classList.toggle('lkps-idle', idle);
    if (idle) {
        stats.idleCount++;
        scanFrames();
        if (!stats.anim) {
            stats.anim = countAnimations();
            saveDiag(true);
        }
    } else {
        armIdleTimer(IDLE_MS);
    }
    for (const frame of frames) applyFrame(frame);
}

function frameDocument(frame) {
    try {
        return frame.contentDocument || null;
    } catch {
        return null;
    }
}

function prepareFrame(frame) {
    const state = frameState.get(frame);
    if (!state) return;
    const doc = frameDocument(frame);
    if (!doc || !doc.documentElement) {
        state.ok = false;
        return;
    }
    state.ok = true;
    if (!doc.getElementById(FRAME_STYLE_ID)) {
        const style = doc.createElement('style');
        style.id = FRAME_STYLE_ID;
        style.textContent = FRAME_CSS;
        (doc.head || doc.documentElement).appendChild(style);
    }
    if (state.doc !== doc) {
        state.doc = doc;
        // 界面里的点、划不会冒到外面的页面，在里面也听一下。
        for (const type of ['pointerdown', 'touchstart', 'keydown', 'wheel']) {
            doc.addEventListener(type, poke, { capture: true, passive: true });
        }
    }
    applyFrame(frame);
}

function applyFrame(frame) {
    const state = frameState.get(frame);
    if (!state || !state.ok) return;
    const doc = frameDocument(frame);
    const root = doc?.documentElement;
    if (!root) return;
    const paused = settings.pauseIdle && (idle || !state.visible);
    if (paused === root.hasAttribute(FRAME_ATTR)) return;
    if (paused) root.setAttribute(FRAME_ATTR, '');
    else root.removeAttribute(FRAME_ATTR);
}

function adoptFrame(frame) {
    if (frameState.has(frame)) return;
    frameState.set(frame, { visible: true, ok: false, doc: null });
    frames.add(frame);
    // srcdoc 的内容是之后才装进去的，装好（以及以后每次重新装）都补一次。
    frame.addEventListener('load', () => prepareFrame(frame));
    observer?.observe(frame);
    prepareFrame(frame);
}

function scanFrames() {
    scanTimer = 0;
    for (const frame of frames) {
        if (!frame.isConnected) {
            frames.delete(frame);
            observer?.unobserve(frame);
        }
    }
    const chat = document.getElementById('chat');
    if (!chat) return;
    for (const frame of chat.querySelectorAll('iframe')) {
        if (frameState.has(frame)) prepareFrame(frame);
        else adoptFrame(frame);
    }
    let ok = 0;
    let blocked = 0;
    for (const frame of frames) {
        if (frameState.get(frame)?.ok) ok++;
        else blocked++;
    }
    stats.frames = { ok, blocked };
}

function scheduleScan(delay = 400) {
    if (scanTimer) return;
    scanTimer = setTimeout(scanFrames, delay);
}

// 第一次静止时记一下页面上还有哪些循环动画在放，方便以后看还有没有漏掉的。
function countAnimations() {
    const result = { chat: 0, frames: 0, other: {} };
    const infinite = animation => {
        try {
            return animation.effect?.getComputedTiming?.().iterations === Infinity;
        } catch {
            return false;
        }
    };
    try {
        const chat = document.getElementById('chat');
        for (const animation of document.getAnimations()) {
            if (!infinite(animation)) continue;
            const target = animation.effect?.target;
            if (chat && target && chat.contains(target)) {
                result.chat++;
            } else {
                const name = String(animation.animationName || animation.id || '?').slice(0, 24);
                if (Object.keys(result.other).length < 8 || name in result.other) {
                    result.other[name] = (result.other[name] || 0) + 1;
                }
            }
        }
        for (const frame of frames) {
            const doc = frameDocument(frame);
            if (!doc?.getAnimations) continue;
            for (const animation of doc.getAnimations()) if (infinite(animation)) result.frames++;
        }
    } catch { /* 老浏览器没有 getAnimations，不记就是了 */ }
    return result;
}

// ---------- 记录：实际跑成什么样（存在酒馆设置里，方便在服务器上核对真机效果） ----------

let lastDiagAt = 0;

function saveDiag(force) {
    const now = Date.now();
    if (!force && now - lastDiagAt < DIAG_EVERY_MS) return;
    lastDiagAt = now;
    const ua = navigator.userAgent || '';
    settings.diag = {
        v: VERSION,
        at: new Date().toISOString(),
        dev: /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : 'desktop',
        pace: stats.pace,
        last: stats.last,
        frames: stats.frames,
        idleCount: stats.idleCount,
        anim: stats.anim,
    };
    save();
}

// ---------- 设置界面 ----------

function showStat() {
    const element = document.getElementById('lkps_stat');
    if (!element) return;
    const lines = [];
    if (stats.pace !== 'ok') lines.push('这个版本的酒馆没接上“放慢重画”，只有暂停动画在起作用。');
    const last = stats.last;
    if (last) {
        lines.push(`上一条回复：${last.sec} 秒里重画 ${last.paints} 次（每秒 ${last.perSec} 次），每次约 ${last.frameAvg || last.costAvg} 毫秒。`);
    }
    lines.push(`聊天里的卡片界面：${stats.frames.ok} 个已接管${stats.frames.blocked ? `，${stats.frames.blocked} 个进不去` : ''}。`);
    element.textContent = lines.join(' ');
}

function addSettingsUi() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host || document.getElementById('lkps_settings')) return;
    const box = document.createElement('div');
    box.id = 'lkps_settings';
    box.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>省电</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label" for="lkps_pace">
                    <input type="checkbox" id="lkps_pace">
                    <span>回复生成时放慢重画（最快每秒 5 次，手机吃力时自动再慢）</span>
                </label>
                <label class="checkbox_label" for="lkps_idle">
                    <input type="checkbox" id="lkps_idle">
                    <span>不操作 20 秒后暂停卡片里的循环动画（点一下屏幕恢复）</span>
                </label>
                <small id="lkps_stat" class="lkps-stat"></small>
            </div>
        </div>`;
    host.appendChild(box);
    const pace = box.querySelector('#lkps_pace');
    const idleBox = box.querySelector('#lkps_idle');
    pace.checked = settings.paceStream;
    idleBox.checked = settings.pauseIdle;
    pace.addEventListener('change', () => {
        settings.paceStream = pace.checked;
        save();
    });
    idleBox.addEventListener('change', () => {
        settings.pauseIdle = idleBox.checked;
        save();
        if (idle) setIdle(false);
        clearTimeout(idleTimer);
        idleTimer = 0;
        if (settings.pauseIdle) poke();
        for (const frame of frames) applyFrame(frame);
    });
    box.querySelector('.inline-drawer-toggle').addEventListener('click', () => {
        scanFrames();
        showStat();
    });
    showStat();
}

// ---------- 启动 ----------

function on(name, handler) {
    if (!name || typeof eventSource?.on !== 'function') return;
    eventSource.on(name, (...args) => {
        try {
            handler(...args);
        } catch (error) {
            console.warn('[省电]', error);
        }
    });
}

function start() {
    if (typeof IntersectionObserver === 'function') {
        observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                const state = frameState.get(entry.target);
                if (!state) continue;
                state.visible = entry.isIntersecting;
                applyFrame(entry.target);
            }
        }, { rootMargin: '200px' });
    }

    // 不听 scroll：生成时页面自己往下滚也会触发。
    for (const type of ['pointerdown', 'touchstart', 'touchmove', 'keydown', 'wheel']) {
        window.addEventListener(type, poke, { capture: true, passive: true });
    }
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) poke();
    });

    on(eventTypes.GENERATION_STARTED, (_type, _params, dryRun) => {
        if (dryRun) return;
        stats.gen = newGen();
        genUntil = Date.now() + GEN_GRACE_MS;
        poke();
    });
    on(eventTypes.STREAM_TOKEN_RECEIVED, () => {
        lastActive = Date.now();
        if (idle) setIdle(false);
    });
    for (const name of [eventTypes.GENERATION_ENDED, eventTypes.GENERATION_STOPPED]) {
        on(name, () => {
            genUntil = 0;
            poke();
            finishGen();
            scheduleScan(600);
        });
    }
    for (const name of [
        eventTypes.CHAT_CHANGED, eventTypes.CHARACTER_MESSAGE_RENDERED, eventTypes.USER_MESSAGE_RENDERED,
        eventTypes.MESSAGE_SWIPED, eventTypes.MESSAGE_UPDATED, eventTypes.MESSAGE_EDITED,
        eventTypes.MORE_MESSAGES_LOADED, 'message_iframe_render_ended',
    ]) {
        on(name, () => {
            poke();
            scheduleScan();
        });
    }

    // 楼层增减时再找一遍新出现的界面。只看 #chat 的直接子节点，流式改正文不会触发。
    const watchChat = () => {
        const chat = document.getElementById('chat');
        if (!chat || typeof MutationObserver !== 'function') return false;
        new MutationObserver(() => scheduleScan()).observe(chat, { childList: true });
        return true;
    };
    if (!watchChat()) setTimeout(watchChat, 3000);

    addSettingsUi();
    scanFrames();
    setTimeout(scanFrames, 3000);
    if (settings.pauseIdle) armIdleTimer(IDLE_MS);
}

await installPacer();
start();
console.log(`[省电] ${VERSION} 已启动：重画节奏 ${stats.pace}，静止 ${IDLE_MS / 1000} 秒后暂停动画`);

globalThis.__lkps = {
    version: VERSION,
    stats,
    settings,
    poke,
    scan: scanFrames,
    isIdle: () => idle,
    frames: () => [...frames],
};
