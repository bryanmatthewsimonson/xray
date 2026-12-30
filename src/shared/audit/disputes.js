// Evidence-bound right of reply. Coordinates locate editions. Only a
// verified event supplies the author, subject kind, version and article hash.
import {
    buildAuditDisputeEvent, deriveAuditDisputeDTag, parseAuditDisputeEvent,
    parseModuleResultEvent, parseAggregateAuditEvent, parsePredictionResolutionEvent
} from './builders.js';
import { parseAdjudicatedVerdictEvent, parseIntegrityFindingEvent } from '../truth-builders.js';
import { verified, verifyBundle } from '../context/verified-bundle.js';
import { coordinate, eventCoord, readAddress } from '../context/lens-links.js';
import { publicSource } from '../context/lens-source.js';
import { dedupeReplaceableDeterministic } from '../context/relay-pull.js';

const hex = /^[0-9a-f]{64}$/;
const targets = {
    30040: ['claim', /^claim_[a-f0-9]{16}$/, e => e.content.trim() && e.tags.some(t => t[0] === 'r' && t[1])
        && !e.tags.some(t => (t[0] === 'a' && t[1]?.startsWith('30041:')) || (t[0] === 't' && t[1]?.startsWith('bridge:')))],
    30056: ['module_result', /^mod:[a-f0-9]{16}$/, parseModuleResultEvent],
    30057: ['aggregate_audit', /^agg:[a-f0-9]{16}$/, parseAggregateAuditEvent],
    30059: ['prediction_resolution', /^res:[a-f0-9]{16}$/, parsePredictionResolutionEvent],
    30063: ['verdict', /^verdict:[a-f0-9]{16}$/, e =>
        !e.tags.some(t => t[0] === 'version') && parseAdjudicatedVerdictEvent(e)],
    30064: ['integrity_finding', /^integrity:[a-f0-9]{16}$/, parseIntegrityFindingEvent]
};
export const targetKinds = Object.freeze(Object.keys(targets).map(Number));

function requireValue(ok, message) {
    if (!ok) throw new Error(message);
}

function clean(value, limit, name) {
    requireValue(typeof value === 'string' && value.trim() && value.length <= limit &&
        !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]|nsec1[a-z0-9]{20}/i.test(value),
    `Check ${name}. Use 1–${limit} characters without private keys or control codes.`);
    return value.trim();
}

export function targetFilter(input) {
    const key = input.trim().replace(/^nostr:/, '');
    const ref = coordinate(key, targetKinds) || readAddress(key, targetKinds);
    requireValue(ref && targets[ref.kind][1].test(ref.d), 'Use a claim, audit, resolution, verdict or integrity finding address.');
    return { kinds: [ref.kind], authors: [ref.pubkey], '#d': [ref.d], limit: 8 };
}

export function targetInfo(event) {
    const coord = eventCoord(event, targetKinds);
    const profile = targets[event?.kind];
    if (!coord || !profile || !profile[1].test(coordinate(coord, targetKinds).d)) return null;
    const hashes = event.tags.filter(t => t[0] === 'x');
    if (hashes.length > 1 || (hashes.length && !hex.test(hashes[0][1]))) return null;
    try {
        if (!profile[2](event)) return null;
    } catch { return null; }
    return { coord, kind: profile[0], hash: hashes[0]?.[1] || null, event };
}

export async function verifiedTarget(input) {
    const event = await verified(input);
    const target = event && targetInfo(event);
    requireValue(target, 'Unsupported target or invalid signature. Choose a signed X-Ray record.');
    return target;
}

export async function findTarget(text, query) {
    const raw = text.trim();
    requireValue(raw.length <= 524288, 'Target exceeds the size limit.');
    if (raw.startsWith('{')) return verifiedTarget(JSON.parse(raw));
    const filter = targetFilter(raw);
    const { events } = await query(filter);
    const candidates = await Promise.all(events.slice(0, 40).map(e => verified(e, filter)));
    const [event] = dedupeReplaceableDeterministic(candidates.filter(Boolean));
    requireValue(event, 'No verified target was found on the selected read relays.');
    return verifiedTarget(event);
}

function evidenceEntry(entry) {
    const kind = entry?.kind;
    const value = clean(entry?.value, 2048, 'evidence');
    const description = entry.description ? clean(entry.description, 500, 'evidence description') : '';
    switch (kind) {
        case 'url':
            requireValue(publicSource(value) && !/[#&](?:access_token|token|password|secret|key)=/i.test(value),
                'Use a public HTTPS evidence URL without credentials or access tokens.');
            break;
        case 'nostr_event':
            requireValue(hex.test(value) || /^\d{1,5}:[0-9a-f]{64}:\S+$/.test(value) && Number(value.split(':')[0]) <= 65535,
                'Use a Nostr event ID or kind:pubkey:identifier coordinate.');
            break;
        case 'document_hash':
            requireValue(hex.test(value), 'Provide a lowercase SHA-256 document hash.');
            break;
        case 'quote': break;
        default: throw new Error('Choose an evidence type.');
    }
    return { kind, value, description };
}

// All pointers are relative to the signed event, never a rendered page,
// relay metadata, arbitrary JS expressions or prototype properties.
export function findingPaths(event) {
    const paths = new Map();
    if (event.content.trim()) paths.set('$.content', 'Content');
    event.tags.forEach(([key, value], index) => {
        if (value && !['d', 'x', 'client', 'auditor', 'p', 'i', 'k', 'r'].includes(key)) {
            paths.set('$.tags[' + index + '][1]', key + ' · ' + value.slice(0, 96));
        }
    });
    return paths;
}

function finding(event, input) {
    const value = clean(input, 2000, 'contested passage');
    requireValue(findingPaths(event).has(value) || event.content.includes(value) ||
        event.tags.some(t => t[0] === 'quote' && t[1]?.includes(value)),
    'Select a signed field or quote the target passage exactly.');
    return value;
}

// Tolerant protocol parsing is separate from attaching a challenge to a
// particular version. A reference in an evidence tag is never a target.
export function replyFor(event, target) {
    const parsed = parseAuditDisputeEvent(event);
    if (!parsed || !/^dispute:[0-9a-f]{16}$/.test(parsed.id) ||
        parsed.targetCoord !== target.coord || parsed.targetKind !== target.kind ||
        (parsed.targetEventId && parsed.targetEventId !== target.event.id) ||
        (parsed.articleHash && parsed.articleHash !== target.hash)) return null;
    const named = key => event.tags.filter(t => t[0] === key);
    const marked = key => named(key).filter(t => t[3] === 'target');
    if (['d', 'status', 'target-kind', 'auditor'].some(k => named(k).length !== 1) ||
        !['open', 'withdrawn'].includes(named('status')[0][1]) ||
        named('x').length > 1 || marked('a').length !== 1 || marked('a')[0][1] !== target.coord ||
        marked('e').length > 1 || marked('e').some(t => t[1] !== target.event.id) ||
        !event.content?.trim() || !parsed.contested.some(c => c.trim()) || !parsed.evidence.length ||
        parsed.evidence.length !== named('evidence').length) return null;
    const [, kind, id] = named('auditor')[0];
    const auditors = named('p').filter(t => t[3] === 'auditor');
    if (kind !== 'human' || id !== event.pubkey || auditors.length !== 1 || auditors[0][1] !== id) return null;
    const previous = named('e').filter(t => t[3] === 'supersedes');
    if (previous.length > 1 || previous.some(t => !hex.test(t[1]) || t[1] === target.event.id)) return null;
    try {
        // Older address-only filings can describe findings from a prior
        // edition. A pinned filing must identify something in this one.
        if (parsed.targetEventId) parsed.contested.forEach(value => finding(target.event, value));
        parsed.evidence.forEach(evidenceEntry);
    } catch { return null; }
    return parsed;
}

export async function verifiedReplies(inputs, target) {
    const { events } = await verifyBundle(inputs.filter(e => e?.kind === 30061).slice(0, 160));
    const expected = await deriveAuditDisputeDTag(target.coord);
    const replies = [];
    for (const event of dedupeReplaceableDeterministic(events)) {
        const parsed = replyFor(event, target);
        if (parsed?.id === expected) replies.push({ event, parsed });
    }
    return replies;
}

// Reconstruct the complete unsigned payload again at the signing boundary.
export async function prepareDispute({ target: input, previous, contested, evidence, summary, status = 'open' },
    pubkey, createdAt = Math.floor(Date.now() / 1000)) {
    const target = await verifiedTarget(input);
    requireValue(hex.test(pubkey), 'Choose a signing identity.');
    requireValue(status === 'open' || status === 'withdrawn', 'Only open or withdrawn is filer-asserted.');
    if (previous || status === 'withdrawn') {
        const [own] = await verifiedReplies([previous], target);
        requireValue(own?.event.pubkey === pubkey, 'Only the original signer can amend or withdraw this reply.');
        requireValue(own.event.created_at < createdAt, 'Wait until after the previous filing time and review again.');
        if (status === 'withdrawn') {
            requireValue(own.parsed.status === 'open', 'This reply was already withdrawn.');
            ({ contested, evidence, disputeSummary: summary } = own.parsed);
        }
    }
    requireValue(Array.isArray(contested) && contested.length > 0 && contested.length <= 12, 'Identify a contested finding.');
    requireValue(Array.isArray(evidence) && evidence.length > 0 && evidence.length <= 12, 'Provide evidence for your reply.');
    const { event } = await buildAuditDisputeEvent({
        targetCoord: target.coord, targetEventId: target.event.id, targetKind: target.kind, articleHash: target.hash,
        supersedesEventId: previous?.id,
        auditor: { kind: 'human', id: pubkey }, status, createdAt,
        contested: contested.map(c => finding(target.event, c)),
        evidence: evidence.map(evidenceEntry), disputeSummary: clean(summary, 6000, 'reply')
    });
    return { ...event, pubkey };
}
