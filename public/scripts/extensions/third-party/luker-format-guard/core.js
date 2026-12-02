// 格式守卫 —— 纯逻辑部分（不碰页面，浏览器和 Node 测试共用）。
//
// 这里说的“格式块”指回复里用一对标签包起来的固定内容：<options>…</options>、<tucao>…</tucao> 这类。
// 只认不带属性的标签；带属性的（<div class=…>）和常见 HTML 标签不算。

export const BODY = '@body';

const HTML_TAGS = new Set((
    'a b i u s p br hr em h1 h2 h3 h4 h5 h6 li ul ol dl dt dd td th tr rt ' +
    'div span font style script small center strong table tbody thead tfoot img pre code body html head ' +
    'details summary del ins sup sub ruby button input label select option textarea form iframe svg path g ' +
    'blockquote section article aside header footer nav main title figure canvas'
).split(' '));

const TAG_RE = /<(\/?)([A-Za-z_一-龥][\w一-龥~-]*)>/g;
const THINK_RE = /think|planning|reason|thought|\bcot\b|思维|思考/i;

// 这些块默认不归格式守卫管（除非用户自己改）：
//   UpdateVariable —— MVU 自己会在回复出完之后再补到末尾，这里去查会抢跑。
//   思维链 —— 正文都写完了，再补思考没有意义。
// Memory 是记忆插件要解析的内容，补错会写进记忆表，所以默认只提示。
const DEFAULT_OFF = new Set(['UpdateVariable', 'JSONPatch', 'Analysis']);
const DEFAULT_NOTIFY = new Set(['Memory']);

export const MODES = Object.freeze({ FIX: 'fix', NOTIFY: 'notify', OFF: 'off' });

export function isThinkTag(tag) {
    return THINK_RE.test(String(tag));
}

export function defaultMode(tag) {
    if (DEFAULT_OFF.has(tag) || isThinkTag(tag)) return MODES.OFF;
    if (DEFAULT_NOTIFY.has(tag)) return MODES.NOTIFY;
    return MODES.FIX;
}

export function defaultModeReason(tag) {
    if (DEFAULT_OFF.has(tag)) return 'MVU 会自己补';
    if (isThinkTag(tag)) return '思维链';
    if (DEFAULT_NOTIFY.has(tag)) return '记忆插件要读';
    return '';
}

/**
 * 扫一遍文本里的标签。
 * @returns {{
 *   blocks: {tag:string,start:number,innerStart:number,innerEnd:number,end:number,parent:number,depth:number}[],
 *   unclosed: {tag:string,start:number,innerStart:number}[],
 *   orphans: {tag:string,pos:number,end:number}[],
 *   thinkEnd: number, present: Set<string>,
 * }}
 *   blocks 按出现位置排序；parent 是 blocks 里的下标（-1 = 顶层）。
 *   thinkEnd：最后一个“只有结尾没有开头”的思维链标签的结束位置，之前的内容当作思考过程。
 *   present：成对出现过的标签名（包括思考过程里的——宁可少报，不能把已经有的块再补一遍）。
 */
export function scan(text) {
    text = String(text ?? '');
    const stacks = new Map();
    const blocks = [];
    const orphans = [];
    TAG_RE.lastIndex = 0;
    let m;
    while ((m = TAG_RE.exec(text))) {
        const name = m[2];
        if (HTML_TAGS.has(name.toLowerCase())) continue;
        const pos = m.index;
        const end = pos + m[0].length;
        if (!m[1]) {
            let st = stacks.get(name);
            if (!st) stacks.set(name, st = []);
            st.push({ pos, end });
            continue;
        }
        const st = stacks.get(name);
        if (st && st.length) {
            // 配最近的那个开头：思考过程里顺口提到的 <options> 不会把后面真正的块吞进去。
            const o = st.pop();
            blocks.push({ tag: name, start: o.pos, innerStart: o.end, innerEnd: pos, end, parent: -1, depth: 0 });
        } else {
            orphans.push({ tag: name, pos, end });
        }
    }
    const unclosed = [];
    for (const [name, st] of stacks) for (const o of st) unclosed.push({ tag: name, start: o.pos, innerStart: o.end });
    unclosed.sort((a, b) => a.start - b.start);
    blocks.sort((a, b) => a.start - b.start || b.end - a.end);

    let thinkEnd = 0;
    for (const o of orphans) if (isThinkTag(o.tag) && o.end > thinkEnd) thinkEnd = o.end;

    // 父子关系：包住它的最小的块。blocks 已按 start 排好，用栈扫一遍。
    const open = [];
    for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        while (open.length && blocks[open[open.length - 1]].end <= b.start) open.pop();
        // 交叉（不是真包含）的不算父子
        while (open.length && blocks[open[open.length - 1]].end < b.end) open.pop();
        if (open.length) {
            b.parent = open[open.length - 1];
            b.depth = blocks[b.parent].depth + 1;
        }
        open.push(i);
    }

    const present = new Set(blocks.map(b => b.tag));
    return { blocks, unclosed, orphans, thinkEnd, present };
}

function nonSpaceLength(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 32) n++;
    return n;
}

/**
 * 回复的顶层结构：思考过程之后，顶层块和它们之间的文字。
 * 最长的那段文字当作正文。
 * @returns {{ items: {tag:string,start:number,end:number,block?:object}[], order: string[],
 *   children: Record<string,string[]>, body: {start:number,end:number}|null, thinkEnd:number, sc: object }}
 */
export function structure(text, sc = scan(text)) {
    text = String(text ?? '');
    const { blocks, thinkEnd } = sc;
    const isInsideThinkBlock = (b) => {
        for (let p = b.parent; p >= 0; p = blocks[p].parent) if (isThinkTag(blocks[p].tag)) return true;
        return false;
    };
    const top = blocks.filter(b => b.start >= thinkEnd && b.parent < 0);
    const seps = top.map(b => ({ start: b.start, end: b.end }));

    let body = null;
    let bodyLen = 0;
    let cursor = thinkEnd;
    const consider = (from, to) => {
        if (to <= from) return;
        const seg = text.slice(from, to);
        const n = nonSpaceLength(seg);
        if (n > bodyLen) {
            const lead = seg.length - seg.trimStart().length;
            const trail = seg.length - seg.trimEnd().length;
            body = { start: from + lead, end: to - trail };
            bodyLen = n;
        }
    };
    for (const s of seps) {
        if (s.start < cursor) continue; // 两个块交叉的时候
        consider(cursor, s.start);
        cursor = s.end;
    }
    consider(cursor, text.length);
    if (bodyLen < 40) body = null; // 正文整个包在标签里的预设：不单列“正文”

    const items = top.map(b => ({ tag: b.tag, start: b.start, end: b.end, block: b }));
    if (body) items.push({ tag: BODY, start: body.start, end: body.end });
    items.sort((a, b) => a.start - b.start);

    const children = {};
    for (const b of blocks) {
        if (b.parent < 0 || b.start < thinkEnd || isInsideThinkBlock(b)) continue;
        const p = blocks[b.parent].tag;
        (children[p] || (children[p] = [])).push(b.tag);
    }
    return { items, order: items.map(i => i.tag), children, body, thinkEnd, sc };
}

/** 回复是不是像没写完：结尾既不是某个块的结束标签，也不是句末标点。 */
export function looksCutOff(text) {
    const t = String(text ?? '').trimEnd();
    if (!t) return false;
    return !/[>。！？!?…」』”’"'）)~—*】\]`.]$/.test(t);
}

/** 这条回复里成对出现过的标签名。 */
export function tagsOf(text) {
    return scan(text).present;
}

/**
 * 从前面的回复里学：哪些块每条都有、谁包着谁、各自的位置参考。
 * @param {string[]} history 之前的 AI 回复，旧的在前，不含正在检查的这一条
 * @returns {{ auto:Set<string>, counts:Map<string,number>, window:number, total:number,
 *   parentOf:Record<string,string>, refs:Map<string,{order:string[],children:Record<string,string[]>,text:string}>,
 *   parents:Record<string,string[]>, prec:Map<string,number>, sizes:Map<string,number>, anchor:string }}
 */
export function learn(history, { window = 5, min = 4, depth = 10 } = {}) {
    const texts = history.slice(-depth);
    const structs = texts.map(t => structure(t));
    const recent = structs.slice(-window);
    const counts = new Map();
    for (const s of recent) for (const t of s.sc.present) counts.set(t, (counts.get(t) || 0) + 1);
    const auto = new Set();
    if (recent.length >= window) for (const [t, c] of counts) if (c >= min) auto.add(t);

    // 谁包着谁：一半以上的时候都在同一个父块里才算
    const seen = new Map();
    const nested = new Map();
    for (const s of structs) {
        const { blocks } = s.sc;
        const done = new Set();
        for (const b of blocks) {
            if (done.has(b.tag)) continue;
            done.add(b.tag);
            seen.set(b.tag, (seen.get(b.tag) || 0) + 1);
            if (b.parent >= 0) {
                const key = b.tag + '>' + blocks[b.parent].tag;
                nested.set(key, (nested.get(key) || 0) + 1);
            }
        }
    }
    const parentOf = {};
    const parents = {}; // 出现过的所有父块，次数多的在前
    for (const [key, n] of [...nested].sort((a, b) => b[1] - a[1])) {
        const [t, p] = key.split('>');
        if (isThinkTag(p)) continue;
        (parents[t] || (parents[t] = [])).push(p);
        if (n * 2 >= seen.get(t) && !parentOf[t]) parentOf[t] = p;
    }

    // 每个块大概多长（取最近一次）；正文是哪一项（顶层里最长的那一项：散着的文字，或者包着正文的那个块）
    const sizes = new Map();
    const anchorVotes = new Map();
    for (const s of structs) {
        for (const b of s.sc.blocks) sizes.set(b.tag, b.end - b.start);
        let a = '';
        let longest = 0;
        for (const it of s.items) {
            if (it.tag !== BODY && defaultMode(it.tag) !== MODES.FIX) continue; // 变量更新、记忆表、思维链再长也不是正文
            if (it.end - it.start > longest) { longest = it.end - it.start; a = it.tag; }
        }
        if (a) anchorVotes.set(a, (anchorVotes.get(a) || 0) + 1);
    }
    let anchor = '';
    for (const [a, n] of anchorVotes) if (!anchor || n > anchorVotes.get(anchor)) anchor = a;

    // 样例参考：最近一条含有这个块的回复
    const refs = new Map();
    for (let i = structs.length - 1; i >= 0; i--) {
        for (const t of structs[i].sc.present) {
            if (!refs.has(t)) refs.set(t, { order: structs[i].order, children: structs[i].children, text: texts[i] });
        }
    }

    // 先后顺序：每条回复里“谁排在谁前面”各记一票。只看一条当参考不够——那一条可能正好少了相邻的块。
    const prec = new Map();
    for (const s of structs) {
        addOrder(prec, s.order, '');
        for (const p of Object.keys(s.children)) addOrder(prec, s.children[p], p + '|');
    }
    return { auto, counts, window: recent.length, total: structs.length, parentOf, parents, refs, prec, sizes, anchor };
}

function addOrder(prec, seq, prefix) {
    const uniq = [];
    for (const t of seq) if (!uniq.includes(t)) uniq.push(t);
    for (let i = 0; i < uniq.length; i++) {
        for (let j = i + 1; j < uniq.length; j++) {
            const k = prefix + uniq[i] + '>' + uniq[j];
            prec.set(k, (prec.get(k) || 0) + 1);
        }
    }
}

/** a 平时是不是排在 b 前面。true / false；没一起出现过或者一半一半时是 null。parent：在哪个父块里比（顶层留空）。 */
export function before(learned, a, b, parent = '') {
    const pre = parent ? parent + '|' : '';
    const ab = learned?.prec?.get(pre + a + '>' + b) || 0;
    const ba = learned?.prec?.get(pre + b + '>' + a) || 0;
    if (ab === ba) return null;
    return ab > ba;
}

function rootOf(tag, parentOf) {
    let t = tag;
    for (let guard = 0; guard < 8 && parentOf[t]; guard++) t = parentOf[t];
    return t;
}

export const LONG_BLOCK = 3000;

function softReason(tag, learned) {
    const anchor = learned?.anchor || '';
    if (anchor && tag === anchor) return '这是正文';
    if (anchor && before(learned, tag, anchor) === true) return '排在正文前面';
    if ((learned?.sizes?.get(tag) || 0) > LONG_BLOCK) return '内容太长';
    return '';
}

/**
 * 每个块实际按什么方式处理。
 * @param {Iterable<string>} tags 所有要考虑的标签（学到的 + 用户设过的）
 * @param {{ explicit?:Record<string,string>, learned?:ReturnType<typeof learn> }} opts
 *   explicit：用户设过的，值是 'fix' | 'notify' | 'off'
 * @returns {Map<string,{mode:string, source:'user'|'auto', reason:string, covered?:string}>}
 *   covered：这个块平时待在另一个也在管的块里面（值是那个外层块）。外层整块缺了会连它一起补，
 *   外层在的时候不单独查它——除非用户给它单独设过。
 */
export function resolveModes(tags, { explicit = {}, learned = null } = {}) {
    const parentOf = learned?.parentOf || {};
    const memo = new Map();
    const resolve = (tag, guard = 0) => {
        if (memo.has(tag)) return memo.get(tag);
        let own = null;
        const e = explicit[tag];
        if (e === MODES.FIX || e === MODES.NOTIFY || e === MODES.OFF) {
            own = { mode: e, source: 'user', reason: '' };
        } else if (learned?.auto?.has(tag)) {
            own = { mode: defaultMode(tag), source: 'auto', reason: defaultModeReason(tag) };
            if (own.mode === MODES.FIX) {
                // 自动补只针对“正文后面那些小块”。正文本身、排在正文前面的、特别长的，默认只提示。
                const soft = softReason(tag, learned);
                if (soft) own = { mode: MODES.NOTIFY, source: 'auto', reason: soft };
            }
            const p = parentOf[tag];
            if (p && guard < 8) {
                const pm = resolve(p, guard + 1);
                if (pm) {
                    own = { mode: pm.mode === MODES.OFF ? MODES.OFF : own.mode, source: 'auto', reason: `跟着 <${p}>`, covered: p };
                } else if (defaultMode(p) === MODES.OFF) {
                    own = { mode: MODES.OFF, source: 'auto', reason: `跟着 <${p}>`, covered: p };
                }
            }
        }
        memo.set(tag, own);
        return own;
    };
    const out = new Map();
    for (const tag of new Set(tags)) {
        const r = resolve(tag);
        if (r) out.set(tag, r);
    }
    return out;
}

/**
 * 检查一条回复。
 * @param {string} text
 * @param {Map<string,{mode:string}>} modes resolveModes 的结果
 * @param {ReturnType<typeof learn>|null} learned
 * @returns {{ missing:string[], unclosed:string[], truncatedAt:number, truncatedTag:string, st:ReturnType<typeof structure> }}
 *   missing：整块没有的（只列最外层：父块缺了就不再列它的子块）
 *   unclosed：开了头没结尾的
 *   truncatedAt：如果像是被截断（没结尾的块后面再没有别的完整块），这里是那个块开头的位置，否则 -1
 */
export function detect(text, modes, learned = null) {
    text = String(text ?? '');
    const st = structure(text);
    const { present, unclosed: rawUnclosed, thinkEnd, blocks } = st.sc;
    const parentOf = learned?.parentOf || {};
    // 只查“自己负责”的块；待在别的块里面的（covered）由外层负责
    const wanted = [...modes].filter(([, v]) => v.mode !== MODES.OFF && !v.covered).map(([t]) => t);
    const wantedSet = new Set(wanted);

    const unclosedTags = [];
    let truncatedAt = -1;
    let truncatedTag = '';
    for (const u of rawUnclosed) {
        if (u.start < thinkEnd || !wantedSet.has(u.tag) || present.has(u.tag)) continue;
        if (!unclosedTags.includes(u.tag)) unclosedTags.push(u.tag);
        if (truncatedAt < 0) { truncatedAt = u.start; truncatedTag = u.tag; }
    }
    if (truncatedAt >= 0) {
        // 只有“没结尾的块在最后、后面再没有完整的块、剩下的长度也像是半个块”才当作截断。
        // 正文里随口提到一个 <标签> 也会是“没结尾”，那种情况不能把后面的正文当成半个块切掉。
        const refText = learned?.refs?.get(truncatedTag)?.text || '';
        const refLen = refText ? blockText(refText, truncatedTag).length : 0;
        const tail = text.length - truncatedAt;
        const followedByOther = blocks.some(b => b.start > truncatedAt && rootOf(b.tag, parentOf) !== truncatedTag);
        if (followedByOther || tail > Math.max(800, refLen * 2)) {
            truncatedAt = -1;
            truncatedTag = '';
        }
    }

    const topNow = new Set(st.order);
    const absent = wanted.filter(t => !present.has(t) && !unclosedTags.includes(t));
    const absentSet = new Set(absent);
    const missing = [];
    for (const t of absent) {
        // 父块也缺（或者父块开了头没结尾）：由父块负责
        const p = parentOf[t];
        if (p && (absentSet.has(p) || unclosedTags.includes(p))) continue;
        // 只是个可有可无的外壳：里面的子块直接写在了外面。外壳不算缺，改成逐个查它的子块。
        const kids = [...new Set(learned?.refs?.get(t)?.children?.[t] || [])];
        if (kids.some(k => topNow.has(k))) {
            for (const k of kids) {
                const km = modes.get(k);
                if (km && km.mode !== MODES.OFF && !present.has(k) && !missing.includes(k)) missing.push(k);
            }
            continue;
        }
        if (!missing.includes(t)) missing.push(t);
    }
    // 截断时，没结尾的那个块里面的子块不单独报
    const unclosed = unclosedTags.filter(t => {
        const p = parentOf[t];
        return !(p && unclosedTags.includes(p));
    });
    return { missing, unclosed, truncatedAt, truncatedTag, st };
}

/**
 * 在现有的一排块里给新块找空位：尽量不违反“谁该在谁前面”。
 * @param {(boolean|null)[]} r 现有每个块：true = 该排在新块前面，false = 该排在后面，null = 不知道
 * @returns {number} 插在第几个之前（0..n）；-1 = 完全没有参考
 */
function bestGap(r) {
    const n = r.length;
    const lastPred = r.lastIndexOf(true);
    const firstSucc = r.indexOf(false);
    if (lastPred < 0 && firstSucc < 0) return -1;
    const costs = new Array(n + 1);
    let cost = 0;
    for (const x of r) if (x === true) cost++;
    costs[0] = cost;
    for (let g = 1; g <= n; g++) {
        if (r[g - 1] === true) cost--;
        else if (r[g - 1] === false) cost++;
        costs[g] = cost;
    }
    const min = Math.min(...costs);
    if (lastPred >= 0 && costs[lastPred + 1] === min) return lastPred + 1; // 紧跟在最后一个“该在前面”的后面
    if (firstSucc >= 0 && costs[firstSucc] === min) return firstSucc; // 或者紧贴第一个“该在后面”的前面
    return costs.indexOf(min);
}

/**
 * 把一组顶层块排成平时的先后顺序（给设置面板用）。手动排过的在前面保持原样，其余的按票数插进去。
 * @param {string[]} tags 可含 '@body'
 * @returns {string[]}
 */
export function orderTags(tags, learned, manualOrder = null) {
    const want = [...new Set(tags)];
    const out = (Array.isArray(manualOrder) ? manualOrder : []).filter(t => want.includes(t));
    for (const t of want) {
        if (out.includes(t)) continue;
        const g = bestGap(out.map(o => before(learned, o, t)));
        out.splice(g < 0 ? out.length : g, 0, t);
    }
    return out;
}

/**
 * 某个块的位置参考。
 * @param {string} tag
 * @param {ReturnType<typeof learn>|null} learned
 * @param {string[]|null} manualOrder 用户手动排的顶层顺序（可含 '@body'）；两个块都在里面时以它为准
 * @returns {{ parent:string, anchor:string, parents:string[], rel:(other:string, inParent?:string)=>boolean|null }}
 *   parents：它待过的外层块；anchor：平时哪一项是正文；rel(other)：other 是不是该排在 tag 前面
 */
export function refFor(tag, learned, manualOrder = null) {
    const parent = learned?.parentOf?.[tag] || '';
    const manual = Array.isArray(manualOrder) && manualOrder.includes(tag) ? manualOrder : null;
    const mine = manual ? manual.indexOf(tag) : -1;
    return {
        parent,
        anchor: learned?.anchor || '',
        parents: learned?.parents?.[tag] || [],
        rel(other, inParent = '') {
            if (manual && !inParent) {
                const oi = manual.indexOf(other);
                if (oi >= 0) return oi < mine;
            }
            return before(learned, other, tag, inParent);
        },
    };
}

/**
 * 缺的块应该插在哪。
 * @param {string} text 当前文本
 * @param {string} tag
 * @param {ReturnType<typeof refFor>} ref
 * @returns {number} 插入位置（text 的下标）
 */
export function planInsert(text, tag, ref = { parent: '', anchor: '', parents: [], rel: () => null }) {
    text = String(text ?? '');
    const st = structure(text);
    const { blocks } = st.sc;
    const rel = ref.rel || (() => null);

    // 它待过的外层块这一条里有：放进去（有的预设外层那对标签时写时不写）
    for (const parent of ref.parents?.length ? ref.parents : (ref.parent ? [ref.parent] : [])) {
        const pi = blocks.findIndex(b => b.tag === parent && b.start >= st.thinkEnd);
        if (pi < 0) continue;
        const here = blocks.filter(b => b.parent === pi);
        const g = bestGap(here.map(b => rel(b.tag, parent)));
        if (g < 0 || !here.length) return blocks[pi].innerEnd;
        return g === 0 ? here[0].start : here[g - 1].end;
    }

    const items = st.items;
    const r = items.map(i => rel(i.tag));
    // 平时包着正文的那个块这一条没写成（没写标签，或者写到一半断了）：散着的那段正文就顶它的位置
    const anchor = ref.anchor || '';
    if (anchor && anchor !== BODY && anchor !== tag && !items.some(i => i.tag === anchor)) {
        const bi = items.findIndex(i => i.tag === BODY);
        if (bi >= 0 && r[bi] === null) r[bi] = rel(anchor);
    }
    const g = bestGap(r);
    if (g < 0 || !items.length) return text.trimEnd().length;
    return g === 0 ? items[0].start : items[g - 1].end;
}

/** 在 pos 处插入一个块，前后各留一个换行。 */
export function insertAt(text, pos, block) {
    const before = text.slice(0, pos);
    const after = text.slice(pos);
    const pre = before === '' || before.endsWith('\n') ? '' : '\n';
    const post = after === '' || after.startsWith('\n') ? '' : '\n';
    return before + pre + block + post + after;
}

/**
 * 把补出来的块放回去。
 * @param {string} text
 * @param {Record<string,string>} blocksByTag 标签 -> 完整的块文本
 * @param {{ learned?:object, manualOrder?:string[]|null, truncatedAt?:number, truncatedTag?:string }} opts
 * @returns {{ text:string, applied:string[] }}
 */
export function applyRepair(text, blocksByTag, { learned = null, manualOrder = null, truncatedAt = -1, truncatedTag = '' } = {}) {
    let out = String(text ?? '');
    const applied = [];
    const tags = Object.keys(blocksByTag);

    if (truncatedAt >= 0 && truncatedTag && blocksByTag[truncatedTag]) {
        // 被截断：从没结尾的那个块开头起，整段换成补出来的完整块
        out = out.slice(0, truncatedAt).trimEnd();
        out = insertAt(out, out.length, blocksByTag[truncatedTag]);
        applied.push(truncatedTag);
    }

    // 一个一个放：后放的会把刚放进去的也当成定位参考
    for (const t of tags) {
        if (applied.includes(t)) continue;
        if (scan(out).present.has(t)) continue; // 等结果的时候别的插件已经补上了
        const pos = planInsert(out, t, refFor(t, learned, manualOrder));
        out = insertAt(out, pos, blocksByTag[t]);
        applied.push(t);
    }
    return { text: out, applied };
}

// ───────────────────────── 从预设 / 世界书里找候选 ─────────────────────────

const KW_RE = /格式|Format|format|示例|包裹|输出|模板|模版|标签|末尾|结尾|开头/;
const PH_RE = /\{[^{}]{1,40}\}|\[[^[\]]{2,60}\]|\$\{[^}]*\}|<!--|（[^）]{1,30}）|\.\.\.|…|\$\d/;
const RX_TAG_RE = /<\\?\/?([A-Za-z_一-龥][\w一-龥~-]*)/g;

/**
 * @param {{src:string, kind:'preset'|'world', text:string}[]} texts
 * @param {string[]} regexes 启用中、作用于 AI 输出的正则（findRegex 原文）
 * @returns {{tag:string, src:string, kind:string, score:number, likely:boolean, def:string, tpl:string}[]}
 *   score ≥ 3 算“像是格式块”（likely）。def 是定义它的那段原文（截短），tpl 是其中的样例。
 */
export function extractCandidates(texts, regexes = []) {
    const rxTags = new Set();
    for (const r of regexes) {
        RX_TAG_RE.lastIndex = 0;
        let m;
        while ((m = RX_TAG_RE.exec(String(r)))) rxTags.add(m[1]);
    }
    const found = new Map();
    for (const { src, kind, text } of texts) {
        if (!text || text.indexOf('</') < 0) continue;
        const sc = scan(text);
        const perTag = new Map();
        for (const blk of sc.blocks) {
            const t = blk.tag;
            const n = (perTag.get(t) || 0) + 1;
            perTag.set(t, n);
            if (n > 4) continue;
            const inner = text.slice(blk.innerStart, blk.innerEnd);
            const before = text.slice(Math.max(0, blk.start - 160), blk.start);
            const span = (blk.end - blk.start) / text.length;
            let e = found.get(t);
            if (!e) found.set(t, e = { tag: t, src, kind, kw: 0, ph: 0, rx: rxTags.has(t) ? 1 : 0, wrap: 1, tpl: '', def: '' });
            if (KW_RE.test(before)) e.kw = 1;
            if (PH_RE.test(inner)) e.ph = 1;
            if (!(span > 0.8 && blk.start < 40)) e.wrap = 0; // 整条提示词就是被这个标签包着的：多半只是分区用的
            if (!e.tpl || inner.length > e.tplInner) {
                e.tpl = text.slice(blk.start, blk.end);
                e.tplInner = inner.length;
                const from = Math.max(0, blk.start - 500);
                const to = Math.min(text.length, blk.end + 300);
                e.def = text.slice(from, to);
                e.src = src;
                e.kind = kind;
            }
        }
    }
    const out = [];
    for (const e of found.values()) {
        const score = e.rx * 3 + e.kw * 2 + e.ph - e.wrap * 3;
        out.push({ tag: e.tag, src: e.src, kind: e.kind, score, likely: score >= 3, def: e.def, tpl: e.tpl });
    }
    return out.sort((a, b) => b.score - a.score);
}

// ───────────────────────── 补块：提示词和结果解析 ─────────────────────────

function clip(s, max) {
    s = String(s ?? '');
    if (s.length <= max) return s;
    const head = Math.floor(max * 0.3);
    return s.slice(0, head) + '\n……（中间省略）……\n' + s.slice(s.length - (max - head));
}

/** 把预设原文里的宏壳去掉，免得补块的模型照抄。 */
export function cleanDefinition(def, { user = '', char = '' } = {}) {
    const src = String(def ?? '').replace(/\{\{\/\/[\s\S]*?\}\}/g, '');
    // {{setvar::名字::内容}} 只留内容：去掉开头的壳和与它配对的那个 }}
    const opener = /^\{\{(?:setvar|addvar|setglobalvar|addglobalvar)::[^:{}]*::/;
    const stack = [];
    let s = '';
    for (let i = 0; i < src.length;) {
        if (src.startsWith('{{', i)) {
            const m = opener.exec(src.slice(i, i + 120));
            if (m) { stack.push(false); i += m[0].length; continue; }
            stack.push(true);
            s += '{{';
            i += 2;
            continue;
        }
        if (src.startsWith('}}', i)) {
            const keep = stack.length ? stack.pop() : false;
            if (keep) s += '}}';
            i += 2;
            continue;
        }
        s += src[i++];
    }
    s = s.replace(/\{\{(?:getvar|getglobalvar)::[^{}]*\}\}/g, '');
    if (user) s = s.replace(/\{\{user\}\}|<user>/gi, user);
    if (char) s = s.replace(/\{\{char\}\}|<char>/gi, char);
    return s.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 把格式守卫自己补进去的块拿掉。学“哪些块每条都有”的时候只看模型自己写的，
 * 不然补过一次的块会被当成“每条都有”，以后就永远在补。
 */
export function stripBlocks(text, tags) {
    let out = String(text ?? '');
    for (const t of tags || []) {
        const b = blockText(out, t);
        if (!b) continue;
        const at = out.lastIndexOf(b);
        let from = at;
        let to = at + b.length;
        if (out[to] === '\n') to++;
        else if (out[from - 1] === '\n') from--;
        out = out.slice(0, from) + out.slice(to);
    }
    return out;
}

/** 取一条回复里某个块的完整文本（没有则空串）。 */
export function blockText(text, tag) {
    const sc = scan(text);
    const hit = sc.blocks.filter(b => b.tag === tag && b.start >= sc.thinkEnd).pop()
        || sc.blocks.filter(b => b.tag === tag).pop();
    return hit ? text.slice(hit.start, hit.end) : '';
}

/**
 * @param {{
 *   tags: string[], message: string, userMessage?: string,
 *   examples?: Record<string,string>, definitions?: Record<string,{src:string,def:string}>,
 *   names?: {user?:string,char?:string}, partial?: string[],
 * }} p
 *   partial：写了一半就断掉的块（回复被截断），要整块重写
 * @returns {{role:string,content:string}[]}
 */
export const DEFAULT_SYSTEM_PROMPT = '你是格式补全工具。用户给你一段小说 / 角色扮演回复，它漏写了几个固定格式块。' +
    '你只负责把漏掉的块写出来：内容依据这段回复里实际发生的事，结构和写法照给出的样例，语言和原文一致。' +
    '除了要求的块，不输出任何别的内容。';

export function buildRepairPrompt({ tags, message, userMessage = '', examples = {}, definitions = {}, names = {}, partial = [], system = '' }) {
    const st = structure(message);
    const shown = clip(String(message).slice(st.thinkEnd).trim(), 14000);
    const list = tags.map(t => `<${t}>`).join('、');
    const parts = [];
    parts.push(`这条回复漏掉了这些固定格式块：${list}。请把它们补出来。`);
    const cut = partial.filter(t => tags.includes(t));
    if (cut.length) {
        parts.push(`其中 ${cut.map(t => `<${t}>`).join('、')} 在回复末尾只写了一半就断了：不要接着写，把它从头完整地重写一遍（已经写出来的那部分内容可以沿用）。`);
    }
    parts.push('# 每个块的要求');
    for (const t of tags) {
        parts.push(`## <${t}>`);
        const d = definitions[t];
        if (d?.def) {
            parts.push(`写法要求（原文，来自${d.src || '预设'}）：`);
            parts.push('"""\n' + clip(cleanDefinition(d.def, names), 1800) + '\n"""');
        }
        if (examples[t]) {
            parts.push('上一条回复里它长这样（只照结构和写法，内容必须按这一条的情节重新写；编号、时间之类要接着往下走）：');
            parts.push('"""\n' + clip(examples[t], 4000) + '\n"""');
        }
        if (!d?.def && !examples[t]) parts.push('（没有找到它的写法说明，按标签名和正文内容合理填写。）');
    }
    if (userMessage) {
        parts.push('# 这一轮用户说的');
        parts.push('"""\n' + clip(userMessage, 800) + '\n"""');
    }
    parts.push('# 要补全的这条回复');
    parts.push('"""\n' + shown + '\n"""');
    parts.push(`现在只输出 ${list}，按这个顺序，每个块都要有开头和结尾标签。不要输出正文，不要解释，不要加代码块符号。`);

    return [
        {
            role: 'system',
            content: String(system || '').trim() || DEFAULT_SYSTEM_PROMPT,
        },
        { role: 'user', content: parts.join('\n\n') },
    ];
}

/**
 * 从模型的回答里取出要的块。
 * @returns {{ blocks: Record<string,string>, failed: string[] }}
 */
export function parseRepair(output, tags) {
    const text = String(output ?? '');
    const sc = scan(text);
    const blocks = {};
    const failed = [];
    for (const t of tags) {
        const hits = sc.blocks.filter(b => b.tag === t);
        const hit = hits.filter(b => b.start >= sc.thinkEnd).shift() || hits.pop();
        if (!hit || !text.slice(hit.innerStart, hit.innerEnd).trim()) { failed.push(t); continue; }
        blocks[t] = text.slice(hit.start, hit.end);
    }
    return { blocks, failed };
}

// ───── 本地整理（不调模型）：2026-11-15 加 ─────
// 1) 同一个块的开头标签重复了（<game> … <game> … </game>），去掉多出来的那个开头；
// 2) 思考过程 / <Analysis> 里抄出来的前端模板代码（<style>…</style>、<div>、<img> 之类）删掉，
//    这些会让后面的美化正则 / 状态栏错位、露出源码。正文、记忆、变量更新不碰。
const LEAK_CODE_RE = /`[^`\n]*<\/?(?:style|div|img|span|script|html|body|svg|iframe)\b[^`\n]*`/gi;
const LEAK_STYLE_RE = /<style\b[^>]*>[\s\S]*?<\/style>/gi;
const LEAK_TAG_RE = /<\/?(?:div|img|span|script|svg|iframe|html|body)\b[^>]*>/gi;
const ANALYSIS_RE = /^(?:Analysis|analysis)$/;

function cleanLeak(seg) {
    return seg.replace(LEAK_CODE_RE, '').replace(LEAK_STYLE_RE, '').replace(LEAK_TAG_RE, '');
}

export function tidy(text) {
    text = String(text ?? '');
    const changes = [];
    // ① 思考区：开头到 thinkEnd，以及每个思维链 / Analysis 块的内部
    let sc = scan(text);
    const ranges = [];
    if (sc.thinkEnd > 0) ranges.push([0, sc.thinkEnd]);
    for (const b of sc.blocks) if (isThinkTag(b.tag) || ANALYSIS_RE.test(b.tag)) ranges.push([b.innerStart, b.innerEnd]);
    ranges.sort((a, b) => b[0] - a[0]); // 从后往前改，位置不乱
    let leaked = 0;
    let lastStart = Infinity;
    for (const [s, e] of ranges) {
        if (e > lastStart) continue; // 嵌套的只处理外层
        const seg = text.slice(s, e);
        const out = cleanLeak(seg);
        if (out !== seg) { text = text.slice(0, s) + out + text.slice(e); leaked++; }
        lastStart = s;
    }
    if (leaked) changes.push('删掉思考里漏出的模板代码');

    // ② 重复的开头标签
    sc = scan(text);
    const dupTags = new Set(sc.unclosed.map(u => u.tag).filter(t => !isThinkTag(t) && sc.present.has(t)));
    for (const tag of dupTags) {
        const open = new RegExp('<' + tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '>', 'g');
        const close = '</' + tag + '>';
        const opens = [];
        let mm;
        while ((mm = open.exec(text))) if (mm.index >= sc.thinkEnd) opens.push(mm.index);
        const firstClose = text.indexOf(close, sc.thinkEnd);
        // 第一个结尾之前出现了不止一个开头 → 留第一个，后面的去掉
        const extra = opens.filter((p, i) => i > 0 && p < firstClose);
        if (!extra.length) continue;
        for (const p of extra.reverse()) text = text.slice(0, p) + text.slice(p + tag.length + 2);
        changes.push(`去掉重复的 <${tag}>`);
    }
    return { text, changes };
}
