// Inline & YouTube Overlay — background service-worker handler module.
//
// Owns ALL `xray:overlay:*` messages, the Toolbar Badge ("Doorbell"),
// Tier 0 Circle Sync, Tier 1 two-hop per-page relay pull, Tier 2 opt-in
// live discovery, Membrane incorporation actions, and strict sender checks.
//
// Security boundaries (THREAT_MODEL B14 / G11):
//   - `xray:overlay:lookup` answers content scripts with ONLY `toLookupItems`
//     and `toLookupSummary` (strict locating allow-list — zero private text,
//     verdicts, rationales, or author pubkeys ever cross to the page).
//   - `xray:overlay:card`, `pull`, `incorporate`, `note:save`, `note:delete`,
//     and `openReader` answer ONLY:
//       (a) our own `src/overlay/overlay-card.html` iframe whose `sender.tab.url`
//           matches `message.url` canonically; OR
//       (b) our tabless `src/sidepanel/index.html` (CSP fallback / sidepanel).
//   - Every operational handler re-checks `loadFlags()` on every call
//     (MV3 wake safety).

import { findRelatedClaims, createReviewedClaim } from '../reader/claim-lookup.js';
import { Utils } from '../shared/utils.js';
import { Storage } from '../shared/storage.js';
import { NostrClient } from '../shared/nostr-client.js';
import { loadFlags, isEnabled } from '../shared/metadata/feature-flags.js';
import { normalize as normalizeUrl } from '../shared/metadata/url-normalizer.js';
import { getArticle } from '../shared/archive-cache.js';
import { loadAliasMap, loadDiscoveryAliasMap, resolveWithMap } from '../shared/url-aliases.js';
import { ClaimModel } from '../shared/claim-model.js';
import { QuestionModel, QUESTIONS_STORAGE_KEY } from '../shared/question-model.js';
import { QuoteModel, QUOTES_STORAGE_KEY } from '../shared/quote-model.js';
import { AssessmentModel } from '../shared/assessment-model.js';
import { EvidenceLinker } from '../shared/evidence-linker.js';
import { ForensicModel } from '../shared/forensic-model.js';
import { TruthAdjudicationModel, VerdictModel } from '../shared/truth-adjudication-model.js';
import { IntegrityModel } from '../shared/integrity-model.js';
import {
    runsByArticleHash,
    getArticleExtraction,
    listCaseBriefs
} from '../shared/audit/audit-cache.js';
import { FollowModel } from '../shared/follow-model.js';
import {
    loadIncorporated,
    loadDismissals,
    acceptProposal,
    declineProposal
} from '../shared/incorporation.js';
import { PageNotes, NOTE_ID_RE, MAX_NOTE_TEXT } from '../shared/page-notes.js';
import { putSessionArticle } from '../shared/session-articles.js';
import { canonicalUrlCandidates, discoveryUrlCandidates } from '../shared/context/anchor-resolve.js';
import { resolveItemMediaTime } from '../shared/context/media-time.js';
import { buildPageContext } from '../shared/context/projection.js';
import { toLookupItems, toLookupSummary, sanitizeAnchor } from '../shared/context/lookup-strip.js';
import { readPageHints, pageIdentifiers, circleEdition, pullEdition } from './overlay-doi.js';
import { coverage, coverageTarget } from './overlay-coverage.js';
import {
    queryCircleForUrl,
    queryCircleForEdition,
    syncCircleIndex,
    getCircleMeta,
    upsertCircleEvents
} from '../shared/context/circle-index.js';
import { pullPageFromRelays, safeLiveDiscoveryCandidates } from '../shared/context/relay-pull.js';
import { parseFollowPackInput } from '../shared/context/follow-packs.js';
import { readDirectory } from '../shared/context/bridge-directory.js';
import { bridgeMarker } from '../shared/context/bridges.js';
import { fromExtensionPage } from './llm-jobs.js';

const CARD_PATHNAME = '/src/overlay/overlay-card.html';
const SIDEPANEL_PATHNAME = '/src/sidepanel/index.html';
const OVERLAY_FOCUS_KEY = 'overlay_sidepanel_focus';
const SITE_OFF_KEY = 'overlay_site_off';
const DISCOVERY_BLOCKLIST_KEY = 'overlay_discovery_blocklist';

const MAX_ITEM_IDS = 500;
const MAX_ITEM_ID_CHARS = 240;
const MAX_QUOTE = 4000;
const SESSION_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_PULL_CACHE = 40;
const MAX_EXPANDED_AUTHORS = 100;
const AUTO_SYNC_MIN_INTERVAL_S = 15 * 60;

const BAD = Object.freeze({ ok: false, error: 'bad request' });
const FORBIDDEN = Object.freeze({ ok: false, error: 'forbidden' });
const DISABLED = Object.freeze({ ok: false, error: 'disabled' });

const DEFAULT_RELAYS = Object.freeze([
    'wss://relay.damus.io',
    'wss://nos.lol',
    'wss://relay.nostr.band'
]);

// Bounded session-scoped in-memory caches of Tier 1 / Tier 2 relay pulls +
// expanded strangers, plus a lightweight URL-presence index so browsing
// unannotated pages skips deserializing the local registries.
const pullCache = new Map();        // canonicalUrl -> { ..., expiresAt }
const expandedAuthorsByUrl = new Map(); // canonicalUrl -> Set<pubkey>
let _syncInFlight = null;
let _localUrlIndex = null;          // Promise<Set<canonicalUrl>> | null (invalidated on storage change)
let _localUrlWatcherBound = false;

const LOCAL_INDEX_STORAGE_KEYS = new Set([
    'article_claims',
    QUESTIONS_STORAGE_KEY,
    QUOTES_STORAGE_KEY,
    'behavioral_findings',
    'page_notes',
    'url_aliases'
]);

function ensureLocalUrlWatcher() {
    if (_localUrlWatcherBound) return;
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.onChanged) return;
    _localUrlWatcherBound = true;
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes) return;
        for (const k of Object.keys(changes)) {
            if (LOCAL_INDEX_STORAGE_KEYS.has(k)) {
                _localUrlIndex = null;
                break;
            }
        }
    });
}

// Use the same local source identities for the presence check and the
// full lookup. Never expand private records to guessed discovery hosts.
function localSourceUrls(raw, aliasMap) {
    const urls = canonicalUrlCandidates(raw);
    const aliases = urls.filter((url) => aliasMap?.[url]);
    return aliases.length ? urls.concat(aliases.map((url) => resolveWithMap(aliasMap, url))) : urls;
}

async function readLocalSources(io) {
    const [claims, questions, quotes, findings] = await Promise.all([
        safeCall(() => io.claims.getAll(), {}),
        safeCall(() => io.questions.getAll(), {}),
        safeCall(() => io.quotes.getAll(), {}),
        safeCall(() => io.findings.getAll(), {})
    ]);
    return { claims, questions, quotes, findings };
}

async function localSourcesForPage(io, { article, candidates, aliasMap }) {
    if (article || io !== defaultIo || !globalThis.chrome?.storage?.onChanged) return readLocalSources(io);
    ensureLocalUrlWatcher();
    // Reuse the initial read for this lookup, but cache only the URL set.
    // A write during the scan can invalidate the promise immediately.
    let sources;
    if (!_localUrlIndex) {
        sources = readLocalSources(io);
        _localUrlIndex = buildLocalUrlIndex(io, aliasMap, sources);
    }
    const urls = await _localUrlIndex;
    if (!candidates.some((u) => urls.has(u))) return null;
    return sources || readLocalSources(io);
}

async function buildLocalUrlIndex(io, aliasMap, sources) {
    const urls = new Set();
    const addUrl = (raw) => {
        if (typeof raw !== 'string' || !raw) return;
        for (const c of localSourceUrls(raw, aliasMap)) urls.add(c);
    };
    const [{ claims, questions, quotes, findings }, notes] = await Promise.all([
        sources,
        safeCall(() => io.notes.list ? io.notes.list() : [], [])
    ]);
    for (const q of Object.values(questions || {})) addUrl(q?.source_url);
    for (const q of Object.values(quotes || {})) addUrl(q?.source_url);
    for (const c of Object.values(claims || {})) {
        if (!c) continue;
        if (c.source_url) addUrl(c.source_url);
        if (c.url) addUrl(c.url);
    }
    for (const f of Object.values(findings || {})) {
        if (!f) continue;
        if (f.url) addUrl(f.url);
        if (f.source_url) addUrl(f.source_url);
        if (Array.isArray(f.anchors)) {
            for (const a of f.anchors) {
                if (a && a.source_ref && a.source_ref.url) addUrl(a.source_ref.url);
            }
        }
    }
    const noteArr = Array.isArray(notes) ? notes : Object.values(notes || {});
    for (const n of noteArr) if (n && n.url) addUrl(n.url);
    return urls;
}

function setPullCache(canonicalUrl, entry) {
    const now = Date.now();
    for (const [k, v] of pullCache.entries()) {
        if (!v || now > v.expiresAt) pullCache.delete(k);
    }
    pullCache.delete(canonicalUrl);
    pullCache.set(canonicalUrl, entry);
    while (pullCache.size > MAX_PULL_CACHE) {
        const oldest = pullCache.keys().next().value;
        pullCache.delete(oldest);
    }
}

function addExpandedAuthor(canonicalUrl, pubkey) {
    let set = expandedAuthorsByUrl.get(canonicalUrl);
    if (!set) {
        set = new Set();
    } else {
        expandedAuthorsByUrl.delete(canonicalUrl);
    }
    set.add(pubkey);
    expandedAuthorsByUrl.set(canonicalUrl, set);
    while (expandedAuthorsByUrl.size > MAX_EXPANDED_AUTHORS) {
        const oldest = expandedAuthorsByUrl.keys().next().value;
        expandedAuthorsByUrl.delete(oldest);
    }
}

function siteIsMuted(list, url) {
    // An absent preference is an empty list. An unreadable one cannot
    // authorize automatic traffic, even when discovery is enabled.
    const host = new URL(url).hostname.toLowerCase().replace(/\.+$/, '');
    return !Array.isArray(list) || list.some(entry =>
        typeof entry !== 'string' || !entry.trim() || entry.trim().toLowerCase().replace(/\.+$/, '') === host);
}

function validUrl(u) {
    if (typeof u !== 'string' || !u || u.length > 4096) return false;
    try {
        const parsed = new URL(u);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (_) {
        return false;
    }
}

function samePageUrl(a, b) {
    const ca = canonicalUrlCandidates(a);
    const cb = new Set(canonicalUrlCandidates(b));
    return ca.some((u) => cb.has(u));
}

function senderAllowed(sender, message, io) {
    if (!sender || typeof sender !== 'object') return false;
    const expectedId = io.runtimeId();
    if (!expectedId || sender.id !== expectedId) return false;
    if (typeof sender.url !== 'string' || !sender.url) return false;
    let parsed;
    try { parsed = new URL(sender.url); } catch (_) { return false; }
    if (parsed.protocol !== 'chrome-extension:' && parsed.protocol !== 'moz-extension:') return false;

    // Tabless side panel (CSP fallback & sidepanel context drawer)
    if (!sender.tab) {
        return parsed.pathname === SIDEPANEL_PATHNAME;
    }
    // Page-embedded cross-origin card iframe: strictly bound to its tab's URL
    if (parsed.pathname !== CARD_PATHNAME) return false;
    const tabUrl = sender.tab && sender.tab.url;
    if (!validUrl(tabUrl)) return false;
    return samePageUrl(tabUrl, message.url);
}

export function summarizeByRelayStats(byRelay) {
    let relaysAnswered = 0;
    let relaysFailed = 0;
    for (const stat of Object.values(byRelay || {})) {
        // Connection failures also set eose to finish the subscription promptly.
        if (stat && (stat.received > 0 || (stat.eose && !stat.failed))) relaysAnswered += 1;
        else relaysFailed += 1;
    }
    return { relaysAnswered, relaysFailed };
}

async function queryRelaysAdapter(filter, relays, timeoutMs = 8000) {
    const out = await NostrClient.queryRelays(relays, filter, timeoutMs);
    const { relaysAnswered, relaysFailed } = summarizeByRelayStats(out && out.byRelay);
    return {
        events: (out && Array.isArray(out.events)) ? out.events : [],
        relaysAnswered,
        relaysFailed
    };
}

async function readConfiguredRelays() {
    const prefs = await Storage.get('preferences', {});
    if (prefs && Array.isArray(prefs.relays) && prefs.relays.length > 0) {
        const activeRead = prefs.relays
            .filter((r) => r && typeof r.url === 'string' && r.url && r.enabled !== false && r.read !== false)
            .map((r) => r.url);
        if (activeRead.length > 0) return activeRead;
    }
    if (prefs && Array.isArray(prefs.default_relays) && prefs.default_relays.length > 0) {
        return prefs.default_relays;
    }
    return [...DEFAULT_RELAYS];
}

async function readSelfPubkeys() {
    const out = [];
    try {
        const primary = await Storage.primaryIdentity.get();
        if (primary && primary.pubkey) out.push(primary.pubkey.toLowerCase());
    } catch (_) { /* ignore */ }
    try {
        const stateRaw = await Storage.get('xr_signing_state', null);
        if (stateRaw && stateRaw.pubkey && !out.includes(stateRaw.pubkey.toLowerCase())) {
            out.push(stateRaw.pubkey.toLowerCase());
        }
    } catch (_) { /* ignore */ }
    return out;
}

function updateToolbarBadge(tabId, summary, hint = null) {
    if (typeof tabId !== 'number' || tabId < 0) return;
    if (typeof chrome === 'undefined' || !chrome.action || typeof chrome.action.setBadgeText !== 'function') return;
    try {
        const total = (summary.claims || 0)
            + (summary.bridgeNotices || 0)
            + (summary.findings || 0)
            + (summary.questions || 0)
            + (summary.quotes || 0)
            + (summary.briefs || 0)
            + (summary.audits || 0)
            + (summary.notes || 0);
        const text = total > 0 ? (total > 99 ? '99+' : String(total)) : hint ? '?' : '';
        chrome.action.setBadgeText({ tabId, text }).catch(() => {});
        const authors = hint?.authorCount;
        const detail = authors ? ` (indexer reports ${authors} author${authors === 1 ? '' : 's'})` : '';
        const title = hint ? `Possible X-Ray research${detail}. Right-click → Review page research.`
            : 'X-Ray — capture this page (right-click for more)';
        chrome.action.setTitle?.({ tabId, title }).catch(() => {});
        if (total > 0 || hint) {
            const color = !total ? '#0f766e' : (summary.contradictions || 0) > 0 ? '#b91c1c' : '#3b3b8f';
            chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
        }
    } catch (_) { /* best-effort doorbell badge */ }
}

async function listToMap(listPromise) {
    const rows = await listPromise;
    if (!Array.isArray(rows)) return (rows && typeof rows === 'object') ? rows : {};
    const out = {};
    for (const r of rows) {
        if (r && r.id) out[r.id] = r;
    }
    return out;
}

async function safeCall(fn, fallback) {
    try {
        return await fn();
    } catch (_) {
        return fallback;
    }
}

const defaultIo = {
    runtimeId: () => (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) || '',
    loadFlags,
    isEnabled,
    readSiteOff: () => safeCall(() => Storage.getStrict(SITE_OFF_KEY, []), null),
    readDiscoveryBlocklist: () => Storage.getStrict(DISCOVERY_BLOCKLIST_KEY, []),
    readPageHints: (sender, url) => readPageHints(sender, url, OVERLAY_FOCUS_KEY),
    getArticle,
    loadAliasMap,
    loadDiscoveryAliasMap,
    claims: {
        getBySourceUrl: (u) => ClaimModel.getBySourceUrl(u),
        getAll: () => ClaimModel.getAll()
    },
    questions: { getAll: () => QuestionModel.getAll() },
    quotes: { getAll: () => QuoteModel.getAll() },
    assessments: { getAll: () => AssessmentModel.getAll() },
    links: { getAll: () => EvidenceLinker.getAll() },
    findings: { getAll: () => ForensicModel.getAll() },
    propositions: { getAll: () => listToMap(TruthAdjudicationModel.list()) },
    verdicts: { getAll: () => listToMap(VerdictModel.list()) },
    integrity: { getAll: () => listToMap(IntegrityModel.list()) },
    auditRuns: { byHash: (h) => runsByArticleHash(h) },
    extraction: { get: (h) => getArticleExtraction(h) },
    caseBriefs: { list: () => listCaseBriefs() },
    entities: { getAll: () => Storage.get('entities', {}) },
    notes: PageNotes,
    follows: {
        getGlobal: () => FollowModel.getSet({ scope: 'global' }, { includeBridges: true }),
        addGlobal: (entry) => FollowModel.addFollow({ scope: 'global' }, entry),
        removeGlobal: (pubkey) => FollowModel.removeFollow({ scope: 'global' }, pubkey)
    },
    incorporation: {
        loadIncorporated,
        loadDismissals,
        acceptProposal,
        declineProposal
    },
    circle: {
        queryForUrl: queryCircleForUrl,
        queryForEdition: queryCircleForEdition,
        sync: syncCircleIndex,
        meta: getCircleMeta,
        upsert: upsertCircleEvents
    },
    relays: {
        configured: readConfiguredRelays,
        query: queryRelaysAdapter
    },
    selfPubkeys: readSelfPubkeys,
    setBadge: updateToolbarBadge,
    coverage,
    coverageTarget,
    currentTab: id => chrome.tabs.get(id),
    openSidePanel: async (tab) => {
        try {
            if (typeof browser !== 'undefined' && browser.sidebarAction && browser.sidebarAction.open) {
                await browser.sidebarAction.open();
                return true;
            }
            if (typeof chrome !== 'undefined' && chrome.sidePanel && chrome.sidePanel.open && tab && tab.windowId != null) {
                await chrome.sidePanel.open({ windowId: tab.windowId });
                return true;
            }
        } catch (_) { /* browser may refuse without direct gesture */ }
        return false;
    },
    writeSidePanelFocus: async (payload) => {
        try {
            const area = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session;
            if (area) await area.set({ [OVERLAY_FOCUS_KEY]: payload });
        } catch (_) { /* ignore */ }
    },
    openReaderArticle: async (article) => {
        const id = (globalThis.crypto && globalThis.crypto.randomUUID && globalThis.crypto.randomUUID())
            || (Date.now().toString(36) + Math.random().toString(36).slice(2));
        const area = (typeof chrome !== 'undefined' && chrome.storage && (chrome.storage.session || chrome.storage.local)) || null;
        if (area) {
            await putSessionArticle(area, 'xray:article:' + id, {
                article,
                sourceTabId: null,
                createdAt: Date.now(),
                readOnly: !!(article && article.fromNostrArchive)
            });
        }
        if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.create) {
            await chrome.tabs.create({ url: chrome.runtime.getURL(`src/reader/index.html?id=${encodeURIComponent(id)}`) });
        }
        return id;
    }
};

// ------------------------------------------------------------------
// Resolve archived article & assemble full Page Context
// ------------------------------------------------------------------

async function resolveArchived(url, io) {
    const candidates = canonicalUrlCandidates(url);
    const [aliasMap, discMap] = await Promise.all([safeCall(() => io.loadAliasMap(), {}), io.loadDiscoveryAliasMap ? safeCall(() => io.loadDiscoveryAliasMap(), {}) : {}]);
    const expanded = [], rawAliases = [], seenAliases = new Set();
    for (const c of candidates) {
        if (!expanded.includes(c)) expanded.push(c);
        const resolved = resolveWithMap(aliasMap, c);
        if (resolved && !expanded.includes(resolved)) expanded.push(resolved);
        if (resolved && resolved !== c && !candidates.includes(resolved) && !seenAliases.has(resolved)) {
            seenAliases.add(resolved);
            const d = discMap?.[c];
            const bound = d?.for === resolved && typeof d.url === 'string';
            rawAliases.push(bound
                ? { raw: resolved, clean: d.url, via: d.via, literal: d.literal === true }
                : { raw: resolved, clean: null });
        }
    }

    let rawHit = null;
    for (const u of expanded) {
        try {
            const hit = await io.getArticle(u);
            if (hit) { rawHit = hit; break; }
        } catch (_) { /* try next candidate */ }
    }

    // `ArchiveCache.getArticle` returns a wrapper `{ url, article, articleHash, priorVersions }`;
    // unwrap it cleanly while also tolerating an already-unwrapped article object in tests.
    const isWrapper = !!(rawHit && rawHit.article && typeof rawHit.article === 'object');
    const article = isWrapper ? rawHit.article : rawHit;
    const articleHash = (rawHit && (rawHit.articleHash || rawHit.article_hash || rawHit.canonicalHash || rawHit.hash))
        || (article && (article._articleHash || article.articleHash || article.article_hash || article.canonicalHash || article.hash))
        || null;
    const priorHashes = [];
    if (isWrapper && Array.isArray(rawHit.priorVersions)) {
        for (const pv of rawHit.priorVersions) {
            if (pv && typeof pv.articleHash === 'string' && pv.articleHash && !priorHashes.includes(pv.articleHash)) {
                priorHashes.push(pv.articleHash);
            }
        }
    }

    const hitUrl = (rawHit && rawHit.url) || (article && article.url) || null;
    const canonical = (hitUrl ? normalizeUrl(hitUrl) : null)
        || expanded[0]
        || normalizeUrl(url);
    if (canonical && !expanded.includes(canonical)) expanded.unshift(canonical);
    return { url: canonical, candidates: expanded, rawAliases, article, articleHash, priorHashes, aliasMap };
}

function buildDiscoveryCandidates(url, canonicalCandidates, aliasMap) {
    const out = [];
    const add = (u) => { if (u && !out.includes(u)) out.push(u); };
    for (const d of discoveryUrlCandidates(url)) add(d);
    for (const c of canonicalCandidates || []) {
        add(c);
        for (const d of discoveryUrlCandidates(c)) add(d);
        const resolved = resolveWithMap(aliasMap, c);
        if (resolved) {
            add(resolved);
            for (const d of discoveryUrlCandidates(resolved)) add(d);
        }
    }
    return out;
}

function getFreshPullCache(canonicalUrl) {
    const entry = pullCache.get(canonicalUrl);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
        pullCache.delete(canonicalUrl);
        return null;
    }
    return entry;
}

async function maybeTriggerBackgroundCircleSync(io) {
    if (_syncInFlight) return;
    try {
        const meta = await io.circle.meta();
        const now = Math.floor(Date.now() / 1000);
        const lastTry = Math.max((meta && meta.lastSyncedAt) || 0, (meta && meta.lastAttemptAt) || 0);
        if (lastTry && (now - lastTry) < AUTO_SYNC_MIN_INTERVAL_S) return;
        const followEntries = await io.follows.getGlobal();
        if (!followEntries.length) return;
        const configuredRelays = await io.relays.configured();
        _syncInFlight = io.circle.sync({
            followEntries,
            configuredRelays,
            queryRelays: io.relays.query,
            since: meta && meta.lastSyncedAt ? meta.lastSyncedAt : 0
        }).catch((err) => {
            Utils.error('overlay: background Circle Sync failed', err);
        }).finally(() => {
            _syncInFlight = null;
        });
    } catch (_) { /* best-effort */ }
}

async function assemble(url, io, { allowTier2AutoPull = false, transientOutage = null, hints } = {}) {
    const { url: canonical, candidates, rawAliases, article, articleHash, priorHashes, aliasMap } = await resolveArchived(url, io);
    const allKnownHashes = [
        ...(articleHash ? [articleHash] : []),
        ...(priorHashes || [])
    ];
    const selfPubkeys = await safeCall(() => io.selfPubkeys(), []);

    // Only read the remaining registries when this page can match.
    const sources = await localSourcesForPage(io, { article, candidates, aliasMap });
    let notes = [];
    let allAssessmentsObj = {};
    let allLinksObj = {};
    let allPropsObj = {};
    let allVerdictsObj = {};
    let allIntegrityObj = {};
    let entitiesObj = {};
    let localRunsGroups = [];
    let localExtraction = null;
    let localCaseBriefs = [];

    if (sources) {
        [
            notes,
            allAssessmentsObj,
            allLinksObj,
            allPropsObj,
            allVerdictsObj,
            allIntegrityObj,
            entitiesObj,
            localRunsGroups,
            localExtraction,
            localCaseBriefs
        ] = await Promise.all([
            safeCall(() => io.notes.forUrls(candidates), []),
            safeCall(() => io.assessments.getAll(), {}),
            safeCall(() => io.links.getAll(), {}),
            safeCall(() => io.propositions.getAll(), {}),
            safeCall(() => io.verdicts.getAll(), {}),
            safeCall(() => io.integrity.getAll(), {}),
            safeCall(() => io.entities.getAll(), {}),
            allKnownHashes.length
                ? Promise.all(allKnownHashes.map((h) => safeCall(() => io.auditRuns.byHash(h), [])))
                : Promise.resolve([]),
            (async () => {
                for (const h of allKnownHashes) {
                    const ext = await safeCall(() => io.extraction.get(h), null);
                    if (ext) return ext;
                }
                return null;
            })(),
            allKnownHashes.length ? safeCall(() => io.caseBriefs.list(), []) : Promise.resolve([])
        ]);
    }
    const localRuns = localRunsGroups.flat().filter(Boolean);

    const candSet = new Set(candidates);
    // A quote's original_source_url is a citation, not its capture page.
    const onPage = (records) => Object.values(records || {}).filter((record) =>
        localSourceUrls(record?.source_url, aliasMap).some((u) => candSet.has(u)));

    // Group local verdicts by proposition id
    const byProposition = {};
    for (const v of Object.values(allVerdictsObj || {})) {
        if (!v || !v.proposition_id) continue;
        (byProposition[v.proposition_id] ||= []).push(v);
    }

    // Foreign NOSTR rings (only when `networkOverlay` is enabled)
    let editionGroups = [];
    let foreign = {
        circleEvents: [],
        networkEvents: [],
        everyoneEvents: [],
        incorporated: {},
        dismissals: {},
        profiles: {},
        followSet: [],
        expandedUnfollowed: [...(expandedAuthorsByUrl.get(canonical) || [])],
        relayStats: { networkChecked: false, everyoneChecked: false, relaysAnswered: 0, relaysFailed: 0 }
    };

    if (io.isEnabled('networkOverlay')) {
        const discoveryCandidates = buildDiscoveryCandidates(url, candidates, aliasMap);
        const [followSet, incorporated, dismissals, circleMeta] = await Promise.all([
            safeCall(() => io.follows.getGlobal(), []),
            safeCall(() => io.incorporation.loadIncorporated(), {}),
            safeCall(() => io.incorporation.loadDismissals(), {}),
            safeCall(() => io.circle.meta(), {})
        ]);

        // Tier 0: Zero-leak local Circle Index lookup (<5 ms)
        editionGroups = await Promise.all(pageIdentifiers(url, article, hints).map(async identity => ({
            key: identity.key, label: identity.label, version: identity.version,
            editions: await safeCall(() => circleEdition(io, identity, discoveryCandidates, followSet), [])
        })));
        const localIds = new Set(onPage(sources?.claims).map(c => c.id));
        const paired = Object.values(allLinksObj || {}).flatMap(link => {
            if (link?.relationship !== 'duplicates') return [];
            const a = link.source_claim_id, b = link.target_claim_id;
            return localIds.has(a) ? [b] : localIds.has(b) ? [a] : [];
        });
        const circleHit = await safeCall(
            () => io.circle.queryForUrl(discoveryCandidates, allKnownHashes, paired),
            { events: [], profiles: {} }
        );

        // Non-blocking periodic background Circle Sync
        maybeTriggerBackgroundCircleSync(io);

        // Tier 1 / Tier 2 session pull cache
        let cached = getFreshPullCache(canonical);
        if ((!cached || !cached.everyoneChecked) && allowTier2AutoPull && io.isEnabled('liveUrlDiscovery')
            && (!io.coverage || await safeCall(() => io.coverage.allowsLive(), false))) {
            const blocklist = await safeCall(() => io.readDiscoveryBlocklist(), null);
            // Only a missing key means an empty list. Never auto-query with an unreadable or malformed policy.
            const safeCands = safeLiveDiscoveryCandidates(url, blocklist, { rawAliases });
            if (safeCands.length > 0) {
                const configuredRelays = await io.relays.configured();
                const pulled = await safeCall(() => pullPageFromRelays({
                    url,
                    urlCandidates: safeCands,
                    ring: 'everyone',
                    followEntries: followSet,
                    configuredRelays,
                    queryRelays: io.relays.query,
                    knownHashes: allKnownHashes
                }), null);
                if (pulled) {
                    const totalOutage = pulled.relaysAnswered === 0 && pulled.relaysFailed > 0;
                    cached = {
                        networkEvents: [],
                        everyoneEvents: pulled.events,
                        profiles: pulled.profiles,
                        networkChecked: !totalOutage,
                        everyoneChecked: !totalOutage,
                        relaysAnswered: pulled.relaysAnswered,
                        relaysFailed: pulled.relaysFailed,
                        pulledAt: totalOutage ? 0 : pulled.pulledAt,
                        expiresAt: Date.now() + SESSION_CACHE_TTL_MS
                    };
                    setPullCache(canonical, cached);
                }
            }
        }

        foreign = {
            circleEvents: circleHit.events || [],
            networkEvents: (cached && cached.networkEvents) || [],
            everyoneEvents: [...(cached?.everyoneEvents || []), ...(cached?.indexEvents || [])],
            incorporated,
            dismissals,
            profiles: Object.assign({}, circleHit.profiles || {}, (cached && cached.profiles) || {}),
            followSet,
            expandedUnfollowed: [...(expandedAuthorsByUrl.get(canonical) || [])],
            relayStats: {
                networkChecked: !!(cached && cached.networkChecked),
                everyoneChecked: !!(cached && cached.everyoneChecked),
                relaysAnswered: cached?.relaysAnswered ?? circleMeta?.relaysAnswered ?? 0,
                relaysFailed: transientOutage?.relaysFailed ?? cached?.relaysFailed ?? circleMeta?.relaysFailed ?? 0,
                lastSyncedAt: (circleMeta && circleMeta.lastSyncedAt) || 0,
                lastPulledAt: (cached && cached.pulledAt) || 0
            }
        };
    }

    const projection = buildPageContext(canonical, {
        aliasUrls: candidates,
        local: {
            article,
            articleHash,
            extraHashes: priorHashes,
            claims: onPage(sources?.claims),
            questions: onPage(sources?.questions),
            quotes: onPage(sources?.quotes),
            allClaimsById: sources?.claims || {},
            assessments: Object.values(allAssessmentsObj || {}),
            links: Object.values(allLinksObj || {}),
            propositions: allPropsObj || {},
            verdicts: { byProposition },
            integrityFindings: Object.values(allIntegrityObj || {}),
            findings: Object.values(sources?.findings || {}),
            auditRuns: localRuns || [],
            extraction: localExtraction || null,
            caseBriefs: localCaseBriefs || [],
            entities: entitiesObj || {},
            notes
        },
        foreign,
        selfPubkeys,
        resolveTime: resolveItemMediaTime
    });

    if (editionGroups.length) {
        // A publication can match both the DOI and the arXiv ID.
        const displayed = new Set(projection.pageContext.bridgeNotices.map(n => n.eventId));
        for (const group of editionGroups) group.editions = group.editions.filter(e => !displayed.has(e.id));
        const count = new Set(editionGroups.flatMap(g => g.editions.map(e => e.id))).size;
        projection.pageContext.editionGroups = editionGroups;
        projection.counts.bridgeNotices += new Set(editionGroups.flatMap(g => g.editions.filter(e => e.bridge).map(e => e.id))).size;
        projection.counts.pageContextCount += count;
        projection.absence.circleCount += count;
    }
    return { canonical, candidates, article, projection };
}

// ------------------------------------------------------------------
// Individual message handlers
// ------------------------------------------------------------------

// Let local results reach the page without waiting on an indexer. Do not
// reveal a hit to the host via the response, a DOM change or network timing.
async function coverageBadge(url, tabId, summary, io) {
    const tab = await io.currentTab(tabId);
    if (tab.incognito || tab.url !== url) return;
    const hint = await io.coverage.check(url, await io.readDiscoveryBlocklist());
    if (hint && (await io.currentTab(tabId)).url === url && !siteIsMuted(await io.readSiteOff(), url)) {
        io.setBadge(tabId, summary, hint);
    }
}

async function handleLookup(message, sender, io) {
    if (!validUrl(message.url)) return BAD;
    await io.loadFlags();
    if (!io.isEnabled('inlineOverlay')) {
        if (sender && sender.tab) io.setBadge(sender.tab.id, {});
        return { ok: true, items: [], summary: null, disabled: true };
    }
    const siteOff = await io.readSiteOff();
    const isHiddenOnSite = siteIsMuted(siteOff, message.url);
    // A stale navigation can still get a local summary. A live query belongs
    // only to the page the content script is currently attached to.
    const tabUrl = sender?.tab?.url;
    const current = sender?.id === io.runtimeId() && validUrl(tabUrl)
        && tabUrl.split('#')[0] === message.url.split('#')[0];
    const { projection } = await assemble(message.url, io, {
        hints: current && !isHiddenOnSite && !sender.frameId ? message.hints : null,
        allowTier2AutoPull: current && !isHiddenOnSite
    });
    const summary = toLookupSummary(projection);

    // Toolbar badge ("The Doorbell") stays informative even if in-page highlights are muted on this host!
    if (sender && sender.tab) io.setBadge(sender.tab.id, summary);
    if (current && !sender.frameId && !sender.tab.incognito && !isHiddenOnSite &&
        io.isEnabled('networkOverlay') && !io.isEnabled('liveUrlDiscovery') && io.coverage &&
        !summary.everyoneChecked) {
        coverageBadge(tabUrl, sender.tab.id, summary, io).catch(() => {});
    }
    if (isHiddenOnSite) {
        return { ok: true, items: [], summary, siteOff: true };
    }
    return {
        ok: true,
        items: toLookupItems(projection.items),
        summary
    };
}

async function panelTarget(message, sender, io) {
    if (sender.tab || !io.isEnabled('networkOverlay') || io.isEnabled('liveUrlDiscovery') || !io.coverageTarget ||
        siteIsMuted(await io.readSiteOff(), message.url)) return null;
    return safeCall(async () => io.coverageTarget(message.url, await io.readDiscoveryBlocklist()), null);
}

async function handleCard(message, sender, io) {
    const ids = message.itemIds;
    if (ids !== undefined && ids !== null) {
        if (!Array.isArray(ids) || ids.length > MAX_ITEM_IDS || !ids.every((i) => typeof i === 'string' && i.length <= MAX_ITEM_ID_CHARS)) {
            return BAD;
        }
    }
    const hints = io.isEnabled('networkOverlay') ? await io.readPageHints?.(sender, message.url) : null;
    const { projection } = await assemble(message.url, io, { hints });
    const want = Array.isArray(ids) && ids.length > 0 ? new Set(ids) : null;
    const filtered = want
        ? projection.items.filter((it) => want.has(it.id))
        : projection.items;
    return {
        ok: true,
        url: projection.url,
        items: filtered,
        coverageTarget: await panelTarget(message, sender, io),
        allItems: projection.items,
        pageContext: projection.pageContext,
        stealthEdit: projection.stealthEdit,
        unfollowedCollapsed: projection.unfollowedCollapsed,
        absence: projection.absence,
        counts: projection.counts,
        networkEnabled: io.isEnabled('networkOverlay')
    };
}

async function handlePull(message, sender, io) {
    if (!io.isEnabled('networkOverlay')) return DISABLED;
    const ring = message.ring === 'everyone' ? 'everyone' : 'network';
    let queryIndex;
    if ('indexer' in message) {
        if (ring !== 'everyone' || 'editionKey' in message || 'doi' in message) return BAD;
        const target = await panelTarget(message, sender, io);
        if (!target || message.indexer !== target.origin || message.source !== target.url) return FORBIDDEN;
        queryIndex = await safeCall(() => io.coverage.readBundle(target.origin, target.url), null);
        if (!queryIndex) return { ok: false, error: 'Could not verify an indexer response.' };
    }
    const archived = await resolveArchived(message.url, io);
    const { url: canonical, candidates, articleHash, priorHashes, aliasMap } = archived;
    const discoveryCandidates = buildDiscoveryCandidates(message.url, candidates, aliasMap);
    const hints = await io.readPageHints?.(sender, message.url);
    if ('doi' in message) return BAD; // A stale DOI card must never fall through to a URL pull.
    if ('editionKey' in message) {
        if (siteIsMuted(await io.readSiteOff(), message.url)) return DISABLED;
        return pullEdition(message, sender, io, archived, discoveryCandidates, hints);
    }
    const knownHashes = [
        ...(articleHash ? [articleHash] : []),
        ...(priorHashes || [])
    ];
    const followEntries = await safeCall(() => io.follows.getGlobal(), []);
    const configuredRelays = await io.relays.configured();

    const pulled = await pullPageFromRelays({
        url: message.url,
        urlCandidates: discoveryCandidates,
        ring,
        followEntries,
        configuredRelays,
        queryIndex,
        queryRelays: io.relays.query,
        knownHashes
    });

    // Also persist any followed-author events we just discovered into the Circle Index.
    const followSet = new Set(followEntries.map((f) => String(f.pubkey || '').toLowerCase()));
    const followedOnly = (pulled.events || []).filter((e) => e && followSet.has(String(e.pubkey || '').toLowerCase()));
    if (followedOnly.length) {
        await io.circle.upsert(followedOnly).catch(() => {});
    }

    const totalOutage = pulled.relaysAnswered === 0 && pulled.relaysFailed > 0;
    const prev = getFreshPullCache(canonical) || {
        networkEvents: [],
        everyoneEvents: [],
        profiles: {},
        networkChecked: false,
        everyoneChecked: false
    };
    const next = {
        indexEvents: prev.indexEvents,
        networkEvents: ring === 'network' ? pulled.events : prev.networkEvents,
        everyoneEvents: ring === 'everyone' ? pulled.events : prev.everyoneEvents,
        profiles: Object.assign({}, prev.profiles, pulled.profiles),
        networkChecked: prev.networkChecked || ring === 'network' || ring === 'everyone',
        everyoneChecked: prev.everyoneChecked || ring === 'everyone',
        relaysAnswered: pulled.relaysAnswered,
        relaysFailed: pulled.relaysFailed,
        pulledAt: pulled.pulledAt,
        expiresAt: Date.now() + SESSION_CACHE_TTL_MS
    };
    if (queryIndex) {
        // The reader checked one indexer. Preserve any independent relay
        // results and keep "Check everyone" available for comparison.
        setPullCache(canonical, { ...prev, indexEvents: pulled.events, profiles: next.profiles, expiresAt: next.expiresAt });
    } else if (!totalOutage) setPullCache(canonical, next);

    const { projection } = await assemble(message.url, io, { hints, transientOutage: totalOutage ? { relaysFailed: pulled.relaysFailed } : null });
    if (sender && sender.tab) io.setBadge(sender.tab.id, toLookupSummary(projection));

    return {
        ok: true,
        ...(queryIndex && { indexCount: pulled.events.length }),
        url: projection.url,
        items: projection.items,
        allItems: projection.items,
        pageContext: projection.pageContext,
        stealthEdit: projection.stealthEdit,
        unfollowedCollapsed: projection.unfollowedCollapsed,
        absence: projection.absence,
        counts: projection.counts,
        networkEnabled: true
    };
}

async function handleIncorporate(message, io) {
    const action = String(message.action || '');
    const { url: canonical } = await resolveArchived(message.url, io);

    if (action === 'expand-author') {
        const pk = String(message.pubkey || '').toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(pk)) return BAD;
        addExpandedAuthor(canonical, pk);
        return { ok: true, action: 'expand-author', pubkey: pk };
    }
    if (action === 'follow') {
        const pk = String(message.pubkey || '').toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(pk)) return BAD;
        const label = typeof message.label === 'string' ? message.label.slice(0, 60) : undefined;
        await io.follows.addGlobal({ pubkey: pk, label });
        return { ok: true, action: 'follow', pubkey: pk };
    }
    if (action === 'dismiss') {
        const ref = String(message.ref || '').trim();
        if (!ref || ref.length > 240) return BAD;
        await io.incorporation.declineProposal({ ref, class: message.proposalClass || null });
        return { ok: true, action: 'dismiss', ref };
    }
    if (action === 'accept' || action === 'review') {
        const ref = String(message.ref || '').trim();
        const cls = String(message.proposalClass || '').trim();
        if (!ref || !cls) return BAD;
        // Re-locate the verified item server-side so the iframe cannot forge arbitrary payloads.
        const { projection } = await assemble(message.url, io);
        const match = projection.items.find((it) => it && (it.coord === ref || it.eventId === ref));
        if (!match) return { ok: false, error: 'proposal not found for this page' };
        const proposal = {
            class: cls,
            ref,
            coord: match.coord || null,
            eventId: match.eventId || null,
            author: (match.author && match.author.pubkey) || '',
            parsed: {
                text: (match.detail && match.detail.text) || '',
                aboutKeys: match.detail?.aboutKeys,
                url: match.detail?.sourceUrl || projection.url,
                anchor: match.anchor || null,
                source: (match.detail && match.detail.source) || null,
                quote: match.quote || null,
                articleHash: match.articleHash || null
            }
        };
        if (action === 'review') {
            if (cls !== 'claim' || match.kind !== 'claim') return BAD;
            const { text, url, quote, articleHash, aboutKeys } = proposal.parsed;
            const hits = await findRelatedClaims({ text, source_url: url, quote, aboutKeys, article_hash: articleHash }).catch(() => []);
            return { ok: true, text, hits };
        }
        let warning;
        const res = await io.incorporation.acceptProposal(proposal, message.choice
            ? fields => createReviewedClaim(fields, () => message.choice, msg => { warning = msg; }) : undefined);
        return res && res.status === 'incorporated'
            ? { ok: true, action: 'accept', result: res, ...(warning && { warning }) }
            : { ok: false, error: (res && res.error && res.error.message) || 'accept failed' };
    }
    return BAD;
}

function validNote(note) {
    if (!note || typeof note !== 'object' || Array.isArray(note)) return null;
    if (note.id !== undefined && note.id !== null
        && !(typeof note.id === 'string' && NOTE_ID_RE.test(note.id))) return null;
    if (typeof note.text !== 'string' || !note.text.trim() || note.text.length > MAX_NOTE_TEXT) return null;
    if (note.seconds !== undefined && note.seconds !== null
        && !(typeof note.seconds === 'number' && Number.isFinite(note.seconds) && note.seconds >= 0)) return null;
    if (note.endSeconds !== undefined && note.endSeconds !== null
        && !(typeof note.endSeconds === 'number' && Number.isFinite(note.endSeconds) && note.endSeconds >= 0)) return null;
    if (note.quote !== undefined && note.quote !== null
        && !(typeof note.quote === 'string' && note.quote.length <= MAX_QUOTE)) return null;
    const anchor = note.anchor === undefined || note.anchor === null ? null : sanitizeAnchor(note.anchor);
    return {
        id: note.id || undefined,
        anchor,
        quote: note.quote ?? null,
        seconds: note.seconds ?? null,
        endSeconds: note.endSeconds ?? null,
        text: note.text
    };
}

async function handleNoteSave(message, io) {
    const clean = validNote(message.note);
    if (!clean) return BAD;
    const { url, candidates } = await resolveArchived(message.url, io);
    let saveUrl = url;
    if (clean.id) {
        const existing = await io.notes.forUrls(candidates);
        const prior = existing.find((n) => n.id === clean.id);
        if (!prior) return BAD;
        if (typeof prior.url === 'string' && prior.url) saveUrl = prior.url;
    }
    const note = await io.notes.save({ ...clean, url: saveUrl });
    _localUrlIndex = null;
    return { ok: true, note };
}

async function handleNoteDelete(message, io) {
    if (typeof message.id !== 'string' || !NOTE_ID_RE.test(message.id)) return BAD;
    const { candidates } = await resolveArchived(message.url, io);
    const mine = await io.notes.forUrls(candidates);
    if (!mine.some((n) => n.id === message.id)) return BAD;
    await io.notes.remove(message.id);
    _localUrlIndex = null;
    return { ok: true };
}

// Keep the primary toolbar click bound to capture. Only a context-menu
// gesture opens the side panel, and opening it never pulls the full URL.
export async function openPageResearch(tab) {
    if (!tab.incognito && validUrl(tab.url)) {
        return handleOpenInSidePanel({ url: tab.url }, { tab }, defaultIo);
    }
}

async function handleOpenInSidePanel(message, sender, io) {
    const tab = sender && sender.tab;
    if (!tab || !validUrl(tab.url) || !samePageUrl(tab.url, message.url)) return FORBIDDEN;
    const ids = Array.isArray(message.itemIds) ? message.itemIds : [];
    if (ids.length > MAX_ITEM_IDS || !ids.every((i) => typeof i === 'string' && i.length <= MAX_ITEM_ID_CHARS)) {
        return BAD;
    }
    const opening = io.openSidePanel(tab);
    await io.writeSidePanelFocus({ url: message.url, tabId: tab.id, itemIds: ids.slice() });
    const opened = await opening;
    return { ok: true, opened: !!opened };
}

async function handleOpenReader(message, io) {
    const { article, projection } = await assemble(message.url, io);
    if (article) {
        const id = await io.openReaderArticle(article);
        return { ok: true, id, source: 'local' };
    }
    if (projection.stealthEdit && projection.stealthEdit.archivedBody) {
        const snap = projection.stealthEdit;
        const reconstructed = {
            url: projection.url,
            title: snap.title || projection.url,
            markdown: snap.archivedBody,
            content: snap.archivedBody,
            article_hash: snap.snapshotHash || null,
            mediaArchive: Array.isArray(snap.blossomImeta) ? snap.blossomImeta : [],
            fromNostrArchive: true
        };
        const id = await io.openReaderArticle(reconstructed);
        return { ok: true, id, source: 'nostr' };
    }
    return { ok: false, error: 'No archived copy available — capture this page from the X-Ray toolbar button.' };
}

async function handleSyncCircle(message, io) {
    await io.loadFlags();
    if (message.action === 'status') {
        const meta = await io.circle.meta();
        const follows = await io.follows.getGlobal().catch(() => []);
        return { ok: true, meta, followCount: follows.length };
    }
    if (message.action === 'bridge-list') {
        const follows = await io.follows.getGlobal();
        return { ok: true, entries: follows.filter(f => f.bridge).map(({ pubkey, bridge }) => ({ pubkey, family: bridge })) };
    }
    if (message.action === 'unfollow-bridge') {
        const follows = await io.follows.getGlobal();
        if (!follows.some(f => f.bridge && f.pubkey === message.pubkey)) return BAD;
        await io.follows.removeGlobal(message.pubkey);
        return { ok: true };
    }
    if (message.action === 'follow-bridge') {
        let pack;
        try { [pack] = await readDirectory({ version: 1, packs: [message.pack] }); }
        catch { return { ok: false, error: 'Invalid signed bridge pack.' }; }
        const existing = (await io.follows.getGlobal()).find(f => f.pubkey === pack.pubkey);
        if (existing && existing.bridge !== pack.family) return { ok: false, error: 'This key is already followed in another role.' };
        await io.follows.addGlobal({ pubkey: pack.pubkey, label: pack.label, bridge: pack.family, relayHints: [] });
    }
    if (message.action === 'import-pack') {
        if (message.raw?.trim().startsWith('{')) {
            let input;
            try { input = JSON.parse(message.raw); } catch { return BAD; }
            if (input?.packs || (input?.kind === 30000 && bridgeMarker(input))) {
                return { ok: false, error: 'Review automated packs in the Community Follow Pack directory.' };
            }
        }
        const parsed = parseFollowPackInput(message.raw || '');
        if (!parsed.entries.length) {
            return { ok: false, error: 'No valid npub or hex pubkeys found', invalid: parsed.invalid };
        }
        let added = 0;
        for (const entry of parsed.entries) {
            await io.follows.addGlobal(entry);
            added += 1;
        }
        const followEntries = await io.follows.getGlobal();
        const configuredRelays = await io.relays.configured();
        const syncRes = await io.circle.sync({
            followEntries,
            configuredRelays,
            queryRelays: io.relays.query
        });
        return { ok: true, added, invalid: parsed.invalid, title: parsed.title || null, sync: syncRes };
    }
    const followEntries = await io.follows.getGlobal().catch(() => []);
    const configuredRelays = await io.relays.configured();
    const res = await io.circle.sync({
        followEntries,
        configuredRelays,
        queryRelays: io.relays.query,
        since: message.full || message.action === 'follow-bridge' ? 0 : ((await io.circle.meta()).lastSyncedAt || 0)
    });
    return { ok: !!res.ok, ...res };
}

/**
 * Main dispatcher for all `xray:overlay:*` messages in the background SW.
 */
export async function handleOverlayMessage(message, sender, io = defaultIo) {
    try {
        if (!message || typeof message !== 'object') return BAD;
        switch (message.type) {
            case 'xray:overlay:lookup':
                return await handleLookup(message, sender, io);
            case 'xray:overlay:openInSidePanel':
                if (!validUrl(message.url)) return BAD;
                await io.loadFlags();
                if (!io.isEnabled('inlineOverlay')) return DISABLED;
                return await handleOpenInSidePanel(message, sender, io);
            case 'xray:overlay:syncCircle':
                if (!fromExtensionPage(sender)) return FORBIDDEN;
                return await handleSyncCircle(message, io);
            case 'xray:overlay:card':
            case 'xray:overlay:pull':
            case 'xray:overlay:incorporate':
            case 'xray:overlay:note:save':
            case 'xray:overlay:note:delete':
            case 'xray:overlay:openReader': {
                if (!validUrl(message.url)) return BAD;
                if (!senderAllowed(sender, message, io)) return FORBIDDEN;
                await io.loadFlags();
                if (!io.isEnabled('inlineOverlay')) return DISABLED;
                if (sender.tab) {
                    const off = await io.readSiteOff();
                    if (siteIsMuted(off, message.url)) return DISABLED;
                }
                if (message.type === 'xray:overlay:card') return await handleCard(message, sender, io);
                if (message.type === 'xray:overlay:pull') return await handlePull(message, sender, io);
                if (message.type === 'xray:overlay:incorporate') return await handleIncorporate(message, io);
                if (message.type === 'xray:overlay:note:save') return await handleNoteSave(message, io);
                if (message.type === 'xray:overlay:note:delete') return await handleNoteDelete(message, io);
                return await handleOpenReader(message, io);
            }
            default:
                return BAD;
        }
    } catch (err) {
        Utils.error('overlay handler failed', err);
        return BAD;
    }
}

/** Test hook: clear in-memory pull/expand caches between unit tests. */
export function _resetOverlayCachesForTests() {
    pullCache.clear();
    expandedAuthorsByUrl.clear();
    _syncInFlight = null;
    _localUrlIndex = null;
}
