// A DOI identifies related publications, never the text or edition on screen.
// Keep these results out of URL, hash and coordinate joins, including Hop 2.
import { discoveryDoi } from '../platforms/scholar-meta.js';
import { resolveEventWebIdentity, eventMatchesPageUrls } from './anchor-resolve.js';
import { isSyntheticArticleEvent, dedupeReplaceableDeterministic } from './relay-pull.js';

const HEX = /^[0-9a-f]{64}$/i;
const tag = (ev, name) => ev.tags.find(t => t[0] === name)?.[1];

export function articleDoi(ev) {
    if (ev?.kind !== 30023 || !Array.isArray(ev.tags) || !ev.tags.every(Array.isArray)
        || isSyntheticArticleEvent(ev) || !resolveEventWebIdentity(ev).primaryUrl) return null;
    let key, indexed = false;
    for (const [name, value] of ev.tags) {
        if (name === 'i' && typeof value === 'string' && /^doi:/i.test(value)) indexed = true;
        else if (name !== 'doi') continue;
        const next = discoveryDoi(value);
        if (!next || (key && next !== key)) return null;
        key = next;
    }
    return indexed ? key : null;
}

// The relay adapter verifies signatures. Recheck the requested filter as
// well, including author scope, after choosing the latest addressable event.
export function relatedEditions(events, key, pageUrls, authors) {
    const urls = new Set(pageUrls);
    const articles = events.filter(ev => ev?.kind === 30023 && typeof ev.pubkey === 'string' && HEX.test(ev.pubkey)
        && Array.isArray(ev.tags) && ev.tags.every(Array.isArray));
    const results = [];
    for (const ev of dedupeReplaceableDeterministic(articles)) {
        const pubkey = ev.pubkey.toLowerCase();
        if (authors && !authors.has(pubkey)) continue;
        if (!key || articleDoi(ev) !== key || eventMatchesPageUrls(ev, urls)) continue;
        const { primaryUrl } = resolveEventWebIdentity(ev);
        const title = tag(ev, 'title'), hash = tag(ev, 'x');
        results.push({
            url: primaryUrl, pubkey, id: ev.id,
            title: typeof title === 'string' ? title.slice(0, 200) : '',
            hash: HEX.test(hash) ? hash : null
        });
        if (results.length === 20) break;
    }
    return results;
}
