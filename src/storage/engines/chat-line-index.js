import fs from 'node:fs';
import { parseChatJson } from './chat-record.js';

const indexes = new Map();
let indexBytes = 0;
const BLOCK = 64 * 1024;
const signature = stat => ['dev', 'ino', 'mode', 'size', 'mtimeMs', 'ctimeMs'].map(key => stat[key]).join(':');

export function invalidateChatLineIndex(file) {
    const entry = indexes.get(file);
    if (entry) indexBytes -= entry.bytes;
    indexes.delete(file);
}

function cacheIndex(file, stat, header, offsets, maxBytes) {
    invalidateChatLineIndex(file);
    const bytes = offsets.length * 16 + Buffer.byteLength(JSON.stringify(header)) + Buffer.byteLength(file) + 256;
    if (!maxBytes || bytes > maxBytes) return;
    while (indexes.size && (indexes.size >= 128 || indexBytes + bytes > maxBytes)) invalidateChatLineIndex(indexes.keys().next().value);
    indexes.set(file, { signature: signature(stat), header, offsets, bytes });
    indexBytes += bytes;
}

function readAt(fd, start, end) {
    const bytes = Buffer.alloc(end - start);
    let read = 0;
    while (read < bytes.length) {
        const count = fs.readSync(fd, bytes, read, bytes.length - read, start + read);
        if (!count) throw new Error('Chat changed while reading');
        read += count;
    }
    return bytes;
}

/** Scan once without materializing a full chat array. Empty lines match readParent semantics. */
function scan(fd, stat, file, maxBytes) {
    const cached = indexes.get(file);
    if (cached?.signature === signature(stat)) {
        indexes.delete(file); indexes.set(file, cached);
        return cached;
    }
    invalidateChatLineIndex(file);
    const block = Buffer.alloc(BLOCK), offsets = [];
    let carry = Buffer.alloc(0), carryStart = 0, header;
    const accept = (line, start) => {
        if (!line.length) return;
        const value = parseChatJson(line.toString('utf8'), `${file} line ${offsets.length + 1}`);
        if (!offsets.length) {
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Unreadable chat header at ${file}: expected an object`);
            header = value;
        }
        offsets.push(start);
    };
    for (let position = 0; position < stat.size;) {
        const count = fs.readSync(fd, block, 0, Math.min(BLOCK, stat.size - position), position);
        if (!count) throw new Error('Chat changed while indexing');
        const bytes = carry.length ? Buffer.concat([carry, block.subarray(0, count)]) : block.subarray(0, count);
        const base = carry.length ? carryStart : position;
        let start = 0, newline;
        while ((newline = bytes.indexOf(10, start)) >= 0) {
            accept(bytes.subarray(start, newline), base + start);
            start = newline + 1;
        }
        carry = Buffer.from(bytes.subarray(start));
        carryStart = base + start;
        position += count;
    }
    accept(carry, carryStart);
    if (!offsets.length) throw new Error(`Unreadable chat document at ${file}: empty file`);
    cacheIndex(file, stat, header, offsets, maxBytes);
    return { header, offsets };
}

export function readChatHeader(fd, stat, file) {
    const blocks = [];
    let total = 0;
    for (let position = 0; position < stat.size;) {
        const bytes = readAt(fd, position, Math.min(stat.size, position + BLOCK));
        let start = 0, newline;
        while ((newline = bytes.indexOf(10, start)) >= 0) {
            if (total + newline - start > 0) {
                blocks.push(bytes.subarray(start, newline));
                const header = parseChatJson(Buffer.concat(blocks).toString('utf8'), `${file} header`);
                if (!header || typeof header !== 'object' || Array.isArray(header)) throw new Error(`Unreadable chat header at ${file}: expected an object`);
                return header;
            }
            start = newline + 1;
        }
        const rest = bytes.subarray(start);
        blocks.push(rest); total += rest.length;
        position += bytes.length;
    }
    const header = parseChatJson(Buffer.concat(blocks).toString('utf8'), `${file} header`);
    if (!header || typeof header !== 'object' || Array.isArray(header)) throw new Error(`Unreadable chat header at ${file}: expected an object`);
    return header;
}

/** Reverse block reads keep tail I/O proportional to the requested suffix after validation. */
function readTail(fd, stat, count) {
    if (!count) return [];
    const blocks = [];
    let lines = 0, inLine = false, position = stat.size;
    while (position > 0 && lines < count) {
        const start = Math.max(0, position - BLOCK), bytes = readAt(fd, start, position);
        blocks.unshift(bytes);
        for (let i = bytes.length - 1; i >= 0; i--) {
            if (bytes[i] === 10) { if (inLine) lines++; inLine = false; } else inLine = true;
        }
        position = start;
    }
    return Buffer.concat(blocks).toString('utf8').split('\n').filter(line => line.length > 0).slice(-count);
}

export function readIndexedChat(fd, stat, file, { tail = false, fromIndex = 0, limit = 0, maxBytes = 16 * 1024 * 1024 } = {}) {
    const { header, offsets } = scan(fd, stat, file, maxBytes);
    const totalMessages = offsets.length - 1;
    const start = tail ? Math.max(0, totalMessages - Math.max(1, Math.min(500, Math.floor(Number(limit) || 150))))
        : Math.max(0, Math.min(totalMessages, Math.floor(Number(fromIndex) || 0)));
    const end = tail || !(Number(limit) > 0) ? totalMessages : Math.min(totalMessages, start + Math.floor(Number(limit)));
    const lines = tail ? readTail(fd, stat, end - start)
        : start === end ? [] : readAt(fd, offsets[start + 1], end + 1 < offsets.length ? offsets[end + 1] : stat.size)
            .toString('utf8').split('\n').filter(line => line.length > 0);
    return { header: structuredClone(header), body: lines.map(line => parseChatJson(line, file)),
        integrity: header.chat_metadata?.integrity ?? '', totalMessages, fromIndex: start, nextIndex: end,
        updatedAt: Math.floor(stat.mtimeMs), createdAt: Math.floor(stat.birthtimeMs || stat.ctimeMs) };
}
