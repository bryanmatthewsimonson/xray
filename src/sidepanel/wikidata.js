import { authorDirectory } from '../network/author-directory.js';
import { shortNpub } from '../shared/researcher.js';
import { EntityModel } from '../shared/entity-model.js';
import { equivalencePubkeys, wikidataFilter, wikidataMatches } from '../shared/entity-equivalence.js';

export function queryEntity(relays, filter, timeoutMs = 6000) {
    return chrome.runtime.sendMessage({ type: 'xray:relay:query', relays, filter, timeoutMs }).catch(() => null);
}

// Only a saved ID can authorize a lookup. Show the signer and the actual
// subject key before the reader chooses to include that key in a feed.
export function mountResearcherSearch(entity, getRelays, load) {
    const filter = wikidataFilter(entity);
    if (!filter) return;
    const id = filter['#i'][0];
    const box = document.createElement('div');
    box.className = 'xr-wd';
    const search = document.createElement('button');
    search.textContent = 'Find researchers via ' + id.slice(9);
    const hint = document.createElement('small');
    hint.textContent = 'Sends ' + id + ' to your relays. A shared ID is a researcher’s assertion.';
    const results = document.createElement('div');
    results.setAttribute('aria-live', 'polite');
    box.append(search, hint, results);
    document.querySelector('#xr-network-claims').before(box);
    search.onclick = async () => {
        search.disabled = true;
        results.textContent = 'Looking for signed entity records…';
        try {
            const [current, eq, relays] = await Promise.all([
                EntityModel.get(entity.id), equivalencePubkeys(entity.id), getRelays()
            ]);
            if (!box.isConnected || wikidataFilter(current)?.['#i'][0] !== id) return;
            if (!relays.length) { results.textContent = 'No read relays enabled.'; return; }
            const response = await queryEntity(relays, filter);
            if (!response?.ok || !Array.isArray(response.events)) throw new Error();
            const matches = wikidataMatches(current, response.events, eq.pubkeys);
            const author = await authorDirectory(matches.map(m => m.signer));
            if (!box.isConnected) return;
            results.textContent = matches.length ? 'Include one subject key for this view only.'
                : Object.values(response.byRelay || {}).some(s => s.eose) ? 'No other matching records.' : 'No relays answered.';
            for (const match of matches) {
                const button = document.createElement('button');
                const summary = match.name + ' · ' + id.slice(9);
                button.textContent = summary + '\nSigned by ' + author(match.signer).text + ' · Include ' + shortNpub(match.key);
                button.title = 'Signer ' + match.signer + '\nSubject ' + match.key;
                button.onclick = () => load(entity, match.event);
                results.append(button);
            }
        } catch {
            results.textContent = 'Could not check relays. Try again.';
        } finally { search.disabled = false; }
    };
}

export function showMatch(match, reset, author) {
    const host = document.querySelector('#xr-network-claims');
    const status = document.createElement('div');
    status.className = 'xr-wd';
    status.textContent = 'Including ' + match.name + ' · ' + shortNpub(match.key) + (match.event.kind === 1985 ? ' via Circle, signed by ' : ' via Wikidata, signed by ') + author(match.signer).text;
    status.title = 'Signer ' + match.signer + '\nSubject ' + match.key;
    const clear = document.createElement('button');
    clear.textContent = 'Exclude this key';
    clear.onclick = reset;
    status.append(' ', clear);
    host.prepend(status);
}
