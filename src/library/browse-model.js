import { dedupeReplaceable, replaceableKey } from '../shared/nostr-events.js';
import { parseArticleMetadataHeader, EventBuilder } from '../shared/event-builder.js';
import { findArchivedMediaForSource, isPublicHttpSourceUrl } from '../shared/blossom.js';
import { youtubeVideoId } from '../shared/media-key.js';
import { parseQuestionEvent, parseQuoteEvent } from '../shared/atom-builders.js';
import { parseClaimEvent } from '../shared/claim-model.js';

const FORMATS = {
    30023: 'Article', 30040: 'Claim', 30041: 'Comment', 30054: 'Assessment', 30055: 'Connection',
    30056: 'Analysis', 30057: 'Audit', 30058: 'Prediction', 30059: 'Resolution', 30060: 'Dossier',
    30061: 'Dispute', 30062: 'Finding', 30063: 'Verdict', 30064: 'Integrity finding', 30068: 'Brief',
    30069: 'Identity record', 30070: 'Extraction', 30071: 'Entity', 30072: 'Question', 30073: 'Quote',
    3: 'Follows', 1985: 'Label', 10002: 'Relay list', 32125: 'Reference', 32126: 'Account'
};
export const PUBLICATION_KINDS = Object.keys(FORMATS).map(Number);
const accepted = row => row.relays?.some(r => r.success && !r.assumed);

export function publishingKeys(signer, claims, journal) {
    const keys = new Set();
    if (signer) keys.add(signer);
    for (const claim of claims) {
        const previous = Array.isArray(claim.publishedPubkeys) ? claim.publishedPubkeys : [];
        for (const key of [claim.publishedPubkey, ...previous]) {
            if (/^[0-9a-f]{64}$/.test(key || '')) keys.add(key);
        }
    }
    // A pulled event lacks the local publishing ledger. An unconfirmed
    // send is a draft, even when its author is the current signer.
    for (const row of journal) {
        if (row.ledger?.model === 'article' && row.event?.kind === 30023 &&
            row.event.pubkey && accepted(row)) keys.add(row.event.pubkey);
    }
    return [...keys];
}

export function publications(events, journal, keys, projects = []) {
    const owned = new Set(keys);
    const unique = new Map();
    function keep(event) {
        if (event?.id && owned.has(event.pubkey) && PUBLICATION_KINDS.includes(event.kind)) {
            unique.set(event.id, event);
        }
    }
    events.forEach(keep);
    for (const row of journal) if (accepted(row)) keep(row.event);
    const projectsByKey = new Map();
    for (const project of projects) {
        for (const key of project.keys) projectsByKey.set(key, project.id);
    }
    return dedupeReplaceable([...unique.values()]).map(event => publicationRow(event, projectsByKey))
        .sort((a, b) => b.time - a.time || a.id.localeCompare(b.id));
}

function summary(event) {
    switch (event.kind) {
        case 30040: return parseClaimEvent(event)?.text;
        case 30072: return parseQuestionEvent(event)?.canonical_question;
        case 30073: return parseQuoteEvent(event)?.verbatim;
    }
    if (event.content?.startsWith('{')) {
        try {
            const body = JSON.parse(event.content);
            return [body.name, body.title, body.text, body.summary, body.rationale, body.verbatim]
                .find(v => typeof v === 'string' && v);
        } catch { return ''; }
    }
    return preview(event.content);
}

function host(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); }
    catch { return ''; }
}

function row(fields) {
    const { title, outlet, byline, url, excerpt, time, keywords, type } = fields;
    return {
        ...fields,
        year: time ? String(new Date(time * 1000).getFullYear()) : '',
        haystack: [title, outlet, byline, url, excerpt, keywords, type].filter(Boolean).join(' ').toLowerCase()
    };
}

// Use a bounded preview. Do not convert an entire book or transcript to HTML
// to display its two-line excerpt.
function preview(text) {
    return String(text || '').slice(0, 1600)
        .replace(/<[^>]+>/g, ' ').replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/(?:^|\n)[#> -]+/g, ' ')
        .replace(/[*_\x60]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 420);
}

// Only request explicit cover metadata or a thumbnail for a known YouTube
// video. A random inline image could be a pixel, ad or unrelated illustration.
export function coverUrl(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > 8192) return '';
    const url = webUrl(raw).split('#')[0];
    if (!url.startsWith('https:') || !isPublicHttpSourceUrl(url)) return '';
    const host = new URL(url).hostname.replace(/\.+$/, '');
    return host.includes('.') || host.startsWith('[') ? url : '';
}

function covers(url, images, videoId) {
    const id = youtubeVideoId(url) || videoId;
    if (/^[\w-]{11}$/.test(id || '')) images.push('https://i.ytimg.com/vi/' + id + '/hqdefault.jpg');
    return [...new Set(images.map(coverUrl).filter(Boolean))];
}

// An archive timestamp or Nostr signing time cannot date a statement.
function sourceTime(value) {
    const n = Number(value);
    const seconds = n > 1e11 ? Math.floor(n / 1000) : n;
    return Number.isSafeInteger(seconds) && seconds > 0 && seconds < 1e11 ? seconds : 0;
}

export function sourceDate(seconds) {
    if (!seconds) return '';
    return new Date(seconds * 1000).toLocaleDateString(undefined, {
        year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC'
    });
}

function publicationRow(event, projectsByKey) {
    const { kind, id } = event;
    const readable = kind === 30023;
    const tags = event.tags || [];
    const tag = name => tags.find(t => t?.[0] === name)?.[1] || '';
    const header = readable ? parseArticleMetadataHeader(event.content) : {};
    const url = (readable && EventBuilder.extractArticleUrl(event)) || tag('r') || header.url || '';
    const labels = tags.filter(t => t[0] === 't').map(t => t[1]);
    const type = readable && labels.includes('xray-entity-page') ? 'Entity page'
        : readable && labels.includes('xray-case-brief') ? 'Case brief' : FORMATS[kind];
    const start = header.url || header.byline || header.siteName ? header.matchedLength : 0;
    // X-Ray writes today's time into published_at if the publisher date
    // is unknown. Only a dated metadata header disambiguates that case.
    const dated = tag('client') !== 'xray' || event.content?.slice(0, start).includes('**Published**:');
    const intro = preview(event.content?.slice(start, start + 1600));
    const title = readable ? tag('title') || header.title || intro.slice(0, 110) || 'Untitled article'
        : summary(event) || tag('title') || tag('name') || type;
    const projectIds = tags.filter(t => t[0] === 'p').map(t => projectsByKey.get(t[1])).filter(Boolean);
    return row({
        id, event, url, type, article: type === 'Article', readable, start, title, time: event.created_at || 0,
        key: replaceableKey(event) || id, owner: event.pubkey, projectIds, articleHash: tag('x'),
        sourceTime: readable && dated ? sourceTime(tag('published_at')) : 0,
        outlet: tag('site_name') || header.siteName || host(url) || tag('platform') || 'Nostr',
        byline: tag('speaker') || tag('asked-by') || tag('author') || tag('author_handle') || header.byline || '',
        excerpt: readable ? preview(tag('summary')) || intro : tag('title') !== title ? tag('title') : '',
        covers: readable ? covers(url, [tag('image'), tag('thumb')], tag('platform') === 'youtube' ? tag('video_id') : '') : [],
        keywords: [...labels, tag('author'), !readable ? event.content?.slice(0, 1500) : ''],
        size: readable ? (event.content || '').length - start : 0
    });
}
export function deviceRows(records) {
    return records.filter(rec => rec.article && rec.url).map(rec => {
        const a = rec.article;
        const key = 'local:' + rec.urlHash;
        const text = a.markdown || a.content || a.textContent || '';
        const archived = findArchivedMediaForSource(a.mediaArchive, a.featuredImage);
        const bodyLen = Number.isFinite(a._bodyLength) ? a._bodyLength : text.length;
        const transcriptLen = Number.isFinite(a._transcriptLength) ? a._transcriptLength : (a.transcript?.length || 0);
        return row({
            // Keep metadata only. Captures may include entire books, transcripts and prior versions.
            key, id: key, local: true, articleHash: rec.articleHash, url: rec.url, readable: true, article: true,
            entityIds: Array.isArray(a.entities) ? a.entities.map(e => e?.entity_id).filter(Boolean) : [],
            type: a.contentType || 'Article', time: rec.cachedAt || 0, sourceTime: sourceTime(a.publishedAt),
            title: a.title || rec.url, outlet: a.siteName || host(rec.url) || 'On this device',
            byline: a.byline || a.authorName || (typeof a.author === 'string' ? a.author : ''),
            diarized: a.transcript_meta?.format === 'diarized',
            excerpt: preview(a.excerpt || a.description || text),
            covers: covers(rec.url, [archived?.url, a.featuredImage, a.youtube?.thumbnails?.at?.(-1)?.url],
                a.youtube?.videoId || (a.platform === 'youtube' ? a.videoMeta?.videoId : '')),
            keywords: a.keywords, size: bodyLen + transcriptLen
        });
    });
}

export function filterRows(rows, { query = '', outlet, year, type, owner, oldest }) {
    const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    return rows.filter(r => (!owner || r.owner === owner) && (!year || r.year === year)
        && (!type || type === r.type) && (!outlet || outlet === r.outlet)
        && words.every(w => r.haystack.includes(w)))
        .sort((a, b) => (oldest ? a.time - b.time : b.time - a.time) || a.id.localeCompare(b.id));
}

export function webUrl(raw) {
    try {
        const u = new URL(raw);
        return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password ? u.href : '';
    } catch { return ''; }
}
