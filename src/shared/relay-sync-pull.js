// Relay-to-local sync & hydration engine (Pull).
//
// Fetches verified NOSTR events authored by the user's selected pubkeys
// from one or more source relays (including read-only relays and older
// keys), optionally records every signed event verbatim into the local
// signed-event journal (`xray-events`) for verbatim rebroadcast, and
// hydrates local working models accrual-only (local always wins; never
// overwrites richer local captures or deletes anything).
//
// Pure + storage only: ZERO DOM references, ZERO nostr-client.js imports
// (relays are queried through an injected `query(filter, relays, timeoutMs)`
// callback — `xray:relay:query` in extension pages).

import { Storage } from './storage.js';
import { Crypto } from './crypto.js';
import { Utils } from './utils.js';
import { dedupeReplaceable } from './nostr-events.js';
import { EventBuilder } from './event-builder.js';
import { LocalKeyManager } from './local-key-manager.js';
import { EntityModel, ENTITY_TYPES, ENTITY_KEY_DOMAIN } from './entity-model.js';
import { ClaimModel, parseClaimEvent, generateClaimId } from './claim-model.js';
import { generateQuoteId, normalizeQuoteRecord } from './quote-model.js';
import { generateQuestionId, normalizeQuestionRecord } from './question-model.js';
import { parseQuoteEvent, parseQuestionEvent } from './atom-builders.js';
import { AssessmentModel, parseAssessmentEvent, generateAssessmentId } from './assessment-model.js';
import { EvidenceLinker, parseRelationshipEvent, generateEvidenceLinkId } from './evidence-linker.js';
import { ForensicModel, parseBehavioralFindingEvent } from './forensic-model.js';
import { parseAdjudicatedVerdictEvent, parseIntegrityFindingEvent } from './truth-builders.js';
import { TruthAdjudicationModel, VerdictModel } from './truth-adjudication-model.js';
import { IntegrityModel } from './integrity-model.js';
import { getArticle, saveArticle, listArticles, urlHash } from './archive-cache.js';
import {
    parseModuleResultEvent, parseAggregateAuditEvent,
    parsePredictionEntryEvent, parsePredictionResolutionEvent
} from './audit/builders.js';
import { AuditRunModel, PredictionModel, ResolutionModel, generatePredictionId, generateResolutionId, generateAuditRunId } from './audit/audit-model.js';
import { listRuns, listPredictions, listResolutions, saveRun } from './audit/audit-cache.js';
import { recordPulledEvents, listAll as journalListAll } from './event-journal.js';
import { parseOwnedKeysManifest, parseEntityRecordEvent } from './identity-builders.js';
import { CASE_BRIEF_MARKER } from './corpus-publish.js';
import { ENTITY_PAGE_MARKER } from './entity-page-publish.js';

export const PULL_CONTENT_KINDS = Object.freeze([
    30023, 30040, 30041, 30043, 30054, 30055, 1985, 32125, 32126, 10002, 30078,
    30056, 30057, 30058, 30059, 30060, 30061,
    30062, 30063, 30064, 30068, 30069, 30070, 30071, 30072, 30073, 3
]);

// Historical default relays shipped by the predecessor `nostr-article-capture`
// userscript across v1.x (5 relays) and v2.x–v4.2 (10 relays).
export const LEGACY_NAC_RELAYS = Object.freeze([
    'wss://nos.lol',
    'wss://relay.primal.net',
    'wss://relay.nostr.net',
    'wss://nostr.mom',
    'wss://relay.nostr.bg',
    'wss://nostr.oxtr.dev',
    'wss://relay.snort.social',
    'wss://offchain.pub',
    'wss://nostr-pub.wellorder.net',
    'wss://nostr.fmt.wiz.biz',
    'wss://relay.damus.io',
    'wss://relay.nostr.band',
    'wss://nostr.wine'
]);

const LEGACY_30043_CREATE_RELS = new Set(['supports', 'contradicts', 'updates', 'duplicates']);

const HEX64 = /^[0-9a-f]{64}$/i;
const SYNC_KEY_NAME = 'xray:user';
const ENTITY_SYNC_LABELS = new Set(['xray/entity-sync', 'nac/entity-sync']);
const ENTITY_CHUNK = 100;
const DEFAULT_PAGE_LIMIT = 1000;
const DEFAULT_MAX_PAGES = 100;
const DEFAULT_TIMEOUT_MS = 10000;

function firstTag(event, name) {
    const t = (event && event.tags || []).find((x) => Array.isArray(x) && x[0] === name);
    return t ? (t[1] || '') : '';
}

function tagValues(event, name) {
    return (event && event.tags || []).filter((x) => Array.isArray(x) && x[0] === name).map((x) => x[1] || '');
}

/** Normalize a relay URL (lowercase scheme/host, strip trailing slash). */
export function normalizeSyncRelayUrl(url) {
    if (typeof url !== 'string') return '';
    let s = url.trim();
    if (!/^wss?:\/\//i.test(s)) return '';
    try {
        const u = new URL(s);
        u.hostname = u.hostname.toLowerCase();
        u.protocol = u.protocol.toLowerCase();
        s = u.toString();
    } catch (_) { return ''; }
    return s.endsWith('/') ? s.slice(0, -1) : s;
}

/**
 * Parse a freeform list of relay URLs (newlines, commas, or spaces) into
 * deduplicated normalized `ws://` / `wss://` URLs plus any invalid tokens.
 */
export function parseRelayUrlsInput(raw) {
    const tokens = String(raw || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    const urls = [];
    const seen = new Set();
    const invalid = [];
    for (const tok of tokens) {
        const norm = normalizeSyncRelayUrl(tok);
        if (!norm) { invalid.push(tok); continue; }
        if (!seen.has(norm)) { seen.add(norm); urls.push(norm); }
    }
    return { urls, invalid };
}

/** True when an event was produced by the predecessor `nostr-article-capture` userscript. */
export function isLegacyNacEvent(event) {
    if (!event) return false;
    if (firstTag(event, 'client') === 'nostr-article-capture') return true;
    if (event.kind === 30043) return true;
    if (event.kind === 30078 && firstTag(event, 'L') === 'nac/entity-sync') return true;
    if (event.kind === 0 && /entity created by nostr-article-capture/i.test(String(event.content || ''))) return true;
    if (event.kind === 30023 && (event.tags || []).some((t) => Array.isArray(t) && t[0] === 'p' && t[3] === 'capturer')) {
        return true;
    }
    return false;
}

function parseLegacyEvidenceLinkEvent(event) {
    if (!event || event.kind !== 30043) return null;
    const sourceClaimId = firstTag(event, 'source-claim');
    const targetClaimId = firstTag(event, 'target-claim');
    const relationship = firstTag(event, 'relationship');
    if (!sourceClaimId || !targetClaimId || !relationship) return null;
    return {
        id: firstTag(event, 'd') || event.id || '',
        sourceClaimId,
        targetClaimId,
        relationship,
        note: typeof event.content === 'string' ? event.content : '',
        urls: tagValues(event, 'r').filter(Boolean),
        pubkey: event.pubkey || '',
        created_at: event.created_at || 0
    };
}

function extractInlineArticleClaims(event) {
    if (!event || event.kind !== 30023 || !Array.isArray(event.tags)) return [];
    const url = EventBuilder.extractArticleUrl(event);
    if (!url) return [];
    const out = [];
    for (const t of event.tags) {
        if (!Array.isArray(t) || t[0] !== 'claim') continue;
        const text = String(t[1] || '').trim();
        if (!text) continue;
        out.push({
            url,
            text,
            type: String(t[2] || '').trim() || null,
            isKey: t[3] === 'crux' || t[2] === 'crux'
        });
    }
    return out;
}

function decodePubkeyToken(tok) {
    if (typeof tok !== 'string') return null;
    const s = tok.trim();
    if (!s) return null;
    if (/^npub1/i.test(s)) {
        const hex = Crypto.npubToHex(s.toLowerCase());
        return hex && HEX64.test(hex) ? hex.toLowerCase() : null;
    }
    if (HEX64.test(s)) return s.toLowerCase();
    return null;
}

function extractPubkeysFromJson(parsed) {
    const found = [];
    const push = (val) => {
        const hex = decodePubkeyToken(val);
        if (hex) found.push(hex);
    };
    const scanEntry = (entry, { allowAllTypes = false } = {}) => {
        if (!entry) return;
        if (typeof entry === 'string') { push(entry); return; }
        if (typeof entry !== 'object') return;
        const type = String(entry.type || '').toLowerCase();
        // Skip entity/person entries inside a NAC keypair registry export —
        // only author/publication/user signing keys belong in the pull list.
        if (!allowAllTypes && type && type !== 'publication' && type !== 'user') return;
        if (entry.pubkey) push(entry.pubkey);
        else if (entry.npub) push(entry.npub);
    };
    if (Array.isArray(parsed)) {
        for (const item of parsed) scanEntry(item, { allowAllTypes: true });
        return found;
    }
    if (!parsed || typeof parsed !== 'object') return found;
    if (parsed.pubkey || parsed.npub) scanEntry(parsed, { allowAllTypes: true });
    if (parsed.user_identity && typeof parsed.user_identity === 'object') {
        scanEntry(parsed.user_identity, { allowAllTypes: true });
    }
    if (parsed.keypairs && typeof parsed.keypairs === 'object') {
        const entries = Array.isArray(parsed.keypairs) ? parsed.keypairs : Object.values(parsed.keypairs);
        for (const item of entries) scanEntry(item);
    }
    if (parsed.publications && typeof parsed.publications === 'object') {
        const entries = Array.isArray(parsed.publications) ? parsed.publications : Object.values(parsed.publications);
        for (const item of entries) scanEntry(item, { allowAllTypes: true });
    }
    // Also accept a raw map of `{ pub_...: { type: 'publication', pubkey } }`.
    if (!parsed.keypairs && !parsed.publications && !parsed.user_identity && !parsed.pubkey && !parsed.npub) {
        for (const val of Object.values(parsed)) {
            if (val && typeof val === 'object' && (val.pubkey || val.npub)) scanEntry(val);
        }
    }
    return found;
}

/**
 * Parse a freeform list of npub1... or 64-hex pubkeys — OR a pasted
 * `nostr-article-capture` JSON export (keypair registry, publications, or
 * user_identity) — into deduplicated lowercase hex pubkeys plus any invalid tokens.
 */
export function parsePubkeyInput(raw) {
    const trimmed = String(raw || '').trim();
    if (trimmed && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
        try {
            const parsed = JSON.parse(trimmed);
            const pubkeys = [...new Set(extractPubkeysFromJson(parsed))];
            return { pubkeys, invalid: pubkeys.length ? [] : ['JSON contained no author or publication pubkeys'] };
        } catch (_) { /* fall through to token parser */ }
    }
    const tokens = trimmed.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
    const pubkeys = [];
    const seen = new Set();
    const invalid = [];
    for (const tok of tokens) {
        const hex = decodePubkeyToken(tok);
        if (!hex) { invalid.push(tok); continue; }
        if (!seen.has(hex)) { seen.add(hex); pubkeys.push(hex); }
    }
    return { pubkeys, invalid };
}

/** Cooperative pause / cancel checkpoint between async steps. */
export async function waitIfPaused(controller) {
    if (!controller) return true;
    while (controller.paused && !controller.cancelled) {
        await new Promise((r) => setTimeout(r, 100));
    }
    return !controller.cancelled;
}

function chunk(list, size) {
    const out = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
}

async function backfillOneRelay(relayUrl, baseFilter, {
    query, collect, pageLimit, maxPages, timeoutMs, controller, onProgress
}) {
    let until;
    let pages = 0;
    const served = new Set();
    for (;;) {
        if (!(await waitIfPaused(controller))) return { ok: true, pages, truncated: false, cancelled: true };
        const filter = { ...baseFilter, limit: pageLimit };
        if (until !== undefined) filter.until = until;
        const resp = await query(filter, [relayUrl], timeoutMs);
        if (!resp || !resp.ok) {
            return { ok: false, error: (resp && resp.error) || 'query failed', pages };
        }
        const stat = resp.byRelay && resp.byRelay[relayUrl];
        if (stat && stat.failed) {
            return { ok: false, error: stat.error || 'relay unreachable', pages };
        }
        const events = Array.isArray(resp.events) ? resp.events : [];
        const invalid = typeof resp.invalid === 'number' ? resp.invalid : 0;
        pages++;
        if (events.length === 0) {
            if (invalid > 0) return { ok: true, pages, truncated: true };
            break;
        }
        let oldest = Infinity;
        let fresh = 0;
        for (const ev of events) {
            if (!ev || !ev.id) continue;
            if (typeof ev.created_at === 'number' && ev.created_at < oldest) oldest = ev.created_at;
            if (!served.has(ev.id)) { served.add(ev.id); fresh++; }
            collect(ev, relayUrl);
        }
        if (typeof onProgress === 'function') onProgress();
        if (fresh === 0) {
            if (invalid > 0) return { ok: true, pages, truncated: true };
            break;
        }
        if (!Number.isFinite(oldest)) break;
        if (pages >= maxPages) return { ok: true, pages, truncated: true };
        until = oldest;
    }
    return { ok: true, pages, truncated: false };
}

/**
 * Collect entity pubkeys referenced in pulled events (owned-keys manifests,
 * claim/article/finding/account p-tags) plus existing local owned entities.
 */
function discoverReferencedEntityPubkeys(records, authorSet, localEntityPubkeys = []) {
    const out = new Set();
    for (const pk of localEntityPubkeys) {
        if (typeof pk === 'string' && HEX64.test(pk)) out.add(pk.toLowerCase());
    }
    for (const rec of records) {
        const ev = rec && rec.event;
        if (!ev) continue;
        if (ev.kind === 30069) {
            const m = parseOwnedKeysManifest(ev);
            if (m && m.ownedPubkeys) {
                for (const pk of m.ownedPubkeys) out.add(pk.toLowerCase());
            }
            continue;
        }
        if (![30023, 30040, 32125, 32126, 30062, 30064].includes(ev.kind)) continue;
        for (const t of ev.tags || []) {
            if (!Array.isArray(t) || t[0] !== 'p' || !HEX64.test(t[1] || '')) continue;
            const role = t[3] || '';
            // Keep `author` p-tags on kind-30023 because predecessor
            // nostr-article-capture tagged Person entities with context='author'.
            if (role === 'account' || role === 'commenter' || role === 'publisher' || role === 'capturer') continue;
            const pk = t[1].toLowerCase();
            if (!authorSet.has(pk)) out.add(pk);
        }
    }
    return [...out];
}

/**
 * Query `sourceRelays` for all events authored by `pubkeys` (plus optional
 * referenced entity kind-0 profiles), deduplicating replaceable addresses
 * while preserving the union of relays holding each winning event.
 */
export async function fetchFromSourceRelays({
    sourceRelays = [],
    pubkeys = [],
    includeEntityProfiles = true,
    includeLegacyCapturer = true,
    since,
    query,
    pageLimit = DEFAULT_PAGE_LIMIT,
    maxPages = DEFAULT_MAX_PAGES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    controller = null,
    onProgress = null
} = {}) {
    if (typeof query !== 'function') throw new Error('fetchFromSourceRelays: query function required');
    const relays = [...new Set(sourceRelays.map(normalizeSyncRelayUrl).filter(Boolean))];
    const authors = [...new Set(pubkeys.filter((pk) => typeof pk === 'string' && HEX64.test(pk)).map((pk) => pk.toLowerCase()))];
    if (relays.length === 0) throw new Error('Select at least one source relay.');
    if (authors.length === 0) throw new Error('Select at least one author pubkey.');

    const byId = new Map();
    const relayErrors = {};
    let truncated = false;
    let cancelled = false;

    const collect = (ev, relayUrl) => {
        const hit = byId.get(ev.id);
        if (hit) { hit.relays.add(relayUrl); return; }
        byId.set(ev.id, { event: ev, relays: new Set([relayUrl]) });
    };
    const emit = (phase) => {
        if (typeof onProgress === 'function') {
            onProgress({ phase, fetched: byId.size, relays: relays.length });
        }
    };

    const sinceFilter = Number.isFinite(since) && since > 0 ? { since } : {};

    emit('fetching-content');
    await Promise.all(relays.map(async (url) => {
        const r = await backfillOneRelay(url, {
            authors, kinds: PULL_CONTENT_KINDS, ...sinceFilter
        }, { query, collect, pageLimit, maxPages, timeoutMs, controller, onProgress: () => emit('fetching-content') });
        if (r.cancelled) cancelled = true;
        if (!r.ok) relayErrors[url] = r.error;
        if (r.truncated) truncated = true;
    }));

    if (cancelled) {
        return { records: [], rawCount: byId.size, relayErrors, truncated, cancelled: true };
    }

    // Predecessor nostr-article-capture v1.x NSecBunker multi-pubkey mode
    // signed kind-30023 articles with per-publication keypairs and tagged the
    // user in `['p', userPubkey, '', 'capturer']`. Query `#p` and keep only
    // events where one of `authors` is explicitly marked as `capturer`.
    if (includeLegacyCapturer) {
        const authorSet = new Set(authors);
        const collectCapturer = (ev, relayUrl) => {
            if (!ev || ev.kind !== 30023) return;
            const evPk = String(ev.pubkey || '').toLowerCase();
            const isCapturer = authorSet.has(evPk) || (ev.tags || []).some(
                (t) => Array.isArray(t) && t[0] === 'p'
                    && authorSet.has(String(t[1] || '').toLowerCase())
                    && t[3] === 'capturer'
            );
            if (isCapturer) collect(ev, relayUrl);
        };
        emit('fetching-legacy-nac');
        await Promise.all(relays.map(async (url) => {
            const r = await backfillOneRelay(url, {
                '#p': authors, kinds: [30023], ...sinceFilter
            }, { query, collect: collectCapturer, pageLimit, maxPages, timeoutMs, controller, onProgress: () => emit('fetching-legacy-nac') });
            if (r.cancelled) cancelled = true;
            if (!r.ok && !relayErrors[url]) relayErrors[url] = r.error;
            if (r.truncated) truncated = true;
        }));
        if (cancelled) {
            return { records: [], rawCount: byId.size, relayErrors, truncated, cancelled: true };
        }
    }

    if (includeEntityProfiles) {
        let localEntityPks = [];
        try {
            const ents = await EntityModel.getAll();
            localEntityPks = Object.values(ents || {})
                .filter((e) => e && !EntityModel.isForeign(e) && e.keypair && e.keypair.pubkey)
                .map((e) => e.keypair.pubkey);
        } catch (_) { /* best-effort */ }
        const rawList = [...byId.values()].map((r) => ({ event: r.event, relays: [...r.relays] }));
        const entityPks = discoverReferencedEntityPubkeys(rawList, new Set(authors), localEntityPks);
        if (entityPks.length > 0) {
            emit('fetching-entities');
            await Promise.all(relays.map(async (url) => {
                for (const slice of chunk(entityPks, ENTITY_CHUNK)) {
                    const r = await backfillOneRelay(url, {
                        authors: slice, kinds: [0], ...sinceFilter
                    }, { query, collect, pageLimit, maxPages, timeoutMs, controller, onProgress: () => emit('fetching-entities') });
                    if (r.cancelled) { cancelled = true; break; }
                    if (!r.ok && !relayErrors[url]) relayErrors[url] = r.error;
                    if (r.truncated) truncated = true;
                }
            }));
        }
    }

    // Deduplicate replaceable/addressable kinds so only the latest version
    // per address hydrates into local models, while preserving all source
    // relays that returned each winning event id.
    const allEvents = [...byId.values()].map((r) => r.event);
    const winning = dedupeReplaceable(allEvents);
    const records = winning.map((ev) => ({
        event: ev,
        relays: [...(byId.get(ev.id)?.relays || [])]
    }));

    return { records, rawCount: byId.size, relayErrors, truncated, cancelled };
}

function isSyntheticArticle(ev) {
    const tVals = tagValues(ev, 't');
    return tVals.includes(CASE_BRIEF_MARKER) || tVals.includes(ENTITY_PAGE_MARKER);
}

function isEntitySyncEvent(ev) {
    if (!ev || ev.kind !== 30078) return false;
    const lTag = firstTag(ev, 'L');
    return ENTITY_SYNC_LABELS.has(lTag);
}

/**
 * Pure-read dry-run preview over fetched records: reports exact per-kind
 * counts of what is new locally vs already stored, and how many signed
 * events are new to the local event journal. Writes NOTHING.
 */
export async function planRelayPull(records) {
    const list = Array.isArray(records) ? records : [];
    const [
        localArticles, localClaims, localEntities, localAssessments,
        localLinks, localAccounts, localFindings, localVerdicts,
        localIntegrity, localPredictions, localResolutions, localRuns,
        journalRows
    ] = await Promise.all([
        listArticles().catch(() => []),
        ClaimModel.getAll().catch(() => ({})),
        EntityModel.getAll().catch(() => ({})),
        AssessmentModel.getAll().catch(() => ({})),
        EvidenceLinker.getAll().catch(() => ({})),
        Storage.platformAccounts.getAll().catch(() => ({})),
        ForensicModel.getAll().catch(() => ({})),
        VerdictModel.list().catch(() => []),
        IntegrityModel.list().catch(() => []),
        listPredictions().catch(() => []),
        listResolutions().catch(() => []),
        listRuns().catch(() => []),
        journalListAll().catch(() => [])
    ]);

    const articleHashes = new Set((localArticles || []).map((a) => a && a.urlHash).filter(Boolean));
    const entityPubkeys = new Set();
    const entityIds = new Set();
    for (const e of Object.values(localEntities || {})) {
        if (e && e.id) entityIds.add(e.id);
        const pk = (e && e.keypair && e.keypair.pubkey) || (e && e.foreign_pubkey);
        if (pk) entityPubkeys.add(pk.toLowerCase());
    }
    const predIds = new Set((localPredictions || []).map((p) => p && p.id).filter(Boolean));
    const resIds = new Set((localResolutions || []).map((r) => r && r.id).filter(Boolean));
    const runIds = new Set((localRuns || []).map((r) => r && r.id).filter(Boolean));
    const verdictEventIds = new Set((localVerdicts || []).map((v) => v && v.publishedEventId).filter(Boolean));
    const integrityEventIds = new Set((localIntegrity || []).map((f) => f && f.publishedEventId).filter(Boolean));
    const findingEventIds = new Set(Object.values(localFindings || {}).map((f) => f && f.publishedEventId).filter(Boolean));
    const assessmentEventIds = new Set(Object.values(localAssessments || {}).map((a) => a && a.publishedEventId).filter(Boolean));
    const linkEventIds = new Set(Object.values(localLinks || {}).map((l) => l && l.publishedEventId).filter(Boolean));
    const journalIds = new Set((journalRows || []).map((r) => r && r.eventId).filter(Boolean));

    const bucket = () => ({ total: 0, newLocal: 0, alreadyLocal: 0 });
    const plan = {
        totalEvents: list.length,
        journal: { total: list.length, newInJournal: 0, alreadyInJournal: 0 },
        articles: { ...bucket(), legacyNac: 0 },
        articleSummaries: [],
        claims: bucket(),
        entities: { ...bucket(), syncBlobs: 0 },
        assessments: bucket(),
        links: bucket(),
        accounts: bucket(),
        audits: bucket(),
        findings: bucket(),
        verdicts: bucket(),
        other: { total: 0 }
    };

    const seenNewArticleHashes = new Set();
    const articleSummaryByHash = new Map();
    const plannedClaimIds = new Set(Object.keys(localClaims || {}));
    const inlineClaimCandidates = [];

    for (const rec of list) {
        const ev = rec && rec.event;
        if (!ev || !ev.id) continue;
        if (journalIds.has(ev.id)) plan.journal.alreadyInJournal++;
        else plan.journal.newInJournal++;

        switch (ev.kind) {
            case 30023: {
                if (isSyntheticArticle(ev)) { plan.other.total++; break; }
                const url = EventBuilder.extractArticleUrl(ev);
                const legacyNac = isLegacyNacEvent(ev);
                plan.articles.total++;
                if (legacyNac) plan.articles.legacyNac++;
                if (!url) { plan.articles.alreadyLocal++; break; }
                const h = await urlHash(url);
                const isNew = !articleHashes.has(h) && !seenNewArticleHashes.has(h);
                if (isNew) {
                    seenNewArticleHashes.add(h);
                    plan.articles.newLocal++;
                } else {
                    plan.articles.alreadyLocal++;
                }
                const prevSum = articleSummaryByHash.get(h);
                if (!prevSum || (ev.created_at || 0) > (prevSum.createdAt || 0)) {
                    let domain = '';
                    try { domain = new URL(url).hostname; } catch (_) { /* non-URL */ }
                    articleSummaryByHash.set(h, {
                        url,
                        title: firstTag(ev, 'title') || url,
                        domain,
                        createdAt: ev.created_at || 0,
                        client: firstTag(ev, 'client') || (legacyNac ? 'nostr-article-capture' : ''),
                        legacyNac,
                        isNew: !articleHashes.has(h),
                        pubkey: ev.pubkey || '',
                        eventId: ev.id
                    });
                }
                for (const ic of extractInlineArticleClaims(ev)) inlineClaimCandidates.push(ic);
                break;
            }
            case 30040: {
                plan.claims.total++;
                const c = parseClaimEvent(ev);
                if (!c.text || !c.url) { plan.claims.alreadyLocal++; break; }
                const id = await generateClaimId(c.url, c.text);
                if (plannedClaimIds.has(id)) plan.claims.alreadyLocal++;
                else { plannedClaimIds.add(id); plan.claims.newLocal++; }
                break;
            }
            case 30043: {
                plan.links.total++;
                const leg = parseLegacyEvidenceLinkEvent(ev);
                if (!leg || linkEventIds.has(ev.id)) plan.links.alreadyLocal++;
                else plan.links.newLocal++;
                break;
            }
            case 0: {
                plan.entities.total++;
                if (entityPubkeys.has(String(ev.pubkey || '').toLowerCase())) plan.entities.alreadyLocal++;
                else plan.entities.newLocal++;
                break;
            }
            case 30071: {
                plan.entities.total++;
                const er = parseEntityRecordEvent(ev);
                if (!er || entityIds.has(er.id) || (er.entityPubkey && entityPubkeys.has(er.entityPubkey))) {
                    plan.entities.alreadyLocal++;
                } else {
                    plan.entities.newLocal++;
                }
                break;
            }
            case 30078: {
                if (isEntitySyncEvent(ev)) plan.entities.syncBlobs++;
                else plan.other.total++;
                break;
            }
            case 32126: {
                plan.accounts.total++;
                const acct = EventBuilder.reconstructPlatformAccount(ev);
                if (acct && !localAccounts[acct.key]) plan.accounts.newLocal++;
                else plan.accounts.alreadyLocal++;
                break;
            }
            case 30054: {
                plan.assessments.total++;
                const a = parseAssessmentEvent(ev);
                if (!a) { plan.assessments.alreadyLocal++; break; }
                const aid = await generateAssessmentId(a.claimCoord);
                if (localAssessments[aid] || assessmentEventIds.has(ev.id)) plan.assessments.alreadyLocal++;
                else plan.assessments.newLocal++;
                break;
            }
            case 30055: {
                plan.links.total++;
                if (linkEventIds.has(ev.id)) plan.links.alreadyLocal++;
                else plan.links.newLocal++;
                break;
            }
            case 30058: {
                plan.audits.total++;
                const p = parsePredictionEntryEvent(ev);
                if (!p || !p.articleHash || !p.text) { plan.audits.alreadyLocal++; break; }
                const pid = await generatePredictionId(p.articleHash, p.text);
                if (predIds.has(pid)) plan.audits.alreadyLocal++;
                else plan.audits.newLocal++;
                break;
            }
            case 30059: {
                plan.audits.total++;
                const r = parsePredictionResolutionEvent(ev);
                if (!r || !r.predictionCoord) { plan.audits.alreadyLocal++; break; }
                const rid = await generateResolutionId(r.predictionCoord);
                if (resIds.has(rid)) plan.audits.alreadyLocal++;
                else plan.audits.newLocal++;
                break;
            }
            case 30057: {
                plan.audits.total++;
                const a = parseAggregateAuditEvent(ev);
                if (!a || !a.articleHash || !a.auditor || !a.runAt) { plan.audits.alreadyLocal++; break; }
                const rid = await generateAuditRunId(a.articleHash, a.auditor.id, a.runAt);
                if (runIds.has(rid)) plan.audits.alreadyLocal++;
                else plan.audits.newLocal++;
                break;
            }
            case 30062: {
                plan.findings.total++;
                if (findingEventIds.has(ev.id)) plan.findings.alreadyLocal++;
                else plan.findings.newLocal++;
                break;
            }
            case 30063: {
                plan.verdicts.total++;
                if (verdictEventIds.has(ev.id)) plan.verdicts.alreadyLocal++;
                else plan.verdicts.newLocal++;
                break;
            }
            case 30064: {
                plan.verdicts.total++;
                if (integrityEventIds.has(ev.id)) plan.verdicts.alreadyLocal++;
                else plan.verdicts.newLocal++;
                break;
            }
            default:
                plan.other.total++;
                break;
        }
    }

    // Count legacy NAC inline `['claim', ...]` tags on kind-30023 articles
    // that are not already covered by local claims or pulled kind-30040s.
    for (const ic of inlineClaimCandidates) {
        const id = await generateClaimId(ic.url, ic.text);
        if (!plannedClaimIds.has(id)) {
            plannedClaimIds.add(id);
            plan.claims.total++;
            plan.claims.newLocal++;
        }
    }
    plan.articleSummaries = [...articleSummaryByHash.values()]
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    return plan;
}

// ------------------------------------------------------------------
// Entity-sync 30078 decryption (no nostr-client / entity-sync import)
// ------------------------------------------------------------------

function isInstallablePrivateKey(value) {
    const hex = String(value || '').toLowerCase();
    if (!HEX64.test(hex)) return false;
    try { Crypto.getPublicKey(hex); return true; } catch (_) { return false; }
}

function parseEntitySyncPayload(payloadJson) {
    let parsed;
    try { parsed = JSON.parse(payloadJson); } catch (_) { return null; }
    if (!parsed || typeof parsed !== 'object') return null;
    if (!parsed.id || !/^entity_[0-9a-f]{8,64}$/.test(parsed.id)) return null;
    if (!parsed.name || typeof parsed.name !== 'string') return null;
    if (!parsed.type || typeof parsed.type !== 'string') return null;
    if (!parsed.keypair || typeof parsed.keypair !== 'object') return null;
    const kp = parsed.keypair;
    const privateKey = kp.privateKey || kp.privkey;
    const pubkey = kp.pubkey;
    if (!privateKey || !pubkey || !isInstallablePrivateKey(privateKey)) return null;
    parsed.keypair = {
        privateKey: String(privateKey).toLowerCase(),
        pubkey: String(pubkey).toLowerCase(),
        npub: kp.npub || null,
        nsec: kp.nsec || null
    };
    return parsed;
}

async function collectDecryptionKeys() {
    const byPubkey = new Map();
    const add = (privHex) => {
        if (!isInstallablePrivateKey(privHex)) return;
        const priv = privHex.toLowerCase();
        const pk = Crypto.getPublicKey(priv).toLowerCase();
        if (!byPubkey.has(pk)) byPubkey.set(pk, priv);
    };
    try {
        await LocalKeyManager.init();
        const syncKey = LocalKeyManager.getKey(SYNC_KEY_NAME);
        if (syncKey && syncKey.privateKey) add(syncKey.privateKey);
    } catch (_) { /* best-effort */ }
    try {
        const primary = await Storage.primaryIdentity.get();
        if (primary && primary.privateKey) add(primary.privateKey);
    } catch (_) { /* best-effort */ }
    try {
        const profiles = await Storage.get('identity_profiles', {});
        const list = Array.isArray(profiles) ? profiles : Object.values(profiles || {});
        for (const p of list) {
            if (p && p.privateKey) add(p.privateKey);
        }
    } catch (_) { /* best-effort */ }
    return byPubkey;
}

async function hydrateEntitySyncBlobs(events) {
    const out = { decrypted: 0, added: 0, updated: 0, unchanged: 0, skippedNoKey: 0, failed: 0 };
    if (!events.length) return out;
    const keysByPub = await collectDecryptionKeys();
    const convCache = new Map();
    const records = [];

    for (const ev of events) {
        const pk = String(ev.pubkey || '').toLowerCase();
        const priv = keysByPub.get(pk);
        if (!priv) { out.skippedNoKey++; continue; }
        try {
            let ctx = convCache.get(pk);
            if (!ctx) {
                const convKey = await Crypto.nip44GetConversationKey(priv, pk);
                const nip04Raw = await Crypto.getSharedSecret(priv, pk);
                const nip04Hash = await Crypto.sha256(nip04Raw);
                ctx = { convKey, nip04Raw, nip04Hash };
                convCache.set(pk, ctx);
            }
            let plaintext;
            if (typeof ev.content === 'string' && ev.content.includes('?iv=')) {
                try { plaintext = await Crypto.nip04Decrypt(ev.content, ctx.nip04Raw); }
                catch (_) { plaintext = await Crypto.nip04Decrypt(ev.content, ctx.nip04Hash); }
            } else {
                plaintext = await Crypto.nip44Decrypt(ev.content, ctx.convKey);
            }
            const rec = parseEntitySyncPayload(plaintext);
            if (!rec) { out.failed++; continue; }
            out.decrypted++;
            records.push(rec);
        } catch (err) {
            out.failed++;
            Utils.error('relay-sync-pull: 30078 decrypt failed', ev.id, err);
        }
    }
    if (!records.length) return out;

    const planned = { ...(await EntityModel.readRecordsStrict()) };
    const winners = [];
    for (const rec of records) {
        const local = planned[rec.id];
        if (local && (local.updated || 0) >= (rec.updated || 0)) { out.unchanged++; continue; }
        const keyName = `entity:${rec.id}`;
        if (local && local.keyName && local.keyName !== keyName) { out.failed++; continue; }
        const createdTs = rec.created || rec.created_at || Math.floor(Date.now() / 1000);
        const updatedTs = rec.updated || createdTs;
        const row = {
            id: rec.id,
            name: rec.name,
            type: rec.type,
            description: rec.description || '',
            nip05: rec.nip05 || '',
            canonical_id: rec.canonical_id || null,
            keyName,
            created: createdTs,
            updated: updatedTs,
            publishedAt: rec.publishedAt || null,
            publishedEventId: rec.publishedEventId || null
        };
        planned[rec.id] = row;
        winners.push({ rec, row });
    }
    if (!winners.length) return out;

    await LocalKeyManager.upsertKeys(winners.map(({ rec, row }) => ({
        name: row.keyName,
        privateKey: rec.keypair.privateKey,
        metadata: { entityId: rec.id, entityType: rec.type, entityName: rec.name, source: 'sync' },
        created: row.created || undefined
    })));
    const merged = await EntityModel.mergePulledRows(winners.map(({ row }) => ({
        row, updated: row.updated || 0
    })));
    out.added += merged.added;
    out.updated += merged.updated;
    out.unchanged += merged.unchanged;
    return out;
}

function parseKind0EntityProfile(ev) {
    let profile = {};
    try { profile = JSON.parse(ev.content || '{}'); } catch (_) { return null; }
    const name = String(profile.name || '').trim();
    if (!name) return null;
    const about = String(profile.about || '');
    const m = new RegExp('^(' + ENTITY_TYPES.join('|') + ') entity created by (?:X-Ray|nostr-article-capture)', 'i').exec(about);
    const type = m ? m[1].toLowerCase() : 'person';
    return {
        name: name.slice(0, 200),
        type,
        description: about,
        pubkey: String(ev.pubkey || '').toLowerCase()
    };
}

async function buildEntityPubkeyIndex() {
    const map = new Map();
    const all = await EntityModel.getAll();
    for (const e of Object.values(all || {})) {
        if (!e || !e.id) continue;
        const pk = (e.keypair && e.keypair.pubkey) || e.foreign_pubkey;
        if (pk) map.set(pk.toLowerCase(), e.id);
    }
    return map;
}

/**
 * Apply pulled records to local storage (journal + accrual-only model
 * hydration). Never overwrites richer local records or deletes anything.
 */
export async function applyRelayPull(records, {
    hydrateModels = true,
    journalEvents = true,
    decryptEntitySync = true,
    includeLegacyNac = true,
    controller = null,
    onProgress = null
} = {}) {
    const list = Array.isArray(records) ? records : [];
    const summary = {
        journal: { added: 0, updated: 0, skipped: 0 },
        models: {
            entitySync: { decrypted: 0, added: 0, updated: 0, unchanged: 0, skippedNoKey: 0, failed: 0 },
            entities: { added: 0, existing: 0, skipped: 0 },
            articles: { added: 0, existing: 0, skipped: 0, legacyNac: 0 },
            claims: { added: 0, existing: 0, stamped: 0, skipped: 0 },
            quotes: { added: 0, existing: 0, stamped: 0, skipped: 0 },
            questions: { added: 0, existing: 0, stamped: 0, skipped: 0 },
            accounts: { added: 0, existing: 0, skipped: 0 },
            assessments: { added: 0, existing: 0, skipped: 0 },
            links: { added: 0, existing: 0, skipped: 0 },
            predictions: { added: 0, existing: 0, skipped: 0 },
            resolutions: { added: 0, existing: 0, skipped: 0 },
            audits: { added: 0, existing: 0, skipped: 0 },
            findings: { added: 0, existing: 0, skipped: 0 },
            verdicts: { added: 0, existing: 0, skipped: 0 },
            integrity: { added: 0, existing: 0, skipped: 0 }
        },
        pulledArticles: [],
        errors: [],
        cancelled: false
    };

    const report = (phase, done, total) => {
        if (typeof onProgress === 'function') onProgress({ phase, done, total });
    };

    // Phase 1: Journal all verified signed events verbatim in batches.
    if (journalEvents && list.length > 0) {
        const BATCH = 250;
        for (let i = 0; i < list.length; i += BATCH) {
            if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
            const slice = list.slice(i, i + BATCH).map((r) => ({
                event: r.event,
                relays: r.relays || [],
                articleUrl: (r.event && r.event.kind === 30023 ? EventBuilder.extractArticleUrl(r.event) : firstTag(r.event, 'r')) || null
            }));
            const st = await recordPulledEvents(slice);
            summary.journal.added += st.added;
            summary.journal.updated += st.updated;
            summary.journal.skipped += st.skipped;
            report('journaling', Math.min(i + BATCH, list.length), list.length);
        }
    }

    if (!hydrateModels || list.length === 0) return summary;

    // Partition events by kind so hydration runs in dependency order.
    const byKind = new Map();
    for (const r of list) {
        const ev = r && r.event;
        if (!ev) continue;
        if (!byKind.has(ev.kind)) byKind.set(ev.kind, []);
        byKind.get(ev.kind).push(ev);
    }

    // 2a. Encrypted entity-sync blobs (30078) — restores entity private keys first.
    if (decryptEntitySync) {
        const syncEvents = (byKind.get(30078) || []).filter(isEntitySyncEvent);
        if (syncEvents.length > 0) {
            report('hydrating-entity-sync', 0, syncEvents.length);
            try {
                summary.models.entitySync = await hydrateEntitySyncBlobs(syncEvents);
            } catch (err) {
                summary.errors.push(`entity-sync: ${(err && err.message) || err}`);
            }
            report('hydrating-entity-sync', syncEvents.length, syncEvents.length);
        }
    }

    // 2a½. Primary-signed addressable EntityRecords (kind 30071) — canonical
    // 1C format. When signed by the active local primary identity and the
    // derived key matches `entityPubkey`, full owned custody is recovered
    // automatically without needing a 30078 blob; otherwise materializes as
    // a reference entity so claim/article p-tags still resolve cleanly.
    let entityByPubkey = await buildEntityPubkeyIndex();
    const kind30071s = byKind.get(30071) || [];
    if (kind30071s.length > 0) {
        const primary = await Storage.primaryIdentity.get().catch(() => null);
        const existingRecs = await EntityModel.readRecordsStrict().catch(() => ({}));
        const ownedToInstall = [];
        const ownedRows = [];
        for (let i = 0; i < kind30071s.length; i++) {
            if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
            const ev = kind30071s[i];
            const parsed = parseEntityRecordEvent(ev);
            if (!parsed || !parsed.name) { summary.models.entities.skipped++; continue; }
            if (existingRecs[parsed.id] || (parsed.entityPubkey && entityByPubkey.has(parsed.entityPubkey))) {
                summary.models.entities.existing++;
                continue;
            }
            try {
                let recoveredOwned = false;
                if (primary && primary.privateKey && parsed.creatorPubkey === primary.pubkey) {
                    const derivedPriv = await Crypto.deriveChildKey(primary.privateKey, ENTITY_KEY_DOMAIN, parsed.id);
                    const derivedPub = Crypto.getPublicKey(derivedPriv).toLowerCase();
                    if (!parsed.entityPubkey || parsed.entityPubkey === derivedPub) {
                        const keyName = `entity:${parsed.id}`;
                        ownedToInstall.push({
                            name: keyName,
                            privateKey: derivedPriv,
                            metadata: {
                                entityId: parsed.id,
                                entityType: parsed.type,
                                entityName: parsed.name,
                                derived: true,
                                source: 'relay-sync-30071'
                            },
                            created: parsed.createdAt || undefined
                        });
                        ownedRows.push({
                            row: {
                                id: parsed.id,
                                name: parsed.name,
                                type: ENTITY_TYPES.includes(parsed.type) ? parsed.type : 'person',
                                description: parsed.description || '',
                                nip05: parsed.nip05 || '',
                                canonical_id: parsed.canonicalId || null,
                                external_ids: parsed.externalIds || [],
                                derived_from: primary.pubkey,
                                keyName,
                                created: parsed.createdAt || Math.floor(Date.now() / 1000),
                                updated: parsed.createdAt || Math.floor(Date.now() / 1000),
                                publishedAt: parsed.createdAt || Math.floor(Date.now() / 1000),
                                publishedEventId: parsed.eventId
                            },
                            updated: parsed.createdAt || 0
                        });
                        existingRecs[parsed.id] = true;
                        entityByPubkey.set(derivedPub, parsed.id);
                        recoveredOwned = true;
                    }
                }
                if (!recoveredOwned) {
                    if (parsed.entityPubkey) {
                        const imported = await EntityModel.importForeign({
                            name: parsed.name,
                            type: ENTITY_TYPES.includes(parsed.type) ? parsed.type : 'person',
                            pubkey: parsed.entityPubkey,
                            description: parsed.description || parsed.about || ''
                        });
                        if (imported && imported.id) {
                            existingRecs[parsed.id] = true;
                            entityByPubkey.set(parsed.entityPubkey, imported.id);
                            summary.models.entities.added++;
                        } else {
                            summary.models.entities.skipped++;
                        }
                    } else {
                        summary.models.entities.skipped++;
                    }
                }
            } catch (err) {
                summary.models.entities.skipped++;
                summary.errors.push(`entity-record ${parsed.id}: ${(err && err.message) || err}`);
            }
            if ((i + 1) % 25 === 0 || i + 1 === kind30071s.length) {
                report('hydrating-entities', i + 1, kind30071s.length);
            }
        }
        if (ownedToInstall.length > 0) {
            await LocalKeyManager.upsertKeys(ownedToInstall);
            const merged = await EntityModel.mergePulledRows(ownedRows);
            summary.models.entities.added += merged.added;
            summary.models.entities.existing += merged.unchanged;
        }
    }

    // 2b. Legacy entity kind-0 profiles — materialize any missing entities as
    // keyless foreign records (never shadows an already-keyed local entity).
    const kind0s = byKind.get(0) || [];
    for (let i = 0; i < kind0s.length; i++) {
        if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
        const ev = kind0s[i];
        const pk = String(ev.pubkey || '').toLowerCase();
        if (!HEX64.test(pk)) { summary.models.entities.skipped++; continue; }
        if (entityByPubkey.has(pk)) { summary.models.entities.existing++; continue; }
        const parsed = parseKind0EntityProfile(ev);
        if (!parsed) { summary.models.entities.skipped++; continue; }
        try {
            const imported = await EntityModel.importForeign({
                name: parsed.name,
                type: parsed.type,
                pubkey: parsed.pubkey,
                description: parsed.description
            });
            if (imported && imported.id) entityByPubkey.set(pk, imported.id);
            summary.models.entities.added++;
        } catch (err) {
            summary.models.entities.skipped++;
            summary.errors.push(`entity ${pk.slice(0, 10)}: ${(err && err.message) || err}`);
        }
        if ((i + 1) % 25 === 0 || i + 1 === kind0s.length) {
            report('hydrating-entities', i + 1, kind0s.length);
        }
    }

    // 2c. Articles (30023, excluding synthetic case briefs / entity pages).
    // Sort newest-first so when multiple keys captured the same URL (e.g. an
    // older nostr-article-capture copy + a newer X-Ray capture), the newest
    // version wins in archive-cache while every signed event stays in xray-events.
    const articles = (byKind.get(30023) || [])
        .filter((ev) => !isSyntheticArticle(ev))
        .sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    const seenPulledArticleHashes = new Set();
    for (let i = 0; i < articles.length; i++) {
        if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
        const ev = articles[i];
        try {
            const rebuilt = EventBuilder.reconstructArticleFromEvent(ev);
            if (!rebuilt || !rebuilt.url) { summary.models.articles.skipped++; continue; }
            const legacyNac = isLegacyNacEvent(ev);
            const h = await urlHash(rebuilt.url);
            const existing = await getArticle(rebuilt.url);
            if (existing) {
                summary.models.articles.existing++;
                // Stamp publish provenance when local copy wasn't stamped yet and
                // either hashes match OR the remote event predates content hashing
                // (pre-13.4 hashless 30023) — never overwrites local body.
                const hashMatchOrLegacy = !rebuilt._articleHash
                    || (existing.articleHash && existing.articleHash === rebuilt._articleHash);
                if (!existing.publishedToRelay && hashMatchOrLegacy) {
                    await saveArticle({
                        article: existing.article,
                        source: existing.source || 'capture',
                        publishedToRelay: true,
                        publishedEventId: ev.id
                    });
                }
                if (!seenPulledArticleHashes.has(h)) {
                    seenPulledArticleHashes.add(h);
                    summary.pulledArticles.push({
                        url: rebuilt.url,
                        title: rebuilt.title || (existing.article && existing.article.title) || rebuilt.url,
                        domain: rebuilt.domain || '',
                        createdAt: ev.created_at || 0,
                        client: rebuilt._clientTag || (legacyNac ? 'nostr-article-capture' : ''),
                        legacyNac,
                        added: false
                    });
                }
            } else {
                try {
                    rebuilt.entities = await EventBuilder.reconstructEntityRefsFromEvent(ev);
                } catch (_) { /* best-effort */ }
                await saveArticle({
                    article: rebuilt,
                    source: 'relay',
                    publishedToRelay: true,
                    publishedEventId: ev.id
                });
                summary.models.articles.added++;
                if (legacyNac) summary.models.articles.legacyNac++;
                if (!seenPulledArticleHashes.has(h)) {
                    seenPulledArticleHashes.add(h);
                    summary.pulledArticles.push({
                        url: rebuilt.url,
                        title: rebuilt.title || rebuilt.url,
                        domain: rebuilt.domain || '',
                        createdAt: ev.created_at || 0,
                        client: rebuilt._clientTag || (legacyNac ? 'nostr-article-capture' : ''),
                        legacyNac,
                        added: true
                    });
                }
            }
        } catch (err) {
            summary.models.articles.skipped++;
            summary.errors.push(`article ${ev.id.slice(0, 10)}: ${(err && err.message) || err}`);
        }
        if ((i + 1) % 20 === 0 || i + 1 === articles.length) {
            report('hydrating-articles', i + 1, articles.length);
        }
    }

    // 2d. Claims (30040 + legacy NAC inline `['claim', ...]` tags on 30023)
    // — batched write into `article_claims` for speed.
    const claimEvents = byKind.get(30040) || [];
    const inlineClaimArticles = includeLegacyNac ? articles : [];
    if (claimEvents.length > 0 || inlineClaimArticles.length > 0) {
        const allClaims = { ...(await Storage.get('article_claims', {})) };
        let dirty = false;
        for (let i = 0; i < claimEvents.length; i++) {
            if (!(await waitIfPaused(controller))) {
                if (dirty) await Storage.set('article_claims', allClaims);
                summary.cancelled = true;
                return summary;
            }
            const ev = claimEvents[i];
            const c = parseClaimEvent(ev);
            if (!c.text || !c.url) { summary.models.claims.skipped++; continue; }
            const id = await generateClaimId(c.url, c.text);
            const existing = allClaims[id];
            if (existing) {
                summary.models.claims.existing++;
                // Backfill missing publish stamp only; local content stays intact.
                if (!existing.publishedEventId || !existing.publishedAt) {
                    const pks = Array.isArray(existing.publishedPubkeys) ? [...existing.publishedPubkeys] : [];
                    if (ev.pubkey && !pks.includes(ev.pubkey)) pks.push(ev.pubkey);
                    allClaims[id] = {
                        ...existing,
                        publishedAt: existing.publishedAt || ev.created_at || Math.floor(Date.now() / 1000),
                        publishedEventId: existing.publishedEventId || ev.id,
                        publishedPubkey: existing.publishedPubkey || ev.pubkey,
                        publishedPubkeys: pks
                    };
                    dirty = true;
                    summary.models.claims.stamped++;
                }
                continue;
            }
            // Resolve about/source entity pubkeys to local entity ids,
            // including legacy NAC `subject`/`object`/`claimant` p-tag roles.
            const aboutIds = [];
            for (const t of ev.tags || []) {
                if (Array.isArray(t) && t[0] === 'p'
                    && (t[3] === 'about' || t[3] === 'subject' || t[3] === 'object')
                    && HEX64.test(t[1] || '')) {
                    const eid = entityByPubkey.get(t[1].toLowerCase());
                    if (eid && !aboutIds.includes(eid)) aboutIds.push(eid);
                }
            }
            let sourceVal = c.source || null;
            const srcPTag = (ev.tags || []).find((t) => Array.isArray(t) && t[0] === 'p' && t[3] === 'source' && HEX64.test(t[1] || ''))
                || (ev.tags || []).find((t) => Array.isArray(t) && t[0] === 'p' && t[3] === 'claimant' && HEX64.test(t[1] || ''));
            if (srcPTag) {
                const sid = entityByPubkey.get(srcPTag[1].toLowerCase());
                if (sid) sourceVal = sid;
            }
            const ts = c.capturedAt || ev.created_at || Math.floor(Date.now() / 1000);
            allClaims[id] = {
                id,
                text: c.text.slice(0, 2000),
                about: aboutIds,
                source: sourceVal,
                is_key: c.isKey === true,
                anchor: c.anchor || null,
                anchor_provenance: null,
                quote: c.quote ? c.quote.slice(0, 4000) : null,
                article_hash: HEX64.test(c.articleHash || '') ? c.articleHash.toLowerCase() : null,
                source_url: c.url,
                context: '',
                suggested_by: 'user',
                created: ts,
                updated: ts,
                publishedAt: ev.created_at || ts,
                publishedEventId: ev.id,
                publishedPubkey: ev.pubkey,
                publishedPubkeys: ev.pubkey ? [ev.pubkey] : []
            };
            dirty = true;
            summary.models.claims.added++;
            if ((i + 1) % 100 === 0 || i + 1 === claimEvents.length) {
                report('hydrating-claims', i + 1, claimEvents.length);
            }
        }
        // Hydrate legacy NAC inline `['claim', text, type, 'crux'?]` tags from
        // kind-30023 articles whenever no standalone kind-30040 claim exists.
        for (const ev of inlineClaimArticles) {
            const inlineClaims = extractInlineArticleClaims(ev);
            if (!inlineClaims.length) continue;
            const ts = ev.created_at || Math.floor(Date.now() / 1000);
            for (const ic of inlineClaims) {
                const id = await generateClaimId(ic.url, ic.text);
                if (allClaims[id]) continue;
                allClaims[id] = {
                    id,
                    text: ic.text.slice(0, 2000),
                    about: [],
                    source: null,
                    is_key: ic.isKey === true,
                    anchor: null,
                    anchor_provenance: null,
                    quote: null,
                    article_hash: null,
                    source_url: ic.url,
                    context: '',
                    suggested_by: 'user',
                    created: ts,
                    updated: ts,
                    publishedAt: null,
                    publishedEventId: null,
                    legacy_article_event_id: ev.id
                };
                dirty = true;
                summary.models.claims.added++;
            }
        }
        if (dirty) await Storage.set('article_claims', allClaims);
    }

    // 2e. Platform accounts (32126).
    const accountEvents = byKind.get(32126) || [];
    if (accountEvents.length > 0) {
        const existingAccounts = await Storage.platformAccounts.getAll();
        for (const ev of accountEvents) {
            if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
            const acct = EventBuilder.reconstructPlatformAccount(ev);
            if (!acct || !acct.key) { summary.models.accounts.skipped++; continue; }
            if (existingAccounts[acct.key]) { summary.models.accounts.existing++; continue; }
            const linkedEntityId = (acct.linkedEntityPubkey && entityByPubkey.get(acct.linkedEntityPubkey.toLowerCase()))
                || null;
            try {
                await Storage.platformAccounts.save({
                    key: acct.key,
                    platform: acct.platform,
                    stableId: acct.stableId,
                    accountPubkey: acct.accountPubkey,
                    handle: acct.handle || '',
                    displayName: acct.displayName || '',
                    profileUrl: acct.profileUrl || '',
                    verified: !!acct.verified,
                    linkedEntityId,
                    firstSeen: ev.created_at || Math.floor(Date.now() / 1000)
                });
                existingAccounts[acct.key] = true;
                summary.models.accounts.added++;
            } catch (err) {
                summary.models.accounts.skipped++;
                summary.errors.push(`account ${acct.key}: ${(err && err.message) || err}`);
            }
        }
    }

    // 2d½. Attributed Quotes (kind 30073) — accrual-only hydration into `article_quotes`.
    const quoteEvents = byKind.get(30073) || [];
    if (quoteEvents.length > 0) {
        const allQuotes = { ...(await Storage.get('article_quotes', {})) };
        let dirtyQ = false;
        for (let i = 0; i < quoteEvents.length; i++) {
            if (!(await waitIfPaused(controller))) {
                if (dirtyQ) await Storage.set('article_quotes', allQuotes);
                summary.cancelled = true;
                return summary;
            }
            const ev = quoteEvents[i];
            const parsed = parseQuoteEvent(ev);
            if (!parsed || !parsed.verbatim || !parsed.source_url) {
                summary.models.quotes.skipped++;
                continue;
            }
            const id = await generateQuoteId(parsed.source_url, parsed.verbatim);
            const existing = allQuotes[id];
            if (existing) {
                summary.models.quotes.existing++;
                if (!existing.publishedEventId || !existing.publishedAt) {
                    const pks = Array.isArray(existing.publishedPubkeys) ? [...existing.publishedPubkeys] : [];
                    if (ev.pubkey && !pks.includes(ev.pubkey)) pks.push(ev.pubkey);
                    allQuotes[id] = {
                        ...existing,
                        publishedAt: existing.publishedAt || ev.created_at || Math.floor(Date.now() / 1000),
                        publishedEventId: existing.publishedEventId || ev.id,
                        publishedPubkey: existing.publishedPubkey || ev.pubkey,
                        publishedPubkeys: pks
                    };
                    dirtyQ = true;
                    summary.models.quotes.stamped++;
                }
                continue;
            }
            const aboutIds = (parsed.aboutPubkeys || [])
                .map((pk) => entityByPubkey.get(pk))
                .filter(Boolean);
            const speakerEntityId = parsed.speakerPubkey ? (entityByPubkey.get(parsed.speakerPubkey) || null) : null;
            const citedByEntityId = parsed.citedByPubkey ? (entityByPubkey.get(parsed.citedByPubkey) || null) : null;
            const ts = ev.created_at || Math.floor(Date.now() / 1000);
            allQuotes[id] = normalizeQuoteRecord({
                ...parsed,
                id,
                about: aboutIds,
                speaker_entity_id: speakerEntityId,
                cited_by_entity_id: citedByEntityId,
                created: ts,
                updated: ts,
                publishedAt: ts,
                publishedEventId: ev.id,
                publishedPubkey: ev.pubkey,
                publishedPubkeys: ev.pubkey ? [ev.pubkey] : []
            });
            dirtyQ = true;
            summary.models.quotes.added++;
        }
        if (dirtyQ) await Storage.set('article_quotes', allQuotes);
        report('hydrating-quotes', quoteEvents.length, quoteEvents.length);
    }

    // 2d¾. Captured & Normalized Questions (kind 30072) — accrual-only hydration.
    const questionEvents = byKind.get(30072) || [];
    if (questionEvents.length > 0) {
        const allQuestions = { ...(await Storage.get('article_questions', {})) };
        let dirtyQn = false;
        for (let i = 0; i < questionEvents.length; i++) {
            if (!(await waitIfPaused(controller))) {
                if (dirtyQn) await Storage.set('article_questions', allQuestions);
                summary.cancelled = true;
                return summary;
            }
            const ev = questionEvents[i];
            const parsed = parseQuestionEvent(ev);
            if (!parsed || !parsed.verbatim || !parsed.source_url) {
                summary.models.questions.skipped++;
                continue;
            }
            const id = await generateQuestionId(parsed.source_url, parsed.verbatim);
            const existing = allQuestions[id];
            if (existing) {
                summary.models.questions.existing++;
                if (!existing.publishedEventId || !existing.publishedAt) {
                    const pks = Array.isArray(existing.publishedPubkeys) ? [...existing.publishedPubkeys] : [];
                    if (ev.pubkey && !pks.includes(ev.pubkey)) pks.push(ev.pubkey);
                    allQuestions[id] = {
                        ...existing,
                        publishedAt: existing.publishedAt || ev.created_at || Math.floor(Date.now() / 1000),
                        publishedEventId: existing.publishedEventId || ev.id,
                        publishedPubkey: existing.publishedPubkey || ev.pubkey,
                        publishedPubkeys: pks
                    };
                    dirtyQn = true;
                    summary.models.questions.stamped++;
                }
                continue;
            }
            const aboutIds = (parsed.aboutPubkeys || []).map((pk) => entityByPubkey.get(pk)).filter(Boolean);
            const askedByEntityId = parsed.askedByPubkey ? (entityByPubkey.get(parsed.askedByPubkey) || null) : null;
            const directedToEntityId = parsed.directedToPubkey ? (entityByPubkey.get(parsed.directedToPubkey) || null) : null;
            const ts = ev.created_at || Math.floor(Date.now() / 1000);
            allQuestions[id] = normalizeQuestionRecord({
                ...parsed,
                id,
                about: aboutIds,
                asked_by_entity_id: askedByEntityId,
                directed_to_entity_id: directedToEntityId,
                created: ts,
                updated: ts,
                publishedAt: ts,
                publishedEventId: ev.id,
                publishedPubkey: ev.pubkey,
                publishedPubkeys: ev.pubkey ? [ev.pubkey] : []
            });
            dirtyQn = true;
            summary.models.questions.added++;
        }
        if (dirtyQn) await Storage.set('article_questions', allQuestions);
        report('hydrating-questions', questionEvents.length, questionEvents.length);
    }

    // Build claim-coord → local claim id map for judgments (30054, 30055, 30063, 30064).
    const claimIdByDTag = new Map();
    const claimById = await ClaimModel.getAll();
    for (const c of Object.values(claimById || {})) {
        if (c && c.id) claimIdByDTag.set(c.id, c);
    }
    const resolveCoordToClaim = (coord) => {
        if (typeof coord !== 'string' || !coord.startsWith('30040:')) return null;
        const parts = coord.split(':');
        const dTag = parts.slice(2).join(':');
        return claimIdByDTag.get(dTag) || null;
    };

    // 2f. Assessments (30054).
    const assessEvents = byKind.get(30054) || [];
    for (const ev of assessEvents) {
        if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
        const a = parseAssessmentEvent(ev);
        if (!a || !a.claimCoord || (a.stance === null && (!a.labels || a.labels.length === 0))) {
            summary.models.assessments.skipped++;
            continue;
        }
        try {
            const localClaim = resolveCoordToClaim(a.claimCoord);
            const claimRef = localClaim
                ? { claim_id: localClaim.id, coord: a.claimCoord, url: localClaim.source_url, text: localClaim.text }
                : { coord: a.claimCoord, url: a.url || '', text: '' };
            const existing = await AssessmentModel.getByClaimRef(localClaim ? localClaim.id : a.claimCoord);
            if (existing) { summary.models.assessments.existing++; continue; }
            const created = await AssessmentModel.create({
                claim_ref: claimRef,
                stance: a.stance,
                labels: a.labels || [],
                rationale: a.rationale || '',
                suggested_by: a.suggestedBy || 'user'
            });
            if (created && created.id) {
                await AssessmentModel.markPublished(created.id, ev.id);
                summary.models.assessments.added++;
            }
        } catch (err) {
            summary.models.assessments.skipped++;
            summary.errors.push(`assessment ${ev.id.slice(0, 10)}: ${(err && err.message) || err}`);
        }
    }

    // 2g. Claim relationships / links (30055 + legacy NAC 30043).
    const linkEvents = byKind.get(30055) || [];
    const legacyLinkEvents = includeLegacyNac ? (byKind.get(30043) || []) : [];
    if (linkEvents.length > 0 || legacyLinkEvents.length > 0) {
        const existingLinks = await EvidenceLinker.getAll();
        const existingEventIds = new Set(Object.values(existingLinks).map((l) => l && l.publishedEventId).filter(Boolean));
        for (const ev of linkEvents) {
            if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
            if (existingEventIds.has(ev.id)) { summary.models.links.existing++; continue; }
            const r = parseRelationshipEvent(ev);
            if (!r || !r.relationship || !r.source.coord || !r.target.coord) {
                summary.models.links.skipped++;
                continue;
            }
            try {
                const srcLocal = resolveCoordToClaim(r.source.coord);
                const tgtLocal = resolveCoordToClaim(r.target.coord);
                const beforeCount = Object.keys(await EvidenceLinker.getAll()).length;
                const link = await EvidenceLinker.create({
                    source_claim_id: srcLocal ? srcLocal.id : r.source.coord,
                    target_claim_id: tgtLocal ? tgtLocal.id : r.target.coord,
                    relationship: r.relationship,
                    note: r.note || '',
                    suggested_by: r.suggestedBy || 'user'
                });
                const afterCount = Object.keys(await EvidenceLinker.getAll()).length;
                if (link && link.id) {
                    if (!link.publishedEventId) await EvidenceLinker.markPublished(link.id, ev.id);
                    if (afterCount > beforeCount) summary.models.links.added++;
                    else summary.models.links.existing++;
                }
            } catch (err) {
                summary.models.links.skipped++;
                summary.errors.push(`link ${ev.id.slice(0, 10)}: ${(err && err.message) || err}`);
            }
        }
        for (const ev of legacyLinkEvents) {
            if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
            if (existingEventIds.has(ev.id)) { summary.models.links.existing++; continue; }
            const leg = parseLegacyEvidenceLinkEvent(ev);
            if (!leg) { summary.models.links.skipped++; continue; }
            const resolveLegacyRef = (rawId) => {
                if (claimIdByDTag.has(rawId)) return rawId;
                if (rawId.startsWith('30040:')) return rawId;
                return ev.pubkey ? `30040:${ev.pubkey}:${rawId}` : rawId;
            };
            const srcRef = resolveLegacyRef(leg.sourceClaimId);
            const tgtRef = resolveLegacyRef(leg.targetClaimId);
            try {
                if (LEGACY_30043_CREATE_RELS.has(leg.relationship)) {
                    const beforeCount = Object.keys(await EvidenceLinker.getAll()).length;
                    const link = await EvidenceLinker.create({
                        source_claim_id: srcRef,
                        target_claim_id: tgtRef,
                        relationship: leg.relationship,
                        note: leg.note || '',
                        suggested_by: 'user'
                    });
                    const afterCount = Object.keys(await EvidenceLinker.getAll()).length;
                    if (link && link.id) {
                        if (afterCount > beforeCount) summary.models.links.added++;
                        else summary.models.links.existing++;
                    }
                } else if (leg.relationship === 'contextualizes') {
                    // Legacy read-only relationship: store directly so pre-11.1
                    // NAC contextualize links remain visible locally without
                    // tripping create()'s active-relationship validator.
                    const allLinks = { ...(await Storage.get('evidence_links', {})) };
                    const linkId = await generateEvidenceLinkId(srcRef, tgtRef, 'contextualizes');
                    if (allLinks[linkId]) {
                        summary.models.links.existing++;
                    } else {
                        const ts = ev.created_at || Math.floor(Date.now() / 1000);
                        allLinks[linkId] = {
                            id: linkId,
                            source_claim_id: srcRef,
                            target_claim_id: tgtRef,
                            relationship: 'contextualizes',
                            note: leg.note || '',
                            suggested_by: 'user',
                            source_snapshot: null,
                            target_snapshot: null,
                            created: ts,
                            updated: ts,
                            publishedAt: ts,
                            publishedEventId: ev.id,
                            publishedKind: 30043
                        };
                        await Storage.set('evidence_links', allLinks);
                        summary.models.links.added++;
                    }
                } else {
                    summary.models.links.skipped++;
                }
            } catch (err) {
                summary.models.links.skipped++;
                summary.errors.push(`legacy-link ${ev.id.slice(0, 10)}: ${(err && err.message) || err}`);
            }
        }
    }

    // 2h. Predictions (30058), Resolutions (30059), Audit Runs (30056/30057).
    for (const ev of byKind.get(30058) || []) {
        if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
        const p = parsePredictionEntryEvent(ev);
        if (!p || !p.articleHash || !p.text) { summary.models.predictions.skipped++; continue; }
        try {
            const id = await generatePredictionId(p.articleHash, p.text);
            const existing = await PredictionModel.get(id);
            if (existing) { summary.models.predictions.existing++; continue; }
            const rec = await PredictionModel.create({
                articleHash: p.articleHash,
                text: p.text,
                type: p.type || 'explicit',
                hedge_level: p.hedgeLevel || 'hedged',
                attributed_to: p.attributedTo || 'article_voice',
                attributed_source_name: p.attributedSourceName || null,
                condition: p.condition || null,
                horizon: p.horizon || '',
                horizon_iso: p.horizonIso || null,
                criteria: p.criteria || '',
                tractability: p.tractability || 'ambiguous',
                evidence_quote: p.evidenceQuote || '',
                anchor: p.anchor || null,
                module_version: p.moduleVersion || null,
                auditor: p.auditor || null,
                extracted_at: p.extractedAt || null
            });
            await PredictionModel.markPublished(rec.id, ev.id, ev.pubkey);
            summary.models.predictions.added++;
        } catch (err) {
            summary.models.predictions.skipped++;
            summary.errors.push(`prediction ${ev.id.slice(0, 10)}: ${(err && err.message) || err}`);
        }
    }

    for (const ev of byKind.get(30059) || []) {
        if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
        const r = parsePredictionResolutionEvent(ev);
        if (!r || !r.predictionCoord || !r.outcome) { summary.models.resolutions.skipped++; continue; }
        try {
            const id = await generateResolutionId(r.predictionCoord);
            const existing = await ResolutionModel.get(id);
            if (existing) { summary.models.resolutions.existing++; continue; }
            const rec = await ResolutionModel.create({
                predictionCoord: r.predictionCoord,
                articleHash: r.articleHash || null,
                outcome: r.outcome,
                evidence: r.evidence || [],
                notes: r.notes || '',
                confidence: r.confidence,
                auditor: r.auditor || null,
                resolved_at: r.resolvedAt || ev.created_at
            });
            await ResolutionModel.markPublished(rec.id, ev.id, ev.pubkey);
            summary.models.resolutions.added++;
        } catch (err) {
            summary.models.resolutions.skipped++;
            summary.errors.push(`resolution ${ev.id.slice(0, 10)}: ${(err && err.message) || err}`);
        }
    }

    // Pair kind-30056 module results with kind-30057 aggregate audits into local runs.
    const modulesByCoord = new Map();
    for (const ev of byKind.get(30056) || []) {
        const m = parseModuleResultEvent(ev);
        const dTag = firstTag(ev, 'd');
        if (m && ev.pubkey && dTag) {
            modulesByCoord.set(`30056:${ev.pubkey}:${dTag}`, { parsed: m, event: ev });
        }
    }
    for (const ev of byKind.get(30057) || []) {
        if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
        const a = parseAggregateAuditEvent(ev);
        if (!a || !a.articleHash || !a.auditor || !a.runAt) { summary.models.audits.skipped++; continue; }
        try {
            const id = await generateAuditRunId(a.articleHash, a.auditor.id, a.runAt);
            const existing = await AuditRunModel.get(id);
            if (existing) { summary.models.audits.existing++; continue; }
            const moduleResults = [];
            const eventsMap = { agg: { publishedAt: ev.created_at, publishedEventId: ev.id } };
            for (const ref of a.moduleRefs || []) {
                const hit = modulesByCoord.get(ref.coord);
                if (!hit) continue;
                moduleResults.push({
                    module: hit.parsed.module,
                    module_version: hit.parsed.moduleVersion || null,
                    run_at: hit.parsed.runAt || a.runAt,
                    failed: false,
                    findings: hit.parsed.findings || { score: hit.parsed.score, confidence: hit.parsed.confidence, version: hit.parsed.moduleVersion }
                });
                eventsMap[`mod:${hit.parsed.module}`] = {
                    publishedAt: hit.event.created_at,
                    publishedEventId: hit.event.id
                };
            }
            const run = await AuditRunModel.create({
                articleHash: a.articleHash,
                auditor: a.auditor,
                runAt: a.runAt,
                source: 'cli-import',
                moduleResults,
                aggregate: {
                    final_score: a.finalScore,
                    overall_confidence: a.confidence,
                    knowability_ceiling: a.ceiling,
                    ceiling_binding: a.ceilingBinding,
                    ceiling_source: a.ceilingSource,
                    knowability_notes: a.knowabilityNotes,
                    module_contributions: a.moduleContributions || []
                }
            });
            run.events = eventsMap;
            await saveRun(run);
            summary.models.audits.added++;
        } catch (err) {
            summary.models.audits.skipped++;
            summary.errors.push(`audit ${ev.id.slice(0, 10)}: ${(err && err.message) || err}`);
        }
    }

    // 2i. Behavioral findings (30062).
    const findingEvents = byKind.get(30062) || [];
    if (findingEvents.length > 0) {
        const existingFindings = await ForensicModel.getAll();
        const seenEvIds = new Set(Object.values(existingFindings).map((f) => f && f.publishedEventId).filter(Boolean));
        for (const ev of findingEvents) {
            if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
            if (seenEvIds.has(ev.id)) { summary.models.findings.existing++; continue; }
            const f = parseBehavioralFindingEvent(ev);
            if (!f || !f.maneuver || !f.anchors || !f.anchors.length || !f.counterNote) {
                summary.models.findings.skipped++;
                continue;
            }
            try {
                const subjId = f.subjectPubkey ? entityByPubkey.get(f.subjectPubkey.toLowerCase()) || null : null;
                const subjectRef = {
                    identity_id: subjId,
                    pubkey: f.subjectPubkey || null,
                    label: f.subjectPubkey ? f.subjectPubkey.slice(0, 12) : 'subject'
                };
                const anchors = f.anchors.map((a) => ({
                    quote: a.quote,
                    selector: a.selector || null,
                    timestamp: a.timestamp,
                    source_ref: f.url ? { url: f.url, url_raw: f.url } : null
                }));
                const beforeCount = Object.keys(await ForensicModel.getAll()).length;
                const rec = await ForensicModel.create({
                    subject_ref: subjectRef,
                    role: f.role || 'subject',
                    maneuver: f.maneuver,
                    anchors,
                    note: f.note || '',
                    counter_note: f.counterNote,
                    basis: f.basis || 'quoted',
                    suggested_by: f.suggestedBy || 'user'
                });
                const afterCount = Object.keys(await ForensicModel.getAll()).length;
                if (rec && rec.id) {
                    if (!rec.publishedEventId) {
                        await ForensicModel.markPublished(rec.id, ev.id, ev.pubkey, firstTag(ev, 'd'));
                    }
                    if (afterCount > beforeCount) summary.models.findings.added++;
                    else summary.models.findings.existing++;
                }
            } catch (err) {
                summary.models.findings.skipped++;
                summary.errors.push(`finding ${ev.id.slice(0, 10)}: ${(err && err.message) || err}`);
            }
        }
    }

    // 2j. Adjudicated verdicts (30063) & Integrity findings (30064).
    const verdictEvents = byKind.get(30063) || [];
    if (verdictEvents.length > 0) {
        const existingVerdicts = await VerdictModel.list();
        const seenEvIds = new Set(existingVerdicts.map((v) => v && v.publishedEventId).filter(Boolean));
        for (const ev of verdictEvents) {
            if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
            if (seenEvIds.has(ev.id)) { summary.models.verdicts.existing++; continue; }
            const v = parseAdjudicatedVerdictEvent(ev);
            if (!v || !v.claimCoord || !v.verdict || !v.propositionClass) {
                summary.models.verdicts.skipped++;
                continue;
            }
            try {
                const localClaim = resolveCoordToClaim(v.claimCoord);
                const prop = await TruthAdjudicationModel.classify({
                    claim_ref: localClaim
                        ? { claim_id: localClaim.id, coord: v.claimCoord, url: localClaim.source_url, text: localClaim.text }
                        : { coord: v.claimCoord, url: v.url || '', text: v.claimCoord },
                    proposition_class: v.propositionClass,
                    occurred_at: v.occurredAt,
                    occurred_precision: v.occurredPrecision,
                    resolution_criteria: v.criteria || '',
                    horizon: v.horizon || null
                });
                const beforeCount = (await VerdictModel.list()).length;
                const rec = await VerdictModel.create({
                    proposition_id: prop.id,
                    verdict: v.verdict,
                    standard_of_proof: v.standardOfProof,
                    evidence_for: (v.evidenceFor || []).map((e) => ({
                        quote: e.quote, tier: e.tier || undefined,
                        source_ref: (e.url || e.coord) ? { url: e.url || '', coord: e.coord || null } : null
                    })),
                    evidence_against: (v.evidenceAgainst || []).map((e) => ({
                        quote: e.quote, tier: e.tier || undefined,
                        source_ref: (e.url || e.coord) ? { url: e.url || '', coord: e.coord || null } : null
                    })),
                    caveats: v.caveats || [],
                    method: v.method || '',
                    exposure: v.exposure || '',
                    rationale: v.rationale || '',
                    suggested_by: v.suggestedBy || 'user'
                });
                const afterCount = (await VerdictModel.list()).length;
                if (rec && rec.id) {
                    if (!rec.publishedEventId) {
                        await VerdictModel.markPublished(rec.id, ev.id, ev.pubkey, firstTag(ev, 'd'));
                    }
                    if (afterCount > beforeCount) summary.models.verdicts.added++;
                    else summary.models.verdicts.existing++;
                }
            } catch (err) {
                summary.models.verdicts.skipped++;
                summary.errors.push(`verdict ${ev.id.slice(0, 10)}: ${(err && err.message) || err}`);
            }
        }
    }

    const integrityEvents = byKind.get(30064) || [];
    if (integrityEvents.length > 0) {
        const existingInt = await IntegrityModel.list();
        const seenEvIds = new Set(existingInt.map((f) => f && f.publishedEventId).filter(Boolean));
        for (const ev of integrityEvents) {
            if (!(await waitIfPaused(controller))) { summary.cancelled = true; return summary; }
            if (seenEvIds.has(ev.id)) { summary.models.integrity.existing++; continue; }
            const f = parseIntegrityFindingEvent(ev);
            if (!f || !f.word || !f.word.coord || !f.deeds || !f.deeds.length || !f.match) {
                summary.models.integrity.skipped++;
                continue;
            }
            try {
                const classifyCoord = async (coord, cls) => {
                    const lc = resolveCoordToClaim(coord);
                    return await TruthAdjudicationModel.classify({
                        claim_ref: lc
                            ? { claim_id: lc.id, coord, url: lc.source_url, text: lc.text }
                            : { coord, url: f.url || '', text: coord },
                        proposition_class: cls
                    });
                };
                const wordProp = await classifyCoord(f.word.coord, f.word.class);
                const deedProps = [];
                for (const d of f.deeds) deedProps.push(await classifyCoord(d.coord, d.class));
                const subjId = f.subjectPubkey ? entityByPubkey.get(f.subjectPubkey.toLowerCase()) : null;
                const beforeCount = (await IntegrityModel.list()).length;
                const rec = await IntegrityModel.create({
                    word_proposition_id: wordProp.id,
                    deed_proposition_ids: deedProps.map((d) => d.id),
                    entity_ids: subjId ? [subjId] : [],
                    match: f.match,
                    standard_of_proof: f.standardOfProof,
                    evidence_for: (f.evidenceFor || []).map((e) => ({
                        quote: e.quote, tier: e.tier || undefined,
                        source_ref: (e.url || e.coord) ? { url: e.url || '', coord: e.coord || null } : null
                    })),
                    evidence_against: (f.evidenceAgainst || []).map((e) => ({
                        quote: e.quote, tier: e.tier || undefined,
                        source_ref: (e.url || e.coord) ? { url: e.url || '', coord: e.coord || null } : null
                    })),
                    caveats: f.caveats || [],
                    gap: f.gap || null,
                    method: f.method || '',
                    exposure: f.exposure || '',
                    rationale: f.rationale || '',
                    suggested_by: f.suggestedBy || 'user'
                });
                const afterCount = (await IntegrityModel.list()).length;
                if (rec && rec.id) {
                    if (!rec.publishedEventId) {
                        await IntegrityModel.markPublished(rec.id, ev.id, ev.pubkey, firstTag(ev, 'd'));
                    }
                    if (afterCount > beforeCount) summary.models.integrity.added++;
                    else summary.models.integrity.existing++;
                }
            } catch (err) {
                summary.models.integrity.skipped++;
                summary.errors.push(`integrity ${ev.id.slice(0, 10)}: ${(err && err.message) || err}`);
            }
        }
    }

    report('done', list.length, list.length);
    return summary;
}
