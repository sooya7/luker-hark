// 世界内日历 · 纯逻辑（无 DOM），便于测试
export const DAY_MIN = 1440;

export const GREG_FESTIVALS = [
    { name: '元旦', m: 1, d: 1 }, { name: '情人节', m: 2, d: 14 }, { name: '妇女节', m: 3, d: 8 },
    { name: '植树节', m: 3, d: 12 }, { name: '愚人节', m: 4, d: 1 }, { name: '清明节(约)', m: 4, d: 5 },
    { name: '劳动节', m: 5, d: 1 }, { name: '青年节', m: 5, d: 4 }, { name: '儿童节', m: 6, d: 1 },
    { name: '教师节', m: 9, d: 10 }, { name: '国庆节', m: 10, d: 1 }, { name: '万圣夜', m: 10, d: 31 },
    { name: '平安夜', m: 12, d: 24 }, { name: '圣诞节', m: 12, d: 25 }, { name: '跨年夜', m: 12, d: 31 },
];
const LUNAR_FESTIVALS = [
    { name: '春节', m: 1, d: 1 }, { name: '元宵节', m: 1, d: 15 }, { name: '龙抬头', m: 2, d: 2 },
    { name: '端午节', m: 5, d: 5 }, { name: '七夕', m: 7, d: 7 }, { name: '中元节', m: 7, d: 15 },
    { name: '中秋节', m: 8, d: 15 }, { name: '重阳节', m: 9, d: 9 }, { name: '腊八', m: 12, d: 8 },
    { name: '小年', m: 12, d: 23 },
];
const GREG_WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));
const int = (v, def = null) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : def; };
const str = (v) => (v == null ? '' : String(v)).trim();

// ───────── 历法 ─────────
export function defaultGregorian() {
    return { type: 'gregorian', era: '', lunar: true, festivals: clone(GREG_FESTIVALS), weekdays: [], seasons: [] };
}

export function normCal(c) {
    if (!c || typeof c !== 'object') return null;
    const type = /greg|公历|西历|阳历/i.test(String(c.type || '')) ? 'gregorian' : (Array.isArray(c.months) && c.months.length ? 'custom' : 'gregorian');
    const out = { type, era: str(c.era ?? c.era_name ?? c.name), weekdays: [], weekOffset: int(c.weekOffset ?? c.week_offset, 0), festivals: [], seasons: [] };
    if (type === 'custom') {
        out.months = c.months.map((m, i) => {
            if (typeof m === 'string') return { name: m, days: 30 };
            return { name: str(m.name) || `${i + 1}月`, days: Math.max(1, Math.min(400, int(m.days, 30))) };
        }).slice(0, 40);
    } else {
        out.lunar = c.lunar !== false;
    }
    if (Array.isArray(c.weekdays)) out.weekdays = c.weekdays.map(str).filter(Boolean).slice(0, 14);
    const fest = Array.isArray(c.festivals) ? c.festivals : null;
    if (fest) out.festivals = fest.map(normFestival).filter(Boolean);
    else if (type === 'gregorian') out.festivals = clone(GREG_FESTIVALS);
    if (Array.isArray(c.seasons)) {
        out.seasons = c.seasons.map((s) => ({ name: str(s.name), months: (Array.isArray(s.months) ? s.months : []).map((x) => int(x)).filter((x) => x != null) })).filter((s) => s.name && s.months.length);
    }
    return out;
}

export function normFestival(f) {
    if (!f || typeof f !== 'object') return null;
    const name = str(f.name ?? f.title);
    let m = int(f.m ?? f.month), d = int(f.d ?? f.day);
    let y = f.y ?? f.year; y = y == null || y === '' ? null : int(y);
    if (f.date && (m == null || d == null)) {
        const p = String(f.date).match(/(?:(-?\d+)\D+)?(\d+)\D+(\d+)/);
        if (p) { if (p[1] != null) y = int(p[1]); m = int(p[2]); d = int(p[3]); }
    }
    if (!name || m == null || d == null) return null;
    const out = { name, m, d };
    if (y != null && f.yearly === false) out.y = y;
    else if (y != null && f.once) out.y = y;
    return out;
}

export function monthsCount(cal) { return cal?.type === 'custom' ? cal.months.length : 12; }
export function monthDays(cal, y, m) {
    if (cal?.type === 'custom') return cal.months[m - 1]?.days ?? 30;
    const dt = new Date(0); dt.setUTCFullYear(y, m, 0); return dt.getUTCDate();
}
export function monthName(cal, y, m) { return cal?.type === 'custom' ? (cal.months[m - 1]?.name ?? `${m}月`) : `${m}月`; }
function yearLen(cal) { return cal.months.reduce((a, b) => a + b.days, 0); }

export function normDate(cal, dt) {
    if (!dt) return null;
    let { y, m, d } = dt; y = int(y, 1); m = int(m, 1); d = int(d, 1);
    const mc = monthsCount(cal);
    while (m > mc) { m -= mc; y++; }
    while (m < 1) { m += mc; y--; }
    d = Math.max(1, Math.min(monthDays(cal, y, m), d));
    return { y, m, d };
}

export function toIdx(cal, dt) {
    if (cal?.type === 'custom') {
        const yl = yearLen(cal); let off = 0;
        dt = normDate(cal, dt);
        for (let i = 0; i < dt.m - 1; i++) off += cal.months[i].days;
        return dt.y * yl + off + (dt.d - 1);
    }
    const t = new Date(0); t.setUTCFullYear(dt.y, dt.m - 1, dt.d); t.setUTCHours(0, 0, 0, 0);
    return Math.round(t.getTime() / 864e5);
}
export function fromIdx(cal, idx) {
    if (cal?.type === 'custom') {
        const yl = yearLen(cal); const y = Math.floor(idx / yl); let r = idx - y * yl; let m = 1;
        for (const mo of cal.months) { if (r < mo.days) break; r -= mo.days; m++; }
        return { y, m, d: r + 1 };
    }
    const t = new Date(idx * 864e5);
    return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}
export function weekdayIndex(cal, idx) {
    if (cal?.type === 'custom') {
        const n = cal.weekdays?.length; if (!n) return -1;
        return (((idx + (cal.weekOffset || 0)) % n) + n) % n;
    }
    return (((idx + 4) % 7) + 7) % 7; // 1970-01-01 是周四
}
export function weekdayNames(cal) {
    if (cal?.weekdays?.length) return cal.weekdays;
    return cal?.type === 'custom' ? [] : GREG_WEEK;
}
export function weekdayName(cal, idx) { const i = weekdayIndex(cal, idx); return i < 0 ? '' : (weekdayNames(cal)[i] || ''); }
export const dkey = (dt) => `${dt.y}-${dt.m}-${dt.d}`;
export function keyToDate(k) { const p = String(k).match(/^(-?\d+)-(\d+)-(\d+)$/); return p ? { y: +p[1], m: +p[2], d: +p[3] } : null; }

export function fmtDate(cal, dt, { withEra = true } = {}) {
    if (!dt) return '未定';
    const era = withEra && cal?.era ? cal.era : '';
    return `${era}${dt.y}年${monthName(cal, dt.y, dt.m)}${dt.d}日`;
}
export function fmtTime(min) {
    if (min == null) return '';
    const h = Math.floor(min / 60), m = min % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
export function autoTod(min) {
    if (min == null) return '';
    const h = min / 60;
    if (h < 5) return '深夜'; if (h < 7) return '清晨'; if (h < 11) return '上午'; if (h < 13) return '中午';
    if (h < 17) return '下午'; if (h < 19) return '傍晚'; if (h < 23) return '晚上'; return '深夜';
}
export function autoSeason(cal, dt) {
    if (!dt) return '';
    if (cal?.seasons?.length) { const s = cal.seasons.find((x) => x.months.includes(dt.m)); if (s) return s.name; }
    if (cal?.type === 'custom') {
        if (cal.seasons?.length) return '';
        const n = cal.months.length; const q = Math.min(3, Math.floor(((dt.m - 1) * 4) / n));
        return ['春', '夏', '秋', '冬'][q];
    }
    return ['冬', '冬', '春', '春', '春', '夏', '夏', '夏', '秋', '秋', '秋', '冬'][dt.m - 1];
}

// ───────── 解析 ─────────
const CN_NUM = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 半: 0.5 };
function cnToNum(s) {
    if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s);
    if (s === '半') return 0.5;
    if (s === '十') return 10;
    let total = 0, cur = 0;
    for (const ch of s) {
        const v = CN_NUM[ch]; if (v == null) return NaN;
        if (v === 10) { total += (cur || 1) * 10; cur = 0; } else cur = v;
    }
    return total + cur;
}

/** "3小时20分" / "2天" / {days,hours} / 数字(分钟) → {years,months,minutes} */
export function parseAdvance(a) {
    const out = { years: 0, months: 0, minutes: 0 };
    if (a == null || a === '') return null;
    if (typeof a === 'number') { out.minutes = a; return out; }
    if (typeof a === 'object') {
        out.years = +a.years || +a.year || 0; out.months = +a.months || +a.month || 0;
        out.minutes = (+a.weeks || 0) * 7 * DAY_MIN + (+a.days || +a.day || 0) * DAY_MIN + (+a.hours || +a.hour || 0) * 60 + (+a.minutes || +a.minute || +a.min || 0);
        return out;
    }
    const s = String(a).replace(/\s+/g, '');
    if (/^[0０]$/.test(s) || /^(无|没有|不变)$/.test(s)) return out;
    const re = /(\d+(?:\.\d+)?|[零〇一二两三四五六七八九十半]+)(个?半)?(年|个月|月|周|星期|礼拜|天|日|d|小时|个小时|钟头|h|时|分钟|分|min|m)/gi;
    let mt, hit = false;
    while ((mt = re.exec(s))) {
        let n = cnToNum(mt[1]); if (!Number.isFinite(n)) continue;
        if (mt[2]) n += 0.5;
        hit = true;
        const u = mt[3].toLowerCase();
        if (u === '年') out.years += n;
        else if (u === '个月' || u === '月') out.months += n;
        else if (u === '周' || u === '星期' || u === '礼拜') out.minutes += n * 7 * DAY_MIN;
        else if (u === '天' || u === '日' || u === 'd') out.minutes += n * DAY_MIN;
        else if (u === '小时' || u === '个小时' || u === '钟头' || u === 'h' || u === '时') out.minutes += n * 60;
        else out.minutes += n;
    }
    if (!hit) { const n = parseFloat(s); if (Number.isFinite(n)) { out.minutes = n; hit = true; } }
    if (!hit) return null;
    // 小数年/月折算
    if (out.years % 1) { out.months += (out.years % 1) * 12; out.years = Math.floor(out.years); }
    if (out.months % 1) { out.minutes += (out.months % 1) * 30 * DAY_MIN; out.months = Math.floor(out.months); }
    out.minutes = Math.round(out.minutes);
    return out;
}

/** 日期串 → {date, time}；支持 "Y-M-D HH:MM"、"Y年M月D日"、"Y年霜月D日"、相对 "+3天"/"明天"，ref 为当前状态 */
export function parseDateTime(cal, v, ref) {
    if (v == null) return null;
    if (typeof v === 'object') {
        const y = int(v.y ?? v.year), m = int(v.m ?? v.month), d = int(v.d ?? v.day);
        let time = null;
        if (v.h != null || v.hour != null) time = (int(v.h ?? v.hour, 0) * 60) + int(v.min ?? v.minute, 0);
        if (typeof v.time === 'string') time = parseTime(v.time);
        if (m == null || d == null) return null;
        return { date: normDate(cal, { y: y ?? ref?.date?.y ?? 1, m, d }), time };
    }
    let s = String(v).trim().replace(/[\uFF10-\uFF19]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
    const refIdx = ref?.date ? toIdx(cal, ref.date) : null;
    const rel = { 今天: 0, 今日: 0, 明天: 1, 明日: 1, 后天: 2, 大后天: 3, 昨天: -1, 前天: -2 };
    for (const [w, n] of Object.entries(rel)) {
        if (s.startsWith(w) && refIdx != null) return { date: fromIdx(cal, refIdx + n), time: parseTime(s.slice(w.length)) };
    }
    const rm = s.match(/^([+-])\s*(\d+)\s*(天|日|周|星期|个月|月|年)/);
    if (rm && ref?.date) {
        const n = (rm[1] === '-' ? -1 : 1) * +rm[2];
        if (rm[3] === '年') return { date: normDate(cal, { ...ref.date, y: ref.date.y + n }), time: null };
        if (rm[3] === '个月' || rm[3] === '月') return { date: normDate(cal, { ...ref.date, m: ref.date.m + n }), time: null };
        return { date: fromIdx(cal, refIdx + n * (/周|星期/.test(rm[3]) ? 7 : 1)), time: null };
    }
    let mm = s.match(/^(-?\d+)\s*[-/.年]\s*(\d+)\s*[-/.月]\s*(\d+)\s*日?(.*)$/);
    if (mm) return { date: normDate(cal, { y: +mm[1], m: +mm[2], d: +mm[3] }), time: parseTime(mm[4]) };
    // 按月名：可带年
    if (cal?.type === 'custom') {
        const names = cal.months.map((x, i) => [x.name, i + 1]).sort((a, b) => b[0].length - a[0].length);
        for (const [name, mi] of names) {
            const pos = s.indexOf(name); if (pos < 0) continue;
            const before = s.slice(0, pos), after = s.slice(pos + name.length);
            const yv = before.match(/(-?\d+)\s*年?\s*$/); const dv = after.match(/^\s*(\d+)\s*日?(.*)$/);
            if (!dv) continue;
            return { date: normDate(cal, { y: yv ? +yv[1] : (ref?.date?.y ?? 1), m: mi, d: +dv[1] }), time: parseTime(dv[2]) };
        }
    }
    mm = s.match(/^(\d+)\s*[-/.月]\s*(\d+)\s*日?(.*)$/);
    if (mm) return { date: normDate(cal, { y: ref?.date?.y ?? 1, m: +mm[1], d: +mm[2] }), time: parseTime(mm[3]) };
    return null;
}
export function parseTime(s) {
    if (s == null) return null;
    const m = String(s).match(/(\d{1,2})\s*[:：时点]\s*(\d{1,2})?/);
    if (!m) return null;
    const h = +m[1], mi = +(m[2] || 0);
    if (h > 24 || mi > 59) return null;
    return (h % 24) * 60 + mi;
}

/** 从消息文本中取出最后一个 <wcal> 标记；返回 {raw, data} 或 null */
const MARK_RE = /<wcal>([\s\S]*?)<\/wcal>/gi;
export function extractMarker(text) {
    if (!text || typeof text !== 'string' || !/<wcal>/i.test(text)) return null;
    let last = null, m;
    MARK_RE.lastIndex = 0;
    while ((m = MARK_RE.exec(text))) last = m[1];
    if (last == null) return null;
    return { raw: last, data: parseLooseJson(last) };
}
export function stripMarkers(text, { partial = true } = {}) {
    if (!text || typeof text !== 'string') return text;
    let t = text.replace(/\s*<wcal>[\s\S]*?<\/wcal>\s*/gi, '\n');
    if (partial) t = t.replace(/\s*<wcal>[\s\S]*$/i, '').replace(/\s*<w(c(a(l)?)?)?$/i, '');
    return t.replace(/\n+$/, '');
}
export function parseLooseJson(raw) {
    let s = String(raw).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const tries = [s];
    let t = s.replace(/[\u201C\u201D]/g, '"').replace(/,\s*([}\]])/g, '$1');
    tries.push(t);
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a >= 0 && b > a) tries.push(t.slice(a, b + 1));
    for (const x of tries) { try { const v = JSON.parse(x); if (v && typeof v === 'object') return v; } catch { /* 下一个 */ } }
    return null;
}
export function hashStr(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }

// ───────── 状态 ─────────
export function emptyState() {
    return { cal: null, date: null, time: null, tod: '', season: '', weather: '', events: [], trackers: [], diary: {} };
}
export const calOf = (st) => st.cal || defaultGregorian();

function advanceState(st, adv) {
    const cal = calOf(st);
    if (!st.date) return false;
    let date = st.date;
    if (adv.years) date = normDate(cal, { ...date, y: date.y + Math.trunc(adv.years) });
    if (adv.months) date = normDate(cal, { ...date, m: date.m + Math.trunc(adv.months) });
    let idx = toIdx(cal, date);
    if (adv.minutes) {
        const base = st.time ?? 12 * 60; // 时间未知按中午算
        const total = base + adv.minutes;
        const dd = Math.floor(total / DAY_MIN);
        idx += dd;
        if (st.time != null) st.time = ((total % DAY_MIN) + DAY_MIN) % DAY_MIN;
    }
    st.date = fromIdx(cal, idx);
    return true;
}

function evDate(cal, st, v) {
    const p = parseDateTime(cal, v, st);
    return p?.date || null;
}
const KINDS = { event: 'event', 事件: 'event', promise: 'promise', 约定: 'promise', 承诺: 'promise', deadline: 'deadline', 截止: 'deadline', birthday: 'birthday', 生日: 'birthday', anniversary: 'anniversary', 纪念日: 'anniversary' };
export function normKind(k) { return KINDS[String(k || '').trim().toLowerCase()] || KINDS[String(k || '').trim()] || 'event'; }

function upsertEvent(st, e, id) {
    const cal = calOf(st);
    const title = str(e.title ?? e.name);
    let ex = e.id ? st.events.find((x) => x.id === e.id) : null;
    if (!ex && title) ex = st.events.find((x) => x.title === title && !x.done) || st.events.find((x) => x.title === title);
    if (e.remove || e.delete || e.deleted) { if (ex) st.events = st.events.filter((x) => x !== ex); return; }
    if (ex) {
        if (e.date != null) { const d = evDate(cal, st, e.date); if (d) ex.date = d; }
        if (e.note != null) ex.note = str(e.note);
        if (e.kind != null || e.type != null) ex.kind = normKind(e.kind ?? e.type);
        if (e.yearly != null) ex.yearly = !!e.yearly;
        if (e.remind != null) ex.remind = int(e.remind, null);
        if (e.done != null) ex.done = !!e.done;
        if (e.new_title) ex.title = str(e.new_title);
        return;
    }
    if (!title) return;
    const date = e.date != null ? evDate(cal, st, e.date) : st.date;
    if (!date) return;
    const kind = normKind(e.kind ?? e.type);
    st.events.push({
        id, title, note: str(e.note), date, kind,
        yearly: e.yearly != null ? !!e.yearly : (kind === 'birthday' || kind === 'anniversary'),
        remind: e.remind != null ? int(e.remind, null) : null, done: !!e.done,
    });
}

const TT = { period: 'period', 经期: 'period', 月经: 'period', pregnancy: 'pregnancy', 孕期: 'pregnancy', 怀孕: 'pregnancy', custom: 'custom', 自定义: 'custom', 周期: 'custom' };
function parseDays(v, def) {
    if (v == null || v === '') return def;
    if (typeof v === 'number') return v > 0 ? v : def;
    const a = parseAdvance(v); if (!a) return def;
    const d = Math.round(a.minutes / DAY_MIN + a.months * 30 + a.years * 365);
    return d > 0 ? d : def;
}
function upsertTracker(st, t, id) {
    const cal = calOf(st);
    const type = TT[String(t.type || '').trim().toLowerCase()] || TT[String(t.type || '').trim()] || 'custom';
    const who = str(t.who ?? t.character), name = str(t.name);
    let ex = t.id ? st.trackers.find((x) => x.id === t.id) : null;
    if (!ex) ex = st.trackers.find((x) => x.type === type && x.who === who && (type !== 'custom' || x.name === name) && !x.ended)
        || st.trackers.find((x) => x.type === type && x.who === who && (type !== 'custom' || x.name === name));
    if (t.remove || t.delete) { if (ex) st.trackers = st.trackers.filter((x) => x !== ex); return; }
    const d = (v) => (v == null || v === '' ? null : evDate(cal, st, v));
    if (!ex) {
        if (type === 'custom' && !name) return;
        ex = { id, type, who, name, note: '', ended: false };
        if (type === 'period') { ex.start = st.date; ex.cycle = 28; ex.length = 5; }
        if (type === 'custom') { ex.start = st.date; ex.interval = 30; ex.duration = 1; }
        st.trackers.push(ex);
        if (type === 'pregnancy') ex.ended = false;
    }
    if (type === 'period') {
        const s = d(t.last_start ?? t.start);
        if (s) ex.start = s;
        if (t.started_today || t.start_today) ex.start = st.date;
        ex.cycle = parseDays(t.cycle, ex.cycle || 28); ex.length = parseDays(t.length ?? t.duration, ex.length || 5);
    } else if (type === 'pregnancy') {
        const c = d(t.conceived ?? t.conception), due = d(t.due ?? t.due_date);
        if (c) { ex.conceived = c; delete ex.due; }
        if (due) { ex.due = due; delete ex.conceived; }
        if (!ex.conceived && !ex.due && st.date) ex.conceived = st.date;
    } else {
        const s = d(t.start); if (s) ex.start = s;
        ex.interval = parseDays(t.interval ?? t.cycle, ex.interval || 30); ex.duration = parseDays(t.duration ?? t.length, ex.duration || 1);
        if (name) ex.name = name;
    }
    if (t.note != null) ex.note = str(t.note);
    if (t.end || t.ended || t.born) { ex.ended = true; ex.endDate = d(t.born) || d(t.end_date) || st.date; if (t.result) ex.note = str(t.result); }
    if (t.resume || t.ended === false) { ex.ended = false; delete ex.endDate; }
}

export function applyMarker(st, data, idx) {
    if (!data || typeof data !== 'object') return st;
    if (data.calendar) { const c = normCal(data.calendar); if (c) { st.cal = c; if (st.date) st.date = normDate(c, st.date); } }
    let cal = calOf(st);
    const prev = st.date ? { ...st.date } : null, prevTime = st.time;
    const nowV = data.now ?? data.date;
    let moved = false;
    if (nowV != null && nowV !== '') {
        const p = parseDateTime(cal, nowV, st);
        if (p?.date) { st.date = p.date; if (p.time != null) st.time = p.time; moved = true; }
        else if (typeof nowV === 'string') { const t = parseTime(nowV); if (t != null && st.date) { st.time = t; moved = true; } }
    }
    if (data.time != null && typeof data.time === 'string') { const t = parseTime(data.time); if (t != null) st.time = t; }
    if (!moved && data.advance != null) { const a = parseAdvance(data.advance); if (a) advanceState(st, a); }
    const dayChanged = !prev || !st.date || dkey(prev) !== dkey(st.date);
    if ((dayChanged || prevTime !== st.time) && data.time_of_day == null) st.tod = '';
    if (prev && st.date && (prev.m !== st.date.m || prev.y !== st.date.y) && data.season == null) st.season = '';
    if (data.time_of_day != null) st.tod = str(data.time_of_day);
    if (data.season != null) st.season = str(data.season);
    if (data.weather != null) st.weather = str(data.weather);
    if (Array.isArray(data.festivals) && st.cal) {
        for (const f of data.festivals) {
            if (f?.remove) { st.cal.festivals = (st.cal.festivals || []).filter((x) => x.name !== str(f.name)); continue; }
            const nf = normFestival(f); if (!nf) continue;
            st.cal.festivals = (st.cal.festivals || []).filter((x) => x.name !== nf.name); st.cal.festivals.push(nf);
        }
    }
    const evs = Array.isArray(data.events) ? data.events : (data.events && typeof data.events === 'object' ? [data.events] : []);
    evs.forEach((e, j) => e && typeof e === 'object' && upsertEvent(st, e, `m${idx}_${j}`));
    const trs = Array.isArray(data.trackers) ? data.trackers : (data.trackers && typeof data.trackers === 'object' ? [data.trackers] : []);
    trs.forEach((t, j) => t && typeof t === 'object' && upsertTracker(st, t, `t${idx}_${j}`));
    const diary = data.diary;
    if (diary && st.date) {
        const arr = (Array.isArray(diary) ? diary : [diary]).map(str).filter(Boolean);
        if (arr.length) { const k = dkey(st.date); (st.diary[k] ||= []).push(...arr); }
    }
    return st;
}

/** 手动操作 */
export function applyOp(st, op) {
    if (!op || typeof op !== 'object') return st;
    const cal = calOf(st);
    switch (op.op) {
        case 'setNow': if (op.date) st.date = normDate(cal, op.date); if ('time' in op) st.time = op.time; st.tod = op.tod ?? ''; break;
        case 'setMeta': for (const k of ['tod', 'season', 'weather']) if (op[k] != null) st[k] = op[k]; break;
        case 'setCal': st.cal = normCal(op.cal); if (st.date) st.date = normDate(calOf(st), st.date); break;
        case 'upsertEvent': {
            const i = st.events.findIndex((x) => x.id === op.ev.id);
            if (i >= 0) st.events[i] = clone(op.ev); else st.events.push(clone(op.ev));
            break;
        }
        case 'deleteEvent': st.events = st.events.filter((x) => x.id !== op.id); break;
        case 'upsertTracker': {
            const i = st.trackers.findIndex((x) => x.id === op.tr.id);
            if (i >= 0) st.trackers[i] = clone(op.tr); else st.trackers.push(clone(op.tr));
            break;
        }
        case 'deleteTracker': st.trackers = st.trackers.filter((x) => x.id !== op.id); break;
        case 'setDiary': if (op.entries?.length) st.diary[op.key] = op.entries.slice(); else delete st.diary[op.key]; break;
        case 'marker': applyMarker(st, op.data, op.idx ?? 'u'); break;
        default: break;
    }
    return st;
}

// ───────── 推算 ─────────
export function eventOccurrence(cal, ev, fromI) {
    // 返回 >= fromI 的下一次（yearly）或固定 idx
    if (!ev.yearly) return toIdx(cal, normDate(cal, ev.date));
    const y0 = fromIdx(cal, fromI).y;
    for (let y = y0 - 1; y <= y0 + 1; y++) {
        const i = toIdx(cal, normDate(cal, { y, m: ev.date.m, d: ev.date.d }));
        if (i >= fromI) return i;
    }
    return toIdx(cal, normDate(cal, { y: y0 + 1, m: ev.date.m, d: ev.date.d }));
}
export function eventsOnDay(cal, st, I) {
    const dt = fromIdx(cal, I);
    return st.events.filter((ev) => {
        if (!ev.date) return false;
        if (ev.yearly) { const o = normDate(cal, { y: dt.y, m: ev.date.m, d: ev.date.d }); return o.m === dt.m && o.d === dt.d && dt.y >= ev.date.y; }
        return toIdx(cal, normDate(cal, ev.date)) === I;
    });
}

const lunarCache = new Map();
const CN_MONTH = { 正: 1, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 冬: 11, 十一: 11, 腊: 12, 十二: 12 };
function cnDay(s) {
    if (/^\d+$/.test(s)) return +s;
    const t = s.replace('初', '').replace('廿', '二十').replace('卅', '三十');
    const n = cnToNum(t); return Number.isFinite(n) ? n : null;
}
/** 公历年 gy 内的农历节日：{ "m-d": [名] } ；用浏览器 Intl 中国历 */
export function lunarFestivalsOfYear(gy) {
    if (lunarCache.has(gy)) return lunarCache.get(gy);
    const out = {};
    try {
        const fmt = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { timeZone: 'UTC', month: 'numeric', day: 'numeric' });
        if (!fmt.resolvedOptions().calendar?.includes('chinese')) throw new Error('no chinese calendar');
        const cal = defaultGregorian();
        const start = toIdx(cal, { y: gy, m: 1, d: 1 }), end = toIdx(cal, { y: gy, m: 12, d: 31 });
        for (let i = start; i <= end; i++) {
            const parts = fmt.formatToParts(new Date(i * 864e5));
            const mp = parts.find((p) => p.type === 'month')?.value || '';
            const dp = parts.find((p) => p.type === 'day')?.value || '';
            if (/闰|bis/i.test(mp)) continue;
            let lm = parseInt(mp, 10);
            if (!Number.isFinite(lm)) { const k = mp.replace('月', ''); lm = CN_MONTH[k] ?? null; }
            const ld = cnDay(dp);
            if (!lm || !ld) continue;
            for (const f of LUNAR_FESTIVALS) {
                if (f.m === lm && f.d === ld) {
                    const g = fromIdx(cal, i); (out[`${g.m}-${g.d}`] ||= []).push(f.name);
                    if (f.name === '春节') { const e = fromIdx(cal, i - 1); if (e.y === gy) (out[`${e.m}-${e.d}`] ||= []).push('除夕'); }
                }
            }
        }
        // 公历浮动节日
        const nthSunday = (m, n) => { const first = toIdx(cal, { y: gy, m, d: 1 }); const wd = weekdayIndex(cal, first); return fromIdx(cal, first + ((7 - wd) % 7) + (n - 1) * 7); };
        const md = nthSunday(5, 2); (out[`${md.m}-${md.d}`] ||= []).push('母亲节');
        const fd = nthSunday(6, 3); (out[`${fd.m}-${fd.d}`] ||= []).push('父亲节');
    } catch { /* 不支持就算了 */ }
    lunarCache.set(gy, out);
    return out;
}
export function festivalsOnDay(cal, I) {
    const dt = fromIdx(cal, I); const names = [];
    for (const f of cal.festivals || []) {
        if (f.y != null && f.y !== dt.y) continue;
        const o = normDate(cal, { y: dt.y, m: f.m, d: f.d });
        if (o.m === dt.m && o.d === dt.d) names.push(f.name);
    }
    if (cal.type === 'gregorian' && cal.lunar !== false) names.push(...(lunarFestivalsOfYear(dt.y)[`${dt.m}-${dt.d}`] || []));
    return [...new Set(names)];
}

function activePregnancy(st, who) { return st.trackers.find((t) => t.type === 'pregnancy' && !t.ended && t.who === who); }
function pregDates(cal, t) {
    if (t.conceived) { const c = toIdx(cal, normDate(cal, t.conceived)); return { lmp: c - 14, due: c + 266 }; }
    if (t.due) { const d = toIdx(cal, normDate(cal, t.due)); return { lmp: d - 280, due: d }; }
    return null;
}
/** 某追踪项在第 I 天的标记：period|fertile|ovu|due|custom|null */
export function trackerMark(cal, st, t, I) {
    if (t.type === 'period') {
        if (!t.start || activePregnancy(st, t.who) || t.ended) return null;
        const S = toIdx(cal, normDate(cal, t.start)), C = t.cycle || 28, L = t.length || 5;
        if (I < S) return null;
        const cs = S + Math.floor((I - S) / C) * C; const dic = I - cs + 1; const ns = cs + C; const ovu = ns - 14;
        if (dic <= L) return 'period';
        if (I === ovu) return 'ovu';
        if (I >= ovu - 5 && I <= ovu + 1) return 'fertile';
        return null;
    }
    if (t.type === 'pregnancy') { const p = pregDates(cal, t); if (p && !t.ended && I === p.due) return 'due'; return null; }
    if (t.type === 'custom') {
        if (!t.start || t.ended) return null;
        const S = toIdx(cal, normDate(cal, t.start)), iv = t.interval || 30, dur = t.duration || 1;
        if (I < S) return null; const os = S + Math.floor((I - S) / iv) * iv;
        return I - os < dur ? 'custom' : null;
    }
    return null;
}
/** 追踪项在第 T 天的状态文字 */
export function trackerStatus(cal, st, t, T) {
    const who = t.who || '';
    if (t.type === 'period') {
        if (t.ended) return `${who} 经期追踪已停止`;
        if (activePregnancy(st, t.who)) return `${who} 孕期中，经期暂停`;
        if (!t.start) return `${who} 经期：未设定上次开始日`;
        const S = toIdx(cal, normDate(cal, t.start)), C = t.cycle || 28, L = t.length || 5;
        if (T < S) return `${who} 距经期开始还有${S - T}天`;
        const cs = S + Math.floor((T - S) / C) * C; const dic = T - cs + 1; const ns = cs + C; const ovu = ns - 14;
        if (dic <= L) return `${who} 今天经期第${dic}天（约${L}天）`;
        if (T === ovu) return `${who} 今天是排卵日（易孕），距下次经期约${ns - T}天`;
        if (T >= ovu - 5 && T <= ovu + 1) return `${who} 处于排卵期/易孕期，距下次经期约${ns - T}天`;
        return `${who} 周期第${dic}天，距下次经期约${ns - T}天`;
    }
    if (t.type === 'pregnancy') {
        const p = pregDates(cal, t); if (!p) return `${who} 孕期：未设定日期`;
        if (t.ended) return `${who} 孕期已结束${t.endDate ? `（${fmtDate(cal, t.endDate, { withEra: false })}）` : ''}${t.note ? `：${t.note}` : ''}`;
        const ga = T - p.lmp;
        if (ga < 14) return `${who} 尚未受孕（受孕日在${14 - ga}天后）`;
        const w = Math.floor(ga / 7), d = ga % 7;
        const tri = w < 14 ? '孕早期' : (w < 28 ? '孕中期' : '孕晚期');
        const left = p.due - T;
        return `${who} 孕${w}周${d}天（${tri}），${left >= 0 ? `距预产期${left}天` : `已过预产期${-left}天`}`;
    }
    if (t.type === 'custom') {
        const nm = `${who ? `${who}·` : ''}${t.name}`;
        if (t.ended) return `${nm} 已结束`;
        if (!t.start) return `${nm}：未设定起始日`;
        const S = toIdx(cal, normDate(cal, t.start)), iv = t.interval || 30, dur = t.duration || 1;
        if (T < S) return `${nm}：${S - T}天后开始`;
        const k = Math.floor((T - S) / iv); const os = S + k * iv;
        if (T - os < dur) return `${nm}：进行中（第${k + 1}次，第${T - os + 1}天）`;
        return `${nm}：距下次还有${os + iv - T}天`;
    }
    return '';
}

/** 生成注入给模型的提示词 */
export function buildPrompt(st, opt = {}) {
    const o = { recent: 5, upcomingDays: 30, remindDays: 3, diary: 3, festDays: 7, ...opt };
    const lines = ['[世界内日历｜故事世界里的时间，不是现实日期。供你把握时间线，不必在正文复述本段]'];
    const cal = calOf(st);
    if (!st.cal) {
        lines.push('本聊天的世界历法尚未确定。请根据角色卡、世界书与已有剧情判断故事世界使用的历法与当前时间：现代/现实背景用公历（可写年号/纪元名）；架空/奇幻世界自拟纪年名、各月名称与天数、可选的星期名称，并给出该世界的主要节日。在本次回复的标记里加入 "calendar" 和 "now" 字段（格式见下）。');
    }
    if (st.date) {
        const I = toIdx(cal, st.date);
        const wd = weekdayName(cal, I);
        const tod = st.tod || autoTod(st.time); const season = st.season || autoSeason(cal, st.date);
        lines.push(`当前故事时间：${fmtDate(cal, st.date)}${wd ? `（${wd}）` : ''}${st.time != null ? ` ${fmtTime(st.time)}` : ''}${tod ? `，${tod}` : ''}${season ? `，${season}季` : ''}${st.weather ? `，天气：${st.weather}` : ''}`);
        if (st.cal) {
            if (cal.type === 'custom') lines.push(`历法：${cal.era ? `纪年「${cal.era}」，` : ''}每年${cal.months.length}个月：${cal.months.map((m) => `${m.name}(${m.days}天)`).join('、')}${cal.weekdays?.length ? `；每周：${cal.weekdays.join('、')}` : ''}`);
            else lines.push(`历法：公历${cal.era ? `（纪年「${cal.era}」）` : ''}`);
        }
        const todayF = festivalsOnDay(cal, I); const todayE = eventsOnDay(cal, st, I);
        if (todayF.length || todayE.length) lines.push(`今天：${[...todayF.map((x) => `节日「${x}」`), ...todayE.map((e) => `${kindLabel(e.kind)}「${e.title}」${e.note ? `（${e.note}）` : ''}`)].join('；')}`);
        const soonF = [];
        for (let i = 1; i <= o.festDays; i++) for (const f of festivalsOnDay(cal, I + i)) soonF.push(`${f}（${i}天后）`);
        if (soonF.length) lines.push(`临近节日：${soonF.join('、')}`);
        // 约定提醒
        const rem = [];
        for (const e of st.events) {
            if (!(e.kind === 'promise' || e.kind === 'deadline') || e.done || !e.date) continue;
            const ei = toIdx(cal, normDate(cal, e.date)); const left = ei - I; const rd = e.remind ?? o.remindDays;
            const lab = e.kind === 'promise' ? '约定' : '截止';
            if (left < 0) rem.push(`⚠${lab}「${e.title}」已过期${-left}天仍未完成${e.note ? `（${e.note}）` : ''}`);
            else if (left === 0) rem.push(`⚠${lab}「${e.title}」就是今天${e.note ? `（${e.note}）` : ''}`);
            else if (left <= rd) rem.push(`${lab}「${e.title}」还有${left}天（${fmtDate(cal, e.date, { withEra: false })}）${e.note ? `：${e.note}` : ''}`);
        }
        if (rem.length) lines.push(`约定/截止提醒（别忘了兑现或在剧情里交代）：${rem.join('；')}`);
        // 近期已发生
        const past = st.events.filter((e) => !e.yearly && e.date && toIdx(cal, normDate(cal, e.date)) < I)
            .sort((a, b) => toIdx(cal, normDate(cal, b.date)) - toIdx(cal, normDate(cal, a.date))).slice(0, o.recent);
        if (past.length && o.recent > 0) lines.push(`近期发生：${past.reverse().map((e) => `${fmtDate(cal, e.date, { withEra: false })} ${e.title}${e.done && (e.kind === 'promise' || e.kind === 'deadline') ? '(已完成)' : ''}${e.note ? `：${e.note}` : ''}`).join('；')}`);
        // 即将到来
        const up = [];
        for (const e of st.events) {
            if (!e.date || ((e.kind === 'promise' || e.kind === 'deadline') && e.done)) continue;
            const oc = eventOccurrence(cal, e, I + 1); const left = oc - I;
            if (left >= 1 && left <= o.upcomingDays) up.push([left, `${kindLabel(e.kind)}「${e.title}」${left}天后（${fmtDate(cal, fromIdx(cal, oc), { withEra: false })}）`]);
        }
        up.sort((a, b) => a[0] - b[0]);
        if (up.length && o.recent > 0) lines.push(`即将到来：${up.slice(0, Math.max(o.recent, 3)).map((x) => x[1]).join('；')}`);
        const ts = st.trackers.filter((t) => !t.ended || t.type === 'pregnancy').map((t) => trackerStatus(cal, st, t, I)).filter(Boolean);
        if (ts.length) lines.push(`角色状态（按故事日期推算，剧情可自然体现）：${ts.join('；')}`);
        const dk = Object.keys(st.diary).map((k) => [k, keyToDate(k)]).filter((x) => x[1]).sort((a, b) => toIdx(cal, b[1]) - toIdx(cal, a[1]));
        const dl = [];
        for (const [k, dt] of dk) { for (const t of [...st.diary[k]].reverse()) { if (dl.length >= o.diary) break; dl.push(`${fmtDate(cal, dt, { withEra: false })}：${t}`); } if (dl.length >= o.diary) break; }
        if (dl.length && o.diary > 0) lines.push(`最近日记：${dl.reverse().join('；')}`);
    } else if (st.cal) {
        lines.push('当前故事日期尚未确定，请在本次标记里用 "now" 给出。');
    }
    lines.push('');
    lines.push('【回复格式要求】每次回复在全部正文之后，最末尾另起一行附加一个隐藏标记（界面会自动隐藏，读者看不到），内容为合法 JSON，只写有变化的字段：');
    lines.push('<wcal>{"advance":"本回复剧情经过的时间，如\\"15分钟\\"/\\"3小时\\"/\\"2天\\"，没过时间写\\"0\\"","time_of_day":"清晨/上午/中午/下午/傍晚/晚上/深夜","weather":"晴","diary":"用一句话记下本回复的关键剧情"}</wcal>');
    lines.push('可选字段：');
    lines.push('- "now":"年-月-日 时:分"（月份用数字序号，跳跃时间时直接给出新时间，代替 advance）；"season":"季节"');
    lines.push('- "events":[{"date":"年-月-日","title":"事件","note":"备注","kind":"event|promise|deadline|birthday|anniversary","remind":3}]：记录发生的事、约定或截止（promise/deadline 到期前会提醒你）、生日/纪念日（每年自动重复）。完成约定：{"title":"原标题","done":true}；取消：{"title":"原标题","remove":true}');
    lines.push('- "trackers":[...]：角色周期/状态。经期 {"type":"period","who":"角色","last_start":"年-月-日","cycle":28,"length":5}（今天来了可写 "started_today":true）；怀孕 {"type":"pregnancy","who":"角色","conceived":"年-月-日"} 或 "due":"预产期"，结束加 "end":true,"result":"分娩/流产…"；自定义 {"type":"custom","name":"名称","who":"可选","start":"年-月-日","interval":30,"duration":1}');
    lines.push('- "festivals":[{"name":"节日","month":3,"day":5}]：补充本世界的节日');
    if (!st.cal) lines.push('- "calendar"：公历写 {"type":"gregorian","era":"可选纪年名"}；自定义写 {"type":"custom","era":"纪年名","months":[{"name":"月名","days":30},...],"weekdays":["可选星期名",...],"festivals":[{"name":"节日","month":1,"day":1}],"seasons":[{"name":"春","months":[1,2,3]}]}');
    lines.push('标记必须是回复的最后内容，不要放进代码块，不要在正文里提到它。');
    return lines.join('\n');
}
export function kindLabel(k) { return { promise: '约定', deadline: '截止', birthday: '生日', anniversary: '纪念日' }[k] || '事件'; }

/** 由聊天消息重放出当前状态。meta = {base, baseIdx, ops:[{at,op}]}；chat 为数组（可稀疏） */
export function replay(meta, chat, { upto = chat.length - 1, tailOps = true } = {}) {
    let st = clone(meta.base) || emptyState();
    const ops = (meta.ops || []).slice().sort((a, b) => a.at - b.at || a.seq - b.seq);
    let oi = 0;
    while (oi < ops.length && ops[oi].at <= meta.baseIdx && ops[oi].at <= upto) { applyOp(st, ops[oi].op); oi++; } // 挂在基准楼及之前的手动操作
    for (let i = meta.baseIdx + 1; i <= upto; i++) {
        const msg = chat[i];
        if (msg === undefined) return null; // 有未加载的空洞
        if (msg && !msg.is_user && !msg.is_system) {
            const mk = extractMarker(msg.mes);
            if (mk?.data) { try { applyMarker(st, mk.data, i); } catch (e) { console.warn('[世界日历] 标记处理出错', i, e); } }
        }
        while (oi < ops.length && ops[oi].at <= i) { try { applyOp(st, ops[oi].op); } catch (e) { console.warn('[世界日历] 手动操作出错', e); } oi++; }
    }
    if (tailOps) while (oi < ops.length) { applyOp(st, ops[oi].op); oi++; } // 越界的手动操作放到最后
    return st;
}
