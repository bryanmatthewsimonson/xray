// A site's DOI declaration is only a local hint. The extension drawer
// must show the actual key and send it back on a separate user action.
import { discoveryDoi } from '../shared/platforms/scholar-meta.js';
import { relatedEditions } from '../shared/context/doi.js';
import { isSafeForLiveDiscovery } from '../shared/context/relay-pull.js';
import { widenRelays } from '../shared/network-feed.js';

const page = url => url.split('#')[0];

// Re-read from the top frame at display and click time. A sleeping service
// worker needs no browsing log, and a navigation cannot reuse a stale DOI.
export async function readDoiHint(sender, url, focusKey) {
    try {
        let id = sender.tab?.id;
        if (!sender.tab) {
            const focus = (await chrome.storage.session.get(focusKey))[focusKey];
            if (focus?.url !== url) return null;
            id = focus.tabId;
        }
        const result = await chrome.tabs.sendMessage(id, { type: 'xray:overlay:pageDoi' }, { frameId: 0 });
        return result?.ok && page(result.url) === page(url) ? result.doi : null;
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

function followKeys(entries) {
    return new Set(entries.map(f => String(f?.pubkey || '').toLowerCase()).filter(pk => /^[a-f0-9]{64}$/.test(pk)));
}

export async function circleDoi(io, key, urls, follows) {
    const authors = followKeys(follows);
    const events = authors.size ? await io.circle.queryForDoi(key) : [];
    return { key, editions: relatedEditions(events, key, urls, authors) };
}

// One bounded kind-30023 request. No URL, citations, graph expansion,
// automatic discovery, or writes to the archive or the URL pull cache.
export async function pullDoi(message, sender, io, archived, urls, hint) {
    const { ring, url, doi } = message;
    const blocked = { ok: false, error: 'DOI lookup unavailable. Reopen this page’s context.' };
    if (!doi || doi !== pageDoi(url, archived.article, hint)
        || (ring !== 'network' && ring !== 'everyone')
        || (sender.tab && page(sender.tab.url) !== page(url))) return blocked;
    const blocklist = await io.readDiscoveryBlocklist();
    if (!isSafeForLiveDiscovery(url, blocklist) || !isSafeForLiveDiscovery(archived.url, blocklist)) return blocked;
    const follows = await io.follows.getGlobal();
    const authors = ring === 'network' ? followKeys(follows) : null;
    if (authors && !authors.size) return { ok: false, error: 'Follow someone to check Network.' };
    const relays = widenRelays(await io.relays.configured(), follows.map(f => f.relayHints || []));
    if (!relays.length) return { ok: false, error: 'No relays configured.' };
    const filter = { kinds: [30023], '#i': [doi], limit: 50 };
    if (authors) filter.authors = [...authors];
    const result = await io.relays.query(filter, relays, 8000);
    if (!result?.relaysAnswered) return { ok: false, error: 'No relays answered the DOI lookup.' };
    return {
        ok: true, editions: relatedEditions(result.events || [], doi, urls, authors),
        relaysFailed: result.relaysFailed || 0
    };
}
