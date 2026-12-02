// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Memory-graph vector index — IO shell.
//
// All side-effect-free helpers (text/hash builders, validation, sync-plan
// computation) live in `vector-index-core.js`. This file owns the parts that
// reach across module boundaries: profile resolution from connection-manager,
// `/api/vector/*` calls via EmbeddingService, and the high-level
// `findSimilarNodes` / `syncVectorIndex` orchestration.

function getEmbeddingService() {
    return Luker.getContext().embeddingService;
}
import {
    validateVectorConfig,
    buildCollectionId,
    buildNodeVectorText,
    ensureVectorIndexState,
    buildDesiredIndexEntries,
    diffAgainstRemote,
} from './vector-index-core.js';

export {
    validateVectorConfig,
    buildCollectionId,
    buildNodeVectorText,
    ensureVectorIndexState,
};

// ---------------------------------------------------------------------------
// Profile resolution from memory-graph settings
// ---------------------------------------------------------------------------

/**
 * Resolves the embedding profile that memory-graph is configured to use,
 * based on its own `embeddingProfileId` setting.
 * @param {object} settings
 * @returns {object|null}
 */
export function getVectorConfigFromSettings(settings) {
    const id = String(settings?.embeddingProfileId || '').trim();
    if (!id) return null;
    return Luker.getContext().connectionProfiles.embedding.getById(id) || null;
}

/**
 * Resolves the rerank profile that memory-graph is configured to use, based on
 * its own `rerankProfileId` setting.
 * @param {object} settings
 * @returns {object|null}
 */
export function getRerankProfileFromSettings(settings) {
    const id = String(settings?.rerankProfileId || '').trim();
    if (!id) return null;
    return Luker.getContext().connectionProfiles.rerank.getById(id) || null;
}

// ---------------------------------------------------------------------------
// Backend API wrappers — delegate to EmbeddingService
// ---------------------------------------------------------------------------

/**
 * Insert items into the vector collection.
 * @param {string} collectionId
 * @param {object} profile
 * @param {Array<object>} items
 * @param {AbortSignal} [signal]
 */
export async function insertVectorItems(collectionId, profile, items, signal) {
    if (!items?.length) return;
    if (!profile) return;
    await getEmbeddingService().insert({
        profile,
        collectionId,
        items: items.map(item => ({
            hash: item.hash,
            text: item.text,
            index: item.index,
            metadata: { ...(item.metadata || {}), ...(item.nodeId ? { nodeId: item.nodeId } : {}) },
        })),
        signal,
    });
}

/**
 * Query the vector collection for similar items.
 * @param {string} collectionId
 * @param {object} profile
 * @param {string} searchText
 * @param {number} [topK=10]
 * @param {number} [threshold=0.0]
 * @param {AbortSignal} [signal]
 * @param {boolean} [includeVectors=false]
 */
export async function queryVectorCollection(collectionId, profile, searchText, topK = 10, threshold = 0.0, signal, includeVectors = false) {
    if (!profile) return [];
    const response = await getEmbeddingService().query({
        profile,
        collectionId,
        searchText,
        topK,
        threshold,
        includeVectors,
        signal,
    });
    if (response && Array.isArray(response.metadata)) {
        const result = response.metadata;
        if (includeVectors && Array.isArray(response.queryVector)) {
            result.__queryVector = response.queryVector;
        }
        return result;
    }
    return [];
}

// ---------------------------------------------------------------------------
// [hark ragsplit 20261201] Long query splitting for embedding recall.
// Embedding models (e.g. BAAI/bge-m3, 8192-token input cap) reject over-long
// inputs (SiliconFlow 400 code 20015). Queries whose estimated token count is
// above RAG_SPLIT_MAX_TOKENS are split on paragraph / sentence boundaries,
// queried per segment, and merged. Short queries take the original path.
// Estimate: CJK / fullwidth = 1 token per char, astral (emoji) = 3, other
// (HTML / latin / digits) = 1 token per 2 chars (measured ~2.6 for HTML).
// ---------------------------------------------------------------------------
export const RAG_SPLIT_MAX_TOKENS = 6000;
export const RAG_SPLIT_MAX_SEGMENTS = 6;
const RAG_SPLIT_CONCURRENCY = 3;
const RAG_SPLIT_SENTENCE_END = new Set(['。', '！', '？', '!', '?', '；', ';', '…', '.', '>', '｜', '|']);

function ragSplitCharCost(ch) {
    const cp = ch.codePointAt(0);
    if (cp > 0xFFFF) return 3;
    if ((cp >= 0x2E80 && cp <= 0x9FFF) || (cp >= 0xAC00 && cp <= 0xD7AF) || (cp >= 0xF900 && cp <= 0xFAFF)
        || (cp >= 0xFE30 && cp <= 0xFE4F) || (cp >= 0xFF00 && cp <= 0xFFEF) || (cp >= 0x3000 && cp <= 0x303F)) return 1;
    return 0.5;
}

export function estimateEmbeddingTokens(text) {
    let total = 0;
    for (const ch of String(text || '')) total += ragSplitCharCost(ch);
    return Math.ceil(total);
}

function ragSplitHard(piece, maxTokens) {
    const out = [];
    let cur = '';
    let curT = 0;
    for (const ch of piece) {
        const c = ragSplitCharCost(ch);
        if (cur && curT + c > maxTokens) {
            out.push(cur);
            cur = '';
            curT = 0;
        }
        cur += ch;
        curT += c;
    }
    if (cur) out.push(cur);
    return out;
}

function ragSplitSentences(line) {
    const out = [];
    let cur = '';
    const chars = Array.from(line);
    for (let i = 0; i < chars.length; i++) {
        cur += chars[i];
        if (RAG_SPLIT_SENTENCE_END.has(chars[i]) && !RAG_SPLIT_SENTENCE_END.has(chars[i + 1] || '')) {
            out.push(cur);
            cur = '';
        }
    }
    if (cur) out.push(cur);
    return out;
}

function ragSplitPack(units, limit) {
    const segments = [];
    let cur = [];
    let curT = 0;
    for (const unit of units) {
        const sep = cur.length && cur[cur.length - 1].joinNext ? 1 : 0;
        if (cur.length && curT + sep + unit.tokens > limit) {
            segments.push(cur);
            cur = [];
            curT = 0;
        }
        curT += (cur.length && cur[cur.length - 1].joinNext ? 1 : 0) + unit.tokens;
        cur.push(unit);
    }
    if (cur.length) segments.push(cur);
    return segments;
}

/**
 * Split an over-long recall query into segments that each fit the embedding
 * input budget. Returns [text] unchanged when it already fits.
 * Nothing but whitespace between pieces is dropped.
 */
export function splitQueryTextForEmbedding(text, maxTokens = RAG_SPLIT_MAX_TOKENS, maxSegments = RAG_SPLIT_MAX_SEGMENTS) {
    const source = String(text || '');
    if (estimateEmbeddingTokens(source) <= maxTokens) return [source];

    // Paragraph/line units -> sentence units -> hard char units.
    const units = [];
    // Joins inside a line keep their exact characters; lines are re-joined with '\n'.
    for (const rawLine of source.split(/\r?\n/)) {
        if (!rawLine.trim()) continue;
        const lineT = estimateEmbeddingTokens(rawLine);
        if (lineT <= maxTokens) {
            units.push({ text: rawLine, tokens: lineT, joinNext: '\n' });
            continue;
        }
        const sentences = ragSplitSentences(rawLine);
        for (let si = 0; si < sentences.length; si++) {
            const s = sentences[si];
            const pieces = estimateEmbeddingTokens(s) <= maxTokens ? [s] : ragSplitHard(s, Math.max(1, Math.floor(maxTokens / 12)));
            for (const p of pieces) units.push({ text: p, tokens: estimateEmbeddingTokens(p), joinNext: '' });
        }
        if (units.length) units[units.length - 1].joinNext = '\n';
    }
    if (units.length === 0) return [source];

    const minimal = ragSplitPack(units, maxTokens);
    let segments = minimal;
    if (minimal.length > 1) {
        // Balance: smallest limit that still yields the same segment count
        // (keeps segments similar in size instead of one full + one tiny).
        const count = minimal.length;
        const totalT = units.reduce((acc, u) => acc + u.tokens + 1, 0);
        let lo = Math.max(1, Math.ceil(totalT / count));
        let hi = maxTokens;
        let best = minimal;
        while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const packed = ragSplitPack(units, mid);
            if (packed.length <= count && packed.every(seg => seg.every(u => u.tokens <= mid))) {
                best = packed;
                hi = mid - 1;
            } else {
                lo = mid + 1;
            }
        }
        segments = best;
    }
    if (segments.length > maxSegments) {
        // Cannot fit within maxSegments without exceeding the per-segment
        // budget; keep every segment (no content dropped) and say so.
        console.warn(`[memory-graph] RAG query split into ${segments.length} segments (> ${maxSegments}) to stay under ${maxTokens} tokens each`);
    }
    return segments.map(seg => seg.map((u, i) => u.text + (i < seg.length - 1 ? u.joinNext : '')).join(''));
}

function ragSplitIsAbort(err, signal) {
    if (signal?.aborted) return true;
    const name = String(err?.name || '');
    return name === 'AbortError' || name === 'TimeoutError';
}

async function querySegmentsMerged(collectionId, profile, segments, topK, threshold, signal, includeVectors, state) {
    const settled = new Array(segments.length);
    let next = 0;
    const worker = async () => {
        while (next < segments.length) {
            const idx = next++;
            if (signal?.aborted) {
                settled[idx] = { status: 'rejected', reason: signal.reason || new DOMException('Aborted', 'AbortError') };
                continue;
            }
            try {
                const value = await queryVectorCollection(collectionId, profile, segments[idx], topK, threshold, signal, includeVectors);
                settled[idx] = { status: 'fulfilled', value };
            } catch (reason) {
                settled[idx] = { status: 'rejected', reason };
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(RAG_SPLIT_CONCURRENCY, segments.length) }, worker));

    const failures = settled.filter(s => s.status === 'rejected');
    const abortFailure = failures.find(s => ragSplitIsAbort(s.reason, signal));
    if (abortFailure) throw abortFailure.reason;
    const successes = settled.filter(s => s.status === 'fulfilled');
    if (successes.length === 0) throw failures[0]?.reason || new Error('Vector query failed for all segments');
    if (failures.length > 0) {
        console.warn(`[memory-graph] RAG split query: ${failures.length}/${segments.length} segments failed; using the rest`, failures.map(f => f.reason));
    }

    // Merge: keep the highest score per node (or per hash when unresolved).
    const best = new Map();
    const queryVectors = [];
    for (const s of successes) {
        const hits = Array.isArray(s.value) ? s.value : [];
        if (includeVectors && Array.isArray(hits.__queryVector)) queryVectors.push(hits.__queryVector);
        for (const hit of hits) {
            const nodeId = String(hit?.nodeId || '').trim() || state?.hashToNodeId?.[hit?.hash] || '';
            const key = nodeId ? `n:${nodeId}` : `h:${hit?.hash}`;
            const prev = best.get(key);
            if (!prev || (Number(hit.score) || 0) > (Number(prev.score) || 0)) best.set(key, hit);
        }
    }
    const merged = Array.from(best.values()).sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
    if (includeVectors && queryVectors.length > 0) {
        // Mean of the per-segment query vectors, L2-normalised.
        const dim = queryVectors[0].length;
        const usable = queryVectors.filter(v => v.length === dim);
        const mean = new Array(dim).fill(0);
        for (const v of usable) for (let i = 0; i < dim; i++) mean[i] += Number(v[i]) || 0;
        const norm = Math.sqrt(mean.reduce((acc, x) => acc + x * x, 0)) || 1;
        merged.__queryVector = mean.map(x => x / norm);
    }
    return merged;
}

/**
 * Delete items from the collection by hash.
 */
export async function deleteVectorItems(collectionId, profile, hashes, signal) {
    if (!hashes?.length) return;
    if (!profile) return;
    await getEmbeddingService().deleteByHashes({
        profile,
        collectionId,
        hashes,
        signal,
    });
}

/**
 * Purge a collection across all sources. Profile-agnostic.
 */
export async function purgeVectorCollection(collectionId, signal) {
    await getEmbeddingService().purgeCollection({ collectionId, signal });
}

/**
 * Rerank documents against a query.
 */
export async function rerankDocuments(query, documents, rerankProfile, topK = 10, signal) {
    if (!rerankProfile) return [];
    const docObjects = (documents || []).map((text, index) => ({ text: String(text || ''), index }));
    const results = await getEmbeddingService().rerank({
        profile: rerankProfile,
        query,
        documents: docObjects,
        topK,
        signal,
    });
    return Array.isArray(results)
        ? results.map(r => ({
            index: typeof r?.index === 'number' ? r.index : -1,
            score: Number(r?.relevance_score ?? r?.score) || 0,
        })).filter(r => r.index >= 0)
        : [];
}

// ---------------------------------------------------------------------------
// High-level operations: sync index, find similar nodes
// ---------------------------------------------------------------------------

/**
 * Sync the vector index for a store.
 *
 * @param {object} store
 * @param {object} profile
 * @param {string} chatId
 * @param {object} [options]
 * @param {boolean} [options.purge=false]
 * @param {boolean} [options.force=false]
 * @param {AbortSignal} [options.signal]
 * @param {Array} [options.schema]
 * @param {(progress: {current: number, total: number}) => void} [options.onProgress]
 * @param {boolean} [options.tolerateErrors=false] When true, batch failures are logged and their
 *   nodeIds returned in `failedNodeIds` instead of aborting the whole sync.
 */
export async function syncVectorIndex(store, profile, chatId, options = {}) {
    const { purge = false, force = false, signal, schema = null, onProgress = null, tolerateErrors = false } = options;
    const validation = validateVectorConfig(profile);
    if (!validation.valid) {
        const state = ensureVectorIndexState(store);
        state.lastWarning = validation.error;
        return { insertedCount: 0, deletedCount: 0, stats: { total: 0, indexed: 0, pending: 0, stale: 0 }, failedNodeIds: [] };
    }

    const state = ensureVectorIndexState(store);
    const collectionId = buildCollectionId(chatId);
    const sourceDiff = state.source !== profile.source;
    const modelDiff = state.model !== (profile.model || '');
    const collectionDiff = state.collectionId !== collectionId;
    const configChanged = sourceDiff || modelDiff || collectionDiff;

    // Explicit purge / config change: physically clear the server-side collection.
    // After this, the listHashes call below sees an empty set and every eligible
    // node goes into toInsert.
    if (purge || force || configChanged || state.dirty) {
        const wipeReason = [
            purge && 'purge',
            force && 'force',
            state.dirty && 'dirty',
            sourceDiff && `source ${JSON.stringify(state.source)}→${JSON.stringify(profile.source)}`,
            modelDiff && `model ${JSON.stringify(state.model)}→${JSON.stringify(profile.model || '')}`,
            collectionDiff && `collection ${JSON.stringify(state.collectionId)}→${JSON.stringify(collectionId)}`,
        ].filter(Boolean).join(', ');
        console.warn(`[memory-graph/vector-index] purge before rebuild: ${wipeReason} (had ${Object.keys(state.nodeToHash).length} in mirror)`);
        await purgeVectorCollection(collectionId, signal);
        state.source = profile.source;
        state.model = profile.model || '';
        state.collectionId = collectionId;
        state.dirty = false;
        state.lastWarning = '';
    }

    // Server-side hashes are the source of truth. state.nodeToHash was a legacy
    // client-side cache that could silently drift out of sync with the collection
    // (external purge, silent partial insert failure, storage migration, ST upgrade,
    // user data path change). Ask the server what's actually stored instead.
    let remoteHashes = new Set();
    try {
        const hashList = await getEmbeddingService().listHashes({ profile, collectionId, signal });
        remoteHashes = new Set((hashList || []).map(h => Number(h)));
    } catch (error) {
        console.warn('[memory-graph/vector-index] listHashes failed, treating remote as empty:', error);
    }

    const desiredByHash = buildDesiredIndexEntries(store, profile, schema);
    const plan = diffAgainstRemote(desiredByHash, remoteHashes);
    const failedNodeIds = [];

    if (plan.toDelete.length > 0) {
        try {
            await deleteVectorItems(collectionId, profile, plan.toDelete, signal);
            for (const h of plan.toDelete) remoteHashes.delete(h);
        } catch (error) {
            if (!tolerateErrors) throw error;
            console.error('[memory-graph/vector-index] delete failed:', error);
        }
    }

    if (plan.toInsert.length > 0) {
        const BATCH_SIZE = 50;
        const total = plan.toInsert.length;
        let processed = 0;
        for (let i = 0; i < total; i += BATCH_SIZE) {
            if (signal?.aborted) break;
            const batch = plan.toInsert.slice(i, i + BATCH_SIZE);
            try {
                await insertVectorItems(collectionId, profile, batch, signal);
                for (const entry of batch) remoteHashes.add(entry.hash);
            } catch (error) {
                if (!tolerateErrors) throw error;
                console.error('[memory-graph/vector-index] batch insert failed, skipping batch:', error, batch.map(b => b.nodeId));
                for (const entry of batch) failedNodeIds.push(entry.nodeId);
            }
            processed += batch.length;
            if (typeof onProgress === 'function') {
                try { onProgress({ current: processed, total }); } catch (_) { /* noop */ }
            }
        }
    }

    // Rebuild in-memory mirror from server truth (desired ∩ remoteHashes-after-sync).
    // Consumers (query hit reverse lookup at line 313, export tooling) read from
    // this mirror. Because we start from `desiredByHash` and filter by what
    // actually made it onto the server, the mirror cannot drift into ghost entries.
    state.nodeToHash = {};
    state.hashToNodeId = {};
    for (const [hash, entry] of desiredByHash) {
        if (remoteHashes.has(hash)) {
            state.nodeToHash[entry.nodeId] = hash;
            state.hashToNodeId[hash] = entry.nodeId;
        }
    }

    const insertedCount = plan.toInsert.length - failedNodeIds.length;
    if (insertedCount > 0 || plan.toDelete.length > 0) {
        const failedNote = failedNodeIds.length > 0 ? `, ${failedNodeIds.length} failed` : '';
        console.log(`[memory-graph/vector-index] sync ${chatId}: +${insertedCount} -${plan.toDelete.length}${failedNote}, indexed=${Object.keys(state.nodeToHash).length}`);
    }

    return {
        insertedCount,
        deletedCount: plan.toDelete.length,
        stats: plan.stats,
        failedNodeIds,
    };
}

/**
 * Find graph nodes similar to the given text using vector search.
 *
 * @param {string} queryText
 * @param {object} store
 * @param {object} profile
 * @param {string} chatId
 * @param {object} [options]
 * @returns {Promise<Array<{nodeId: string, score: number, vector?: number[]}>>}
 */
export async function findSimilarNodes(queryText, store, profile, chatId, options = {}) {
    const { topK = 20, threshold = 0.0, includeVectors = false, signal } = options;
    const validation = validateVectorConfig(profile);
    if (!validation.valid) return [];

    const state = ensureVectorIndexState(store);
    const collectionId = state.collectionId || buildCollectionId(chatId);

    // [hark ragsplit 20261201] Over-long query text is split into segments,
    // each queried separately, results merged (max score per node).
    const querySegments = splitQueryTextForEmbedding(queryText);
    const isSplitQuery = querySegments.length > 1;
    const rawResults = isSplitQuery
        ? await querySegmentsMerged(collectionId, profile, querySegments, topK, threshold, signal, includeVectors, state)
        : await queryVectorCollection(collectionId, profile, queryText, topK, threshold, signal, includeVectors);

    const results = [];
    for (const hit of rawResults) {
        const nodeId = String(hit.nodeId || '').trim() || state.hashToNodeId?.[hit.hash] || '';
        if (!nodeId) continue;
        const node = store.nodes?.[nodeId];
        if (!node || node.archived) continue;
        const entry = { nodeId, score: Number(hit.score) || 0 };
        if (includeVectors && Array.isArray(hit.vector) && hit.vector.length > 0) {
            entry.vector = hit.vector;
        }
        results.push(entry);
    }

    let sorted = results.sort((a, b) => b.score - a.score);
    if (isSplitQuery) {
        const bestByNode = new Map();
        for (const entry of sorted) {
            if (!bestByNode.has(entry.nodeId)) bestByNode.set(entry.nodeId, entry);
        }
        sorted = Array.from(bestByNode.values()).slice(0, Math.max(0, Number(topK) || 0));
    }
    if (includeVectors && Array.isArray(rawResults.__queryVector)) {
        sorted.__queryVector = rawResults.__queryVector;
    }
    return sorted;
}
