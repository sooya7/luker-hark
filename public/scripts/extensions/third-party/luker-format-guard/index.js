// 格式守卫（Luker Format Guard）
// 回复生成完之后，检查固定格式块（<options>…</options> 这类成对标签）齐不齐。
// 缺了就在那条回复下面提示；可以让模型只把缺的那一块补上，正文不动。
//
// 哪些块要查：默认看这个聊天最近 5 条回复里出现了 4 次以上的块；
// 也可以在「扩展 › 格式守卫 › 设置当前聊天的格式」里，从预设 / 世界书里列出来的块中自己选、自己排顺序。
// 不改酒馆本体的文件。

import * as core from './core.js';

const MODULE = 'formatGuard';
const VERSION = '1.2.0';
const LOG = '[格式守卫]';
const TEST = globalThis.__lkfgTest || {};
const SETTLE_MS = Number(TEST.settleMs ?? 800); // 回复出完后等这么久再查：别的插件（MVU、记忆）可能还在往这条回复里写东西
const REPAIR_TIMEOUT_MS = Number(TEST.repairTimeoutMs ?? 180000);
const MIN_LEN = 200; // 比这还短的回复不查，也不拿来当参考
const CHECK_TYPES = new Set(['normal', 'regenerate', 'swipe', 'continue']);
const MODE_LABEL = { fix: '检测并补', notify: '只提示', off: '不管' };
const BODY_LABEL = '正文';
const CURRENT_PRESET = '@current'; // 设置里的“当前正在用的预设”

const DEFAULTS = Object.freeze({
    enabled: true,
    tidy: true, // 本地整理：去重复开头标签、删思考里漏出的模板代码
    notify: true,
    autoFix: false,
    profile: '',
    model: '', // 补块用的模型：空 = 连接配置里设的那个
    preset: '', // 补块套用的预设：空 = 不套；@current = 当前预设；其余 = 预设名
    prompt: '', // 补块提示词：空 = 用默认
    presets: {},
    chars: {},
    stats: { checked: 0, flagged: 0, repaired: 0, failed: 0 },
    log: [],
});

const ctx = () => globalThis.SillyTavern.getContext();

let generating = false;
let stoppedIndex = -1;
let selfWrite = false;
let sourceCache = null;
const timers = new Map();
const notes = new Map();
const busy = new Set();
const undo = new Map();

// ───────────────────────── 设置 ─────────────────────────

function settings() {
    const store = ctx().extensionSettings;
    let s = store[MODULE];
    if (!s || typeof s !== 'object') s = store[MODULE] = {};
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (s[k] === undefined || s[k] === null) s[k] = JSON.parse(JSON.stringify(v));
    }
    return s;
}

function save() {
    try { ctx().saveSettingsDebounced?.(); } catch (e) { console.warn(LOG, e); }
}

function presetKey() {
    return String(ctx().chatCompletionSettings?.preset_settings_openai || '');
}

function charKey() {
    const c = ctx();
    if (c.groupId) return 'group:' + c.groupId;
    return String(c.characters?.[c.characterId]?.avatar || '');
}

function scopes() {
    const s = settings();
    const pk = presetKey();
    const ck = charKey();
    return { s, pk, ck, preset: s.presets[pk] || null, char: s.chars[ck] || null };
}

// 角色卡上设的盖过预设上设的
function explicitModes() {
    const { preset, char } = scopes();
    return { ...(preset?.tags || {}), ...(char?.tags || {}) };
}

function manualOrder() {
    const order = scopes().char?.order;
    return Array.isArray(order) && order.length ? order : null;
}

function pushLog(entry) {
    const s = settings();
    s.log.push({ t: Date.now(), ...entry });
    if (s.log.length > 30) s.log.splice(0, s.log.length - 30);
}

// ───────────────────────── 分析 ─────────────────────────

function isReply(m) {
    return !!m && !m.is_user && typeof m.mes === 'string' && m.mes.length >= MIN_LEN && !m.extra?.type;
}

// index 之前最近几条 AI 回复（旧的在前）。自己补进去的块先拿掉：学的时候只看模型自己写了什么。
function historyBefore(index, max = 10) {
    const chat = ctx().chat;
    const out = [];
    for (let i = Math.min(index, chat.length) - 1; i >= 0 && out.length < max; i--) {
        const m = chat[i];
        if (!isReply(m)) continue;
        out.push(core.stripBlocks(m.mes, m.extra?.format_guard?.added));
    }
    return out.reverse();
}

function analyze(index) {
    const m = ctx().chat[index];
    const learned = core.learn(historyBefore(index));
    const explicit = explicitModes();
    const modes = core.resolveModes([...learned.auto, ...Object.keys(explicit)], { explicit, learned });
    return { learned, modes, d: core.detect(m?.mes ?? '', modes, learned) };
}

function lastUserBefore(index) {
    const chat = ctx().chat;
    for (let i = index - 1; i >= 0 && i >= index - 6; i--) {
        if (chat[i]?.is_user && typeof chat[i].mes === 'string') return chat[i].mes;
    }
    return '';
}

const fmtTags = (tags) => tags.map(t => `<${t}>`).join(' ');

function describe(missing, unclosed, truncated, cut = false) {
    const parts = [];
    if (missing.length) parts.push('缺少 ' + fmtTags(missing));
    if (unclosed.length) parts.push(fmtTags(unclosed) + (truncated ? ' 写到一半断了' : ' 没有结尾'));
    if (cut && !truncated) parts.push('回复像是没写完');
    return parts.join('；');
}

function noteData(a, text) {
    const { missing, unclosed, truncatedAt } = a.d;
    return { state: 'missing', missing, unclosed, truncated: truncatedAt >= 0, cut: core.looksCutOff(text), canFix: repairable(a).length > 0 };
}

function toast(kind, text) {
    try { globalThis.toastr?.[kind]?.(text, '格式守卫', { timeOut: kind === 'error' ? 8000 : 5000 }); } catch { /* 提示出不来不要紧 */ }
}

// ───────────────────────── 检查 ─────────────────────────

function schedule(index) {
    clearTimeout(timers.get(index));
    timers.set(index, setTimeout(() => {
        timers.delete(index);
        if (generating && index === ctx().chat.length - 1) return schedule(index); // 这一条还在出字（比如“继续”）
        check(index).catch(e => console.warn(LOG, e));
    }, SETTLE_MS));
}

// 能补的：整块缺的，加上“写到一半断在最后”的那一块。中间某个块没结尾的补不了，只能提示。
function repairable(a, onlyMode = '') {
    const { missing, truncatedAt, truncatedTag } = a.d;
    const list = [...missing];
    if (truncatedAt >= 0 && truncatedTag) list.unshift(truncatedTag);
    return list.filter(t => {
        const mode = a.modes.get(t)?.mode;
        return mode && mode !== 'off' && (!onlyMode || mode === onlyMode);
    });
}

// 不问就补的条件比“能补”严：
//   · 回复看着没写完（正文断在半句上，或者某个不归自动补管的块只写了一半）→ 不补，留给用户决定是继续还是重来
//   · 自动认出来的块，要在现在的预设 / 世界书里找得到定义才补（换了预设以后，旧预设的块不会被硬补回去）；
//     用户自己设成“检测并补”的不受这条限制
async function autoFixable(a, cut) {
    const { unclosed, truncatedAt, truncatedTag } = a.d;
    const cutBlockOk = truncatedAt >= 0 && a.modes.get(truncatedTag)?.mode === 'fix';
    if (unclosed.some(t => !(cutBlockOk && t === truncatedTag))) return [];
    if (cut && !cutBlockOk) return [];
    const tags = repairable(a, 'fix');
    if (!tags.length) return tags;
    const defs = await definitionsFor(tags);
    return tags.filter(t => defs[t] || a.modes.get(t)?.source === 'user');
}

async function check(index, { manual = false } = {}) {
    const s = settings();
    const m = ctx().chat[index];
    if (!isReply(m)) {
        if (manual) toast('info', '这一条不是 AI 回复，或者太短，没有检查。');
        return null;
    }
    if (!manual && (!s.enabled || index === stoppedIndex)) return null;
    if (busy.has(index)) return null;

    if (s.tidy !== false) {
        try {
            const t = core.tidy(m.mes);
            if (t.changes.length && t.text !== m.mes) {
                const before = m.mes;
                await writeMessage(index, t.text, []);
                undo.set(index, { swipeId: m.swipe_id, before, after: t.text });
                pushLog({ m: [], a: 'tidy', c: t.changes });
                if (s.notify) toast('info', '已整理：' + t.changes.join('；') + '。');
            }
        } catch (e) { console.warn(LOG, '整理失败', e); }
    }

    const a = analyze(index);
    const { missing, unclosed, truncatedAt } = a.d;
    s.stats.checked++;
    if (!missing.length && !unclosed.length) {
        removeNote(index);
        if (manual) {
            const watched = [...a.modes.values()].some(v => v.mode !== 'off');
            toast(watched ? 'success' : 'info', watched
                ? '这条回复的格式块是齐的。'
                : '这个聊天还没有可参考的格式：要先有 5 条回复，或者在「设置当前聊天的格式」里手动选。');
        }
        if (s.stats.checked % 20 === 0) save();
        return a;
    }

    s.stats.flagged++;
    const data = noteData(a, m.mes);
    const auto = !manual && s.autoFix ? await autoFixable(a, data.cut) : [];
    pushLog({ m: missing, u: unclosed, a: auto.length ? 'fix' : 'notify' });
    setNote(index, data);
    if (s.notify && !auto.length) toast('warning', '这条回复' + describe(missing, unclosed, truncatedAt >= 0, data.cut) + '。');
    save();
    if (auto.length) await repair(index, auto, { auto: true });
    return a;
}

// ───────────────────────── 补块 ─────────────────────────

function withTimeout(promise, ms, onTimeout = null) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            try { onTimeout?.(); } catch { /* 忽略 */ }
            reject(new Error('等了太久没有结果'));
        }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function presetNames() {
    try {
        const names = ctx().getPresetManager?.('openai')?.getAllPresets?.();
        if (Array.isArray(names)) return [...new Set(names.map(n => String(n || '').trim()).filter(Boolean))];
    } catch { /* 拿不到就当没有 */ }
    return [];
}

// 提示词里的 {{user}} {{char}} 等宏：只换系统提示词（用户自己写的那段），回复正文原样发
function withMacros(messages) {
    const sub = ctx().substituteParams;
    if (typeof sub !== 'function') return messages;
    return messages.map(m => (m.role === 'system' ? { ...m, content: String(sub(m.content) ?? m.content) } : m));
}


// 连接配置里某个字段名（连接管理器存的是 api / api-url / model 这类）
function profileByName(name) {
    const raw = ctx().extensionSettings?.connectionManager?.profiles;
    return (Array.isArray(raw) ? raw : []).find(p => p?.name === name) || null;
}

function sourceOf(s) {
    const prof = s.profile ? profileByName(s.profile) : null;
    if (prof?.api) return String(prof.api);
    return String(ctx().chatCompletionSettings?.chat_completion_source || 'custom');
}

function modelKey(source) {
    if (source === 'custom') return 'custom_model';
    if (source === 'openai') return 'openai_model';
    if (source === 'makersuite') return 'google_model';
    return `${source}_model`;
}

// 只换模型，连接的其余部分（地址、密钥）仍按连接配置走
function modelOverride(s) {
    const model = String(s.model || '').trim();
    if (!model) return null;
    let base = {};
    try {
        const r = ctx().connectionProfiles?.resolve?.({ profileName: s.profile || '', defaultApi: 'openai', defaultSource: '' });
        if (r?.apiSettingsOverride && typeof r.apiSettingsOverride === 'object') base = { ...r.apiSettingsOverride };
    } catch { /* 解析不了就只覆盖模型 */ }
    const source = String(base.chat_completion_source || sourceOf(s));
    base[modelKey(source)] = model;
    return base;
}

// 拉这个连接能用的模型列表
async function listModels(s) {
    const c = ctx();
    const prof = s.profile ? profileByName(s.profile) : null;
    const oai = c.chatCompletionSettings || {};
    const source = sourceOf(s);
    const body = { chat_completion_source: source };
    if (prof) {
        body.custom_url = prof['api-url'] || '';
        body.reverse_proxy = prof['api-url'] || '';
        body.secret_id = prof['secret-id'] || undefined;
        body.custom_include_headers = prof['custom-include-headers'] || '';
    } else {
        body.custom_url = oai.custom_url || '';
        body.reverse_proxy = oai.reverse_proxy || '';
        body.custom_include_headers = oai.custom_include_headers || '';
    }
    const res = await fetch('/api/backends/chat-completions/status', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify(body) });
    if (!res.ok) throw new Error('拉模型列表失败 ' + res.status);
    const data = await res.json();
    const arr = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
    return [...new Set(arr.map(m => String(m?.id ?? m ?? '').trim()).filter(Boolean))].sort();
}

function profileDefaultModel(s) {
    const prof = s.profile ? profileByName(s.profile) : null;
    if (prof?.model) return String(prof.model);
    const oai = ctx().chatCompletionSettings || {};
    return String(oai[modelKey(sourceOf(s))] || '');
}

async function callModel(messages, signal) {
    const s = settings();
    const c = ctx();
    const apiPresetName = s.profile || '';
    const apiSettingsOverride = modelOverride(s);
    const prompt = withMacros(messages);
    if (!s.preset) {
        const out = await c.generateRaw({ prompt, apiPresetName, apiSettingsOverride, trimNames: false });
        return String(out ?? '');
    }
    if (typeof c.generateTask !== 'function') throw new Error('这个版本的酒馆不支持补块时套预设');
    const llmPresetName = s.preset === CURRENT_PRESET ? '' : s.preset;
    if (llmPresetName && !presetNames().includes(llmPresetName)) throw new Error(`找不到预设「${llmPresetName}」`);
    const r = await c.generateTask({
        taskMessages: prompt,
        llmPresetName,
        apiPresetName,
        apiSettingsOverride,
        includeCharacterCard: true,
        worldInfoSource: 'none',
        substituteMacros: false,
        abortSignal: signal,
    });
    return String(r?.assistantText ?? '');
}

// 酒馆自己编辑消息时随事件带的那份信息，照原样带上
function mutationMeta(index) {
    const chat = ctx().chat;
    const m = chat[index];
    if (!m) return null;
    let playable = 0;
    let assistant = 0;
    for (let i = 0; i <= index; i++) {
        const it = chat[i];
        if (!it || it.is_system) continue;
        playable++;
        if (!it.is_user) assistant++;
    }
    const isAssistant = !m.is_system && !m.is_user;
    return {
        messageId: index,
        playableSeq: m.is_system ? null : playable,
        assistantSeq: isAssistant ? assistant : null,
        isUser: !!m.is_user,
        isAssistant,
        isSystem: !!m.is_system,
    };
}

async function writeMessage(index, text, added) {
    const c = ctx();
    const m = c.chat[index];
    const extra = { ...(m.extra || {}) };
    if (added) {
        const prev = Array.isArray(extra.format_guard?.added) ? extra.format_guard.added : [];
        extra.format_guard = { added: [...new Set([...prev, ...added])], at: Date.now() };
    } else {
        delete extra.format_guard;
    }
    const patch = { mes: text, extra };
    const sid = m.swipe_id;
    if (Array.isArray(m.swipes) && typeof sid === 'number' && m.swipes[sid] !== undefined) {
        const swipes = m.swipes.slice();
        swipes[sid] = text;
        patch.swipes = swipes;
    }
    if (Array.isArray(m.swipe_info) && m.swipe_info[sid]) {
        const info = m.swipe_info.slice();
        const infoExtra = { ...(info[sid].extra || {}) };
        if (extra.format_guard) infoExtra.format_guard = extra.format_guard;
        else delete infoExtra.format_guard;
        info[sid] = { ...info[sid], extra: infoExtra };
        patch.swipe_info = info;
    }
    selfWrite = true;
    try {
        await c.updateMessages({ index, patch });
        // 和手动编辑一条消息走同样的通知，卡片界面、别的插件据此刷新
        await c.eventSource.emit(c.eventTypes.MESSAGE_EDITED, index, mutationMeta(index));
        await c.eventSource.emit(c.eventTypes.MESSAGE_UPDATED, index);
    } finally {
        selfWrite = false;
    }
}

async function repair(index, tags, { auto = false } = {}) {
    if (busy.has(index) || !tags.length) return;
    const c = ctx();
    const m = c.chat[index];
    if (!m) return;
    const chatId = c.getCurrentChatId?.();
    const swipeId = m.swipe_id;
    const stillSame = () => {
        const now = ctx();
        return now.getCurrentChatId?.() === chatId && now.chat[index] === m && m.swipe_id === swipeId;
    };
    const s = settings();
    const started = Date.now();
    busy.add(index);
    setNote(index, { state: 'working', tags });
    try {
        const a = analyze(index);
        const definitions = await definitionsFor(tags);
        const examples = {};
        for (const t of tags) {
            const ref = a.learned.refs.get(t);
            const sample = ref ? core.blockText(ref.text, t) : '';
            if (sample) examples[t] = sample;
        }
        const prompt = core.buildRepairPrompt({
            tags,
            message: m.mes,
            userMessage: lastUserBefore(index),
            examples,
            definitions,
            names: { user: c.name1, char: c.name2 },
            partial: a.d.truncatedAt >= 0 ? [a.d.truncatedTag] : [],
            system: s.prompt,
        });
        const ac = new AbortController();
        const output = await withTimeout(callModel(prompt, ac.signal), REPAIR_TIMEOUT_MS, () => ac.abort());
        const parsed = core.parseRepair(output, tags);
        if (!stillSame()) { removeNote(index); return; } // 等结果的时候这条被重新生成 / 划走 / 换聊天了

        // 等的这段时间里这条回复可能被别的插件改过，以现在的内容为准重新看一遍
        const now = analyze(index);
        const need = new Set(repairable(now));
        const blocks = {};
        for (const [t, b] of Object.entries(parsed.blocks)) if (need.has(t)) blocks[t] = b;
        if (!Object.keys(blocks).length) {
            if (!need.size) { removeNote(index); return; }
            throw new Error(parsed.failed.length ? `模型没有按要求写出 ${fmtTags(parsed.failed)}` : '没有拿到可用的结果');
        }
        const before = m.mes;
        const result = core.applyRepair(before, blocks, {
            learned: now.learned,
            manualOrder: manualOrder(),
            truncatedAt: now.d.truncatedAt,
            truncatedTag: now.d.truncatedTag,
        });
        if (!result.applied.length || result.text === before) { removeNote(index); return; }
        await writeMessage(index, result.text, result.applied);
        undo.set(index, { swipeId, before, after: result.text });
        s.stats.repaired++;
        pushLog({ m: result.applied, a: auto ? 'fixed' : 'fixed-manual', ms: Date.now() - started });
        const after = analyze(index);
        const left = [...after.d.missing, ...after.d.unclosed];
        setNote(index, { state: 'done', applied: result.applied, left });
        if (s.notify) toast('success', `已补上 ${fmtTags(result.applied)}` + (left.length ? `；${fmtTags(left)} 还缺着` : '') + '。');
    } catch (error) {
        const reason = String(error?.message || error || '未知错误').slice(0, 160);
        s.stats.failed++;
        pushLog({ m: tags, a: 'failed', e: reason });
        console.warn(LOG, '补块失败', error);
        if (stillSame()) setNote(index, { state: 'failed', tags, error: reason });
        if (s.notify) toast('error', '没补成：' + reason);
    } finally {
        busy.delete(index);
        save();
    }
}

async function undoRepair(index) {
    const u = undo.get(index);
    const m = ctx().chat[index];
    if (!u || !m || m.swipe_id !== u.swipeId) return;
    if (m.mes !== u.after) {
        toast('info', '这条回复在补完之后又被改过，没有撤销。');
        return;
    }
    await writeMessage(index, u.before, null);
    undo.delete(index);
    removeNote(index);
    const a = analyze(index);
    if (a.d.missing.length || a.d.unclosed.length) setNote(index, noteData(a, m.mes));
}

async function repairFromNote(index) {
    const m = ctx().chat[index];
    if (!isReply(m)) return;
    const a = analyze(index);
    const tags = repairable(a);
    if (!tags.length) {
        removeNote(index);
        toast('info', '现在没有可以补的块了。');
        return;
    }
    await repair(index, tags, { auto: false });
}

// ───────────────────────── 预设 / 世界书里定义了哪些块 ─────────────────────────

async function loadSources(force = false) {
    const c = ctx();
    const key = [presetKey(), charKey(), c.getCurrentChatId?.() ?? ''].join('|');
    if (!force && sourceCache?.key === key) return sourceCache;

    const texts = [];
    const regexes = [];
    const oai = c.chatCompletionSettings || {};
    const orders = Array.isArray(oai.prompt_order) ? oai.prompt_order : [];
    const order = (orders.find(o => String(o?.character_id) === '100001') || orders[orders.length - 1])?.order || [];
    const enabled = new Set(order.filter(o => o?.enabled).map(o => o.identifier));
    for (const p of oai.prompts || []) {
        if (p?.content && enabled.has(p.identifier)) texts.push({ src: `预设「${p.name || p.identifier}」`, kind: 'preset', text: String(p.content) });
    }
    const addRegex = (list) => {
        for (const r of Array.isArray(list) ? list : []) {
            if (r && !r.disabled && Array.isArray(r.placement) && r.placement.includes(2)) regexes.push(String(r.findRegex || ''));
        }
    };
    addRegex(oai.extensions?.regex_scripts);
    addRegex(c.extensionSettings?.regex);
    const character = c.groupId ? null : c.characters?.[c.characterId];
    addRegex(character?.data?.extensions?.regex_scripts);

    const books = new Set();
    if (character?.data?.extensions?.world) books.add(character.data.extensions.world);
    try {
        for (const n of c.getCharaAuxWorlds?.(c.getCharaFilename?.(c.characterId)) || []) books.add(n);
    } catch { /* 没有附加世界书 */ }
    try {
        const wi = await import('/scripts/world-info.js');
        for (const n of wi.selected_world_info || []) books.add(n);
        for (const n of wi.getChatWorldInfoNames?.() || []) books.add(n);
    } catch (e) {
        console.debug(LOG, '读不到全局 / 聊天世界书列表', e);
    }
    for (const name of books) {
        try {
            const data = await c.loadWorldInfo(name);
            for (const e of Object.values(data?.entries || {})) {
                if (e && !e.disable && e.content) {
                    texts.push({ src: `世界书「${name}」${e.comment ? ' · ' + e.comment : ''}`, kind: 'world', text: String(e.content) });
                }
            }
        } catch (e) {
            console.warn(LOG, '读世界书失败', name, e);
        }
    }
    sourceCache = { key, candidates: core.extractCandidates(texts, regexes), books: [...books] };
    return sourceCache;
}

async function definitionsFor(tags) {
    const out = {};
    try {
        const { candidates } = await loadSources(false);
        for (const cand of candidates) {
            if (tags.includes(cand.tag) && cand.def) out[cand.tag] = { src: cand.src, def: cand.def };
        }
    } catch (e) {
        console.warn(LOG, '读格式定义失败，只用上一条回复当样例', e);
    }
    return out;
}

// ───────────────────────── 回复下面的提示条 ─────────────────────────

function el(tag, cls = '', text = '') {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
}

function button(label, handler, cls = '') {
    const b = el('button', 'menu_button lkfg-btn' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    b.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        Promise.resolve().then(handler).catch(e => console.warn(LOG, e));
    });
    return b;
}

function setNote(index, data) {
    notes.set(index, data);
    renderNote(index);
}

function removeNote(index) {
    notes.delete(index);
    renderNote(index);
}

function renderNote(index) {
    const host = document.querySelector(`#chat .mes[mesid="${index}"] .mes_block`);
    if (!host) return;
    let box = host.querySelector(':scope > .lkfg-note');
    const d = notes.get(index);
    if (!d) { box?.remove(); return; }
    if (!box) {
        box = el('div', 'lkfg-note');
        host.appendChild(box);
    }
    box.dataset.state = d.state;
    box.replaceChildren();
    const text = el('span', 'lkfg-note-text');
    box.appendChild(text);
    if (d.state === 'missing') {
        text.textContent = describe(d.missing, d.unclosed, d.truncated, d.cut);
        if (d.canFix) box.appendChild(button('补上', () => repairFromNote(index)));
        box.appendChild(button('设置', () => openPanel(), 'lkfg-quiet'));
        box.appendChild(button('×', () => removeNote(index), 'lkfg-quiet'));
    } else if (d.state === 'working') {
        text.textContent = `正在补 ${fmtTags(d.tags)} …`;
    } else if (d.state === 'done') {
        text.textContent = `已补上 ${fmtTags(d.applied)}` + (d.left?.length ? `；${fmtTags(d.left)} 还缺着` : '');
        if (undo.has(index)) box.appendChild(button('撤销', () => undoRepair(index), 'lkfg-quiet'));
        box.appendChild(button('×', () => removeNote(index), 'lkfg-quiet'));
    } else if (d.state === 'failed') {
        text.textContent = `没补成：${d.error}`;
        box.appendChild(button('重试', () => repairFromNote(index)));
        box.appendChild(button('×', () => removeNote(index), 'lkfg-quiet'));
    }
}

function resetChatState() {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    notes.clear();
    undo.clear();
    stoppedIndex = -1;
    sourceCache = null;
    document.querySelectorAll('#chat .lkfg-note').forEach(n => n.remove());
}

// ───────────────────────── 设置面板：选格式、排顺序 ─────────────────────────

function panelModel(src) {
    const c = ctx();
    const learned = core.learn(historyBefore(c.chat.length));
    const { pk, ck, preset, char } = scopes();
    const explicit = explicitModes();
    const cand = new Map((src?.candidates || []).map(x => [x.tag, x]));
    const inUse = new Set([...learned.counts.keys(), ...Object.keys(explicit)]);
    const all = new Set([...inUse, ...cand.keys()]);
    const modes = core.resolveModes([...all], { explicit, learned });
    const autoModes = core.resolveModes([...all], { explicit: {}, learned });
    const row = (tag) => {
        const seen = learned.counts.get(tag) || 0;
        const auto = autoModes.get(tag);
        return {
            tag,
            seen,
            cand: cand.get(tag) || null,
            explicit: explicit[tag] || '',
            scope: char?.tags?.[tag] ? 'char' : (preset?.tags?.[tag] ? 'preset' : ''),
            eff: modes.get(tag)?.mode || 'off',
            auto: auto ? auto.mode : 'off',
            autoWhy: auto ? auto.reason : (seen ? '出现得还不够多' : '这个聊天里还没出现过'),
            parent: learned.parentOf[tag] || '',
        };
    };
    const hasBody = [...learned.prec.keys()].some(k => k.split('>').includes(core.BODY));
    const top = [...inUse].filter(t => !learned.parentOf[t] || !inUse.has(learned.parentOf[t]));
    const ordered = core.orderTags(hasBody ? [...top, core.BODY] : top, learned, manualOrder());
    const kids = (parent) => [...inUse].filter(t => learned.parentOf[t] === parent && inUse.has(parent)).map(row);
    const others = [...cand.values()].filter(x => !inUse.has(x.tag)).sort((a, b) => b.score - a.score).map(x => row(x.tag));
    return { learned, pk, ck, ordered, row, kids, others, window: learned.window };
}

function setMode(tag, value, cand) {
    const { s, pk, ck } = scopes();
    if (s.presets[pk]?.tags) delete s.presets[pk].tags[tag];
    if (s.chars[ck]?.tags) delete s.chars[ck].tags[tag];
    if (value) {
        // 预设里定义的块跟着预设存（换一张卡、同一个预设照样生效）；其余的只跟这张卡
        const toPreset = cand?.kind === 'preset' && pk;
        const store = toPreset ? s.presets : s.chars;
        const key = toPreset ? pk : ck;
        if (!store[key]) store[key] = {};
        if (!store[key].tags) store[key].tags = {};
        store[key].tags[tag] = value;
    }
    save();
}

function setOrder(order) {
    const { s, ck } = scopes();
    if (!ck) return;
    if (!s.chars[ck]) s.chars[ck] = {};
    if (order) s.chars[ck].order = order;
    else delete s.chars[ck].order;
    save();
}

function modeSelect(r, onChange) {
    const sel = el('select', 'lkfg-mode text_pole');
    const autoText = '自动：' + MODE_LABEL[r.auto] + (r.autoWhy ? `（${r.autoWhy}）` : '');
    for (const [value, label] of [['', autoText], ['fix', MODE_LABEL.fix], ['notify', MODE_LABEL.notify], ['off', MODE_LABEL.off]]) {
        const o = el('option', '', label);
        o.value = value;
        sel.appendChild(o);
    }
    sel.value = r.explicit || '';
    sel.addEventListener('change', () => onChange(sel.value));
    return sel;
}

function rowElement(r, rerender, { arrows = null, child = false } = {}) {
    const line = el('div', 'lkfg-row' + (child ? ' lkfg-child' : ''));
    line.dataset.tag = r.tag;
    const head = el('div', 'lkfg-row-head');
    head.appendChild(el('code', 'lkfg-tag', `<${r.tag}>`));
    const info = [];
    if (r.cand) info.push(r.cand.src);
    else if (r.seen) info.push('只在聊天里见过');
    if (r.seen) info.push(`最近 5 条里出现 ${r.seen} 次`);
    if (r.explicit) info.push(r.scope === 'preset' ? '跟着预设保存' : '只对这张卡');
    head.appendChild(el('small', 'lkfg-info', info.join(' · ')));
    line.appendChild(head);
    const tools = el('div', 'lkfg-row-tools');
    tools.appendChild(modeSelect(r, (value) => { setMode(r.tag, value, r.cand); rerender(); }));
    if (arrows) {
        tools.appendChild(button('↑', () => arrows(-1), 'lkfg-quiet lkfg-arrow'));
        tools.appendChild(button('↓', () => arrows(1), 'lkfg-quiet lkfg-arrow'));
    }
    line.appendChild(tools);
    return line;
}

async function openPanel() {
    const c = ctx();
    const root = el('div', 'lkfg-panel');
    root.appendChild(el('h3', '', '当前聊天的格式块'));
    const hint = el('div', 'lkfg-hint', '正在读预设和世界书…');
    const list = el('div', 'lkfg-list');
    const extra = el('div', 'lkfg-extra');
    root.append(hint, list, extra);

    let src = { candidates: [], books: [] };
    const render = () => {
        const model = panelModel(src);
        hint.replaceChildren();
        hint.appendChild(el('div', '', `预设：${model.pk || '（没有）'}　角色卡：${c.name2 || '（没有）'}　读了 ${src.books?.length || 0} 本世界书`));
        hint.appendChild(el('div', '', '“自动”= 最近 5 条回复里出现 4 次以上才查；只有排在正文后面的小块会自动补，其余只提示。想固定下来就直接选。'));

        list.replaceChildren();
        if (!model.ordered.filter(t => t !== core.BODY).length) {
            list.appendChild(el('div', 'lkfg-empty', '这个聊天里还没看到格式块。可以在下面从预设 / 世界书定义的块里先选好。'));
        }
        const move = (tag, delta) => {
            const order = model.ordered.slice();
            const i = order.indexOf(tag);
            const j = i + delta;
            if (i < 0 || j < 0 || j >= order.length) return;
            [order[i], order[j]] = [order[j], order[i]];
            setOrder(order);
            render();
        };
        for (const tag of model.ordered) {
            if (tag === core.BODY) {
                const line = el('div', 'lkfg-row lkfg-body');
                line.dataset.tag = core.BODY;
                const head = el('div', 'lkfg-row-head');
                head.appendChild(el('span', 'lkfg-tag', BODY_LABEL));
                head.appendChild(el('small', 'lkfg-info', '补进去的块按这里的上下顺序放'));
                const tools = el('div', 'lkfg-row-tools');
                tools.appendChild(button('↑', () => move(tag, -1), 'lkfg-quiet lkfg-arrow'));
                tools.appendChild(button('↓', () => move(tag, 1), 'lkfg-quiet lkfg-arrow'));
                line.append(head, tools);
                list.appendChild(line);
                continue;
            }
            list.appendChild(rowElement(model.row(tag), render, { arrows: (delta) => move(tag, delta) }));
            for (const kid of model.kids(tag)) list.appendChild(rowElement(kid, render, { child: true }));
        }
        if (manualOrder()) list.appendChild(button('恢复自动顺序', () => { setOrder(null); render(); }, 'lkfg-quiet'));

        extra.replaceChildren();
        const likely = model.others.filter(r => r.cand?.likely);
        const rest = model.others.filter(r => !r.cand?.likely);
        const section = (title, rows, open) => {
            if (!rows.length) return;
            const box = el('details', 'lkfg-more');
            box.open = open;
            box.appendChild(el('summary', '', `${title}（${rows.length}）`));
            for (const r of rows) box.appendChild(rowElement(r, render));
            extra.appendChild(box);
        };
        section('预设 / 世界书里还定义了这些块', likely, !model.ordered.filter(t => t !== core.BODY).length);
        section('其他带标签的内容（多半只是提示词的分区）', rest, false);

        const add = el('div', 'lkfg-add');
        const input = el('input', 'text_pole');
        input.type = 'text';
        input.placeholder = '手动加一个标签名，比如 status';
        add.appendChild(input);
        add.appendChild(button('添加', () => {
            const tag = input.value.trim().replace(/^<\/?|>$/g, '');
            if (!/^[A-Za-z_一-龥][\w一-龥~-]*$/.test(tag)) { toast('warning', '标签名只能是字母、数字、下划线、中文。'); return; }
            setMode(tag, 'fix', null);
            render();
        }));
        extra.appendChild(add);
    };

    render();
    const popup = c.callGenericPopup(root, c.POPUP_TYPE?.TEXT ?? 1, '', { okButton: '关闭', wide: true, allowVerticalScrolling: true });
    try {
        src = await loadSources(true);
    } catch (e) {
        console.warn(LOG, e);
    }
    render();
    await popup;
}

// ───────────────────────── 扩展设置里的开关 ─────────────────────────

function profileNames() {
    const c = ctx();
    try {
        const list = c.connectionProfiles?.list?.();
        if (Array.isArray(list)) return list.map(p => p.name).filter(Boolean);
    } catch { /* 用下面的兜底 */ }
    const raw = c.extensionSettings?.connectionManager?.profiles;
    return (Array.isArray(raw) ? raw : []).filter(p => p?.mode === 'cc' && p.name).map(p => p.name);
}

function showStats() {
    const node = document.getElementById('lkfg_stat');
    if (!node) return;
    const { stats } = settings();
    node.textContent = `已检查 ${stats.checked} 条回复，其中 ${stats.flagged} 条缺块；补上 ${stats.repaired} 次，没补成 ${stats.failed} 次。`;
}

function addSettingsUi() {
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host || document.getElementById('lkfg_settings')) return;
    const box = document.createElement('div');
    box.id = 'lkfg_settings';
    box.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>格式守卫</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label" for="lkfg_enabled">
                    <input type="checkbox" id="lkfg_enabled">
                    <span>回复出完后检查格式块齐不齐</span>
                </label>
                <label class="checkbox_label" for="lkfg_notify">
                    <input type="checkbox" id="lkfg_notify">
                    <span>缺块时弹提示（不勾也会在那条回复下面留一行）</span>
                </label>
                <label class="checkbox_label" for="lkfg_autofix">
                    <input type="checkbox" id="lkfg_autofix">
                    <span>缺块时自动补（多发一次请求，只补缺的块，正文不动）</span>
                </label>
                <label for="lkfg_profile">补块用哪个连接</label>
                <select id="lkfg_profile" class="text_pole"></select>
                <label for="lkfg_model">补块用这个连接里的哪个模型</label>
                <select id="lkfg_model" class="text_pole"></select>
                <small id="lkfg_model_tip" class="lkfg-sub"></small>
                <label for="lkfg_preset">补块套用哪个预设</label>
                <select id="lkfg_preset" class="text_pole"></select>
                <small class="lkfg-sub">套预设会把预设里启用的条目（破限、文风等）和角色卡一起发过去，补块不容易被拒，但请求更大、更慢。世界书不带。</small>
                <label for="lkfg_prompt">补块提示词</label>
                <textarea id="lkfg_prompt" class="text_pole" rows="6"></textarea>
                <small class="lkfg-sub">这是给模型的指令。要补哪些块、块的写法说明、上一条的样例、这条回复正文，会自动接在后面，不用写进来。可以用 {{user}} {{char}}。清空等于用默认。</small>
                <div class="lkfg-actions"><div id="lkfg_prompt_reset" class="menu_button">恢复默认提示词</div></div>
                <div class="lkfg-actions">
                    <div id="lkfg_open" class="menu_button">设置当前聊天的格式</div>
                    <div id="lkfg_check" class="menu_button">检查最新回复</div>
                </div>
                <small id="lkfg_stat" class="lkfg-stat"></small>
            </div>
        </div>`;
    host.appendChild(box);
    const s = settings();
    const bind = (id, key) => {
        const input = box.querySelector('#' + id);
        input.checked = !!s[key];
        input.addEventListener('change', () => { settings()[key] = input.checked; save(); });
    };
    bind('lkfg_enabled', 'enabled');
    bind('lkfg_notify', 'notify');
    bind('lkfg_autofix', 'autoFix');
    const select = box.querySelector('#lkfg_profile');
    const fill = () => {
        const current = settings().profile || '';
        select.replaceChildren();
        const first = el('option', '', '当前正在用的连接');
        first.value = '';
        select.appendChild(first);
        const names = profileNames();
        if (current && !names.includes(current)) names.push(current);
        for (const name of names) {
            const o = el('option', '', name);
            o.value = name;
            select.appendChild(o);
        }
        select.value = current;
    };
    fill();
    const modelSelect = box.querySelector('#lkfg_model');
    const modelTip = box.querySelector('#lkfg_model_tip');
    let modelSeq = 0;
    const fillModel = async () => {
        const seq = ++modelSeq;
        const st = settings();
        const current = st.model || '';
        const put = (list) => {
            modelSelect.replaceChildren();
            const def = profileDefaultModel(st);
            const first = el('option', '', def ? `连接配置里设的（${def}）` : '连接配置里设的');
            first.value = '';
            modelSelect.appendChild(first);
            const names = [...list];
            if (current && !names.includes(current)) names.unshift(current);
            for (const name of names) {
                const o = el('option', '', name);
                o.value = name;
                modelSelect.appendChild(o);
            }
            modelSelect.value = current;
        };
        put([]);
        modelTip.textContent = '正在拉模型列表…';
        try {
            const list = await listModels(st);
            if (seq !== modelSeq) return;
            put(list);
            modelTip.textContent = list.length ? `这个连接有 ${list.length} 个模型。只换模型，地址和密钥还按连接配置。` : '没拉到模型列表，只能用连接配置里设的。';
        } catch (e) {
            if (seq !== modelSeq) return;
            modelTip.textContent = '没拉到模型列表：' + (e?.message || e);
        }
    };
    fillModel();
    modelSelect.addEventListener('change', () => { settings().model = modelSelect.value; save(); });
    select.addEventListener('change', () => { settings().profile = select.value; settings().model = ''; save(); fillModel(); });
    const presetSelect = box.querySelector('#lkfg_preset');
    const fillPreset = () => {
        const current = settings().preset || '';
        presetSelect.replaceChildren();
        const add = (value, label) => {
            const o = el('option', '', label);
            o.value = value;
            presetSelect.appendChild(o);
        };
        add('', '不套预设（只发格式守卫自己的提示词）');
        add(CURRENT_PRESET, '当前正在用的预设');
        const names = presetNames();
        for (const name of names) add(name, name);
        if (current && current !== CURRENT_PRESET && !names.includes(current)) add(current, current + '（找不到了）');
        presetSelect.value = current;
    };
    fillPreset();
    presetSelect.addEventListener('change', () => { settings().preset = presetSelect.value; save(); });
    const promptBox = box.querySelector('#lkfg_prompt');
    const defaultPrompt = core.DEFAULT_SYSTEM_PROMPT;
    promptBox.value = settings().prompt || defaultPrompt;
    promptBox.addEventListener('input', () => {
        const v = promptBox.value.trim();
        settings().prompt = v && v !== defaultPrompt ? promptBox.value : '';
        save();
    });
    box.querySelector('#lkfg_prompt_reset').addEventListener('click', () => {
        promptBox.value = defaultPrompt;
        settings().prompt = '';
        save();
    });
    box.querySelector('.inline-drawer-toggle').addEventListener('click', () => { fill(); fillModel(); fillPreset(); showStats(); });
    box.querySelector('#lkfg_open').addEventListener('click', () => openPanel().catch(e => console.warn(LOG, e)));
    box.querySelector('#lkfg_check').addEventListener('click', () => checkLatest().catch(e => console.warn(LOG, e)));
    showStats();
}

async function checkLatest() {
    const chat = ctx().chat;
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat[i] && !chat[i].is_user) return check(i, { manual: true });
    }
    toast('info', '这个聊天里还没有 AI 回复。');
    return null;
}

function addMenuItem() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu || document.getElementById('lkfg_menu')) return;
    const item = el('div', 'list-group-item flex-container flexGap5 interactable');
    item.id = 'lkfg_menu';
    item.tabIndex = 0;
    item.appendChild(el('div', 'fa-solid fa-list-check extensionsMenuExtensionButton'));
    item.appendChild(el('span', '', '检查最新回复的格式'));
    item.addEventListener('click', () => checkLatest().catch(e => console.warn(LOG, e)));
    menu.appendChild(item);
}

// ───────────────────────── 启动 ─────────────────────────

function on(name, handler) {
    const c = ctx();
    if (!name || typeof c.eventSource?.on !== 'function') return;
    c.eventSource.on(name, (...args) => {
        try {
            handler(...args);
        } catch (error) {
            console.warn(LOG, error);
        }
    });
}

function init() {
    const c = ctx();
    const et = c.eventTypes || {};
    settings();
    addSettingsUi();
    addMenuItem();

    on(et.GENERATION_STARTED, (type, _params, dryRun) => {
        if (dryRun || type === 'quiet') return;
        generating = true;
        stoppedIndex = -1;
    });
    on(et.GENERATION_ENDED, () => { generating = false; });
    on(et.GENERATION_STOPPED, () => {
        generating = false;
        stoppedIndex = ctx().chat.length - 1; // 自己点停的那条不查
    });
    on(et.CHARACTER_MESSAGE_RENDERED, (id, type) => {
        if (!settings().enabled || !CHECK_TYPES.has(type)) return;
        schedule(Number(id));
    });
    on(et.CHAT_CHANGED, resetChatState);
    on(et.MESSAGE_DELETED, resetChatState);
    on(et.MESSAGE_SWIPED, (id) => {
        const index = Number(id);
        clearTimeout(timers.get(index));
        timers.delete(index);
        undo.delete(index);
        removeNote(index);
    });
    on(et.MESSAGE_UPDATED, (id) => renderNote(Number(id)));
    on(et.MESSAGE_EDITED, (id) => {
        // 用户自己改了这条：提示条跟着更新
        const index = Number(id);
        if (selfWrite || busy.has(index) || !notes.has(index)) return;
        undo.delete(index);
        const m = ctx().chat[index];
        if (!isReply(m)) { removeNote(index); return; }
        const a = analyze(index);
        if (!a.d.missing.length && !a.d.unclosed.length) removeNote(index);
        else setNote(index, noteData(a, m.mes));
    });
    on(et.OAI_PRESET_CHANGED_AFTER, () => { sourceCache = null; });
    on(et.WORLDINFO_UPDATED, () => { sourceCache = null; });
    on(et.APP_READY, () => { addSettingsUi(); addMenuItem(); });

    globalThis.__lkfg = { version: VERSION, core, check, checkLatest, repair, analyze, openPanel, loadSources, settings };
    console.log(LOG, VERSION, '已加载');
}

try {
    init();
} catch (error) {
    console.error(LOG, '启动失败', error);
}
