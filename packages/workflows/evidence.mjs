import {
    articleDTag, canonicalArticleHash, canonicalizeUrl, normalizeExternalId,
    resolveAnchor, stripMetadataHeader, verifyBundle
} from '../core/index.js';
import { generateClaimId } from '../../src/shared/claim-model.js';
import { generateQuoteId, QUOTE_FUNCTIONS } from '../../src/shared/quote-model.js';
import { publicSource } from '../../src/shared/context/lens-source.js';
import { eventCoord, naddr } from '../../src/shared/context/lens-links.js';
import { Crypto } from '../../src/shared/crypto.js';

export const MAX_RECEIPT = 64000;
export const address = event => 'nostr:' + naddr(eventCoord(event));

export function check(ok, message) {
    if (!ok) throw new Error(message);
}

export function field(value, limit, name) {
    check(typeof value === 'string' && value.trim() && value.length <= limit &&
        !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]|nsec1[a-z0-9]{20}/i.test(value),
    `Check ${name} (required, up to ${limit} characters, no secrets or control codes).`);
    return value.trim();
}

export function sourceUrl(raw) {
    const url = publicSource(field(raw, 2048, 'source URL'));
    check(url && url.startsWith('https://'), 'Enter a public HTTPS source without credentials or tokens.');
    return canonicalizeUrl(url);
}

export function episodeId(guid) {
    const id = 'podcast:item:guid:' + guid;
    check(normalizeExternalId(id) === id, 'Invalid episode GUID.');
    return id;
}

export function locatePassage(body, exact, anchor) {
    check(body.includes(exact) && body.indexOf(exact) === body.lastIndexOf(exact),
        'The exact passage must occur once in the source excerpt.');
    check(Array.isArray(anchor) && (anchor.length === 1 || anchor.length === 2) &&
        anchor[0]?.type === 'TextQuoteSelector' && anchor[0].exact === exact, 'Invalid text selector.');
    const { range, timeRange } = resolveAnchor(body, anchor);
    check(range && body.slice(range.start, range.end) === exact, 'Could not verify the text anchor.');
    if (anchor.length === 2) {
        check(anchor[1]?.type === 'FragmentSelector' && timeRange &&
            /^t=\d{1,7}(,\d{1,7})?$/.test(anchor[1].value) &&
            (!anchor[1].value.includes(',') || timeRange.endSec !== null),
        'Use whole seconds and an end after the start.');
    }
    return timeRange;
}

export function tag(event, key) {
    const tags = event.tags.filter(t => t[0] === key);
    check(tags.length <= 1, 'Ambiguous ' + key + ' tag.');
    return tags[0]?.[1];
}

const has = (event, key, value) => event.tags.some(t => t[0] === key && t[1] === value);

// The portable receipt is deliberately narrow. No unsigned display fields,
// signer hints, destinations, or inferred meaning from a kind number alone.
export async function readReceipt(raw) {
    check(typeof raw === 'string' && raw.length <= MAX_RECEIPT, 'Receipt too large.');
    const input = JSON.parse(raw);
    check(Array.isArray(input) && input.length === 2 && input[0]?.kind === 30023 &&
        [30040, 30073].includes(input[1]?.kind), 'Paste a source and one claim or quote.');
    const { events: [source, item], rejected } = await verifyBundle(input);
    check(!rejected && source.pubkey === item.pubkey, 'Invalid signature or different signers.');
    // The same kinds can also describe a chapter index, a brief or a bot
    // notice. Reject mixed records even when they carry valid claim fields.
    for (const event of [source, item]) {
        check(!event.tags.some(([key, value]) =>
            (key === 'a' && value?.startsWith('30041:')) ||
            (key === 't' && (value?.startsWith('bridge:') || ['xray-case-brief', 'xray-entity-page'].includes(value)))),
        'Conflicting record type.');
    }
    const url = sourceUrl(tag(source, 'r'));
    const title = field(tag(source, 'title'), 240, 'title');
    const body = stripMetadataHeader(source.content);
    field(body, 12000, 'source excerpt');
    const hash = await canonicalArticleHash(body);
    check(tag(source, 'd') === await articleDTag(url) && [source, item].every(event =>
        tag(event, 'r') === url && tag(event, 'x') === hash && has(event, 'i', url) && has(event, 'k', 'web')),
    'Source, URL or content hash mismatch.');
    const guid = tag(source, 'podcast_episode_guid');
    if (guid !== undefined) field(guid, 512, 'episode GUID');
    const ids = source.tags.filter(t => t[0] === 'i' && t[1]?.startsWith('podcast:item:guid:'));
    check(guid ? ids.length === 1 && ids[0][1] === episodeId(guid) && has(source, 'k', 'podcast:item:guid')
        : !ids.length, 'Episode GUID mismatch.');

    const claim = item.kind === 30040 ? field(item.content, 1600, 'claim') : '';
    const quote = claim ? null : JSON.parse(item.content);
    const exact = claim ? tag(item, 'quote') : quote.verbatim;
    check(exact === field(exact, 2400, 'passage'), 'Invalid passage.');
    const anchor = claim ? JSON.parse(tag(item, 'anchor')) : quote.anchor;
    const id = claim ? await generateClaimId(url, claim) : await generateQuoteId(url, exact);
    check(tag(item, 'd') === id, 'Unexpected claim or quote identifier.');
    if (!claim) check(QUOTE_FUNCTIONS.includes(tag(item, 'quote-function')) &&
        tag(item, 'attribution-chain') === 'reported_secondary' &&
        tag(item, 'verified-primary') === 'unverified_secondary', 'Unsupported quote attribution.');
    const time = locatePassage(body, exact, anchor);
    return {
        title, url, guid, exact, claim, time, npub: Crypto.hexToNpub(source.pubkey),
        source: address(source), item: address(item), id: item.id,
        receipt: JSON.stringify([source, item])
    };
}

export function playback({ url, guid, time }) {
    if (!time) return null;
    const link = new URL(url);
    if (guid) {
        link.hash = 't=' + time.startSec + (time.endSec === null ? '' : ',' + time.endSec);
    } else {
        const video = link.hostname === 'youtu.be' ? link.pathname.slice(1) :
            ['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(link.hostname) &&
            link.pathname === '/watch' && link.searchParams.get('v');
        if (!/^[\w-]{11}$/.test(video)) return null;
        link.href = 'https://www.youtube.com/watch?v=' + video + '&t=' + time.startSec + 's';
    }
    return link.href;
}
