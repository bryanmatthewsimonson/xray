// Contextual Chunk Enrichment for X-Ray Local RAG (Phase 4).
//
// PURE module: zero DOM, zero chrome.*, zero network.
// Solves pronoun, speaker, and temporal drift in long podcasts and
// investigative articles (Anthropic "Contextual Retrieval" pattern):
//   1. Zero-cost deterministic contextual header built from title,
//      author, source_type, publish year, topic beats, speaker, and
//      resolved entity names — always available offline.
//   2. Optional loopback-pinned LM Studio 1-sentence coreference header
//      (`/v1/chat/completions`), cached per chunk fingerprint in derived
//      IndexedDB `xray-rag-index` without altering raw displayed text.

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export const CONTEXT_ENRICH_MAX_CHUNKS = 8;

/**
 * Validate and normalize an LM Studio base URL to its loopback-pinned
 * `/v1/chat/completions` endpoint. Returns null if not loopback.
 */
export function normalizeLmStudioChatUrl(rawUrl) {
    const raw = String(rawUrl || '').trim();
    if (!raw) return null;
    let parsed;
    try { parsed = new URL(raw); } catch (_) { return null; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    if (parsed.username || parsed.password) return null;
    return `${parsed.protocol}//${parsed.host}/v1/chat/completions`;
}

/**
 * Build a zero-cost deterministic 1-line situational context header
 * describing who/when/what a chunk belongs to (never mutates raw text).
 */
export function buildDeterministicContextHeader(chunk) {
    if (!chunk || typeof chunk !== 'object') return '';
    const bits = [];
    if (chunk.sourceType) bits.push(chunk.sourceType.replace(/-/g, ' '));
    else if (chunk.kind) bits.push(chunk.kind);
    if (chunk.title) bits.push(`"${String(chunk.title).trim().slice(0, 110)}"`);
    if (chunk.author) bits.push(`by ${String(chunk.author).trim().slice(0, 60)}`);
    if (chunk.publishedAt) {
        const ms = chunk.publishedAt < 1e12 ? chunk.publishedAt * 1000 : chunk.publishedAt;
        const yr = new Date(ms).getUTCFullYear();
        if (yr >= 1900 && yr <= 2100) bits.push(`(${yr})`);
    }
    if (chunk.heading) bits.push(`section: ${String(chunk.heading).trim().slice(0, 80)}`);
    if (chunk.speaker) bits.push(`speaker: ${String(chunk.speaker).trim().slice(0, 60)}`);
    if (Array.isArray(chunk.entityNames) && chunk.entityNames.length > 0) {
        bits.push(`entities: ${chunk.entityNames.slice(0, 5).join(', ')}`);
    }
    if (Array.isArray(chunk.beats) && chunk.beats.length > 0) {
        bits.push(`topics: ${chunk.beats.slice(0, 3).join(', ')}`);
    }
    return bits.join(' · ').slice(0, 340);
}

/**
 * Build a local loopback LM Studio chat-completions request that returns
 * concise 1-sentence coreference context headers for up to 8 chunks of one
 * document (resolving pronouns, dates, and implicit subjects).
 */
export function buildContextEnrichChatRequest({
    lmStudioUrl = '',
    lmStudioModel = '',
    docTitle = '',
    docSummary = '',
    chunks = []
} = {}) {
    const url = normalizeLmStudioChatUrl(lmStudioUrl || 'http://127.0.0.1:1234/v1');
    if (!url) {
        return { ok: false, error: 'LM Studio URL must be a loopback address (127.0.0.1 or localhost).' };
    }
    const batch = (Array.isArray(chunks) ? chunks : [])
        .filter((c) => c && c.chunkId && c.text)
        .slice(0, CONTEXT_ENRICH_MAX_CHUNKS);
    if (batch.length === 0) {
        return { ok: false, error: 'No chunks provided for contextual enrichment.' };
    }

    const lines = [
        `DOCUMENT TITLE: ${String(docTitle || batch[0].title || '').trim()}`,
        docSummary ? `DOCUMENT OPENING CONTEXT: ${String(docSummary).replace(/\s+/g, ' ').trim().slice(0, 900)}` : '',
        '',
        'CHUNKS TO SITUATE (return strict JSON object mapping chunkId -> 1 concise sentence resolving pronouns, speakers, and dates):'
    ].filter(Boolean);

    for (const c of batch) {
        const meta = [c.heading, c.speaker ? `Speaker: ${c.speaker}` : ''].filter(Boolean).join(' · ');
        lines.push(`[${c.chunkId}]${meta ? ` (${meta})` : ''}\n${String(c.text).replace(/\s+/g, ' ').trim().slice(0, 500)}`);
    }

    const body = {
        temperature: 0.1,
        max_tokens: 1024,
        messages: [
            {
                role: 'system',
                content: 'Write a concise 1-sentence situational context header (max 30 words) for each chunk so a search index knows who is speaking, what entity/event pronouns refer to, and the timeframe. Output ONLY a valid JSON object mapping each chunkId string to its 1-sentence context string.'
            },
            { role: 'user', content: lines.join('\n\n') }
        ]
    };
    const model = String(lmStudioModel || '').trim();
    if (model) body.model = model;

    return {
        ok: true,
        url,
        headers: { 'content-type': 'application/json' },
        body,
        chunkIds: batch.map((c) => c.chunkId)
    };
}

/**
 * Parse an LM Studio `/v1/chat/completions` response into `{ [chunkId]: contextHeader }`.
 */
export function parseContextEnrichChatResponse(data, expectedChunkIds = []) {
    const content = data && Array.isArray(data.choices) && data.choices[0]
        && data.choices[0].message && typeof data.choices[0].message.content === 'string'
        ? data.choices[0].message.content.trim()
        : '';
    if (!content) return { ok: false, error: 'Empty response from LM Studio contextualizer.', headers: {} };

    const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(content);
    const candidate = (fenceMatch ? fenceMatch[1] : content).trim();
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace === -1 || lastBrace <= firstBrace) {
        return { ok: false, error: 'LM Studio contextualizer did not return a JSON object.', headers: {} };
    }

    let parsed;
    try { parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1)); }
    catch (_) { return { ok: false, error: 'Could not parse JSON from LM Studio contextualizer.', headers: {} }; }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: 'LM Studio contextualizer returned non-object JSON.', headers: {} };
    }

    const allowed = new Set(expectedChunkIds || []);
    const headers = {};
    for (const [k, v] of Object.entries(parsed)) {
        if (allowed.size > 0 && !allowed.has(k)) continue;
        if (typeof v === 'string' && v.trim()) {
            headers[k] = v.replace(/\s+/g, ' ').trim().slice(0, 280);
        }
    }
    return { ok: true, headers };
}
