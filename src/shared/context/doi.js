// The DOI path handles all three edition keys. A shared DOI, arXiv ID or
// episode GUID never participates in URL, hash or coordinate joins.
import { discoveryDoi, arxivIdentity, arxivUrlId } from '../platforms/scholar-meta.js';
import { resolveEventWebIdentity, eventMatchesPageUrls } from './anchor-resolve.js';
import { isBriefOrEntityPage, dedupeReplaceableDeterministic } from './relay-pull.js';
import { bridgeNotice } from './bridges.js';

const HEX = /^[0-9a-f]{64}$/i;
const tag = (ev, name) => ev.tags.find(t => t[0] === name)?.[1];
const EPISODE = 'podcast:item:guid:';
const FEED = 'podcast:guid:';

// RSS item GUIDs are opaque, sometimes URLs. Preserve every character,
// including case. Reject values we can't disclose faithfully in the UI.
export function episodeKey(value) {
    if (typeof value !== 'string' || !value || value.length > 512 || value.trim() !== value
        || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
    return EPISODE + value;
}

function consistent(values) {
    return values[0] && values.every(v => v === values[0]) ? values[0] : null;
}

export function articleIdentifiers(ev) {
    if (ev?.kind !== 30023 || !Array.isArray(ev.tags) || !ev.tags.every(Array.isArray)
        || isBriefOrEntityPage(ev)) return [];
    const { primaryUrl } = resolveEventWebIdentity(ev);
    if (!primaryUrl) return [];
    const dois = [], papers = [], episodes = [], feeds = [];
    let doiIndexed = false;
    for (const [name, value] of ev.tags) {
        const i = name === 'i' && typeof value === 'string' ? value : '';
        const isDoi = /^doi:/i.test(i);
        doiIndexed ||= isDoi;
        if (name === 'doi' || isDoi) dois.push(discoveryDoi(value));
        if (name === 'arxiv' || /^arxiv:/i.test(i)) papers.push(value ?? null);
        if (name === 'podcast_episode_guid') episodes.push(episodeKey(value));
        if (i.startsWith(EPISODE)) episodes.push(episodeKey(i.slice(EPISODE.length)));
        if (name === 'podcast_guid' || i.startsWith(FEED)) {
            const feed = i ? i.slice(FEED.length) : value;
            feeds.push(typeof feed === 'string' && feed.trim().toLowerCase());
        }
    }
    const ids = [];
    const doi = doiIndexed && consistent(dois);
    if (doi) ids.push({ key: doi });
    // Older captures have only the versioned arxiv tag. A URL alone
    // can veto an inconsistent declaration but cannot create one.
    const paper = papers.length && arxivIdentity([...papers, arxivUrlId(primaryUrl)]);
    if (paper) ids.push({ key: paper.key, version: paper.version });
    const episode = consistent(episodes), feed = consistent(feeds);
    if (episode && (!feeds.length || feed)) ids.push({ key: episode, feed });
    return ids;
}

// The relay adapter verifies signatures. Recheck the requested filter as
// well, including author scope, after choosing the latest addressable event.
export function relatedEditions(events, identity, pageUrls, authors, requireIndex = false, follows = []) {
    const bots = new Map(follows.filter(f => f?.bridge).map(f => [f.pubkey, f.bridge]));
    const urls = new Set(pageUrls);
    const articles = events.filter(ev => ev?.kind === 30023 && typeof ev.pubkey === 'string' && HEX.test(ev.pubkey)
        && Array.isArray(ev.tags) && ev.tags.every(Array.isArray));
    const results = [];
    for (const ev of dedupeReplaceableDeterministic(articles)) {
        const pubkey = ev.pubkey.toLowerCase();
        if (authors && !authors.has(pubkey)) continue;
        const notice = bridgeNotice(ev, bots.get(pubkey));
        if (notice?.hidden || (notice && (bots.get(pubkey) !== 'science-integrity' || !identity.key.startsWith('doi:')))) continue;
        if (requireIndex && !ev.tags.some(t => t[0] === 'i' && t[1] === identity.key)) continue;
        const match = articleIdentifiers(ev).find(id => id.key === identity.key);
        if (!match || (identity.feed && match.feed && identity.feed !== match.feed)
            || eventMatchesPageUrls(ev, urls)) continue;
        const { primaryUrl } = resolveEventWebIdentity(ev);
        const title = tag(ev, 'title'), hash = tag(ev, 'x');
        results.push({
            url: primaryUrl, pubkey, id: ev.id, version: match.version,
            ...(notice && { bridge: notice.label }),
            title: typeof title === 'string' ? title.slice(0, 200) : '',
            hash: HEX.test(hash) ? hash : null
        });
        if (results.length === 20) break;
    }
    return results;
}
