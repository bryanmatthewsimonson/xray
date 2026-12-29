import { authorDirectory } from '../network/author-directory.js';
import { reviewPublish, shareError } from '../share/controls.js';
import { requirePublicSharing } from '../shared/sharing-profile.js';
import { currentSigningIdentity } from '../library/publications.js';
import { loadFlags } from '../shared/metadata/feature-flags.js';
import { Storage } from '../shared/storage.js';
import { Crypto } from '../shared/crypto.js';
import { buildSameAsLabelEvent } from '../shared/identity-builders.js';
import { FollowModel } from '../shared/follow-model.js';
import { circleMatches } from '../shared/context/circle-index.js';
import { shortNpub } from '../shared/researcher.js';
import { equivalencePubkeys } from '../shared/entity-equivalence.js';

async function matches(entity) {
    return circleMatches(entity.keypair.pubkey, await FollowModel.getSet({ scope: 'global' }));
}

// Recheck both the cached event and current follows on selection. A match
// augments only this explicit feed request. It never writes an alias.
export async function feedKeys(entity, selected) {
    const label = selected?.kind === 1985;
    const eq = await equivalencePubkeys(entity.id, label ? null : selected);
    eq.match = eq.breakdown.wikidata;
    if (label) {
        eq.match = (await matches(entity)).find(m => m.event.id === selected.id);
        if (eq.match && !eq.pubkeys.includes(eq.match.key)) eq.pubkeys.push(eq.match.key);
    }
    return eq;
}

async function publishMatch(left, right) {
    await requirePublicSharing();
    const reason = prompt('Public reason or evidence for linking these entity keys (up to 500 characters)');
    if (!reason) return;
    const { pubkey, method } = await currentSigningIdentity();
    if (!pubkey) throw new Error('Set up a signing identity in Settings.');
    const event = { ...buildSameAsLabelEvent({ left, right, reason }), pubkey };
    const { storeFirstPublish: storeFirst } = await loadFlags();
    const relays = await Storage.relays.getWriteUrls();
    if (!await reviewPublish({ pubkey, relays, lines: [
        'Public identity assertion (sameAs). Anyone can see the connection between these two keys.',
        left, right, event.content
    ] })) return;
    await requirePublicSharing();
    const id = await Crypto.getEventHash(event);
    const result = await chrome.runtime.sendMessage({ type: 'xray:library:publish', event, id, method, relays, storeFirst });
    if (!result?.ok) throw new Error(result?.error || 'Could not publish identity assertion.');
    return result.confirmedOk ? 'Published' : 'No relay confirmation';
}

export function mountSameAs(entity, canonical, load) {
    if (!entity.keypair?.pubkey || entity.type === 'case') return;
    const box = document.createElement('div');
    box.className = 'xr-wd';
    document.querySelector('#xr-network-claims').after(box);
    function button(text, action, host = box) {
        const b = document.createElement('button');
        b.textContent = text;
        b.onclick = async () => {
            b.disabled = true;
            try { b.textContent = await action() || text; }
            catch (err) { await shareError(err); }
            finally { b.disabled = false; }
        };
        host.append(b);
    }
    if (canonical?.keypair?.pubkey && canonical.type !== 'case') {
        button('Share alias match…', () => publishMatch(entity.keypair.pubkey, canonical.keypair.pubkey));
    }
    const results = document.createElement('div');
    button('Check Circle for identity matches', async () => {
        results.replaceChildren();
        const hits = await matches(entity);
        const author = await authorDirectory(hits.map(h => h.signer));
        results.textContent = hits.length ? 'Select a key to include it in one relay lookup.' : 'No matches in the synced Circle.';
        for (const h of hits) {
            button(author(h.signer).text + ' · ' + h.name + ' · Include ' + shortNpub(h.key),
                () => load(entity, h.event), results);
        }
    });
    box.append(results);
}
