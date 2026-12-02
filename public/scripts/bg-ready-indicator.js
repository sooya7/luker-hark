// [hark 2026-12-01] Background-ready indicator for server-side generation.
//
// iOS freezes the page as soon as it goes to the background. Memory-graph
// recall and prompt assembly run in the browser, and the generate request
// body has to be fully uploaded before the server owns the job. This module
// shows a small status bar so the user knows when it is safe to switch away:
//
//   preparing/recall  -> "记忆召回中，别切出去"
//   uploading         -> "正在上传到服务器，别切出去"
//   ready             -> "已交给服务器，可以切出去了" (only when recall is done
//                        AND the server answered the generate POST with 200 +
//                        x-luker-generation-id for a request carrying
//                        luker_generation.persist_target)
//
// Signals:
//   - eventSource GENERATION_STARTED / *_WORLD_INFO_SCAN / ENDED / STOPPED
//     (AFTER_WORLD_INFO_SCAN is where memory-graph runs recall; we register
//     one listener with the highest priority and one with the lowest, so the
//     low-priority one fires only after every recall hook finished).
//   - window CustomEvent 'luker:bg-handoff' dispatched by ws-delivery.js
//     proxiedFetch: phase uploading / accepted / rejected / failed.

const EVT = 'luker:bg-handoff';
const PERSIST_TYPES = new Set(['normal', 'regenerate']);
const SHOW_TYPES = new Set(['normal', 'regenerate', 'swipe', 'continue', 'impersonate']);
const STUCK_MS = 10 * 60 * 1000;

export const TEXT = {
    preparing: '准备中，别切出去…',
    recall: '记忆召回中，别切出去…',
    building: '召回完成，正在组装并发送请求，别切出去…',
    uploading: '正在上传到服务器，别切出去…',
    waitRecall: '服务器已收到，等记忆召回收尾，别切出去…',
    ready: '已交给服务器，可以切出去了',
    readyToast: '已交给服务器，可以切出去了',
    notPersisted: '这次不走服务端托管，生成完之前别切出去',
    failed: '上传没成功，别切出去，留在这里等结果或重试',
};

/**
 * Pure state machine (unit-testable, no DOM).
 * @param {object} [hooks]
 * @param {(view: {phase:string,text:string,tone:string}|null) => void} [hooks.render]
 * @param {(text: string) => void} [hooks.toast]
 * @param {() => number} [hooks.now]
 */
export function createBgReadyState(hooks = {}) {
    const render = hooks.render || (() => {});
    const toast = hooks.toast || (() => {});
    const now = hooks.now || (() => Date.now());
    const s = {
        active: false,
        type: '',
        persistable: false,
        recallPending: 0,
        recallDone: false,
        uploading: new Set(),
        accepted: false,
        readyShown: false,
        failed: false,
        startedAt: 0,
        plainUpload: false,
    };

    function view() {
        if (!s.active) return null;
        if (s.failed && !s.accepted) return { phase: 'failed', text: TEXT.failed, tone: 'error' };
        if (s.accepted && s.recallDone) return { phase: 'ready', text: TEXT.ready, tone: 'ok' };
        if (s.accepted) return { phase: 'waitRecall', text: TEXT.waitRecall, tone: 'busy' };
        if (s.uploading.size > 0) return { phase: 'uploading', text: TEXT.uploading, tone: 'busy' };
        if (s.recallPending > 0) return { phase: 'recall', text: TEXT.recall, tone: 'busy' };
        if (s.recallDone && s.persistable && s.plainUpload) return { phase: 'building', text: '召回完成，其他插件还在请求模型，别切出去…', tone: 'busy' };
        if (s.recallDone && !s.persistable) return { phase: 'notPersisted', text: TEXT.notPersisted, tone: 'warn' };
        if (s.recallDone) return { phase: 'building', text: TEXT.building, tone: 'busy' };
        return { phase: 'preparing', text: TEXT.preparing, tone: 'busy' };
    }

    function update() {
        const v = view();
        if (v && v.phase === 'ready' && !s.readyShown) {
            s.readyShown = true;
            try { toast(TEXT.readyToast); } catch { /* ignore */ }
        }
        render(v);
        return v;
    }

    function reset() {
        s.active = false;
        s.type = '';
        s.persistable = false;
        s.recallPending = 0;
        s.recallDone = false;
        s.uploading.clear();
        s.accepted = false;
        s.readyShown = false;
        s.failed = false;
        s.startedAt = 0;
        s.plainUpload = false;
    }

    return {
        state: s,
        view,
        onGenerationStarted(type, dryRun) {
            const t = String(type || 'normal').toLowerCase();
            if (dryRun || !SHOW_TYPES.has(t)) return update();
            // [hark fix1] tool-call rounds re-fire GENERATION_STARTED; once the
            // server has the job, never fall back to the orange bar.
            if (s.active && s.accepted && now() - s.startedAt < STUCK_MS) return update();
            reset();
            s.active = true;
            s.type = t;
            s.persistable = PERSIST_TYPES.has(t);
            s.startedAt = now();
            return update();
        },
        onRecallStart(payload) {
            if (!s.active || payload?.dryRun === true) return view();
            s.recallPending += 1;
            return update();
        },
        onRecallEnd(payload) {
            if (!s.active || payload?.dryRun === true) return view();
            s.recallPending = Math.max(0, s.recallPending - 1);
            if (s.recallPending === 0) s.recallDone = true;
            return update();
        },
        onHandoff(detail) {
            try { console.info('[hark bg-ready]', detail && detail.phase, 'persist=' + Boolean(detail && detail.persist), 'transient=' + Boolean(detail && detail.transient)); } catch { /* ignore */ }
            if (s.active && detail && !detail.persist && !detail.transient && detail.phase === 'uploading' && !s.accepted) {
                s.plainUpload = true; // [hark fix1] another extension's own browser-side model call
                return update();
            }
            if (!s.active || !detail || !detail.persist || detail.transient) return view();
            const id = String(detail.requestId || '');
            switch (detail.phase) {
                case 'uploading':
                    s.uploading.add(id);
                    s.failed = false;
                    // The request body is only built after every WI hook
                    // (recall) returned, so an upload with no recall seen
                    // means this generation had no recall step.
                    if (s.recallPending === 0) s.recallDone = true;
                    break;
                case 'accepted':
                    s.uploading.delete(id);
                    s.accepted = true;
                    s.failed = false;
                    break;
                case 'rejected':
                case 'failed':
                    s.uploading.delete(id);
                    if (!s.accepted) s.failed = true;
                    break;
                default:
                    return view();
            }
            return update();
        },
        onGenerationFinished() {
            reset();
            return update();
        },
        tick() {
            if (s.active && now() - s.startedAt > STUCK_MS && !s.accepted) {
                reset();
                return update();
            }
            return view();
        },
    };
}

function ensureStyle(doc) {
    if (doc.getElementById('hark-bg-ready-style')) return;
    const style = doc.createElement('style');
    style.id = 'hark-bg-ready-style';
    style.textContent = `
#hark-bg-ready{position:fixed;left:50%;transform:translateX(-50%);top:calc(env(safe-area-inset-top,0px) + 6px);z-index:40000;
max-width:92vw;padding:6px 14px;border-radius:16px;font-size:13px;line-height:1.4;color:#fff;pointer-events:none;
box-shadow:0 2px 10px rgba(0,0,0,.35);transition:opacity .25s;opacity:0;display:flex;align-items:center;gap:6px;white-space:normal;text-align:center}
#hark-bg-ready.show{opacity:.96}
#hark-bg-ready[data-tone=busy]{background:#b45309}
#hark-bg-ready[data-tone=ok]{background:#15803d}
#hark-bg-ready[data-tone=warn]{background:#6b7280}
#hark-bg-ready[data-tone=error]{background:#b91c1c}
#hark-bg-ready .dot{width:8px;height:8px;border-radius:50%;background:#fff;flex:none}
#hark-bg-ready[data-tone=busy] .dot{animation:harkBgPulse 1s ease-in-out infinite}
@keyframes harkBgPulse{0%,100%{opacity:.25}50%{opacity:1}}`;
    doc.head.appendChild(style);
}

/**
 * Wire the state machine to the page.
 * @param {{eventSource:any, event_types:any, toastr?:any, win?:Window}} deps
 */
export function initBgReadyIndicator({ eventSource, event_types, toastr = globalThis.toastr, win = window } = {}) {
    if (!eventSource || !event_types || win.__harkBgReadyInstalled) return null;
    win.__harkBgReadyInstalled = true;
    const doc = win.document;
    let el = null;
    let hideTimer = null;

    function render(v) {
        if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
        if (!v) {
            if (el) {
                const node = el;
                // Keep the green "ready" bar a moment so it is not missed.
                const delay = node.dataset.tone === 'ok' ? 2500 : 0;
                hideTimer = setTimeout(() => { node.classList.remove('show'); }, delay);
            }
            return;
        }
        // [hark fix2 20261202] green "ready" bar shows ~3s then hides; it does not wait for the generation to end.
        if (v.tone === 'ok' && el && el.dataset.tone === 'ok') {
            if (el.dataset.okDone === '1') { el.classList.remove('show'); return; }
            if (el.classList.contains('show')) { hideTimer = setTimeout(() => { el.dataset.okDone = '1'; el.classList.remove('show'); }, 3000); return; }
        }
        ensureStyle(doc);
        if (!el) {
            el = doc.createElement('div');
            el.id = 'hark-bg-ready';
            el.setAttribute('role', 'status');
            el.setAttribute('aria-live', 'polite');
            el.innerHTML = '<span class="dot"></span><span class="txt"></span>';
            doc.body.appendChild(el);
        }
        if (v.tone !== 'ok' || el.dataset.tone !== 'ok') delete el.dataset.okDone;
        el.dataset.tone = v.tone;
        el.dataset.phase = v.phase;
        el.querySelector('.txt').textContent = v.text;
        el.classList.add('show');
        if (v.tone === 'ok') {
            const node = el;
            hideTimer = setTimeout(() => { node.dataset.okDone = '1'; node.classList.remove('show'); }, 3000);
        }
    }

    const sm = createBgReadyState({
        render,
        toast: (text) => { try { toastr?.success?.(text, '', { timeOut: 4000 }); } catch { /* ignore */ } },
    });

    const HI = { priority: 1e9, source: 'hark-bg-ready' };
    const LO = { priority: -1e9, source: 'hark-bg-ready' };
    const safe = fn => (...args) => { try { fn(...args); } catch (err) { console.warn('[bg-ready] handler failed', err); } };

    eventSource.on(event_types.GENERATION_STARTED, safe((type, _params, dryRun) => sm.onGenerationStarted(type, dryRun)), HI);
    if (event_types.GENERATION_AFTER_WORLD_INFO_SCAN) {
        eventSource.on(event_types.GENERATION_AFTER_WORLD_INFO_SCAN, safe(p => sm.onRecallStart(p)), HI);
        eventSource.on(event_types.GENERATION_AFTER_WORLD_INFO_SCAN, safe(p => sm.onRecallEnd(p)), LO);
    }
    for (const ev of [event_types.GENERATION_ENDED, event_types.GENERATION_STOPPED]) {
        if (ev) eventSource.on(ev, safe(() => sm.onGenerationFinished()), LO);
    }
    win.addEventListener(EVT, safe(e => sm.onHandoff(e?.detail)));
    setInterval(safe(() => sm.tick()), 30000);
    return sm;
}
