// Unified Page Context Projection Engine — pure, DOM-free, I/O-free.
//
// Assembles ALL of X-Ray's local ("Mine") and NOSTR ("Circle", "Network",
// "Everyone") intelligence for a single live URL or archived article into
// one typed, constitutionally fenced projection consumed by:
//   - the Live-Page Inline Overlay (articles + YouTube)
//   - the Sidepanel Context Fallback
//   - the Reader Annotated View ("The Margin")
//
// Constitutional invariants enforced structurally:
//   - Art. 3 (no silent drops): rejected extractions, unlocated items,
//     and collapsed unfollowed authors stay present with explicit state.
//   - Art. 4.2 (artifact as published): exposes snapshot hash & Blossom
//     media metadata for stealth-edit diff and deleted-media rescue.
//   - Art. 4.4 / R-026 (disagreement is data): verdicts & assessments
//     render side-by-side per author + standard; premise alerts name
//     adjudicator and standard, never declaring consensus.
//   - Art. 5 / Art. 6 (never-merge firewall, no fused score): per-family
//     items and counts only; audit evidence carries `railOnly: true` and
//     lives in its own fenced `audits` collection.
//   - Art. 7 (behaviors/claims, never identities): forensic findings
//     always carry `counter_note`; entity context surfaces attributed
//     records/deeds, never person-scores.
//   - MARGIN_DESIGN §5.2: own records allow bounded fuzzy anchoring
//     (`allowFuzzy: true`); foreign NOSTR records refuse fuzzy
//     (`allowFuzzy: false`).

import { researcher } from '../researcher.js';
import { normalize as normalizeUrl } from '../metadata/url-normalizer.js';
import { replyFor, targetInfo } from '../audit/disputes.js';
import { parseClaimEvent } from '../claim-model.js';
import { parseAssessmentEvent } from '../assessment-model.js';
import { parseRelationshipEvent } from '../evidence-linker.js';
import { parseBehavioralFindingEvent } from '../forensic-model.js';
import { parseAdjudicatedVerdictEvent, parseIntegrityFindingEvent } from '../truth-builders.js';
import {
    parseModuleResultEvent,
    parseAggregateAuditEvent,
    parsePredictionEntryEvent,
    parsePredictionResolutionEvent,
    parseAuditDisputeEvent
} from '../audit/builders.js';
import { parseCaseBriefEvent, CASE_BRIEF_MARKER } from '../corpus-publish.js';
import { parseExtractionAnalysisEvent } from '../extraction-publish.js';
import { ENTITY_PAGE_MARKER } from '../entity-page-publish.js';
import { parseQuoteEvent, parseQuestionEvent } from '../atom-builders.js';
import {
    premiseVerdictMarkers,
    premiseMarkerLabel,
    premiseMarkerTooltip,
    inconsistencyLabel
} from '../case-dependencies.js';
import { canonicalUrlCandidates, canonicalYouTubeUrl, exactWebDiscoveryKey, discoveryUrlKey, discoveryUrlCandidates, resolveEventWebIdentity, eventMatchesPageUrls, normalizeForMatch } from './anchor-resolve.js';
import { isArticleSnapshotOfUrls, dedupeReplaceableDeterministic } from './relay-pull.js';
import { bridgeNotice } from './bridges.js';

const CONTRADICTION_RELS = new Set([
    'contradicts', 'walks-back', 'narrative-patch', 'recharacterizes'
]);
const EXTRACTION_REVIEW = Object.freeze({
    open: 'unreviewed',
    unreviewed: 'unreviewed',
    accepted: 'accepted',
    dismissed: 'rejected',
    rejected: 'rejected'
});
const RING_ORDER = Object.freeze({ mine: 0, circle: 1, network: 2, everyone: 3 });

function firstTag(ev, name) {
    const t = (ev && ev.tags || []).find((x) => Array.isArray(x) && x[0] === name);
    return t ? (t[1] || '') : '';
}

function allTags(ev, name) {
    return (ev && ev.tags || []).filter((x) => Array.isArray(x) && x[0] === name);
}

function normSafe(u) {
    if (typeof u !== 'string' || !u) return '';
    try { return normalizeUrl(u); } catch (_) { return ''; }
}

function urlMatchesSet(rawUrl, urlSet) {
    if (!rawUrl || !urlSet || urlSet.size === 0) return false;
    if (urlSet.has(exactWebDiscoveryKey(rawUrl)) || urlSet.has(discoveryUrlKey(rawUrl))) return true;
    const n = normSafe(rawUrl);
    if (n && urlSet.has(n)) return true;
    const yt = canonicalYouTubeUrl(rawUrl);
    if (yt && urlSet.has(normSafe(yt))) return true;
    return false;
}

function unwrapAtomAnchor(a) {
    if (!a) return null;
    if (Array.isArray(a)) return a.length ? a : null;
    if (typeof a === 'object') return Array.isArray(a.selector) ? (a.selector.length ? a.selector : null) : ((a.selector && a.selector.type) ? a.selector : (a.type ? a : null));
    return null;
}

function eventCoord(ev) {
    if (!ev || !ev.pubkey || typeof ev.kind !== 'number') return null;
    const d = firstTag(ev, 'd');
    return d ? `${ev.kind}:${ev.pubkey.toLowerCase()}:${d}` : null;
}

// Deterministic non-reversible 64-bit FNV-1a digest (16 hex) so foreign
// item IDs never embed author pubkeys or coordinates when sent to content
// scripts via `xray:overlay:lookup` (THREAT_MODEL B16).
function opaqueKey(raw) {
    const s = String(raw || '');
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= (c + i) & 0xff;
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function authorInfo(pubkey, ring, profiles = {}, followLabels = {}, selfSet = new Set()) {
    const pk = String(pubkey || '').toLowerCase();
    const isMine = ring === 'mine' || (!!pk && selfSet.has(pk));
    const identity = researcher(pk, followLabels[pk], profiles[pk]);
    return {
        pubkey: pk || null,
        shortKey: pk ? identity.shortKey : null,
        label: identity.name || (isMine ? 'You' : identity.shortKey),
        claimed: identity.claimed,
        title: identity.title,
        isMine,
        ring
    };
}

function parseImetaTags(ev) {
    const out = [];
    for (const t of allTags(ev, 'imeta')) {
        const entry = {};
        for (let i = 1; i < t.length; i++) {
            const part = String(t[i] || '');
            const sp = part.indexOf(' ');
            if (sp > 0) entry[part.slice(0, sp)] = part.slice(sp + 1);
        }
        if (entry.x || entry.url) out.push(entry);
    }
    return out;
}

function parseRespondsTo(ev) {
    return allTags(ev, 'responds-to')
        .filter((t) => t[1] && t[2])
        .map((t) => ({ target: t[1], relationship: t[2], relayHint: t[3] || '' }));
}

function extractArticleHash(local) {
    if (local && typeof local.articleHash === 'string' && local.articleHash) return local.articleHash;
    const a = local && local.article;
    return (a && (a._articleHash || a.articleHash || a.article_hash || a.canonicalHash || a.hash)) || null;
}

function resolveTiming(item, article, resolveTime) {
    if (typeof resolveTime === 'function') {
        try {
            const r = resolveTime(item, article);
            if (r && typeof r.startSec === 'number' && Number.isFinite(r.startSec)) {
                return {
                    seconds: r.startSec,
                    endSeconds: (typeof r.endSec === 'number' && Number.isFinite(r.endSec) && r.endSec > r.startSec)
                        ? r.endSec : null
                };
            }
        } catch (_) { /* fall through */ }
    }
    if (typeof item.seconds === 'number' && Number.isFinite(item.seconds) && item.seconds >= 0) {
        const endSec = (typeof item.endSeconds === 'number' && Number.isFinite(item.endSeconds) && item.endSeconds > item.seconds)
            ? item.endSeconds : null;
        return { seconds: item.seconds, endSeconds: endSec };
    }
    return { seconds: null, endSeconds: null };
}

function linkSummary(link, direction, counterpart, author, ring) {
    const rel = link.relationship || '';
    return {
        id: link.id || '',
        relationship: rel,
        direction,
        isContradiction: CONTRADICTION_RELS.has(rel),
        note: link.note || '',
        author,
        ring,
        coord: link.coord || null,
        counterpart: counterpart ? {
            id: counterpart.id || '',
            coord: counterpart.coord || null,
            text: counterpart.text || '',
            quote: counterpart.quote || '',
            url: counterpart.url || counterpart.source_url || '',
            title: counterpart.title || '',
            createdAt: counterpart.created_at || counterpart.created || 0,
            ring: counterpart.ring || 'mine',
            author: counterpart.author || null
        } : null
    };
}

/**
 * Assemble the complete, family-fenced page context for `url`.
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {string[]} [opts.aliasUrls]            additional normalized URL aliases for this page
 * @param {object} [opts.local]                  local Mine-ring records
 * @param {object} [opts.foreign]                Circle / Network / Everyone NOSTR events + trust/membrane state
 * @param {string[]} [opts.selfPubkeys]          current operator's hex pubkey(s)
 * @param {function} [opts.resolveTime]          `(item, article) => { startSec, endSec } | null`
 */
export function buildPageContext(url, {
    aliasUrls = [],
    local = {},
    foreign = {},
    selfPubkeys = [],
    resolveTime = null
} = {}) {
    const candidates = canonicalUrlCandidates(url);
    const urlSet = new Set(candidates);
    const addUrlKeys = (raw) => { for (const k of [normSafe(raw), exactWebDiscoveryKey(raw), discoveryUrlKey(raw)]) if (k) urlSet.add(k); };
    for (const d of discoveryUrlCandidates(url)) addUrlKeys(d);
    for (const a of aliasUrls || []) { addUrlKeys(a); for (const d of discoveryUrlCandidates(a)) addUrlKeys(d); }

    const selfSet = new Set((selfPubkeys || []).map((p) => String(p || '').toLowerCase()).filter(Boolean));
    const followEntries = Array.isArray(foreign.followSet) ? foreign.followSet : [];
    const followSet = new Set();
    const followLabels = {};
    const bots = new Map();
    for (const f of followEntries) {
        const pk = typeof f === 'string' ? f.toLowerCase() : String((f && f.pubkey) || '').toLowerCase();
        if (!pk) continue;
        followSet.add(pk);
        if (f.bridge) bots.set(pk, f.bridge);
        if (f && typeof f === 'object' && f.label) followLabels[pk] = f.label;
    }
    const profiles = (foreign && foreign.profiles) || {};
    const expandedUnfollowed = new Set((foreign && foreign.expandedUnfollowed || []).map((p) => String(p || '').toLowerCase()));
    const incorporated = (foreign && foreign.incorporated) || {};
    const dismissals = (foreign && foreign.dismissals) || {};
    const trustFollowedBy = (foreign && foreign.followedByCount) || {};

    const localArticle = local.article || null;
    const localHash = extractArticleHash(local);
    const pageHashes = new Set();
    if (localHash) pageHashes.add(localHash);
    for (const eh of local.extraHashes || []) {
        if (typeof eh === 'string' && eh) pageHashes.add(eh);
    }
    let _localBodyNorm = null;
    const getLocalBodyNorm = () => {
        if (_localBodyNorm !== null) return _localBodyNorm;
        if (!localArticle) { _localBodyNorm = ''; return ''; }
        const raw = localArticle.markdown || localArticle.content || '';
        _localBodyNorm = raw ? normalizeForMatch(raw.length > 500000 ? raw.slice(0, 500000) : raw) : '';
        return _localBodyNorm;
    };

    // ------------------------------------------------------------------
    // 1. Tag and deduplicate all foreign NOSTR events by ring
    // ------------------------------------------------------------------
    const taggedEvents = [];
    const addEvents = (list, sourceRing) => {
        for (const ev of list || []) {
            if (!ev || typeof ev.kind !== 'number' || !ev.pubkey) continue;
            const pk = ev.pubkey.toLowerCase();
            let ring = sourceRing;
            if (selfSet.has(pk)) ring = 'mine';
            else if (followSet.has(pk)) ring = sourceRing === 'circle' ? 'circle' : 'network';
            else ring = 'everyone';
            taggedEvents.push({ ev, ring, pk });
        }
    };
    addEvents(foreign.circleEvents, 'circle');
    addEvents(foreign.networkEvents, 'network');
    addEvents(foreign.everyoneEvents, 'everyone');

    // Deduplicate by event id / replaceable coordinate, preferring closest ring (mine < circle < network < everyone).
    const ringByEventId = new Map();
    const uniqueRaw = [];
    for (const entry of taggedEvents) {
        const id = entry.ev.id || `${entry.ev.kind}:${entry.pk}:${firstTag(entry.ev, 'd')}:${entry.ev.created_at || 0}`;
        const prevRing = ringByEventId.get(id);
        if (prevRing !== undefined) {
            if (RING_ORDER[entry.ring] < RING_ORDER[prevRing]) ringByEventId.set(id, entry.ring);
            continue;
        }
        ringByEventId.set(id, entry.ring);
        uniqueRaw.push(entry.ev);
    }
    const dedupedForeign = dedupeReplaceableDeterministic(uniqueRaw);

    // Separate collapsed unfollowed authors (`everyone` ring) — evil-relay defense.
    const unfollowedMap = new Map();
    const activeForeign = [];
    const bridgeNotices = [];
    for (const ev of dedupedForeign) {
        const pk = ev.pubkey.toLowerCase();
        const id = ev.id || `${ev.kind}:${pk}:${firstTag(ev, 'd')}:${ev.created_at || 0}`;
        const ring = ringByEventId.get(id) || (selfSet.has(pk) ? 'mine' : followSet.has(pk) ? 'network' : 'everyone');
        const notice = bridgeNotice(ev, bots.get(pk));
        if (notice) {
            if (!notice.hidden && !dismissals[eventCoord(ev)] && parseRespondsTo(ev).some(r => urlMatchesSet(r.target, urlSet))) {
                bridgeNotices.push({ ...notice, eventId: ev.id, title: firstTag(ev, 'title'), ring,
                    author: authorInfo(pk, ring, profiles, followLabels, selfSet) });
            }
            continue;
        }
        if (ring === 'everyone') {
            const identity = authorInfo(pk, ring, profiles, followLabels, selfSet);
            const cur = unfollowedMap.get(pk) || {
                ...identity, displayName: identity.label,
                count: 0,
                kinds: {},
                followedByCount: Number(trustFollowedBy[pk]) || 0,
                expanded: expandedUnfollowed.has(pk)
            };
            cur.count += 1;
            cur.kinds[ev.kind] = (cur.kinds[ev.kind] || 0) + 1;
            unfollowedMap.set(pk, cur);
            if (!expandedUnfollowed.has(pk)) continue;
        }
        activeForeign.push({ ev, ring, pk, coord: eventCoord(ev) });
    }

    // ------------------------------------------------------------------
    // 2. Partition active foreign events by kind
    // ------------------------------------------------------------------
    const foreignArticles = [];
    const foreignClaimsAll = new Map();   // coord -> parsed claim + meta
    const foreignClaimsOnPage = [];
    const foreignAssessments = [];
    const foreignLinks = [];
    const foreignFindings = [];
    const foreignVerdicts = [];
    const foreignIntegrity = [];
    const foreignAudits = [];
    const foreignPredictions = [];
    const foreignResolutions = [];
    const foreignDisputes = [];
    const foreignBriefs = [];
    const foreignExtractions = [];
    const foreignQuestionsOnPage = [];
    const foreignQuotesOnPage = [];
    const foreignEntityPages = [];
    const pageEntityPubkeys = new Set();

    // Collect local entity pubkeys from local claims/article if available.
    for (const c of local.claims || []) {
        for (const eid of c.about || []) {
            const ent = local.entities && local.entities[eid];
            if (ent && ent.keypair && ent.keypair.pubkey) pageEntityPubkeys.add(ent.keypair.pubkey.toLowerCase());
        }
    }

    // Pre-pass: harvest trusted page hashes from verified non-synthetic 30023
    // snapshots and page-matched 30040/30072/30073 source atoms BEFORE matching
    // hash-dependent items so projection is independent of event delivery order.
    const addPageHash = (h) => { if (h) { pageHashes.add(h); pageHashes.add(h.toLowerCase()); } };
    for (const rec of activeForeign) {
        const { ev, coord } = rec;
        const ref = coord || ev.id || null;
        if (ref && dismissals[ref]) continue;
        if (ev.kind === 30023 && isArticleSnapshotOfUrls(ev, urlSet)) {
            addPageHash(firstTag(ev, 'x'));
        } else if ((ev.kind === 30040 || ev.kind === 30072 || ev.kind === 30073) && eventMatchesPageUrls(ev, urlSet)) {
            addPageHash(firstTag(ev, 'x'));
        }
    }

    for (const rec of activeForeign) {
        const { ev, ring, pk, coord } = rec;
        const auth = authorInfo(pk, ring, profiles, followLabels, selfSet);
        const ref = coord || ev.id || null;
        if (ref && dismissals[ref]) continue;
        const memState = ref && incorporated[ref] ? 'incorporated' : 'pending';

        switch (ev.kind) {
            case 30023: {
                const tTags = allTags(ev, 't');
                const isEntityPage = tTags.some((t) => t[1] === ENTITY_PAGE_MARKER);
                const isCaseBriefArticle = tTags.some((t) => t[1] === CASE_BRIEF_MARKER);
                const resolvedUrl = resolveEventWebIdentity(ev).primaryUrl || firstTag(ev, 'r');
                const xHash = firstTag(ev, 'x');
                const title = firstTag(ev, 'title') || '(untitled)';
                const respondsTo = parseRespondsTo(ev);
                const imeta = parseImetaTags(ev);
                if (isEntityPage) {
                    const subj = allTags(ev, 'p').find((t) => t[3] === 'subject') || allTags(ev, 'p')[0];
                    foreignEntityPages.push({
                        coord, eventId: ev.id, title, subjectPubkey: subj ? subj[1].toLowerCase() : null,
                        contentPreview: String(ev.content || '').slice(0, 600),
                        createdAt: ev.created_at || 0, author: auth, ring
                    });
                } else if (isCaseBriefArticle) {
                    // Synthetic case-brief narrative: never a page snapshot or stealth-edit baseline
                    break;
                } else if (isArticleSnapshotOfUrls(ev, urlSet)) {
                    for (const pt of allTags(ev, 'p')) {
                        if (pt[1] && /^[0-9a-f]{64}$/i.test(pt[1]) && pt[3] !== 'author' && pt[3] !== 'commenter') {
                            pageEntityPubkeys.add(pt[1].toLowerCase());
                        }
                    }
                    foreignArticles.push({
                        coord, eventId: ev.id, url: resolvedUrl, title, hash: xHash || null,
                        createdAt: ev.created_at || 0, author: auth, ring, imeta,
                        markdown: ev.content || ''
                    });
                } else {
                    const matchingResp = respondsTo.filter((rt) => urlMatchesSet(rt.target, urlSet));
                    if (matchingResp.length > 0) {
                        foreignArticles.push({
                            isResponse: true,
                            coord, eventId: ev.id, url: resolvedUrl, title,
                            relationships: matchingResp.map((m) => m.relationship),
                            createdAt: ev.created_at || 0, author: auth, ring
                        });
                    }
                }
                break;
            }
            case 30040: {
                const parsed = parseClaimEvent(ev);
                if (!parsed || !parsed.text) break;
                const wrapped = {
                    ...parsed, coord, eventId: ev.id, author: auth, ring,
                    membraneState: memState, rawEvent: ev
                };
                if (coord) foreignClaimsAll.set(coord, wrapped);
                const matchesPage = eventMatchesPageUrls(ev, urlSet)
                    || (parsed.articleHash && pageHashes.has(parsed.articleHash));
                if (matchesPage) {
                    for (const pt of allTags(ev, 'p')) {
                        if (pt[1] && /^[0-9a-f]{64}$/i.test(pt[1]) && pt[3] === 'about') {
                            pageEntityPubkeys.add(pt[1].toLowerCase());
                        }
                    }
                    foreignClaimsOnPage.push(wrapped);
                }
                break;
            }
            case 30054: {
                const parsed = parseAssessmentEvent(ev);
                if (parsed) {
                    foreignAssessments.push({
                        ...parsed, coord, eventId: ev.id, author: auth, ring,
                        membraneState: memState, rawEvent: ev
                    });
                }
                break;
            }
            case 30055: {
                const parsed = parseRelationshipEvent(ev);
                if (parsed && parsed.relationship) {
                    foreignLinks.push({
                        ...parsed, coord, eventId: ev.id, author: auth, ring,
                        membraneState: memState, rawEvent: ev
                    });
                }
                break;
            }
            case 30062: {
                const parsed = parseBehavioralFindingEvent(ev);
                if (parsed) {
                    foreignFindings.push({
                        ...parsed, coord, eventId: ev.id, author: auth, ring,
                        membraneState: memState, rawEvent: ev
                    });
                }
                break;
            }
            case 30063: {
                const parsed = parseAdjudicatedVerdictEvent(ev);
                if (parsed) {
                    foreignVerdicts.push({
                        ...parsed, coord, eventId: ev.id, author: auth, ring,
                        membraneState: memState, rawEvent: ev
                    });
                }
                break;
            }
            case 30064: {
                const parsed = parseIntegrityFindingEvent(ev);
                if (parsed) {
                    foreignIntegrity.push({
                        ...parsed, coord, eventId: ev.id, author: auth, ring,
                        membraneState: memState, rawEvent: ev
                    });
                }
                break;
            }
            case 30056: {
                const parsed = parseModuleResultEvent(ev);
                if (parsed) foreignAudits.push({ eventKind: ev.kind, parsed, coord, eventId: ev.id, author: auth, ring, rawEvent: ev });
                break;
            }
            case 30057: {
                const parsed = parseAggregateAuditEvent(ev);
                if (parsed) foreignAudits.push({ eventKind: ev.kind, parsed, coord, eventId: ev.id, author: auth, ring, rawEvent: ev });
                break;
            }
            case 30058: {
                const parsed = parsePredictionEntryEvent(ev);
                if (parsed) foreignPredictions.push({ parsed, coord, eventId: ev.id, author: auth, ring });
                break;
            }
            case 30059: {
                const parsed = parsePredictionResolutionEvent(ev);
                if (parsed) foreignResolutions.push({ parsed, coord, eventId: ev.id, author: auth, ring });
                break;
            }
            case 30061: {
                const parsed = parseAuditDisputeEvent(ev);
                if (parsed) foreignDisputes.push({ parsed, coord, ev, author: auth, ring });
                break;
            }
            case 30068: {
                const parsed = parseCaseBriefEvent(ev);
                if (parsed) foreignBriefs.push({ parsed, coord, eventId: ev.id, author: auth, ring });
                break;
            }
            case 30070: {
                const parsed = parseExtractionAnalysisEvent(ev);
                if (parsed) foreignExtractions.push({ parsed, coord, eventId: ev.id, author: auth, ring, rawEvent: ev });
                break;
            }
            case 30072: {
                const parsed = parseQuestionEvent(ev);
                if (!parsed || !parsed.verbatim) break;
                const xHash = parsed.article_hash || firstTag(ev, 'x');
                if (eventMatchesPageUrls(ev, urlSet) || (xHash && pageHashes.has(xHash))) {
                    for (const apk of parsed.aboutPubkeys || []) pageEntityPubkeys.add(apk);
                    foreignQuestionsOnPage.push({
                        ...parsed, coord, eventId: ev.id, author: auth, ring,
                        membraneState: memState, rawEvent: ev
                    });
                }
                break;
            }
            case 30073: {
                const parsed = parseQuoteEvent(ev);
                if (!parsed || !parsed.verbatim) break;
                const xHash = parsed.article_hash || firstTag(ev, 'x');
                if (eventMatchesPageUrls(ev, urlSet) || (xHash && pageHashes.has(xHash))) {
                    for (const apk of parsed.aboutPubkeys || []) pageEntityPubkeys.add(apk);
                    if (parsed.speakerPubkey) pageEntityPubkeys.add(parsed.speakerPubkey);
                    foreignQuotesOnPage.push({
                        ...parsed, coord, eventId: ev.id, author: auth, ring,
                        membraneState: memState, rawEvent: ev
                    });
                }
                break;
            }
            default:
                break;
        }
    }

    // ------------------------------------------------------------------
    // 3. Build unified cross-claim lookup tables & premise alerts (D.4)
    // ------------------------------------------------------------------
    const localClaims = Array.isArray(local.claims) ? local.claims : [];
    const allLocalClaimsById = Object.assign({}, local.allClaimsById || {});
    for (const c of localClaims) if (c && c.id) allLocalClaimsById[c.id] = c;

    const localCoordToId = new Map();
    for (const c of Object.values(allLocalClaimsById)) {
        if (!c || !c.id) continue;
        if (c.published_coord) localCoordToId.set(c.published_coord, c.id);
        for (const spk of selfSet) localCoordToId.set(`30040:${spk}:${c.id}`, c.id);
    }

    const resolveCounterpart = (ref) => {
        if (!ref) return null;
        if (allLocalClaimsById[ref]) return allLocalClaimsById[ref];
        const mappedLocal = localCoordToId.get(ref);
        if (mappedLocal && allLocalClaimsById[mappedLocal]) return allLocalClaimsById[mappedLocal];
        if (foreignClaimsAll.has(ref)) return foreignClaimsAll.get(ref);
        return null;
    };

    // Index local assessments, verdicts, links, and integrity findings by claim id/coord.
    const assessmentsByRef = new Map();
    const pushMap = (m, k, v) => { if (!k) return; if (!m.has(k)) m.set(k, []); m.get(k).push(v); };

    for (const a of local.assessments || []) {
        if (!a || !a.claim_id) continue;
        pushMap(assessmentsByRef, a.claim_id, { ...a, author: authorInfo(null, 'mine', profiles, followLabels, selfSet), ring: 'mine' });
    }
    for (const a of foreignAssessments) {
        const ref = a.claimCoord || a.claim_id || '';
        pushMap(assessmentsByRef, ref, a);
        const lid = localCoordToId.get(ref);
        if (lid) pushMap(assessmentsByRef, lid, a);
    }
    // Also attach incorporated read-only assessments/verdicts stored locally.
    for (const inc of Object.values(incorporated || {})) {
        if (!inc || !inc.parsed) continue;
        const auth = authorInfo(inc.author, 'circle', profiles, followLabels, selfSet);
        if (inc.class === 'assessment') {
            const ref = inc.parsed.claimCoord || inc.parsed.claim_id || '';
            const exists = (assessmentsByRef.get(ref) || []).some((x) => x.coord && x.coord === inc.coord);
            if (ref && !exists) {
                const row = { ...inc.parsed, coord: inc.coord, author: auth, ring: 'circle', membraneState: 'incorporated' };
                pushMap(assessmentsByRef, ref, row);
                const lid = localCoordToId.get(ref);
                if (lid) pushMap(assessmentsByRef, lid, row);
            }
        }
    }

    const verdictsByRef = new Map();
    const localPropsAll = local.propositions || {};
    const localVerdictsByProp = (local.verdicts && local.verdicts.byProposition) || {};
    for (const prop of Object.values(localPropsAll)) {
        if (!prop || !prop.claim_id) continue;
        const chain = localVerdictsByProp[prop.id] || [];
        for (const v of chain) {
            if (!v || v.superseded_by) continue;
            pushMap(verdictsByRef, prop.claim_id, {
                ...v,
                proposition_class: prop.proposition_class,
                author: authorInfo(v.adjudicator && v.adjudicator.pubkey, 'mine', profiles, followLabels, selfSet),
                ring: 'mine'
            });
        }
    }
    for (const v of foreignVerdicts) {
        const ref = v.claimCoord || v.claim_id || '';
        pushMap(verdictsByRef, ref, v);
        const lid = localCoordToId.get(ref);
        if (lid) pushMap(verdictsByRef, lid, v);
    }
    for (const inc of Object.values(incorporated || {})) {
        if (!inc || inc.class !== 'verdict' || !inc.parsed) continue;
        const ref = inc.parsed.claimCoord || '';
        const exists = (verdictsByRef.get(ref) || []).some((x) => x.coord && x.coord === inc.coord);
        if (ref && !exists) {
            const auth = authorInfo(inc.author, 'circle', profiles, followLabels, selfSet);
            const row = { ...inc.parsed, coord: inc.coord, author: auth, ring: 'circle', membraneState: 'incorporated' };
            pushMap(verdictsByRef, ref, row);
            const lid = localCoordToId.get(ref);
            if (lid) pushMap(verdictsByRef, lid, row);
        }
    }

    // Index cross-claim links (30055) by both endpoints.
    const linksByRef = new Map();
    const allDepEdges = [];
    const seenLinkIds = new Set();
    const equivalents = new Map();
    const registerLink = (link, srcRef, tgtRef, author, ring) => {
        if (!srcRef || !tgtRef) return;
        const dedupKey = `${srcRef}|${tgtRef}|${link.relationship}|${author.pubkey || 'local'}`;
        if (seenLinkIds.has(dedupKey)) return;
        seenLinkIds.add(dedupKey);

        const srcSnap = resolveCounterpart(srcRef) || link.source_snapshot;
        const tgtSnap = resolveCounterpart(tgtRef) || link.target_snapshot;
        const fromSrc = linkSummary(link, 'outgoing', tgtSnap, author, ring);
        const fromTgt = linkSummary(link, 'incoming', srcSnap, author, ring);
        if (link.relationship === 'duplicates') {
            equivalents.set(fromSrc, tgtRef);
            equivalents.set(fromTgt, srcRef);
        }
        pushMap(linksByRef, srcRef, fromSrc);
        pushMap(linksByRef, tgtRef, fromTgt);
        const srcLocal = localCoordToId.get(srcRef);
        const tgtLocal = localCoordToId.get(tgtRef);
        if (srcLocal && srcLocal !== srcRef) pushMap(linksByRef, srcLocal, fromSrc);
        if (tgtLocal && tgtLocal !== tgtRef) pushMap(linksByRef, tgtLocal, fromTgt);

        if (link.relationship === 'depends-on') {
            allDepEdges.push({
                id: link.id || dedupKey,
                relationship: 'depends-on',
                source_ref: srcLocal || srcRef,
                target_ref: tgtLocal || tgtRef
            });
        }
    };

    for (const l of local.links || []) {
        if (!l || !l.relationship) continue;
        registerLink(l, l.source_claim_id, l.target_claim_id, authorInfo(null, 'mine', profiles, followLabels, selfSet), 'mine');
    }
    for (const l of foreignLinks) {
        if (!l.source || !l.target) continue;
        registerLink(l, l.source.coord, l.target.coord, l.author, l.ring);
    }

    // Keep the original claim and each signer. No inferred verdicts,
    // transitive duplicates or changes to premise/review state.
    for (const [edge, ref] of equivalents) {
        const key = localCoordToId.get(ref) || ref;
        const claim = resolveCounterpart(ref);
        if (!claim) continue;
        edge.evidence = {
            ring: claim.ring || 'mine',
            verdicts: verdictsByRef.get(key) || [],
            assessments: assessmentsByRef.get(key) || [],
            conflicts: (linksByRef.get(key) || []).filter(l => l.isContradiction)
        };
    }

    // Premise-adjudicated-false substrate (D.4, R-026 — per-adjudicator, never consensus).
    const depData = {
        links: { dependencies: allDepEdges },
        propositions: { all: localPropsAll },
        verdicts: { byProposition: localVerdictsByProp },
        wire: {
            verdicts: foreignVerdicts.map((v) => ({
                ...v,
                proposition_id: v.claimCoord || v.propositionId || ''
            }))
        }
    };

    // Index integrity findings (30064) by word/deed claim ref and subject pubkey.
    const integrityByRef = new Map();
    const integrityOnPage = [];
    for (const ig of local.integrityFindings || []) {
        if (!ig || ig.superseded_by) continue;
        const wordProp = localPropsAll[ig.word_proposition_id];
        const deedClaims = (ig.deed_proposition_ids || []).map((pid) => localPropsAll[pid] && localPropsAll[pid].claim_id).filter(Boolean);
        const rec = { ...ig, author: authorInfo(null, 'mine', profiles, followLabels, selfSet), ring: 'mine' };
        if (wordProp && wordProp.claim_id) pushMap(integrityByRef, wordProp.claim_id, rec);
        for (const dcid of deedClaims) pushMap(integrityByRef, dcid, rec);
        integrityOnPage.push(rec);
    }
    for (const ig of foreignIntegrity) {
        const wCoord = ig.word && ig.word.coord;
        if (wCoord) {
            pushMap(integrityByRef, wCoord, ig);
            const lid = localCoordToId.get(wCoord);
            if (lid) pushMap(integrityByRef, lid, ig);
        }
        for (const d of ig.deeds || []) {
            if (!d || !d.coord) continue;
            pushMap(integrityByRef, d.coord, ig);
            const lid = localCoordToId.get(d.coord);
            if (lid) pushMap(integrityByRef, lid, ig);
        }
        if (urlMatchesSet(ig.sourceUrl, urlSet) || (ig.subjectPubkey && pageEntityPubkeys.has(ig.subjectPubkey.toLowerCase()))) {
            integrityOnPage.push(ig);
        }
    }

    // Best NOSTR 30023 snapshot for timestamp resolution if no local article exists.
    const primaryForeignArticle = foreignArticles.find((a) => !a.isResponse) || null;
    const timingArticle = localArticle || (primaryForeignArticle ? { markdown: primaryForeignArticle.markdown } : null);

    // ------------------------------------------------------------------
    // 4. Emit anchored / renderable items across all families
    // ------------------------------------------------------------------
    const items = [];
    const spotlightContradictions = [];
    const seenContradictionKeys = new Set();

    const recordContradictions = (claimText, claimQuote, links) => {
        for (const lk of links || []) {
            if (!lk.isContradiction) continue;
            const key = `${lk.id}|${lk.relationship}|${lk.counterpart && lk.counterpart.text || ''}`;
            if (seenContradictionKeys.has(key)) continue;
            seenContradictionKeys.add(key);
            spotlightContradictions.push({
                id: lk.id,
                coord: lk.coord,
                relationship: lk.relationship,
                note: lk.note,
                author: lk.author,
                ring: lk.ring,
                pageClaim: { text: claimText, quote: claimQuote },
                counterpart: lk.counterpart
            });
        }
    };

    const pushClaimItem = ({
        id, ring, allowFuzzy, anchor, quote, text, isKey, source, sourceUrl, aboutKeys,
        assessments, verdicts, links, integrityFindings, premiseAlerts,
        author, coord, eventId, membraneState, articleHash
    }) => {
        const judgmentKinds = [];
        if (assessments.length) judgmentKinds.push('assessment');
        if (verdicts.length) judgmentKinds.push('verdict');
        if (integrityFindings.length) judgmentKinds.push('integrity');
        const hasContradiction = links.some((l) => l.isContradiction);
        const hasPremiseAlert = premiseAlerts.length > 0;
        const timing = resolveTiming({ anchor, quote }, timingArticle, resolveTime);
        recordContradictions(text, quote, links);
        items.push({
            id,
            kind: 'claim',
            family: 'claim',
            ring,
            allowFuzzy,
            railOnly: false,
            anchor: anchor || null,
            quote: quote || '',
            seconds: timing.seconds,
            endSeconds: timing.endSeconds,
            judgmentKinds,
            hasContradiction,
            hasPremiseAlert,
            reviewState: null,
            author,
            coord: coord || null,
            eventId: eventId || null,
            membraneState: membraneState || null,
            articleHash: articleHash || null,
            detail: {
                sourceUrl, aboutKeys, text: text || '',
                quote: quote || '',
                is_key: !!isKey,
                source: source || null,
                assessments,
                verdicts,
                links,
                integrityFindings,
                premiseAlerts
            }
        });
    };

    const localClaimIds = new Set();
    for (const c of localClaims) {
        if (!c || !c.id) continue;
        localClaimIds.add(c.id);
        const assessments = assessmentsByRef.get(c.id) || [];
        const verdicts = verdictsByRef.get(c.id) || [];
        const links = linksByRef.get(c.id) || [];
        const integrity = integrityByRef.get(c.id) || [];
        const pm = premiseVerdictMarkers(depData, c.id);
        const premiseAlerts = pm.derivation.map((row) => ({
            label: premiseMarkerLabel(row),
            tooltip: premiseMarkerTooltip(row, allLocalClaimsById),
            author: row.author,
            standard: row.standard,
            premiseRef: row.premise_ref,
            distribution: row.distribution
        }));
        const inconsistencies = pm.inconsistencies.map((inc) => inconsistencyLabel(inc));
        if (inconsistencies.length) {
            for (const msg of inconsistencies) {
                premiseAlerts.push({ label: msg, inconsistency: true });
            }
        }
        // Legacy/selected local claims sometimes store verbatim passage text in `c.text`
        // without `c.quote` or `c.anchor`. Only expose `c.text` as a locating quote when
        // it is verified verbatim inside the archived article body (so private paraphrases
        // never cross to third-party content scripts).
        let locatingQuote = c.quote || '';
        if (!locatingQuote && !c.anchor && c.text && localArticle) {
            const bodyNorm = getLocalBodyNorm();
            const normTxt = bodyNorm ? normalizeForMatch(c.text) : '';
            if (normTxt.length >= 12 && bodyNorm.includes(normTxt)) {
                locatingQuote = c.text;
            }
        }
        pushClaimItem({
            id: `claim:${c.id}`,
            ring: 'mine',
            allowFuzzy: true,
            anchor: c.anchor || null,
            quote: locatingQuote,
            text: c.text || '',
            isKey: !!c.is_key,
            source: c.source || null,
            assessments,
            verdicts,
            links,
            integrityFindings: integrity,
            premiseAlerts,
            author: authorInfo(null, 'mine', profiles, followLabels, selfSet),
            coord: c.published_coord || null,
            articleHash: c.article_hash || localHash || null
        });
    }

    // Foreign NOSTR claims on this page (side-by-side, never merged with Mine; allowFuzzy: false!)
    for (const fc of foreignClaimsOnPage) {
        const keyRef = fc.coord || fc.id;
        // Skip duplicate if it's our own published claim already rendered locally.
        if (fc.ring === 'mine' && (localClaimIds.has(fc.id) || (fc.coord && localCoordToId.has(fc.coord)))) continue;
        const assessments = assessmentsByRef.get(keyRef) || [];
        const verdicts = verdictsByRef.get(keyRef) || [];
        const links = linksByRef.get(keyRef) || [];
        const integrity = integrityByRef.get(keyRef) || [];
        const pm = premiseVerdictMarkers(depData, keyRef);
        const premiseAlerts = pm.derivation.map((row) => ({
            label: premiseMarkerLabel(row),
            tooltip: premiseMarkerTooltip(row, allLocalClaimsById),
            author: row.author,
            standard: row.standard,
            premiseRef: row.premise_ref,
            distribution: row.distribution
        }));
        pushClaimItem({
            id: `fclaim:${opaqueKey(keyRef)}`,
            ring: fc.ring,
            allowFuzzy: false,
            anchor: fc.anchor || null,
            quote: fc.quote || '',
            text: fc.text || '',
            isKey: !!fc.isKey,
            source: fc.source || null,
            sourceUrl: fc.url,
            aboutKeys: allTags(fc.rawEvent, 'p').filter(t => t[3] === 'about').map(t => t[1]),
            assessments,
            verdicts,
            links,
            integrityFindings: integrity,
            premiseAlerts,
            author: fc.author,
            coord: fc.coord,
            eventId: fc.eventId,
            membraneState: fc.membraneState,
            articleHash: fc.articleHash || null
        });
    }

    // Forensic behavioral findings (30062) — local + foreign; always carry counter_note (Art. 7).
    for (const f of local.findings || []) {
        if (!f || !Array.isArray(f.anchors)) continue;
        f.anchors.forEach((a, i) => {
            const ref = a && a.source_ref;
            if (!ref || !ref.url || !urlMatchesSet(ref.url, urlSet)) return;
            const timing = resolveTiming({ anchor: a.selector, quote: a.quote, seconds: a.timestamp }, timingArticle, resolveTime);
            items.push({
                id: `finding:${f.id}:${i}`,
                kind: 'finding',
                family: 'forensic',
                ring: 'mine',
                allowFuzzy: true,
                railOnly: false,
                anchor: a.selector || null,
                quote: a.quote || '',
                seconds: timing.seconds,
                endSeconds: timing.endSeconds,
                judgmentKinds: [],
                hasContradiction: false,
                hasPremiseAlert: false,
                reviewState: null,
                author: authorInfo(null, 'mine', profiles, followLabels, selfSet),
                detail: {
                    maneuver: f.maneuver || '',
                    role: f.role || '',
                    basis: f.basis || '',
                    note: f.note || '',
                    counter_note: f.counter_note || '',
                    quote: a.quote || '',
                    step_note: a.step_note || ''
                }
            });
        });
    }
    const activeRelCoordsOnPage = new Set(foreignLinks.filter((l) => {
        const ev = l && l.rawEvent;
        if (!ev) return false;
        const linkUrls = [...allTags(ev, 'r'), ...allTags(ev, 'i').filter((t) => /^https?:\/\//i.test(t[1] || ''))].map((t) => t[1]);
        const onPage = [l.from, l.to].some((ref) => ref && (localCoordToId.has(ref) || allLocalClaimsById[ref] || foreignClaimsOnPage.some((c) => c.coord === ref)));
        return onPage || linkUrls.some((u) => urlMatchesSet(u, urlSet));
    }).map((l) => l.coord).filter(Boolean));
    for (const f of foreignFindings) {
        const hasWeb = !!(f.url || resolveEventWebIdentity(f.rawEvent).primaryUrl);
        if (hasWeb ? !eventMatchesPageUrls(f.rawEvent, urlSet) : (!f.relationshipCoord || !activeRelCoordsOnPage.has(f.relationshipCoord))) continue;
        const anchors = Array.isArray(f.anchors) && f.anchors.length ? f.anchors : [{ quote: '', selector: null, timestamp: null }];
        anchors.forEach((a, i) => {
            const timing = resolveTiming({ anchor: a.selector, quote: a.quote, seconds: a.timestamp }, timingArticle, resolveTime);
            items.push({
                id: `ffinding:${opaqueKey(f.coord || f.id)}:${i}`,
                kind: 'finding',
                family: 'forensic',
                ring: f.ring,
                allowFuzzy: false,
                railOnly: false,
                anchor: a.selector || null,
                quote: a.quote || '',
                seconds: timing.seconds,
                endSeconds: timing.endSeconds,
                judgmentKinds: [],
                hasContradiction: false,
                hasPremiseAlert: false,
                reviewState: null,
                author: f.author,
                coord: f.coord,
                eventId: f.eventId,
                membraneState: f.membraneState,
                detail: {
                    maneuver: f.maneuver || '',
                    role: f.role || '',
                    basis: f.basis || '',
                    note: f.note || '',
                    counter_note: f.counterNote || '',
                    quote: a.quote || ''
                }
            });
        });
    }

    // Epistemic Audits (30056/30057) — HARD-FENCED AUDIT FAMILY!
    // Evidence quotes get `railOnly: true` (hollow-square gutter shape, NEVER tint body text).
    const auditsPageList = [];
    const addAuditQuotes = (idPrefix, ring, allowFuzzy, author, moduleName, summary, quotes) => {
        (quotes || []).forEach((q, idx) => {
            const quoteText = typeof q === 'string' ? q : (q && q.quote) || '';
            if (!quoteText) return;
            const timing = resolveTiming({ quote: quoteText }, timingArticle, resolveTime);
            items.push({
                id: `${idPrefix}:q${idx}`,
                kind: 'audit',
                family: 'audit',
                ring,
                allowFuzzy,
                railOnly: true,
                anchor: null,
                quote: quoteText,
                seconds: timing.seconds,
                endSeconds: timing.endSeconds,
                judgmentKinds: [],
                hasContradiction: false,
                hasPremiseAlert: false,
                reviewState: null,
                author,
                detail: {
                    module: moduleName,
                    note: (typeof q === 'object' && q && q.note) || summary || '',
                    quote: quoteText
                }
            });
        });
    };

    for (const run of local.auditRuns || []) {
        if (!run) continue;
        const hashMatch = localHash && run.articleHash === localHash;
        const urlMatch = urlMatchesSet(run.articleUrl || run.url, urlSet);
        if (!hashMatch && !urlMatch) continue;
        const auth = authorInfo(null, 'mine', profiles, followLabels, selfSet);
        const modules = Array.isArray(run.modules) ? run.modules : Object.values(run.modules || {});
        const summaryRow = {
            id: run.id || '',
            kind: 'run',
            score: typeof run.aggregate_score === 'number' ? run.aggregate_score : (typeof run.score === 'number' ? run.score : null),
            ceiling: typeof run.knowability_ceiling === 'number' ? run.knowability_ceiling : (typeof run.ceiling === 'number' ? run.ceiling : null),
            ceilingKind: run.ceiling_kind || 'knowability',
            method: run.methodology_version || run.methodologyVersion || '',
            author: auth,
            ring: 'mine',
            modules: modules.map((m) => ({
                name: m.module || m.name || '',
                score: typeof m.score === 'number' ? m.score : null,
                summary: m.summary || m.rationale || '',
                findings: Array.isArray(m.findings) ? m.findings : []
            }))
        };
        auditsPageList.push(summaryRow);
        for (const m of modules) {
            addAuditQuotes(`audit:${run.id || 'local'}:${m.module || m.name || 'm'}`, 'mine', true, auth,
                m.module || m.name || 'audit', m.summary || '', m.evidence_quotes || []);
        }
    }
    for (const fa of foreignAudits) {
        const p = fa.parsed;
        if (!p) continue;
        const hashMatch = !!(p.articleHash && pageHashes.has(p.articleHash));
        const explicitUrl = p.articleUrl || p.url;
        const urlMatch = explicitUrl ? urlMatchesSet(explicitUrl, urlSet) : eventMatchesPageUrls(fa.rawEvent, urlSet);
        if (!hashMatch && !urlMatch) continue;
        auditsPageList.push({
            id: fa.coord || fa.eventId || '',
            kind: fa.eventKind,
            module: p.module || null,
            score: typeof p.score === 'number' ? p.score : (typeof p.aggregateScore === 'number' ? p.aggregateScore : null),
            ceiling: typeof p.ceiling === 'number' ? p.ceiling : null,
            ceilingKind: p.ceilingKind || 'knowability',
            method: p.methodologyVersion || '',
            summary: p.summary || p.rationale || '',
            findings: Array.isArray(p.findings) ? p.findings : [],
            author: fa.author,
            ring: fa.ring,
            coord: fa.coord
        });
        if (Array.isArray(p.evidenceQuotes) && p.evidenceQuotes.length) {
            addAuditQuotes(`faudit:${opaqueKey(fa.coord || fa.eventId)}`, fa.ring, false, fa.author,
                p.module || 'audit', p.summary || '', p.evidenceQuotes);
        }
    }

    // Case Briefs (30068 + local case-briefs) — corpus omissions, cruxes, positions, + load-bearing quotes!
    const caseBriefsList = [];
    const seenBriefIds = new Set();
    const ingestBrief = (briefObj, meta) => {
        if (!briefObj) return;
        const bKey = `${meta.ring}:${meta.id || meta.caseName || ''}`;
        if (seenBriefIds.has(bKey)) return;
        seenBriefIds.add(bKey);
        caseBriefsList.push({
            id: meta.id || '',
            caseName: meta.caseName || 'Case Brief',
            scopeQuestion: meta.scopeQuestion || '',
            summary: briefObj.summary || '',
            positions: Array.isArray(briefObj.positions) ? briefObj.positions : [],
            cruxes: Array.isArray(briefObj.cruxes) ? briefObj.cruxes : [],
            coverage_gaps: Array.isArray(briefObj.coverage_gaps) ? briefObj.coverage_gaps : [],
            load_bearing: Array.isArray(briefObj.load_bearing) ? briefObj.load_bearing : [],
            author: meta.author,
            ring: meta.ring,
            coord: meta.coord || null
        });
        // Also anchor any load-bearing quote that belongs to THIS article hash!
        (briefObj.load_bearing || []).forEach((lb, idx) => {
            if (!lb || !lb.quote) return;
            if (lb.article_hash && pageHashes.size > 0 && !pageHashes.has(lb.article_hash)) return;
            const timing = resolveTiming({ quote: lb.quote }, timingArticle, resolveTime);
            const briefKey = meta.ring === 'mine' ? (meta.id || 'local') : opaqueKey(meta.id || meta.coord || 'foreign');
            items.push({
                id: `brief:${briefKey}:lb${idx}`,
                kind: 'brief-quote',
                family: 'brief',
                ring: meta.ring,
                allowFuzzy: meta.ring === 'mine',
                railOnly: false,
                anchor: null,
                quote: lb.quote,
                seconds: timing.seconds,
                endSeconds: timing.endSeconds,
                judgmentKinds: [],
                hasContradiction: false,
                hasPremiseAlert: false,
                reviewState: null,
                author: meta.author,
                coord: meta.coord || null,
                detail: {
                    caseName: meta.caseName || 'Case Brief',
                    scopeQuestion: meta.scopeQuestion || '',
                    quote: lb.quote,
                    why: lb.why || ''
                }
            });
        });
    };

    for (const rec of local.caseBriefs || []) {
        if (!rec || !rec.brief) continue;
        const b = rec.brief;
        const refs = new Set();
        for (const p of b.positions || []) for (const h of p.holders || []) if (h && h.article_hash) refs.add(h.article_hash);
        for (const c of b.cruxes || []) for (const e of c.evidence_refs || []) if (e && e.article_hash) refs.add(e.article_hash);
        for (const l of b.load_bearing || []) if (l && l.article_hash) refs.add(l.article_hash);
        const matches = [...pageHashes].some((h) => refs.has(h));
        if (!matches) continue;
        const caseEnt = local.entities && local.entities[rec.caseId];
        ingestBrief(b, {
            id: rec.caseId,
            caseName: (caseEnt && caseEnt.name) || rec.caseName || rec.caseId,
            scopeQuestion: rec.scopeQuestion || '',
            author: authorInfo(null, 'mine', profiles, followLabels, selfSet),
            ring: 'mine'
        });
    }
    for (const fb of foreignBriefs) {
        const p = fb.parsed;
        if (!p || !p.brief) continue;
        const matches = (p.memberHashes || []).some((h) => pageHashes.has(h));
        if (!matches) continue;
        ingestBrief(p.brief, {
            id: fb.coord || p.caseId || fb.eventId,
            caseName: p.caseName || p.title || 'Case Brief',
            scopeQuestion: p.scopeQuestion || '',
            author: fb.author,
            ring: fb.ring,
            coord: fb.coord
        });
    }

    // Extraction analyses (local + foreign 30070) — explicit reviewState + quarantined model_note!
    const openQuestions = [];
    const localExt = local.extraction;
    if (localExt && Array.isArray(localExt.assertions)) {
        for (const a of localExt.assertions) {
            if (!a) continue;
            if (a.status === 'accepted' && a.accepted_claim_id && localClaimIds.has(a.accepted_claim_id)) continue;
            const timing = resolveTiming({ quote: a.quote || '' }, timingArticle, resolveTime);
            items.push({
                id: `extraction:${a.key || a.quote.slice(0, 24)}`,
                kind: 'extraction',
                family: 'extraction',
                ring: 'mine',
                allowFuzzy: true,
                railOnly: false,
                anchor: null,
                quote: a.quote || '',
                seconds: timing.seconds,
                endSeconds: timing.endSeconds,
                judgmentKinds: [],
                hasContradiction: false,
                hasPremiseAlert: false,
                reviewState: EXTRACTION_REVIEW[a.status] || 'unreviewed',
                author: authorInfo(null, 'mine', profiles, followLabels, selfSet),
                detail: {
                    text: a.text || a.quote || '',
                    quote: a.quote || '',
                    model_note: a.why || '',
                    accepted_why: a.accepted_why || ''
                }
            });
        }
        for (const q of localExt.open_questions || []) {
            if (q && q.text) openQuestions.push({ text: q.text, status: EXTRACTION_REVIEW[q.status] || 'unreviewed', ring: 'mine', author: authorInfo(null, 'mine', profiles, followLabels, selfSet) });
        }
    }
    for (const fe of foreignExtractions) {
        const p = fe.parsed;
        if (!p) continue;
        const hashMatch = !!(p.articleHash && pageHashes.has(p.articleHash));
        const explicitUrl = p.articleUrl || p.url;
        const urlMatch = explicitUrl ? urlMatchesSet(explicitUrl, urlSet) : eventMatchesPageUrls(fe.rawEvent, urlSet);
        if (!hashMatch && !urlMatch) continue;
        (p.assertions || []).forEach((a, idx) => {
            if (!a || !a.quote) return;
            const timing = resolveTiming({ quote: a.quote }, timingArticle, resolveTime);
            items.push({
                id: `fextraction:${opaqueKey(fe.coord || fe.eventId)}:${idx}`,
                kind: 'extraction',
                family: 'extraction',
                ring: fe.ring,
                allowFuzzy: false,
                railOnly: false,
                anchor: null,
                quote: a.quote,
                seconds: timing.seconds,
                endSeconds: timing.endSeconds,
                judgmentKinds: [],
                hasContradiction: false,
                hasPremiseAlert: false,
                reviewState: EXTRACTION_REVIEW[a.status] || 'unreviewed',
                author: fe.author,
                coord: fe.coord,
                detail: {
                    text: a.modelProposedText || a.model_proposed_text || a.quote || '',
                    quote: a.quote,
                    model_note: a.modelNote || a.model_note || '',
                    accepted_why: a.why || '',
                    claimCoord: a.claim || null
                }
            });
        });
        for (const q of p.openQuestions || p.open_questions || []) {
            if (q && q.text) openQuestions.push({ text: q.text, status: EXTRACTION_REVIEW[q.status] || 'unreviewed', ring: fe.ring, author: fe.author });
        }
    }

    // Captured questions (kind 30072) & attributed quotes (kind 30073) — local + foreign
    const pushAtom = (kind, rec, detail, meta) => {
        const anchor = unwrapAtomAnchor(rec.anchor);
        const timing = resolveTiming({ anchor, quote: rec.verbatim || '' }, timingArticle, resolveTime);
        items.push({
            id: meta.id, kind, family: kind, ring: meta.ring, allowFuzzy: meta.allowFuzzy, railOnly: false,
            anchor, quote: rec.verbatim || '', seconds: timing.seconds, endSeconds: timing.endSeconds,
            judgmentKinds: [], hasContradiction: false, hasPremiseAlert: false, reviewState: null,
            author: meta.author, coord: meta.coord || null, eventId: meta.eventId || null,
            membraneState: meta.membraneState || null, detail
        });
    };
    const questionDetail = (q) => ({
        verbatim: q.verbatim || '', canonical_question: q.canonical_question || q.verbatim || '',
        question_type: q.question_type || 'factual', specificity: q.specificity || 'specific',
        asker_role: q.asker_role || 'author', answer_status: q.answer_status || 'open',
        asked_by: q.asked_by || '', directed_to: q.directed_to || '',
        in_source_answer: q.in_source_answer || '', beats: Array.isArray(q.beats) ? q.beats : []
    });
    const quoteDetail = (q) => ({
        verbatim: q.verbatim || '', normalized_summary: q.normalized_summary || '',
        context_note: q.context_note || '', speaker: q.speaker || '', cited_by: q.cited_by || '',
        attribution_chain: q.attribution_chain || 'firsthand_direct', quote_function: q.quote_function || 'aphorism',
        verified_against_primary: q.verified_against_primary || 'unverified_secondary',
        original_source_url: q.original_source_url || '', spoken_at: q.spoken_at || '',
        requires_context: !!q.requires_context
    });
    const mineAuthor = authorInfo(null, 'mine', profiles, followLabels, selfSet);
    const localQuestionIds = new Set();
    for (const q of local.questions || []) {
        if (!q || !q.id || !q.verbatim) continue;
        localQuestionIds.add(q.id);
        pushAtom('question', q, questionDetail(q), { id: `question:${q.id}`, ring: 'mine', allowFuzzy: true, author: mineAuthor, coord: q.published_coord || null });
    }
    for (const fq of foreignQuestionsOnPage) {
        if (fq.ring === 'mine' && localQuestionIds.has(fq.id)) continue;
        pushAtom('question', fq, questionDetail(fq), { id: `fquestion:${opaqueKey(fq.coord || fq.id || fq.eventId)}`, ring: fq.ring, allowFuzzy: false, author: fq.author, coord: fq.coord, eventId: fq.eventId, membraneState: fq.membraneState });
    }
    const localQuoteIds = new Set();
    for (const q of local.quotes || []) {
        if (!q || !q.id || !q.verbatim) continue;
        localQuoteIds.add(q.id);
        pushAtom('quote', q, quoteDetail(q), { id: `quote:${q.id}`, ring: 'mine', allowFuzzy: true, author: mineAuthor, coord: q.published_coord || null });
    }
    for (const fq of foreignQuotesOnPage) {
        if (fq.ring === 'mine' && localQuoteIds.has(fq.id)) continue;
        pushAtom('quote', fq, quoteDetail(fq), { id: `fquote:${opaqueKey(fq.coord || fq.id || fq.eventId)}`, ring: fq.ring, allowFuzzy: false, author: fq.author, coord: fq.coord, eventId: fq.eventId, membraneState: fq.membraneState });
    }

    // Personal notes (`page_notes`, local Mine ring)
    for (const n of local.notes || []) {
        if (!n || !n.id) continue;
        const timing = resolveTiming({ anchor: n.anchor, quote: n.quote, seconds: n.seconds, endSeconds: n.endSeconds }, timingArticle, resolveTime);
        items.push({
            id: `note:${n.id}`,
            kind: 'note',
            family: 'note',
            ring: 'mine',
            allowFuzzy: true,
            railOnly: false,
            anchor: n.anchor || null,
            quote: n.quote || '',
            seconds: timing.seconds,
            endSeconds: timing.endSeconds,
            judgmentKinds: [],
            hasContradiction: false,
            hasPremiseAlert: false,
            reviewState: null,
            author: authorInfo(null, 'mine', profiles, followLabels, selfSet),
            detail: {
                id: n.id,
                text: n.text || '',
                quote: n.quote || '',
                created: n.created || 0,
                updated: n.updated || 0
            }
        });
    }

    // ------------------------------------------------------------------
    // 5. Responses/rebuttals, Stealth-Edit / Blossom snapshot, Entity context
    // ------------------------------------------------------------------
    const responses = foreignArticles
        .filter((a) => a.isResponse)
        .map((a) => ({
            coord: a.coord,
            url: a.url,
            title: a.title,
            relationships: a.relationships,
            createdAt: a.createdAt,
            author: a.author,
            ring: a.ring
        }));

    // Stealth-edit & Blossom rescue reference (newest snapshot: local first, else newest foreign 30023)
    let stealthEdit = null;
    const localImeta = (localArticle && Array.isArray(localArticle.mediaArchive)) ? localArticle.mediaArchive : [];
    const foreignSnaps = foreignArticles.filter((a) => !a.isResponse).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const bestSnap = localArticle
        ? {
            snapshotHash: localHash,
            capturedAt: localArticle.capturedAt || localArticle.savedAt || 0,
            title: localArticle.title || '',
            author: authorInfo(null, 'mine', profiles, followLabels, selfSet),
            ring: 'mine',
            hasBlossomMedia: localImeta.length > 0 || foreignSnaps.some((s) => s.imeta && s.imeta.length > 0),
            blossomImeta: localImeta.length ? localImeta : (foreignSnaps[0] ? foreignSnaps[0].imeta : []),
            archivedBody: String(localArticle.markdown || localArticle.content || '').slice(0, 60000)
        }
        : (foreignSnaps[0] ? {
            snapshotHash: foreignSnaps[0].hash,
            capturedAt: foreignSnaps[0].createdAt,
            title: foreignSnaps[0].title,
            author: foreignSnaps[0].author,
            ring: foreignSnaps[0].ring,
            hasBlossomMedia: (foreignSnaps[0].imeta || []).length > 0,
            blossomImeta: foreignSnaps[0].imeta || [],
            archivedBody: String(foreignSnaps[0].markdown || '').slice(0, 60000)
        } : null);
    if (bestSnap) stealthEdit = bestSnap;

    // Art. 7-compliant Entity Context: attributed published entity pages & words-vs-deeds records only.
    const entityContext = [];
    for (const ep of foreignEntityPages) {
        if (!ep.subjectPubkey || (pageEntityPubkeys.size > 0 && !pageEntityPubkeys.has(ep.subjectPubkey))) continue;
        entityContext.push({
            type: 'entity-page',
            title: ep.title,
            subjectPubkey: ep.subjectPubkey,
            preview: ep.contentPreview,
            author: ep.author,
            ring: ep.ring,
            coord: ep.coord
        });
    }
    for (const ig of integrityOnPage) {
        entityContext.push({
            type: 'integrity',
            match: ig.match || '',
            standard: ig.standardOfProof || ig.standard_of_proof || '',
            rationale: ig.rationale || '',
            caveats: ig.caveats || [],
            gap: ig.gap || ig.gap_decomposition || null,
            author: ig.author,
            ring: ig.ring,
            coord: ig.coord || null
        });
    }

    // Predictions & disputes tied to this article hash
    const predictions = foreignPredictions
        .filter((p) => p.parsed && (!p.parsed.articleHash || pageHashes.has(p.parsed.articleHash)))
        .map((p) => ({ ...p.parsed, author: p.author, ring: p.ring, coord: p.coord }));
    // An evidence reference can also match #a. Only show replies when the
    // actual target is visible here and the signed version still matches.
    const disputes = [];
    if (foreignDisputes.length) {
        const claims = new Set(foreignClaimsOnPage.map(c => c.coord));
        const audits = new Set(auditsPageList.map(a => a.id));
        const targets = new Map();
        for (const { ev, coord } of activeForeign) {
            if (!coord || !(claims.has(coord) || audits.has(coord) ||
                (ev.kind === 30059 && pageHashes.has(firstTag(ev, 'x'))) ||
                ([30063, 30064].includes(ev.kind) && ev.tags.some(t => t[0] === 'a' && claims.has(t[1]))))) continue;
            const target = targetInfo(ev);
            if (target) targets.set(coord, target);
        }
        for (const d of foreignDisputes) {
            const target = targets.get(d.parsed.targetCoord);
            const parsed = target && replyFor(d.ev, target);
            if (parsed) disputes.push({ ...parsed, author: d.author, ring: d.ring, coord: d.coord });
        }
    }

    // ------------------------------------------------------------------
    // 6. Per-family counts (NEVER a fused cross-family score — Art. 5/6)
    // ------------------------------------------------------------------
    const counts = {
        claims: items.filter((i) => i.kind === 'claim').length,
        contradictions: spotlightContradictions.length,
        findings: items.filter((i) => i.kind === 'finding').length,
        questions: items.filter((i) => i.kind === 'question').length,
        quotes: items.filter((i) => i.kind === 'quote').length,
        audits: auditsPageList.length,
        briefs: caseBriefsList.length,
        responses: responses.length,
        bridgeNotices: bridgeNotices.length,
        extractions: items.filter((i) => i.kind === 'extraction').length,
        notes: items.filter((i) => i.kind === 'note').length,
        pageContextCount: spotlightContradictions.length + caseBriefsList.length + auditsPageList.length + responses.length + openQuestions.length + entityContext.length + bridgeNotices.length + disputes.length
    };

    const relayStats = (foreign && foreign.relayStats) || {};
    const absence = {
        hasFollows: followSet.size > 0,
        mineCount: items.filter((i) => i.ring === 'mine').length + caseBriefsList.filter((b) => b.ring === 'mine').length + auditsPageList.filter((a) => a.ring === 'mine').length,
        circleCount: items.filter((i) => i.ring === 'circle').length + caseBriefsList.filter((b) => b.ring === 'circle').length + auditsPageList.filter((a) => a.ring === 'circle').length + responses.filter((r) => r.ring === 'circle').length
            + bridgeNotices.filter(r => r.ring === 'circle').length,
        networkChecked: !!relayStats.networkChecked,
        everyoneChecked: !!relayStats.everyoneChecked,
        relaysAnswered: Number(relayStats.relaysAnswered) || 0,
        relaysFailed: Number(relayStats.relaysFailed) || 0,
        lastSyncedAt: Number(relayStats.lastSyncedAt) || 0,
        lastPulledAt: Number(relayStats.lastPulledAt) || 0
    };

    const unfollowedCollapsed = [...unfollowedMap.values()]
        .sort((a, b) => (b.followedByCount - a.followedByCount) || (b.count - a.count));

    return {
        url: candidates[0] || normSafe(url),
        candidates,
        items,
        pageContext: {
            contradictions: spotlightContradictions,
            caseBriefs: caseBriefsList,
            audits: auditsPageList,
            responses,
            bridgeNotices,
            openQuestions,
            entityContext,
            predictions,
            disputes
        },
        stealthEdit,
        unfollowedCollapsed,
        absence,
        counts
    };
}
