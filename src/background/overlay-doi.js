// DOI, arXiv and episode searches share one privacy boundary. The drawer
// must show the actual key and send it back on a separate user action.
import { discoveryDoi, arxivIdentity, arxivUrlId } from '../shared/platforms/scholar-meta.js';
import { relatedEditions, episodeKey } from '../shared/context/doi.js';
import { isSafeForLiveDiscovery } from '../shared/context/relay-pull.js';
import { widenRelays } from '../shared/network-feed.js';

const page = url => url.split('#')[0];

// Re-read from the top frame at display and click time. A sleeping service
// worker needs no browsing log, and a navigation cannot reuse a stale identifier.
export async function readPageHints(sender, url, focusKey) {
    try {
        let id = sender.tab?.id;
        if (!sender.tab) {
            const focus = (await chrome.storage.session.get(focusKey))[focusKey];
            if (focus?.url !== url) return null;
            id = focus.tabId;
        }
        const result = await chrome.tabs.sendMessage(id, { type: 'xray:overlay:pageIdentifiers' }, { frameId: 0 });
        return result?.ok && page(result.url) === page(url) ? result.hints ?? null : null;
    } catch { return null; }
}

// Conflicting identifiers cannot authorize either a lookup or a relay pull.
export function pageDoi(url, article, hint) {
    const values = [];
    if (article?.scholar?.doi) values.push(discoveryDoi(article.scholar.doi));
    const parsed = new URL(url);
    if (/^(?:dx\.)?doi\.org$/i.test(parsed.hostname)) values.push(discoveryDoi(parsed.pathname.slice(1)));
    if (hint !== undefined) values.push(discoveryDoi(hint));
    return values[0] && values.every(v => v === values[0]) ? values[0] : null;
}

export function pageIdentifiers(url, article, hints = {}) {
    if (!hints) return [];
    const ids = [];
    const doi = pageDoi(url, article, hints.doi);
    if (doi) ids.push({ key: doi, label: 'DOI' });
    const scholar = article?.scholar;
    const values = [arxivUrlId(url), hints.arxiv];
    if (scholar?.arxiv_id != null) {
        const v = scholar.arxiv_version == null ? '' : 'v' + scholar.arxiv_version;
        values.push(typeof scholar.arxiv_id === 'string' ? scholar.arxiv_id + v : null);
    }
    const paper = arxivIdentity(values);
    if (paper) ids.push({ key: paper.key, label: 'arXiv ID', version: paper.version });
    // Episode identity comes only from the saved media declaration.
    const episode = episodeKey(article?.podcast?.episode_guid);
    const feed = article?.podcast?.feed_guid;
    if (episode) ids.push({ key: episode, label: 'episode GUID',
        feed: typeof feed === 'string' ? feed.trim().toLowerCase() : null });
    return ids;
}

function followKeys(entries) {
    return new Set(entries.map(f => String(f?.pubkey || '').toLowerCase()).filter(pk => /^[a-f0-9]{64}$/.test(pk)));
}

export async function circleEdition(io, identity, urls, follows) {
    const authors = followKeys(follows);
    const events = authors.size ? await io.circle.queryForEdition(identity.key) : [];
    return relatedEditions(events, identity, urls, authors, false, follows);
}

// One bounded kind-30023 request. No page URL, citations, graph expansion,
// automatic discovery, or writes to the archive or the URL pull cache.
export async function pullEdition(message, sender, io, archived, urls, hints) {
    const { ring, url, editionKey } = message;
    const identity = pageIdentifiers(url, archived.article, hints).find(id => id.key === editionKey);
    const blocked = { ok: false, error: 'Edition lookup unavailable. Reopen this page’s context.' };
    if (!identity
        || (ring !== 'network' && ring !== 'everyone')
        || (sender.tab && page(sender.tab.url) !== page(url))) return blocked;
    const blocklist = await io.readDiscoveryBlocklist();
    if (!isSafeForLiveDiscovery(url, blocklist) || !isSafeForLiveDiscovery(archived.url, blocklist)) return blocked;
    const follows = await io.follows.getGlobal();
    const authors = ring === 'network' ? followKeys(follows) : null;
    if (authors && !authors.size) return { ok: false, error: 'Follow someone to check Network.' };
    const relays = widenRelays(await io.relays.configured(), follows.map(f => f.relayHints || []));
    if (!relays.length) return { ok: false, error: 'No relays configured.' };
    const filter = { kinds: [30023], '#i': [editionKey], limit: 50 };
    if (authors) filter.authors = [...authors];
    const result = await io.relays.query(filter, relays, 8000);
    if (!result?.relaysAnswered) return { ok: false, error: 'No relays answered the edition lookup.' };
    return {
        ok: true, editions: relatedEditions(result.events || [], identity, urls, authors, true, follows),
        relaysFailed: result.relaysFailed || 0
    };
}
