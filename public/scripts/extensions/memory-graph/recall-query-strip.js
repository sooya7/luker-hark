// [hark ragstrip 20261201] Strip non-body content from assistant messages
// before they are used as the RAG (embedding) recall query.
// - If the message has <game>…</game> blocks, only their inner text is used.
// - Otherwise whole blocks of the listed tags (thinking, variable updates,
//   status panels…) and any other non-text-formatting paired <xxx>…</xxx>
//   block are removed, then leftover HTML tags are stripped.
// - If that removes everything, fall back to removing only the listed blocks
//   (body may have been wrapped in an unknown custom tag).
// User messages are not passed through this function.

export const RECALL_STRIP_BLOCK_TAGS = [
    'think_nya', 'thinking', 'think', 'UpdateVariable', 'Memory', 'options',
    'wcal', 'globalTime', 'summary', 'StatusPlaceHolderImpl',
];

// Text-formatting tags whose content is body text: tags are removed, content kept.
const KEEP_CONTENT_TAGS = new Set([
    'p', 'span', 'b', 'i', 'em', 'strong', 'u', 's', 'del', 'ins', 'small', 'big', 'font', 'center',
    'a', 'q', 'blockquote', 'ruby', 'rt', 'rp', 'rb', 'sub', 'sup', 'mark', 'code', 'pre', 'br',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strike', 'tt', 'cite', 'abbr', 'q', 'game',
]);

const MAX_PASSES = 20;

function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Innermost-first removal of paired blocks whose tag name satisfies `pred`.
function removeBlocks(text, pred) {
    const re = /<([A-Za-z][\w:.-]*)\b[^<>]*>((?:(?!<\1\b)[\s\S])*?)<\/\1\s*>/gi;
    let out = String(text || '');
    for (let pass = 0; pass < MAX_PASSES; pass++) {
        let changed = false;
        out = out.replace(re, (m, name) => {
            if (pred(name)) { changed = true; return ' '; }
            return m;
        });
        if (!changed) break;
    }
    return out;
}

function removeNamedBlocks(text) {
    const lower = new Set(RECALL_STRIP_BLOCK_TAGS.map(t => t.toLowerCase()));
    let out = removeBlocks(text, name => lower.has(name.toLowerCase()));
    // Unclosed thinking block at the very start (model cut off / no close tag) is left as-is
    // except its tag, which stripTags removes. Self-closing listed tags are removed by stripTags.
    return out;
}

function stripTags(text) {
    return String(text || '')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<\/?[A-Za-z][\w:.-]*\b[^<>]*\/?>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/&amp;/gi, '&')
        .replace(/\s+/g, ' ')
        .trim();
}

export function stripRecallAssistantText(text) {
    const source = String(text || '');
    if (!source) return '';
    const games = [];
    const gameRe = /<game\b[^<>]*>([\s\S]*?)<\/game\s*>/gi;
    let m;
    while ((m = gameRe.exec(source)) !== null) games.push(m[1]);
    if (games.length > 0) {
        const inner = stripTags(removeNamedBlocks(games.join('\n')));
        if (inner) return inner;
    }
    const namedRemoved = removeNamedBlocks(source);
    const full = stripTags(removeBlocks(namedRemoved, name => !KEEP_CONTENT_TAGS.has(name.toLowerCase())));
    if (full.length >= 30) return full;
    const conservative = stripTags(namedRemoved);
    return conservative.length > full.length ? conservative : full;
}
