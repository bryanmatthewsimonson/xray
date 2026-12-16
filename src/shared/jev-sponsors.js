// YouTube & podcast sponsor-segment detection via TypeSafe Jev — Slice J.5.
//
// PURE module: no chrome.*, no network, no DOM.
// Converts timestamped transcript segments/paragraphs into overlapping
// token-bounded windows, runs coarse block classification (`choice`) plus
// optional fine cue-level boundary refinement (`noul`), and merges contiguous
// sponsor intervals deterministically in JS.
//
// Constitutional posture (Art. 3 & Art. 4.2; OQ.4 ruling):
//   - Non-destructive: sponsor intervals fold visually in the Reader and may
//     be masked locally for analysis without altering `article.markdown` or
//     canonical `articleHash`.

export const JEV_SPONSORS_VERSION = 'jev-sponsors-v1';
export const SPONSOR_WINDOW_MAX_CHARS = 42000;
export const SPONSOR_WINDOW_OVERLAP = 2;
export const SPONSOR_BLOCK_THRESHOLD = 0.72;
export const SPONSOR_CUE_THRESHOLD = 0.65;

export const SPONSOR_CATEGORIES = Object.freeze([
    'content', 'sponsor', 'selfpromo', 'interaction', 'intro_outro'
]);

export const SPONSOR_CATEGORY_CRITERIA = Object.freeze({
    content:     'Actual video or podcast substance: discussion, reporting, interview, commentary, storytelling, or educational content.',
    sponsor:     'Paid sponsor read, third-party ad read, promo code/discount pitch, affiliate offer, or product placement.',
    selfpromo:   'Creator promoting their own merch, Patreon, Substack paid tier, course, book, live event, or sister channel.',
    interaction: 'Brief reminder to like, subscribe, hit the bell, leave a comment, or rate/review the podcast.',
    intro_outro: 'Generic show bumper, intro/outro boilerplate, credits, or closing sign-off without substantive content.'
});

export const SPONSOR_CATEGORY_LABELS = Object.freeze({
    sponsor:     'Sponsor read',
    selfpromo:   'Self-promotion',
    interaction: 'Engagement reminder',
    intro_outro: 'Intro / outro',
    intro:       'Intro',
    outro:       'Outro'
});

/**
 * Format seconds as MM:SS or H:MM:SS.
 */
export function formatTimestamp(sec) {
    const total = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * Parse a timestamp in seconds from a URL or text containing `t=123`,
 * `t=123s`, or `[MM:SS]` / `[H:MM:SS]`. Returns `null` when absent.
 */
export function parseTimestampSecondsFromText(text) {
    const s = String(text || '');
    const tParam = s.match(/[?&#]t=(\d+(?:\.\d+)?)s?\b/i);
    if (tParam) {
        const n = Number(tParam[1]);
        if (Number.isFinite(n) && n >= 0) return n;
    }
    const clock = s.match(/\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/);
    if (clock) {
        const h = clock[3] !== undefined ? Number(clock[1]) : 0;
        const m = clock[3] !== undefined ? Number(clock[2]) : Number(clock[1]);
        const sec = clock[3] !== undefined ? Number(clock[3]) : Number(clock[2]);
        return h * 3600 + m * 60 + sec;
    }
    return null;
}

/**
 * Extract timestamped transcript blocks from `timeMap`, raw YouTube cues,
 * or timestamped markdown paragraphs.
 *
 * @returns {Array<{index:number, startSec:number, endSec:number, text:string, subCues?:Array<{startSec:number, endSec:number, text:string}>}>}
 */
export function extractTimestampedBlocks({ timeMap = null, cues = null, bodyText = '' } = {}) {
    const body = String(bodyText || '');

    // 1. Diarized `timeMap` (WhisperX / AssemblyAI / Deepgram).
    if (Array.isArray(timeMap) && timeMap.length > 0 && body) {
        const blocks = [];
        for (const entry of timeMap) {
            if (!entry || !Number.isFinite(entry.startSec)) continue;
            const text = body.slice(entry.start || 0, entry.end || 0).replace(/\s+/g, ' ').trim();
            if (!text) continue;
            blocks.push({
                index: blocks.length,
                startSec: Math.max(0, Number(entry.startSec)),
                endSec: Math.max(Number(entry.startSec), Number(entry.endSec != null ? entry.endSec : entry.startSec)),
                text
            });
        }
        if (blocks.length > 0) return blocks;
    }

    // 2. Raw YouTube caption cues grouped into ~30s blocks (keeping subCues for refinement).
    if (Array.isArray(cues) && cues.length > 0) {
        const blocks = [];
        let cur = null;
        for (const ev of cues) {
            if (!ev || !String(ev.text || '').trim()) continue;
            const startSec = Math.max(0, (Number(ev.startMs) || 0) / 1000);
            const durSec = Math.max(0.5, (Number(ev.durationMs) || 2500) / 1000);
            const endSec = startSec + durSec;
            const text = String(ev.text).replace(/\s+/g, ' ').trim();
            const cue = { startSec, endSec, text };
            if (!cur || (startSec - cur.startSec >= 30 && cur.text.length >= 160) || cur.text.length >= 420) {
                cur = { index: blocks.length, startSec, endSec, text, subCues: [cue] };
                blocks.push(cur);
            } else {
                cur.endSec = Math.max(cur.endSec, endSec);
                cur.text = `${cur.text} ${text}`;
                cur.subCues.push(cue);
            }
        }
        if (blocks.length > 0) return blocks;
    }

    // 3. Timestamped markdown paragraphs (`[04:12](…&t=252s) …`).
    if (body) {
        const paras = body.split(/\n{2,}/);
        const blocks = [];
        for (const raw of paras) {
            const p = raw.trim();
            if (!p) continue;
            const startSec = parseTimestampSecondsFromText(p);
            if (startSec === null) continue;
            const clean = p.replace(/\[[^\]]+\]\([^)]+\)/g, '').replace(/\s+/g, ' ').trim();
            if (!clean) continue;
            blocks.push({ index: blocks.length, startSec, endSec: startSec + 20, text: clean });
        }
        for (let i = 0; i < blocks.length - 1; i++) {
            if (blocks[i + 1].startSec > blocks[i].startSec) {
                blocks[i].endSec = blocks[i + 1].startSec;
            }
        }
        return blocks;
    }

    return [];
}

/**
 * Partition blocks into overlapping windows sized safely inside Jev's
 * standard per-request token budget (handles 4+ hour podcasts without
 * requiring Long Context mode).
 */
export function partitionIntoWindows(blocks, {
    maxChars = SPONSOR_WINDOW_MAX_CHARS,
    maxBlocks = 55,
    overlap = SPONSOR_WINDOW_OVERLAP
} = {}) {
    const list = Array.isArray(blocks) ? blocks : [];
    if (list.length === 0) return [];
    const windows = [];
    let start = 0;
    while (start < list.length) {
        let chars = 0;
        let end = start;
        while (end < list.length && (end - start) < maxBlocks) {
            const nextLen = (list[end].text || '').length + 48;
            if (end > start && chars + nextLen > maxChars) break;
            chars += nextLen;
            end++;
        }
        windows.push(list.slice(start, end));
        if (end >= list.length) break;
        start = Math.max(start + 1, end - overlap);
    }
    return windows;
}

/**
 * Pass 1 (coarse): build one parallel Jev request classifying every block in a window.
 */
export function buildSponsorWindowRequest(windowBlocks, { title = '', channel = '' } = {}) {
    const compact = (Array.isArray(windowBlocks) ? windowBlocks : []).map((b) => ({
        index: b.index,
        start: formatTimestamp(b.startSec),
        end: formatTimestamp(b.endSec),
        text: String(b.text || '').slice(0, 750)
    }));

    const questions = {};
    for (const b of compact) {
        questions[`block_${b.index}`] = {
            type: 'choice',
            instructions: `Classify transcript block ${b.index} (${b.start}–${b.end}) in context of surrounding blocks.`,
            criteria: { ...SPONSOR_CATEGORY_CRITERIA }
        };
    }

    return {
        state: {
            title: String(title || '').slice(0, 240),
            channel: String(channel || '').slice(0, 140),
            transcript_blocks: compact
        },
        questions
    };
}

function clampProb(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(1, n));
}

/**
 * Pass 2 (fine boundary refinement): refine start/end edges over sub-cues
 * of a boundary block.
 */
export function buildBoundaryRefinementRequest(subCues, category = 'sponsor') {
    const label = SPONSOR_CATEGORY_LABELS[category] || category;
    const compact = (Array.isArray(subCues) ? subCues : []).slice(0, 40).map((c, idx) => ({
        index: idx,
        start: formatTimestamp(c.startSec),
        end: formatTimestamp(c.endSec),
        text: String(c.text || '').slice(0, 260)
    }));
    const questions = {};
    compact.forEach((c, idx) => {
        questions[`cue_${idx}`] = {
            type: 'noul',
            instructions: `Is cue ${idx} (${c.start}–${c.end}) part of the ${label} rather than normal video/podcast content?`
        };
    });
    return {
        state: { segment_category: label, cues: compact },
        questions,
        cues: (Array.isArray(subCues) ? subCues : []).slice(0, 40)
    };
}

export function refineSegmentBounds(segment, subCues, answers, { threshold = SPONSOR_CUE_THRESHOLD } = {}) {
    const list = Array.isArray(subCues) ? subCues : [];
    const hits = [];
    list.forEach((c, idx) => {
        const entry = answers && answers[`cue_${idx}`];
        const prob = entry && typeof entry === 'object' ? clampProb(entry.noul) : null;
        if (prob !== null && prob >= threshold) hits.push(c);
    });
    if (hits.length === 0) return segment;
    return {
        ...segment,
        startSec: Math.round(hits[0].startSec * 10) / 10,
        endSec: Math.round(hits[hits.length - 1].endSec * 10) / 10
    };
}

/**
 * Merge window answers (taking highest non-content probability on overlap
 * blocks) into contiguous timestamp segments.
 */
export function mergeSponsorWindowResults(blocks, answerMaps = [], {
    threshold = SPONSOR_BLOCK_THRESHOLD,
    maxGapSec = 10
} = {}) {
    const bestByIndex = new Map();
    for (const answers of (Array.isArray(answerMaps) ? answerMaps : [])) {
        if (!answers || typeof answers !== 'object') continue;
        for (const [k, ans] of Object.entries(answers)) {
            if (!k.startsWith('block_') || !ans || typeof ans !== 'object') continue;
            const idx = Number(k.slice('block_'.length));
            if (!Number.isInteger(idx)) continue;
            const choice = ans.choice;
            if (!SPONSOR_CATEGORIES.includes(choice) || choice === 'content') continue;
            const prob = ans.probabilities ? clampProb(ans.probabilities[choice]) : clampProb(ans.confidence);
            if (prob === null || prob < threshold) continue;
            const prev = bestByIndex.get(idx);
            if (!prev || prob > prev.prob) {
                bestByIndex.set(idx, { category: choice, prob });
            }
        }
    }

    const blockByIndex = new Map((Array.isArray(blocks) ? blocks : []).map((b) => [b.index, b]));
    const flagged = [...bestByIndex.entries()]
        .map(([idx, hit]) => ({ block: blockByIndex.get(idx), ...hit }))
        .filter((x) => x.block)
        .sort((a, b) => a.block.startSec - b.block.startSec);

    const segments = [];
    for (const item of flagged) {
        const b = item.block;
        const last = segments[segments.length - 1];
        if (last && last.category === item.category && (b.startSec - last.endSec) <= maxGapSec) {
            last.endSec = Math.max(last.endSec, Math.round(b.endSec * 10) / 10);
            last.confidence = Math.round(((last.confidence + item.prob) / 2) * 1000) / 1000;
            last.blockIndices.push(b.index);
        } else {
            segments.push({
                startSec: Math.round(b.startSec * 10) / 10,
                endSec: Math.round(b.endSec * 10) / 10,
                category: item.category,
                source: 'jev',
                confidence: Math.round(item.prob * 1000) / 1000,
                blockIndices: [b.index]
            });
        }
    }

    return segments;
}

/**
 * Format detected sponsor intervals as human-copyable text (never auto-submitted).
 */
export function formatSponsorCopyText(segments) {
    return (Array.isArray(segments) ? segments : [])
        .map((s) => `${formatTimestamp(s.startSec)} - ${formatTimestamp(s.endSec)} [${SPONSOR_CATEGORY_LABELS[s.category] || s.category}] (${s.source})`)
        .join('\n');
}

/**
 * Check whether a timestamp (in seconds) falls inside any sponsor segment.
 */
export function matchingSponsorSegment(sec, segments) {
    if (!Number.isFinite(sec) || !Array.isArray(segments)) return null;
    return segments.find((s) => sec >= (s.startSec - 1) && sec <= (s.endSec + 1)) || null;
}

/**
 * Non-destructive local text mask for RAG / analysis: replaces flagged
 * timestamped paragraphs without touching stored `article.markdown` or hash.
 */
export function maskSponsorTextForAnalysis(bodyText, segments) {
    const body = String(bodyText || '');
    if (!body || !Array.isArray(segments) || segments.length === 0) return body;
    return body.split(/\n{2,}/).filter((para) => {
        const sec = parseTimestampSecondsFromText(para);
        if (sec === null) return true;
        return !matchingSponsorSegment(sec, segments);
    }).join('\n\n');
}
