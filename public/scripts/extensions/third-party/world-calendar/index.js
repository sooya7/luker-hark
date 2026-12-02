// 世界内日历（World Calendar）for Luker / SillyTavern
// 记录故事世界里的时间：每个聊天一本，存在 chat_metadata.world_calendar。
// 主模型在回复末尾附 <wcal>{...}</wcal> 隐藏标记推进时间、记事件/追踪/日记；扩展解析后更新，并在显示与发给模型的历史里隐藏标记。
// 状态 = 基准(base) + 重放 baseIdx 之后每条 AI 回复的标记 + 手动操作(ops)，所以删除/重新生成/切换滑动都会自动回退。
import * as C from './core.js';

const MODULE = 'worldCalendar';
const META = 'world_calendar';
const PROMPT_KEY = 'world_calendar';
const VERSION = '1.0.0';
const LOG = '[世界日历]';
const FOLD_KEEP = 30;   // 最近这么多楼保留可回退
const FOLD_AT = 60;     // 超过这么多楼才折叠一次
const DEFAULTS = Object.freeze({
    enabled: true, showBall: true, defaultOn: true,
    recent: 5, upcomingDays: 30, remindDays: 3, diary: 3, festDays: 7,
    depth: 1, keepLastMarker: true,
});

const ctx = () => globalThis.SillyTavern.getContext();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let current = null;      // 当前聊天推算出的状态
let viewYM = null;       // 弹窗当前查看的年月
let selDay = null;       // 选中日 idx
let tab = 'cal';
let recomputeTimer = null, saveTimer = null;

// ───────── 设置 ─────────
function settings() {
    const store = ctx().extensionSettings;
    if (!store[MODULE] || typeof store[MODULE] !== 'object') store[MODULE] = {};
    const s = store[MODULE];
    for (const [k, v] of Object.entries(DEFAULTS)) if (s[k] === undefined || s[k] === null) s[k] = v;
    return s;
}
const saveSettings = () => ctx().saveSettingsDebounced?.();

// ───────── 每聊天数据 ─────────
function hasChat() { try { return !!ctx().getCurrentChatId?.(); } catch { return false; } }
function meta(create = false) {
    if (!hasChat()) return null;
    const md = ctx().chatMetadata;
    if (!md) return null;
    let m = md[META];
    if (!m && create) {
        const chat = ctx().chat || [];
        m = md[META] = { v: 1, enabled: !!settings().defaultOn, base: C.emptyState(), baseIdx: chat.length - 1, ops: [], seq: 0, state: null };
    }
    if (m) { m.ops ||= []; if (typeof m.baseIdx !== 'number') m.baseIdx = -1; m.base ||= C.emptyState(); }
    return m || null;
}
function chatEnabled() { const m = meta(); return !!(settings().enabled && m && m.enabled); }
function saveMeta() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { try { ctx().saveMetadata?.(); } catch (e) { console.warn(LOG, '保存失败', e); } }, 400);
}

function recompute({ save = true } = {}) {
    const m = meta();
    if (!m) { current = null; updatePrompt(); renderBall(); return; }
    const chat = ctx().chat || [];
    // 删回到基准之前：没法再回退，基准原样保留
    if (m.baseIdx > chat.length - 1) m.baseIdx = chat.length - 1;
    // 越界的手动操作挪到最后一楼
    for (const o of m.ops) if (o.at > chat.length - 1) o.at = chat.length - 1;
    let st = C.replay(m, chat);
    if (!st) st = m.state ? C.clone(m.state) : C.clone(m.base); // 有未加载的历史时用缓存
    else {
        // 折叠：太久远的楼并入基准，减少每次重放
        if (chat.length - 1 - m.baseIdx > FOLD_AT) {
            const F = chat.length - 1 - FOLD_KEEP;
            const folded = C.replay(m, chat, { upto: F, tailOps: false });
            if (folded) { m.base = folded; m.baseIdx = F; m.ops = m.ops.filter((o) => o.at > F); }
        }
    }
    current = st;
    const json = JSON.stringify(st);
    if (JSON.stringify(m.state) !== json) { m.state = st; if (save) saveMeta(); }
    updatePrompt();
    renderBall();
    if (isOpen()) renderModal();
}
function scheduleRecompute(delay = 120) { clearTimeout(recomputeTimer); recomputeTimer = setTimeout(() => recompute(), delay); }

/** 记一条手动操作（挂在当前最后一楼之后，回退 AI 回复也不会丢） */
function commit(op) {
    const m = meta(true); if (!m) return;
    const chat = ctx().chat || [];
    m.seq = (m.seq || 0) + 1;
    m.ops.push({ at: chat.length - 1, seq: m.seq, op: C.clone(op) });
    if (m.ops.length > 400) { // 防止无限增长：并到基准
        const st = C.replay(m, chat, { tailOps: true });
        if (st) { m.base = st; m.baseIdx = chat.length - 1; m.ops = []; }
    }
    recompute();
}

// ───────── 提示词注入 ─────────
function promptText() {
    if (!current || !chatEnabled()) return '';
    const s = settings();
    return C.buildPrompt(current, { recent: +s.recent, upcomingDays: +s.upcomingDays, remindDays: +s.remindDays, diary: +s.diary, festDays: +s.festDays });
}
function updatePrompt() {
    try {
        const c = ctx();
        const types = c.extensionPromptTypes || c.extension_prompt_types || { IN_CHAT: 1 };
        const roles = c.extensionPromptRoles || c.extension_prompt_roles || { SYSTEM: 0 };
        c.setExtensionPrompt(PROMPT_KEY, promptText(), types.IN_CHAT ?? 1, Number(settings().depth) || 0, false, roles.SYSTEM ?? 0);
    } catch (e) { console.warn(LOG, '注入失败', e); }
}

// 生成前：刷新注入；从发给模型的历史里去掉旧标记（可保留最近一条作格式示范）
globalThis.worldCalendarInterceptor = async function (chat, _contextSize, _abort, type) {
    try {
        if (!settings().enabled) return;
        if (!current) recompute({ save: false });
        updatePrompt();
        const keep = settings().keepLastMarker && chatEnabled();
        let kept = false;
        for (let i = chat.length - 1; i >= 0; i--) {
            const msg = chat[i];
            if (!msg || typeof msg.mes !== 'string' || !/<wcal>/i.test(msg.mes)) continue;
            if (keep && !kept && !msg.is_user) { kept = true; continue; }
            chat[i] = { ...msg, mes: C.stripMarkers(msg.mes) };
        }
    } catch (e) { console.warn(LOG, '拦截器出错', e); }
};

// ───────── 显示时隐藏标记 ─────────
function installFormatterHook() {
    const mf = ctx().messageFormatter;
    if (mf?.addHook) {
        mf.addHook((mes) => (typeof mes === 'string' && /<w(c(a(l)?)?)?/i.test(mes) ? C.stripMarkers(mes) : mes), { stage: mf.stage.BEFORE_REGEX, order: mf.order.EARLIEST });
        return true;
    }
    return false;
}
function rerenderMarked() {
    // 扩展加载前已渲染的楼：重新渲染一次去掉标记
    try {
        const c = ctx(); const chat = c.chat || [];
        document.querySelectorAll('#chat .mes').forEach((el) => {
            const id = Number(el.getAttribute('mesid'));
            const msg = chat[id];
            if (msg && typeof msg.mes === 'string' && /<wcal>/i.test(msg.mes)) c.updateMessageBlock?.(id, msg);
        });
    } catch (e) { console.warn(LOG, e); }
}

// ───────── 悬浮球 ─────────
const POS_KEY = 'wcal_ball_pos';
function ballEl() { return document.getElementById('wcal_ball'); }
function ensureBall() {
    let b = ballEl();
    if (b) return b;
    b = document.createElement('div');
    b.id = 'wcal_ball';
    b.setAttribute('role', 'button');
    b.title = '世界日历';
    b.innerHTML = '<div class="wcal-ball-top"><span class="wcal-ball-dot"></span><span class="wcal-ball-l1"></span></div><div class="wcal-ball-l2"></div>';
    document.body.appendChild(b);
    placeBall(loadPos());
    let start = null, moved = false, lastTapAt = 0;
    const onMove = (e) => {
        if (!start || start.id !== e.pointerId) return;
        const dx = e.clientX - start.x, dy = e.clientY - start.y;
        if (!moved && Math.hypot(dx, dy) < 10) return;
        moved = true;
        if (e.cancelable) e.preventDefault();
        placeBall({ left: start.l + dx, top: start.t + dy }, false);
    };
    const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        start = null;
    };
    const onUp = (e) => {
        if (!start || start.id !== e.pointerId) return;
        const wasMoved = moved;
        cleanup();
        lastTapAt = Date.now();
        if (wasMoved) {
            const p = placeBall({ left: b.offsetLeft, top: b.offsetTop });
            localStorage.setItem(POS_KEY, JSON.stringify({ rx: p.left / window.innerWidth, ry: p.top / window.innerHeight }));
        } else {
            if (e.cancelable) e.preventDefault();
            setTimeout(() => openModal(), 0);
        }
    };
    const onCancel = (e) => {
        if (!start || start.id !== e.pointerId) return;
        cleanup();
    };
    b.addEventListener('pointerdown', (e) => {
        if (e.button && e.button !== 0) return;
        if (start) cleanup();
        start = { id: e.pointerId, x: e.clientX, y: e.clientY, l: b.offsetLeft, t: b.offsetTop };
        moved = false;
        window.addEventListener('pointermove', onMove, { passive: false });
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
    });
    b.addEventListener('click', (e) => {
        if (Date.now() - lastTapAt < 450) { e.preventDefault(); e.stopPropagation(); return; }
        openModal();
    });
    window.addEventListener('resize', () => {
        placeBall(loadPos());
        const m = document.getElementById('wcal_modal');
        if (m) { m.style.width = `${window.innerWidth}px`; m.style.height = `${window.innerHeight}px`; }
    });
    return b;
}
function loadPos() {
    try { const p = JSON.parse(localStorage.getItem(POS_KEY) || 'null'); if (p && Number.isFinite(p.rx)) return { left: p.rx * window.innerWidth, top: p.ry * window.innerHeight }; } catch { /* 默认 */ }
    return { left: window.innerWidth - 74, top: Math.round(window.innerHeight * 0.32) };
}
function placeBall(p, clampIt = true) {
    const b = ballEl(); if (!b) return p;
    const w = b.offsetWidth || 60, h = b.offsetHeight || 44;
    let { left, top } = p;
    const form = document.getElementById('send_form');
    const formTop = (form && form.offsetHeight > 0) ? form.getBoundingClientRect().top : window.innerHeight - 60;
    const maxTop = Math.max(40, Math.min(window.innerHeight, formTop) - h - 6); // 不挡输入框
    left = Math.max(4, Math.min(window.innerWidth - w - 4, left));
    top = Math.max(clampIt ? 40 : 0, Math.min(maxTop, top));
    b.style.left = `${left}px`; b.style.top = `${top}px`;
    return { left, top };
}
function shortDate(st) {
    const cal = C.calOf(st);
    if (!st?.date) return '日历';
    if (cal.type === 'custom') return `${C.monthName(cal, st.date.y, st.date.m)}${st.date.d}日`;
    return `${st.date.m}月${st.date.d}日`;
}
function renderBall() {
    const s = settings();
    const show = s.enabled && s.showBall && hasChat();
    let b = ballEl();
    if (!show) { if (b) b.style.display = 'none'; return; }
    b = ensureBall(); b.style.display = '';
    const on = chatEnabled();
    b.classList.toggle('wcal-off', !on);
    const st = current;
    const l1 = b.querySelector('.wcal-ball-l1'), l2 = b.querySelector('.wcal-ball-l2');
    if (!on || !st) { l1.textContent = '日历'; l2.textContent = on ? '待定' : '已关闭'; return; }
    l1.textContent = shortDate(st);
    const tod = st.tod || C.autoTod(st.time);
    l2.textContent = [st.time != null ? C.fmtTime(st.time) : tod, st.weather].filter(Boolean).join(' · ').slice(0, 14) || (st.cal ? '已启用' : '待定历法');
}

// ───────── 弹窗 ─────────
function isOpen() { return !!document.getElementById('wcal_modal'); }
function closeModal() { document.getElementById('wcal_modal')?.remove(); }
function openModal() {
    try {
        if (!hasChat()) return;
        meta(true);
        if (!current) recompute();
        const st = current || C.emptyState();
        const cal = C.calOf(st);
        const now = new Date();
        viewYM = st.date ? { y: st.date.y, m: st.date.m } : (cal.type === 'custom' ? { y: 1, m: 1 } : { y: now.getFullYear(), m: now.getMonth() + 1 });
        selDay = st.date ? C.toIdx(cal, st.date) : null;
        closeModal();
        const wrap = document.createElement('div');
        wrap.id = 'wcal_modal';
        wrap.style.width = `${window.innerWidth}px`;
        wrap.style.height = `${window.innerHeight}px`;
        wrap.innerHTML = '<div class="wcal-backdrop"></div><div class="wcal-panel" role="dialog" aria-label="世界日历"></div>';
        document.body.appendChild(wrap);
        const openedAt = Date.now();
        wrap.querySelector('.wcal-backdrop').addEventListener('click', () => {
            if (Date.now() - openedAt < 350) return;
            closeModal();
        });
        renderModal();
    } catch (err) {
        console.error(LOG, '打开失败', err);
        globalThis.toastr?.error?.(`世界日历打开失败：${err?.message || err}`);
    }
}

function header(st, cal) {
    const I = st.date ? C.toIdx(cal, st.date) : null;
    const wd = I != null ? C.weekdayName(cal, I) : '';
    const tod = st.tod || C.autoTod(st.time); const season = st.season || C.autoSeason(cal, st.date);
    const timePart = [st.time != null ? C.fmtTime(st.time) : '', tod].filter(Boolean).join(' ');
    const chips = [wd, timePart, season ? `${season}季` : '', st.weather].filter(Boolean)
        .map((x) => `<span class="wcal-chip">${esc(x)}</span>`).join('');
    const hint = !chips ? `<span class="wcal-chip is-hint">${st.cal ? '点击右上角设置日期或等待下轮回复' : '下一次回复自动定历法，或点右上角手动设置'}</span>` : '';
    const m = meta();
    return `<div class="wcal-hero">
        <div class="wcal-hero-bar">
            <label class="wcal-switch"><input type="checkbox" data-act="toggle" ${m?.enabled ? 'checked' : ''}><span>本聊天启用</span></label>
            <div class="wcal-hero-actions"><button class="wcal-edit-btn" data-act="editNow">改时间/天气</button><button class="wcal-x" data-act="close" title="关闭">✕</button></div>
        </div>
        <div class="wcal-big">${esc(st.date ? C.fmtDate(cal, st.date) : '故事日期未定')}</div>
        <div class="wcal-chips">${chips || hint}</div>
    </div>
    <div class="wcal-tabs">${[['cal', '月历'], ['events', '事件'], ['trackers', '追踪'], ['diary', '日记'], ['calendar', '历法']].map(([k, n]) => `<button data-tab="${k}" class="${tab === k ? 'on' : ''}">${n}</button>`).join('')}</div>`;
}

function dayMarks(st, cal, I) {
    const set = new Set();
    for (const t of st.trackers) { const mk = C.trackerMark(cal, st, t, I); if (mk) set.add(mk); }
    return set;
}

function renderCalTab(st, cal) {
    const { y, m } = viewYM;
    const days = C.monthDays(cal, y, m);
    const first = C.toIdx(cal, { y, m, d: 1 });
    const wn = C.weekdayNames(cal);
    const cols = wn.length ? Math.min(wn.length, 10) : 7;
    const lead = wn.length ? Math.max(0, C.weekdayIndex(cal, first)) : 0;
    const today = st.date ? C.toIdx(cal, st.date) : null;
    let cells = '';
    for (let i = 0; i < lead; i++) cells += '<div class="wcal-cell empty"></div>';
    for (let d = 1; d <= days; d++) {
        const I = first + d - 1;
        const fest = C.festivalsOnDay(cal, I); const evs = C.eventsOnDay(cal, st, I); const mk = dayMarks(st, cal, I);
        const dk = C.dkey({ y, m, d }); const hasDiary = st.diary[dk]?.length;
        const cls = ['wcal-cell', I === today ? 'today' : '', I === selDay ? 'sel' : '', ...[...mk].map((x) => `mk-${x}`), fest.length ? 'fest' : ''].filter(Boolean).join(' ');
        const dots = [evs.some((e) => e.kind === 'promise' || e.kind === 'deadline') ? '<i class="dot d-promise"></i>' : '', evs.some((e) => e.kind === 'birthday' || e.kind === 'anniversary') ? '<i class="dot d-bday"></i>' : '', evs.some((e) => e.kind === 'event') ? '<i class="dot d-ev"></i>' : '', hasDiary ? '<i class="dot d-diary"></i>' : ''].join('');
        cells += `<div class="${cls}" data-day="${I}"><span class="n">${d}</span>${fest.length ? `<span class="fn">${esc(fest[0].slice(0, 4))}</span>` : ''}<span class="dots">${dots}</span></div>`;
    }
    const trLeg = st.trackers.length ? '<span><i class="lg mk-period"></i>经期</span><span><i class="lg mk-fertile"></i>易孕</span><span><i class="lg mk-ovu"></i>排卵</span><span><i class="lg mk-due"></i>预产期</span><span><i class="lg mk-custom"></i>周期</span>' : '';
    const legend = `<div class="wcal-legend">${trLeg}<span><i class="dot d-ev"></i>事件</span><span><i class="dot d-promise"></i>约定</span><span><i class="dot d-bday"></i>生日/纪念</span><span><i class="dot d-diary"></i>日记</span></div>`;
    return `<div class="wcal-nav"><button data-act="prevY">«</button><button data-act="prevM">‹</button>
        <div class="wcal-ym">${esc(cal.era || '')}${y}年 ${esc(C.monthName(cal, y, m))}</div>
        <button data-act="nextM">›</button><button data-act="nextY">»</button><button data-act="today">今天</button></div>
        ${wn.length ? `<div class="wcal-grid head" style="--cols:${cols}">${wn.slice(0, cols).map((w) => `<div>${esc(w.slice(0, 3))}</div>`).join('')}</div>` : ''}
        <div class="wcal-grid" style="--cols:${cols}">${cells}</div>${legend}
        ${selDay != null ? renderDay(st, cal, selDay) : ''}
        ${renderUpcoming(st, cal, 6)}`;
}

function eventItem(cal, e, occ) {
    const tag = C.kindLabel(e.kind);
    return `<li class="wcal-item ${e.done ? 'done' : ''}"><div class="wcal-it-main"><span class="tag k-${e.kind}">${tag}${e.yearly ? '·每年' : ''}</span><b>${esc(e.title)}</b>
        <span class="muted">${esc(C.fmtDate(cal, occ != null ? C.fromIdx(cal, occ) : e.date, { withEra: false }))}</span>${e.note ? `<div class="muted">${esc(e.note)}</div>` : ''}</div>
        <div class="wcal-it-act">${(e.kind === 'promise' || e.kind === 'deadline') ? `<button data-act="doneEv" data-id="${esc(e.id)}">${e.done ? '未完成' : '完成'}</button>` : ''}<button data-act="editEv" data-id="${esc(e.id)}">改</button><button data-act="delEv" data-id="${esc(e.id)}">删</button></div></li>`;
}

function renderDay(st, cal, I) {
    const dt = C.fromIdx(cal, I); const dk = C.dkey(dt);
    const fest = C.festivalsOnDay(cal, I); const evs = C.eventsOnDay(cal, st, I);
    const tsv = st.trackers.filter((t) => !t.ended || t.type === 'pregnancy').map((t) => C.trackerStatus(cal, st, t, I)).filter(Boolean);
    const diary = st.diary[dk] || [];
    return `<div class="wcal-day"><div class="wcal-day-h">${esc(C.fmtDate(cal, dt))}${C.weekdayName(cal, I) ? ` · ${esc(C.weekdayName(cal, I))}` : ''}</div>
        ${fest.length ? `<div class="wcal-fest">🎉 ${fest.map(esc).join('、')}</div>` : ''}
        ${tsv.length ? `<div class="wcal-ts">${tsv.map((x) => `<div>• ${esc(x)}</div>`).join('')}</div>` : ''}
        <ul class="wcal-list">${evs.map((e) => eventItem(cal, e, I)).join('') || '<li class="muted">这天没有事件</li>'}</ul>
        <div class="wcal-diary"><div class="wcal-sec">日记</div>${diary.length ? diary.map((t) => `<div class="wcal-dline">${esc(t)}</div>`).join('') : '<div class="muted">没有日记</div>'}</div>
        <div class="wcal-row"><button data-act="addEv" data-day="${I}">＋事件</button><button data-act="editDiary" data-key="${esc(dk)}">编辑日记</button><button data-act="setToday" data-day="${I}">设为当前日期</button></div></div>`;
}

function upcomingList(st, cal, limit, days = 60) {
    if (!st.date) return [];
    const T = C.toIdx(cal, st.date); const out = [];
    for (const e of st.events) {
        if (!e.date || ((e.kind === 'promise' || e.kind === 'deadline') && e.done)) continue;
        const oc = C.eventOccurrence(cal, e, T);
        if (oc - T >= 0 && oc - T <= days) out.push({ left: oc - T, html: eventItem(cal, e, oc) });
        else if (!e.yearly && oc < T && (e.kind === 'promise' || e.kind === 'deadline')) out.push({ left: oc - T, html: eventItem(cal, e, oc) });
    }
    for (let i = 0; i <= Math.min(days, 30); i++) for (const f of C.festivalsOnDay(cal, T + i)) out.push({ left: i, html: `<li class="wcal-item"><div class="wcal-it-main"><span class="tag k-fest">节日</span><b>${esc(f)}</b> <span class="muted">${esc(C.fmtDate(cal, C.fromIdx(cal, T + i), { withEra: false }))}</span></div></li>` });
    out.sort((a, b) => a.left - b.left);
    return out.slice(0, limit).map((x) => x.html.replace('<div class="wcal-it-main">', `<div class="wcal-it-main"><span class="left">${x.left < 0 ? `过期${-x.left}天` : x.left === 0 ? '今天' : `${x.left}天后`}</span>`));
}
function renderUpcoming(st, cal, limit) {
    const l = upcomingList(st, cal, limit);
    return `<div class="wcal-sec">即将发生</div><ul class="wcal-list">${l.join('') || '<li class="muted">暂无</li>'}</ul>`;
}

function renderEventsTab(st, cal) {
    const T = st.date ? C.toIdx(cal, st.date) : 0;
    const all = st.events.slice().sort((a, b) => C.eventOccurrence(cal, a, T) - C.eventOccurrence(cal, b, T));
    return `<div class="wcal-row"><button data-act="addEv">＋新事件</button></div>${renderUpcoming(st, cal, 30)}
        <div class="wcal-sec">全部事件（${all.length}）</div><ul class="wcal-list">${all.map((e) => eventItem(cal, e, e.yearly ? C.eventOccurrence(cal, e, T) : null)).join('') || '<li class="muted">暂无</li>'}</ul>`;
}

function renderTrackersTab(st, cal) {
    const T = st.date ? C.toIdx(cal, st.date) : null;
    const name = { period: '经期', pregnancy: '孕期', custom: '自定义' };
    const items = st.trackers.map((t) => `<li class="wcal-item ${t.ended ? 'done' : ''}"><div class="wcal-it-main"><span class="tag k-${t.type}">${name[t.type]}</span><b>${esc(t.who || t.name || '')}</b>
        <div>${esc(T != null ? C.trackerStatus(cal, st, t, T) : '（故事日期未定）')}</div>${t.note ? `<div class="muted">${esc(t.note)}</div>` : ''}</div>
        <div class="wcal-it-act"><button data-act="editTr" data-id="${esc(t.id)}">改</button><button data-act="delTr" data-id="${esc(t.id)}">删</button></div></li>`).join('');
    return `<div class="wcal-row"><button data-act="addTr" data-type="period">＋经期</button><button data-act="addTr" data-type="pregnancy">＋孕期</button><button data-act="addTr" data-type="custom">＋自定义周期</button></div>
        <ul class="wcal-list">${items || '<li class="muted">还没有追踪项。也可以让模型在剧情里通过标记自动添加。</li>'}</ul>`;
}

function renderDiaryTab(st, cal) {
    const keys = Object.keys(st.diary).map((k) => [k, C.keyToDate(k)]).filter((x) => x[1]).sort((a, b) => C.toIdx(cal, b[1]) - C.toIdx(cal, a[1]));
    return `<div class="wcal-row"><button data-act="editDiary" data-key="${st.date ? esc(C.dkey(st.date)) : ''}">编辑今天的日记</button></div>` + (keys.map(([k, dt]) => `<div class="wcal-dblock"><div class="wcal-day-h"><a data-act="gotoDay" data-key="${esc(k)}">${esc(C.fmtDate(cal, dt))}</a> <button data-act="editDiary" data-key="${esc(k)}">改</button></div>${st.diary[k].map((t) => `<div class="wcal-dline">${esc(t)}</div>`).join('')}</div>`).join('') || '<div class="muted">还没有日记。模型回复时可在标记里附 "diary"。</div>');
}

function renderCalendarTab(st) {
    const cal = st.cal || C.defaultGregorian();
    const months = cal.type === 'custom' ? cal.months.map((x) => `${x.name},${x.days}`).join('\n') : '';
    const fest = (cal.festivals || []).map((f) => `${f.name},${f.m},${f.d}${f.y != null ? `,${f.y}` : ''}`).join('\n');
    const seasons = (cal.seasons || []).map((s) => `${s.name}:${s.months.join(',')}`).join('\n');
    return `<div class="wcal-form">
        ${st.cal ? '' : '<div class="muted">历法还没定：启用后模型会在下一次回复里根据角色卡/世界书确定；也可以在这里手动保存。</div>'}
        <label>类型 <select name="type"><option value="gregorian" ${cal.type === 'gregorian' ? 'selected' : ''}>公历</option><option value="custom" ${cal.type === 'custom' ? 'selected' : ''}>自定义</option></select></label>
        <label>纪年名（可空，如 公元 / 永和 / 星历）<input name="era" value="${esc(cal.era || '')}"></label>
        <label class="only-custom">月份（每行：月名,天数）<textarea name="months" rows="6" placeholder="霜月,30&#10;炎月,31">${esc(months)}</textarea></label>
        <label>星期名（逗号分隔，可空；公历留空用周日…周六）<input name="weekdays" value="${esc((cal.weekdays || []).join(','))}"></label>
        <label class="only-custom">星期偏移（整数，调整某天对应星期几）<input name="weekOffset" type="number" value="${esc(cal.weekOffset || 0)}"></label>
        <label class="only-greg"><input type="checkbox" name="lunar" ${cal.lunar !== false ? 'checked' : ''}> 显示农历节日（春节、中秋等，由浏览器农历换算）</label>
        <label>节日（每行：名称,月,日[,仅某年]）<textarea name="festivals" rows="6">${esc(fest)}</textarea></label>
        <label>季节（每行：季节名:月份序号，可空=自动）<textarea name="seasons" rows="3" placeholder="春:1,2,3">${esc(seasons)}</textarea></label>
        <div class="wcal-row"><button data-act="saveCal">保存历法</button><button data-act="resetCal">交给模型重新确定</button></div></div>`;
}

function renderModal() {
    const wrap = document.getElementById('wcal_modal'); if (!wrap) return;
    const panel = wrap.querySelector('.wcal-panel');
    const st = current || C.emptyState(); const cal = C.calOf(st);
    let body = '';
    if (tab === 'cal') body = renderCalTab(st, cal);
    else if (tab === 'events') body = renderEventsTab(st, cal);
    else if (tab === 'trackers') body = renderTrackersTab(st, cal);
    else if (tab === 'diary') body = renderDiaryTab(st, cal);
    else body = renderCalendarTab(st);
    const scroll = panel.querySelector('.wcal-body')?.scrollTop || 0;
    panel.innerHTML = header(st, cal) + `<div class="wcal-body">${body}</div><div class="wcal-sheet" hidden></div>`;
    panel.querySelector('.wcal-body').scrollTop = scroll;
    const typeSel = panel.querySelector('select[name="type"]');
    if (typeSel) { const upd = () => panel.querySelector('.wcal-form').dataset.type = typeSel.value; typeSel.addEventListener('change', upd); upd(); }
    panel.onclick = onPanelClick;
    panel.querySelector('[data-act="toggle"]')?.addEventListener('change', (e) => {
        const m = meta(true); m.enabled = e.target.checked; saveMeta(); recompute();
    });
}

function findEv(id) { return current?.events.find((e) => e.id === id); }
function findTr(id) { return current?.trackers.find((t) => t.id === id); }
const rid = (p) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function onPanelClick(e) {
    const el = e.target.closest('[data-act],[data-tab],[data-day]');
    if (!el || !e.currentTarget.contains(el)) return;
    if (el.closest('.wcal-sheet') && !el.dataset.act) return;
    const st = current || C.emptyState(); const cal = C.calOf(st);
    if (el.dataset.tab) { tab = el.dataset.tab; renderModal(); return; }
    const act = el.dataset.act;
    if (!act && el.dataset.day != null) { selDay = Number(el.dataset.day); renderModal(); return; }
    const mc = C.monthsCount(cal);
    switch (act) {
        case 'close': closeModal(); break;
        case 'prevM': viewYM.m--; if (viewYM.m < 1) { viewYM.m = mc; viewYM.y--; } renderModal(); break;
        case 'nextM': viewYM.m++; if (viewYM.m > mc) { viewYM.m = 1; viewYM.y++; } renderModal(); break;
        case 'prevY': viewYM.y--; renderModal(); break;
        case 'nextY': viewYM.y++; renderModal(); break;
        case 'today': if (st.date) { viewYM = { y: st.date.y, m: st.date.m }; selDay = C.toIdx(cal, st.date); } renderModal(); break;
        case 'gotoDay': { const d = C.keyToDate(el.dataset.key); if (d) { viewYM = { y: d.y, m: d.m }; selDay = C.toIdx(cal, d); tab = 'cal'; renderModal(); } break; }
        case 'setToday': commit({ op: 'setNow', date: C.fromIdx(cal, Number(el.dataset.day)), time: st.time }); break;
        case 'editNow': editNowForm(st, cal); break;
        case 'addEv': eventForm(st, cal, null, el.dataset.day != null ? Number(el.dataset.day) : null); break;
        case 'editEv': eventForm(st, cal, findEv(el.dataset.id)); break;
        case 'delEv': if (confirm('删除这个事件？')) commit({ op: 'deleteEvent', id: el.dataset.id }); break;
        case 'doneEv': { const ev = findEv(el.dataset.id); if (ev) commit({ op: 'upsertEvent', ev: { ...ev, done: !ev.done } }); break; }
        case 'addTr': trackerForm(st, cal, null, el.dataset.type); break;
        case 'editTr': trackerForm(st, cal, findTr(el.dataset.id)); break;
        case 'delTr': if (confirm('删除这个追踪项？')) commit({ op: 'deleteTracker', id: el.dataset.id }); break;
        case 'editDiary': diaryForm(st, cal, el.dataset.key || (st.date ? C.dkey(st.date) : '')); break;
        case 'saveCal': saveCalForm(); break;
        case 'resetCal': if (confirm('清空历法，让模型在下一次回复里重新确定？（日期会保留数字）')) commit({ op: 'setCal', cal: null }); break;
        case 'sheetCancel': hideSheet(); break;
        default: break;
    }
}

// ───────── 表单（弹窗里的底部浮层） ─────────
function sheet() { return document.querySelector('#wcal_modal .wcal-sheet'); }
function hideSheet() { const s = sheet(); if (s) { s.hidden = true; s.innerHTML = ''; } }
function showSheet(title, fieldsHtml, onSave) {
    const s = sheet(); if (!s) return;
    s.hidden = false;
    s.innerHTML = `<div class="wcal-sheet-in"><div class="wcal-day-h">${esc(title)}</div><div class="wcal-form">${fieldsHtml}</div>
        <div class="wcal-row"><button class="primary" data-sheet="save">保存</button><button data-act="sheetCancel">取消</button></div></div>`;
    s.querySelector('[data-sheet="save"]').addEventListener('click', (ev) => {
        ev.stopPropagation();
        const get = (n) => s.querySelector(`[name="${n}"]`);
        try { if (onSave(get) !== false) hideSheet(); } catch (err) { toastr?.error?.(String(err.message || err)); }
    });
    s.querySelector('input,textarea,select')?.focus({ preventScroll: true });
}
const fdate = (cal, dt) => (dt ? `${dt.y}-${dt.m}-${dt.d}` : '');
function needDate(cal, st, v, label = '日期') {
    const p = C.parseDateTime(cal, v, st);
    if (!p?.date) throw new Error(`${label}格式不对，用「年-月-日」，月份写序号`);
    return p;
}

function editNowForm(st, cal) {
    showSheet('当前故事时间', `
        <label>日期（年-月-日，月份写序号）<input name="date" value="${esc(fdate(cal, st.date))}" placeholder="1024-3-5"></label>
        <label>时间（时:分，可空）<input name="time" value="${esc(st.time != null ? C.fmtTime(st.time) : '')}" placeholder="14:30"></label>
        <label>时段（可空=按时间自动）<input name="tod" value="${esc(st.tod)}" placeholder="清晨/上午/…/深夜"></label>
        <label>季节（可空=按月份自动）<input name="season" value="${esc(st.season)}"></label>
        <label>天气<input name="weather" value="${esc(st.weather)}"></label>`, (g) => {
        const p = needDate(cal, st, g('date').value);
        const tv = g('time').value.trim(); const t = tv ? C.parseTime(tv) : null;
        if (tv && t == null) throw new Error('时间格式不对，用 时:分');
        commit({ op: 'setNow', date: p.date, time: t, tod: g('tod').value.trim() });
        commit({ op: 'setMeta', season: g('season').value.trim(), weather: g('weather').value.trim() });
    });
}

function eventForm(st, cal, ev, dayIdx) {
    const d = ev?.date || (dayIdx != null ? C.fromIdx(cal, dayIdx) : st.date);
    const kinds = [['event', '事件'], ['promise', '约定'], ['deadline', '截止'], ['birthday', '生日'], ['anniversary', '纪念日']];
    showSheet(ev ? '编辑事件' : '新事件', `
        <label>标题<input name="title" value="${esc(ev?.title || '')}"></label>
        <label>日期（年-月-日）<input name="date" value="${esc(fdate(cal, d))}"></label>
        <label>类型<select name="kind">${kinds.map(([k, n]) => `<option value="${k}" ${(ev?.kind || 'event') === k ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        <label><input type="checkbox" name="yearly" ${ev?.yearly ? 'checked' : ''}> 每年重复（生日/纪念日默认勾选）</label>
        <label>提前几天提醒模型（约定/截止用，可空=默认）<input name="remind" type="number" min="0" value="${esc(ev?.remind ?? '')}"></label>
        <label>备注<textarea name="note" rows="2">${esc(ev?.note || '')}</textarea></label>
        ${ev && (ev.kind === 'promise' || ev.kind === 'deadline') ? `<label><input type="checkbox" name="done" ${ev.done ? 'checked' : ''}> 已完成</label>` : ''}`, (g) => {
        const title = g('title').value.trim(); if (!title) throw new Error('标题不能空');
        const p = needDate(cal, st, g('date').value);
        const kind = g('kind').value;
        const yearly = g('yearly').checked || (!ev && (kind === 'birthday' || kind === 'anniversary'));
        const rv = g('remind').value.trim();
        commit({ op: 'upsertEvent', ev: { id: ev?.id || rid('u'), title, date: p.date, kind, yearly, remind: rv === '' ? null : Math.max(0, parseInt(rv, 10) || 0), note: g('note').value.trim(), done: g('done') ? g('done').checked : !!ev?.done } });
    });
}

function trackerForm(st, cal, tr, type) {
    type = tr?.type || type;
    const t = tr || {};
    let f = `<label>角色<input name="who" value="${esc(t.who || '')}"></label>`;
    if (type === 'period') f += `<label>上次经期开始日（年-月-日）<input name="start" value="${esc(fdate(cal, t.start || st.date))}"></label>
        <label>周期天数<input name="cycle" type="number" min="15" value="${esc(t.cycle || 28)}"></label><label>经期天数<input name="length" type="number" min="1" value="${esc(t.length || 5)}"></label>`;
    else if (type === 'pregnancy') f += `<label>按什么算<select name="basis"><option value="conceived" ${!t.due ? 'selected' : ''}>受孕日</option><option value="due" ${t.due ? 'selected' : ''}>预产期</option></select></label>
        <label>日期（年-月-日）<input name="pdate" value="${esc(fdate(cal, t.due || t.conceived || st.date))}"></label>`;
    else f += `<label>名称<input name="name" value="${esc(t.name || '')}" placeholder="如：满月、发薪日、魔力潮汐"></label>
        <label>起始日（年-月-日）<input name="start" value="${esc(fdate(cal, t.start || st.date))}"></label>
        <label>间隔天数<input name="interval" type="number" min="1" value="${esc(t.interval || 30)}"></label><label>每次持续天数<input name="duration" type="number" min="1" value="${esc(t.duration || 1)}"></label>`;
    f += `<label>备注<input name="note" value="${esc(t.note || '')}"></label><label><input type="checkbox" name="ended" ${t.ended ? 'checked' : ''}> 已结束</label>`;
    const title = { period: '经期', pregnancy: '孕期', custom: '自定义周期' }[type];
    showSheet(`${tr ? '编辑' : '新建'}${title}追踪`, f, (g) => {
        const out = { ...C.clone(t), id: t.id || rid('ut'), type, who: g('who').value.trim(), note: g('note').value.trim(), ended: g('ended').checked };
        if (!out.ended) delete out.endDate; else if (!out.endDate) out.endDate = st.date;
        if (type === 'period') {
            if (!out.who) throw new Error('请填角色');
            out.start = needDate(cal, st, g('start').value).date; out.cycle = Math.max(15, +g('cycle').value || 28); out.length = Math.max(1, +g('length').value || 5);
        } else if (type === 'pregnancy') {
            if (!out.who) throw new Error('请填角色');
            const d = needDate(cal, st, g('pdate').value).date; delete out.due; delete out.conceived; out[g('basis').value] = d;
        } else {
            out.name = g('name').value.trim(); if (!out.name) throw new Error('请填名称');
            out.start = needDate(cal, st, g('start').value).date; out.interval = Math.max(1, +g('interval').value || 30); out.duration = Math.max(1, +g('duration').value || 1);
        }
        commit({ op: 'upsertTracker', tr: out });
    });
}

function diaryForm(st, cal, key) {
    const dt = C.keyToDate(key);
    if (!dt) { toastr?.info?.('故事日期还没定'); return; }
    showSheet(`日记 · ${C.fmtDate(cal, dt)}`, `<label>每行一条<textarea name="d" rows="8">${esc((st.diary[key] || []).join('\n'))}</textarea></label>`, (g) => {
        commit({ op: 'setDiary', key, entries: g('d').value.split('\n').map((x) => x.trim()).filter(Boolean) });
    });
}

function saveCalForm() {
    const f = document.querySelector('#wcal_modal .wcal-form'); if (!f) return;
    const v = (n) => f.querySelector(`[name="${n}"]`);
    const type = v('type').value;
    const cal = { type, era: v('era').value.trim(), weekdays: v('weekdays').value.split(/[,，、\s]+/).map((x) => x.trim()).filter(Boolean), weekOffset: parseInt(v('weekOffset').value, 10) || 0, lunar: v('lunar').checked };
    if (type === 'custom') {
        cal.months = v('months').value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const [n, d] = l.split(/[,，\s]+/); return { name: n, days: parseInt(d, 10) || 30 }; });
        if (!cal.months.length) { toastr?.error?.('自定义历法至少要一个月'); return; }
    }
    cal.festivals = v('festivals').value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const [name, m, d, y] = l.split(/[,，]+/).map((x) => x.trim()); return { name, m: +m, d: +d, ...(y ? { y: +y, once: true } : {}) }; }).filter((x) => x.name && x.m && x.d);
    cal.seasons = v('seasons').value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const [n, ms] = l.split(/[:：]/); return { name: (n || '').trim(), months: (ms || '').split(/[,，\s]+/).map((x) => parseInt(x, 10)).filter(Number.isFinite) }; });
    commit({ op: 'setCal', cal });
    toastr?.success?.('历法已保存');
}

// ───────── 扩展设置面板 ─────────
function renderSettings() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host || document.getElementById('wcal_settings')) return;
    const s = settings();
    const div = document.createElement('div');
    div.id = 'wcal_settings';
    div.innerHTML = `<div class="inline-drawer"><div class="inline-drawer-toggle inline-drawer-header"><b>世界日历</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
      <div class="inline-drawer-content">
        <label class="checkbox_label"><input type="checkbox" data-k="enabled"> 总开关（关掉后不注入、不解析，悬浮球隐藏；标记照样隐藏）</label>
        <label class="checkbox_label"><input type="checkbox" data-k="showBall"> 显示悬浮球</label>
        <label class="checkbox_label"><input type="checkbox" data-k="defaultOn"> 新聊天默认启用（否则每个聊天在悬浮球里单独开）</label>
        <label class="checkbox_label"><input type="checkbox" data-k="keepLastMarker"> 发给模型的历史里保留最近一条标记作格式示范</label>
        <label>注入近期事件条数 <input class="text_pole" type="number" min="0" max="30" data-k="recent"></label>
        <label>「即将到来」看多少天 <input class="text_pole" type="number" min="0" max="365" data-k="upcomingDays"></label>
        <label>约定默认提前提醒天数 <input class="text_pole" type="number" min="0" max="60" data-k="remindDays"></label>
        <label>节日提前提示天数 <input class="text_pole" type="number" min="0" max="60" data-k="festDays"></label>
        <label>注入最近日记条数 <input class="text_pole" type="number" min="0" max="20" data-k="diary"></label>
        <label>注入深度（0=最末尾，1=倒数第一条消息前）<input class="text_pole" type="number" min="0" max="20" data-k="depth"></label>
        <small>v${VERSION}。日历按聊天存储；点页面上的日历悬浮球打开。</small>
      </div></div>`;
    host.appendChild(div);
    div.querySelectorAll('[data-k]').forEach((inp) => {
        const k = inp.dataset.k;
        if (inp.type === 'checkbox') inp.checked = !!s[k]; else inp.value = s[k];
        inp.addEventListener('change', () => {
            s[k] = inp.type === 'checkbox' ? inp.checked : Math.max(0, parseInt(inp.value, 10) || 0);
            saveSettings(); recompute({ save: false });
        });
    });
}

// ───────── 事件 ─────────
function onChatChanged() {
    current = null; selDay = null;
    closeModal();
    const m = meta(false);
    if (!m && settings().defaultOn && hasChat()) meta(true);
    recompute({ save: false });
}

async function init() {
    settings();
    const c = ctx();
    const hooked = installFormatterHook();
    if (!hooked) console.warn(LOG, '没有 messageFormatter，标记可能会显示出来');
    const et = c.eventTypes || c.event_types;
    const on = (name, fn) => { if (et[name]) c.eventSource.on(et[name], fn); };
    on('CHAT_CHANGED', onChatChanged);
    for (const n of ['MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED', 'MORE_MESSAGES_LOADED', 'GENERATION_ENDED', 'GENERATION_STOPPED']) on(n, () => scheduleRecompute());
    on('GENERATION_STARTED', () => updatePrompt());
    renderSettings();
    rerenderMarked();
    onChatChanged();
    console.log(LOG, `v${VERSION} 已加载`);
}

if (globalThis.SillyTavern?.getContext) {
    const start = () => init().catch((e) => console.error(LOG, '初始化失败', e));
    if (globalThis.jQuery) jQuery(start); else start();
}
