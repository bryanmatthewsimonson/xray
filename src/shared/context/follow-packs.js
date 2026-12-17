// Follow Pack parser — pure helper for one-click investigator onboarding.
//
// Lets any user import a curated set of researchers/investigators to follow
// (feeding Tier 0 zero-leak Circle Sync immediately) from:
//   1. Plain text lines: `npub1... [optional label]` or 64-char hex pubkeys
//   2. JSON array of pubkey strings or `{ pubkey|npub, label?, relays?|relayHints? }`
//   3. A NIP-51 Follow Set event (`kind 30000`, `p` tags with optional relay/petname)
//
// Respects CONSTITUTION Art. 8.3: zero hardcoded operator keys in source.

import { normalizeFollowPubkey } from '../follow-model.js';

const MAX_PACK_ENTRIES = 200;

function cleanRelays(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const r of list) {
        if (typeof r === 'string' && /^wss?:\/\//i.test(r.trim()) && !out.includes(r.trim())) {
            out.push(r.trim());
            if (out.length >= 4) break;
        }
    }
    return out;
}

/**
 * Parse a NIP-51 Follow Set event (kind 30000) into follow-pack entries.
 */
export function parseNip51FollowSetEvent(event) {
    if (!event || typeof event !== 'object' || event.kind !== 30000 || !Array.isArray(event.tags)) {
        return null;
    }
    const titleTag = event.tags.find((t) => Array.isArray(t) && t[0] === 'title');
    const dTag = event.tags.find((t) => Array.isArray(t) && t[0] === 'd');
    const entries = [];
    const seen = new Set();
    for (const t of event.tags) {
        if (!Array.isArray(t) || t[0] !== 'p' || !t[1]) continue;
        const pk = normalizeFollowPubkey(t[1]);
        if (!pk || seen.has(pk)) continue;
        seen.add(pk);
        entries.push({
            pubkey: pk,
            label: typeof t[3] === 'string' && t[3].trim() ? t[3].trim().slice(0, 60) : undefined,
            relayHints: cleanRelays(t[2] ? [t[2]] : [])
        });
        if (entries.length >= MAX_PACK_ENTRIES) break;
    }
    return {
        title: (titleTag && titleTag[1]) || (dTag && dTag[1]) || 'Follow Pack',
        entries
    };
}

/**
 * Parse arbitrary user input (plain text, JSON list, or NIP-51 kind-30000 event)
 * into deduplicated `{ entries: [{ pubkey, label?, relayHints }], invalid: string[], title?: string }`.
 */
export function parseFollowPackInput(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return { entries: [], invalid: [] };

    const entries = [];
    const seen = new Set();
    const invalid = [];

    const push = (rawKey, label, relayHints) => {
        if (entries.length >= MAX_PACK_ENTRIES) return;
        const pk = normalizeFollowPubkey(rawKey);
        if (!pk) {
            if (rawKey) invalid.push(String(rawKey).slice(0, 80));
            return;
        }
        if (seen.has(pk)) return;
        seen.add(pk);
        entries.push({
            pubkey: pk,
            ...(typeof label === 'string' && label.trim() ? { label: label.trim().slice(0, 60) } : {}),
            relayHints: cleanRelays(relayHints)
        });
    };

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && !Array.isArray(parsed) && parsed.kind === 30000) {
                const nip51 = parseNip51FollowSetEvent(parsed);
                return nip51 ? { entries: nip51.entries, invalid: [], title: nip51.title } : { entries: [], invalid: ['Invalid kind 30000 follow set'] };
            }
            const arr = Array.isArray(parsed)
                ? parsed
                : (Array.isArray(parsed.entries) ? parsed.entries : (Array.isArray(parsed.follows) ? parsed.follows : []));
            for (const item of arr) {
                if (typeof item === 'string') push(item);
                else if (item && typeof item === 'object') {
                    push(item.pubkey || item.npub, item.label || item.name, item.relayHints || item.relays);
                }
            }
            return { entries, invalid, ...(parsed && typeof parsed.title === 'string' ? { title: parsed.title } : {}) };
        } catch (_) { /* fall through to line parser */ }
    }

    // Plain-text line parser: `<npub|hex> [optional label / comment]`
    for (const rawLine of trimmed.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const parts = line.split(/[\s,]+/);
        const first = parts[0];
        const rest = parts.slice(1).join(' ').replace(/^[-:—|]\s*/, '').trim();
        push(first, rest || undefined, []);
    }

    return { entries, invalid };
}
