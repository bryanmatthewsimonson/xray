// TypeSafe Jev dispatch for the background service worker (Slices J.1–J.6).
//
// Sits beside background/index.js rather than inside it (respecting
// structure-guards rule 5's shrink-only ceiling on background/index.js,
// mirroring ./blossom-handlers.js and ./llm-jobs.js).
//
// Security contract:
//   - Extension pages only (`fromExtensionPage(sender)` — content scripts
//     are refused synchronously before any flag, storage, or network read).
//   - `getJevConfig` never returns the stored API key.
//   - Every operational call re-checks `jevAssist` + `xray:jev:key` inside
//     `shared/jev-client.js` (MV3 wake safety).

import { fromExtensionPage } from './llm-jobs.js';
import { getJevConfig, pingJev, runJevDecision } from '../shared/jev-client.js';
import { JEV_TRIAGE_CACHE_PREFIX } from '../shared/jev-config.js';
import {
    JEV_TRIAGE_VERSION,
    buildTriageRequest,
    interpretTriageAnswers
} from '../shared/jev-triage.js';
import {
    buildEntityResolutionRequest,
    interpretEntityResolution,
    buildEntityClassifyRequest,
    interpretEntityClassification,
    buildHygieneBatchRequest,
    interpretHygieneBatch
} from '../shared/jev-entity.js';
import {
    buildCitationRolesRequest,
    interpretCitationRoles
} from '../shared/jev-citations.js';
import { fetchSponsorBlockSegments } from '../shared/sponsorblock-client.js';
import {
    JEV_SPONSORS_VERSION,
    extractTimestampedBlocks,
    partitionIntoWindows,
    buildSponsorWindowRequest,
    mergeSponsorWindowResults,
    buildBoundaryRefinementRequest,
    refineSegmentBounds
} from '../shared/jev-sponsors.js';
import {
    JEV_CLEANUP_VERSION,
    splitMarkdownBlocks,
    buildCleanupScanRequest,
    interpretCleanupAnswers
} from '../shared/jev-cleanup.js';
import {
    buildVisionTriageRequest,
    interpretVisionTriage
} from '../shared/jev-vision.js';
import { getSourceDocument } from '../shared/archive-cache.js';
import { prepareImageForVision, decodeDataUrl, blockedImageUrl } from '../shared/vision-image.js';

function sessionArea() {
    return (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session)
        || (typeof browser !== 'undefined' && browser.storage && browser.storage.session)
        || null;
}

function triageCacheKey(articleHash, model) {
    const hash = typeof articleHash === 'string' ? articleHash.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(hash)) return null;
    return `${JEV_TRIAGE_CACHE_PREFIX}${JEV_TRIAGE_VERSION}:${model}:${hash}`;
}

async function readSessionCache(key) {
    const area = sessionArea();
    if (!area || !key) return null;
    return new Promise((resolve) => {
        try {
            area.get([key], (res) => resolve((res && res[key]) || null));
        } catch (_) { resolve(null); }
    });
}

async function writeSessionCache(key, value) {
    const area = sessionArea();
    if (!area || !key) return;
    return new Promise((resolve) => {
        try {
            area.set({ [key]: value }, () => resolve());
        } catch (_) { resolve(); }
    });
}

async function requireReadyJev() {
    const cfg = await getJevConfig();
    if (!cfg.enabled) {
        return {
            ok: false,
            error: 'Fast Classification (TypeSafe Jev) is disabled. Enable it in Settings → Advanced.'
        };
    }
    if (!cfg.hasKey) {
        return {
            ok: false,
            error: 'No TypeSafe Jev API key saved. Add your key in Settings → Advanced → Fast Classification.'
        };
    }
    return { ok: true, cfg };
}

// ------------------------------------------------------------------
// Slice J.2 — Capture triage
// ------------------------------------------------------------------

async function handleTriage(message) {
    const gate = await requireReadyJev();
    if (!gate.ok) return gate;
    const { cfg } = gate;

    const force = Boolean(message && message.force);
    const cacheKey = triageCacheKey(message && message.articleHash, cfg.model);
    if (!force && cacheKey) {
        const cached = await readSessionCache(cacheKey);
        if (cached && cached.version === JEV_TRIAGE_VERSION) {
            return { ok: true, cached: true, triage: cached };
        }
    }

    const req = buildTriageRequest(message && message.input ? message.input : {});
    if (!req.state.body_excerpt && !req.state.title) {
        return { ok: false, error: 'Nothing to classify — capture has no title or body text.' };
    }

    const res = await runJevDecision({
        state: req.state,
        questions: req.questions,
        model: cfg.model
    });
    if (!res.ok) return res;

    const triage = interpretTriageAnswers(res.answers, {
        model: res.model,
        usage: res.usage,
        truncated: req.truncated
    });

    if (cacheKey) {
        await writeSessionCache(cacheKey, triage);
    }

    return { ok: true, cached: false, triage };
}

// ------------------------------------------------------------------
// Slice J.3 — Entity resolution & manual selection classification
// ------------------------------------------------------------------

async function handleResolveEntities(message) {
    const gate = await requireReadyJev();
    if (!gate.ok) return gate;
    const { cfg } = gate;

    const items = (Array.isArray(message && message.items) ? message.items : []).slice(0, 25);
    if (items.length === 0) return { ok: true, results: {} };

    const results = {};
    const queue = items.slice();
    const worker = async () => {
        for (;;) {
            const item = queue.shift();
            if (!item || !item.key || !item.mention) return;
            const req = buildEntityResolutionRequest({
                mention: item.mention,
                proposedType: item.proposedType || '',
                contextSnippet: item.contextSnippet || '',
                candidates: item.candidates || []
            });
            const res = await runJevDecision({
                state: req.state,
                questions: req.questions,
                model: cfg.model
            });
            if (res.ok) {
                results[item.key] = interpretEntityResolution(res.answers, req.candidates);
            }
        }
    };
    await Promise.all([worker(), worker(), worker()]);
    return { ok: true, results };
}

async function handleClassifyEntity(message) {
    const gate = await requireReadyJev();
    if (!gate.ok) return gate;
    const { cfg } = gate;

    const selectedText = String((message && message.selectedText) || '').trim();
    if (!selectedText) return { ok: false, error: 'Missing selected text to classify.' };

    const req = buildEntityClassifyRequest({
        selectedText,
        contextSnippet: (message && message.contextSnippet) || '',
        candidates: (message && message.candidates) || []
    });
    const res = await runJevDecision({
        state: req.state,
        questions: req.questions,
        model: cfg.model
    });
    if (!res.ok) return res;

    return {
        ok: true,
        model: res.model,
        classification: interpretEntityClassification(res.answers, req.candidates)
    };
}

// ------------------------------------------------------------------
// Slice J.4 — Citation roles & registry hygiene scan
// ------------------------------------------------------------------

async function handleCitationRoles(message) {
    const gate = await requireReadyJev();
    if (!gate.ok) return gate;
    const { cfg } = gate;

    const req = buildCitationRolesRequest({
        title: (message && message.title) || '',
        bodyText: (message && message.bodyText) || '',
        links: (message && message.links) || []
    });
    if (req.links.length === 0) return { ok: true, suggestions: {} };

    const res = await runJevDecision({
        state: req.state,
        questions: req.questions,
        model: cfg.model
    });
    if (!res.ok) return res;

    const interpreted = interpretCitationRoles(res.answers, req.links);
    return { ok: true, model: res.model, ...interpreted };
}

async function handleHygieneScan(message) {
    const gate = await requireReadyJev();
    if (!gate.ok) return gate;
    const { cfg } = gate;

    const req = buildHygieneBatchRequest((message && message.pairs) || []);
    if (req.pairs.length === 0) return { ok: true, flagged: [] };

    const res = await runJevDecision({
        state: req.state,
        questions: req.questions,
        model: cfg.model
    });
    if (!res.ok) return res;

    return {
        ok: true,
        model: res.model,
        flagged: interpretHygieneBatch(res.answers, req.pairs)
    };
}

// ------------------------------------------------------------------
// Slice J.5 — SponsorBlock-first + Jev fallback sponsor detection
// ------------------------------------------------------------------

async function handleDetectSponsors(message) {
    const videoId = String((message && message.videoId) || '').trim();
    const skipSponsorBlock = Boolean(message && message.skipSponsorBlock);

    // OQ.3 ruling: query SponsorBlock first when a YouTube videoId is known.
    let sponsorBlockChecked = false;
    let sponsorBlockAvailable = false;
    if (videoId && !skipSponsorBlock) {
        sponsorBlockChecked = true;
        const sb = await fetchSponsorBlockSegments(videoId);
        sponsorBlockAvailable = sb.available;
        if (sb.segments.length > 0) {
            return {
                ok: true,
                version: JEV_SPONSORS_VERSION,
                source: 'sponsorblock',
                sponsorBlockChecked,
                sponsorBlockAvailable,
                segments: sb.segments
            };
        }
    }

    // Fallback to TypeSafe Jev when SponsorBlock had no results or was unavailable.
    const gate = await requireReadyJev();
    if (!gate.ok) return gate;
    const { cfg } = gate;

    const blocks = extractTimestampedBlocks({
        timeMap: (message && message.timeMap) || null,
        cues: (message && message.cues) || null,
        bodyText: (message && message.bodyText) || ''
    });
    if (blocks.length === 0) {
        return {
            ok: true,
            version: JEV_SPONSORS_VERSION,
            source: 'jev',
            model: cfg.model,
            sponsorBlockChecked,
            sponsorBlockAvailable,
            segments: []
        };
    }

    const windows = partitionIntoWindows(blocks);
    const answerMaps = [];
    let usedModel = cfg.model;
    for (const win of windows) {
        const req = buildSponsorWindowRequest(win, {
            title: (message && message.title) || '',
            channel: (message && message.channel) || ''
        });
        const res = await runJevDecision({
            state: req.state,
            questions: req.questions,
            model: cfg.model
        });
        if (!res.ok) return res;
        usedModel = res.model || usedModel;
        answerMaps.push(res.answers);
    }

    const segments = mergeSponsorWindowResults(blocks, answerMaps);

    // Optional Pass 2 boundary refinement when raw subCues are present.
    const blockByIndex = new Map(blocks.map((b) => [b.index, b]));
    const refined = [];
    for (const seg of segments) {
        const indices = Array.isArray(seg.blockIndices) ? seg.blockIndices : [];
        const cues = [];
        for (const i of indices) {
            const b = blockByIndex.get(i);
            if (b && Array.isArray(b.subCues)) cues.push(...b.subCues);
        }
        if (cues.length >= 4 && cues.length <= 40) {
            const refReq = buildBoundaryRefinementRequest(cues, seg.category);
            const refRes = await runJevDecision({
                state: refReq.state,
                questions: refReq.questions,
                model: cfg.model
            });
            if (refRes.ok) {
                refined.push(refineSegmentBounds(seg, refReq.cues, refRes.answers));
                continue;
            }
        }
        refined.push(seg);
    }

    return {
        ok: true,
        version: JEV_SPONSORS_VERSION,
        source: 'jev',
        model: usedModel,
        sponsorBlockChecked,
        sponsorBlockAvailable,
        segments: refined
    };
}

// ------------------------------------------------------------------
// Slice J.6 — Reviewable inline ad/boilerplate cleanup & Vision triage
// ------------------------------------------------------------------

async function handleCleanupScan(message) {
    const gate = await requireReadyJev();
    if (!gate.ok) return gate;
    const { cfg } = gate;

    const blocks = splitMarkdownBlocks((message && message.markdown) || '');
    if (blocks.length === 0) {
        return { ok: true, version: JEV_CLEANUP_VERSION, model: cfg.model, totalBlocks: 0, flagged: [] };
    }

    const req = buildCleanupScanRequest({
        title: (message && message.title) || '',
        domain: (message && message.domain) || '',
        blocks
    });
    const res = await runJevDecision({
        state: req.state,
        questions: req.questions,
        model: cfg.model
    });
    if (!res.ok) return res;

    return {
        ok: true,
        version: JEV_CLEANUP_VERSION,
        model: res.model,
        totalBlocks: blocks.length,
        flagged: interpretCleanupAnswers(res.answers, req.candidates)
    };
}

async function handleVisionTriage(message) {
    const gate = await requireReadyJev();
    if (!gate.ok) return gate;
    const { cfg } = gate;

    const ref = String((message && message.ref) || '');
    if (!ref) return { ok: false, error: 'Missing image ref.' };

    let bytes = null;
    if (ref.startsWith('xray-figure:')) {
        const hash = ref.slice('xray-figure:'.length);
        const row = await getSourceDocument(hash);
        if (!row || !row.bytes || !row.bytes.byteLength) {
            return { ok: false, error: 'Archived figure bytes not found.' };
        }
        bytes = row.bytes;
    } else if (ref.startsWith('data:')) {
        const decoded = decodeDataUrl(ref);
        if (!decoded) return { ok: false, error: 'Inline image could not be decoded.' };
        bytes = decoded.bytes;
    } else if (/^https?:\/\//i.test(ref)) {
        const blocked = blockedImageUrl(ref);
        if (blocked) return { ok: false, error: `Image URL points at ${blocked} — not fetched.` };
        let resp;
        try {
            resp = await fetch(ref, { credentials: 'omit' });
        } catch (err) {
            return { ok: false, error: 'Could not fetch image: ' + ((err && err.message) || 'network error') };
        }
        if (!resp.ok) return { ok: false, error: `Could not fetch image (HTTP ${resp.status}).` };
        bytes = await resp.arrayBuffer();
    } else {
        return { ok: false, error: 'Unsupported image ref.' };
    }

    let prepared;
    try {
        prepared = await prepareImageForVision(bytes);
    } catch (err) {
        return { ok: false, error: 'Could not prepare image: ' + ((err && err.message) || err) };
    }

    const req = buildVisionTriageRequest({
        imageBase64: prepared.base64,
        mediaType: prepared.mediaType,
        alt: (message && message.alt) || '',
        captionText: (message && message.captionText) || '',
        articleTitle: (message && message.articleTitle) || ''
    });

    const res = await runJevDecision({
        state: req.state,
        questions: req.questions,
        model: cfg.model
    });
    if (!res.ok) return res;

    return {
        ok: true,
        model: res.model,
        triage: interpretVisionTriage(res.answers)
    };
}

const JEV_OPS = {
    'config': async () => {
        const cfg = await getJevConfig();
        return { ok: true, ...cfg };
    },
    'ping': () => pingJev(),
    'triage': (msg) => handleTriage(msg),
    'resolve-entities': (msg) => handleResolveEntities(msg),
    'classify-entity': (msg) => handleClassifyEntity(msg),
    'citation-roles': (msg) => handleCitationRoles(msg),
    'hygiene-scan': (msg) => handleHygieneScan(msg),
    'detect-sponsors': (msg) => handleDetectSponsors(msg),
    'cleanup-scan': (msg) => handleCleanupScan(msg),
    'vision-triage': (msg) => handleVisionTriage(msg)
};

/**
 * Answer one `xray:jev:<op>` message. Returns `true` when sending an
 * asynchronous response, `false` when refused synchronously.
 */
export function respondJev(op, message, sendResponse, sender) {
    if (!fromExtensionPage(sender)) {
        sendResponse({ ok: false, error: 'Fast Classification (Jev) is available to extension pages only.' });
        return false;
    }

    const fn = JEV_OPS[op];
    if (!fn) {
        sendResponse({ ok: false, error: `Unknown Jev operation: ${String(op || '')}` });
        return false;
    }

    fn(message).then(
        (res) => sendResponse(res),
        (err) => sendResponse({ ok: false, error: (err && err.message) || `TypeSafe Jev ${op} failed.` })
    );
    return true;
}
