// Test only. seedBundle loads these production modules in disposable extension
// profiles. No exports are added to any shipping extension page.
import { ClaimModel } from '../src/shared/claim-model.js';
import { renderClaimsBar } from '../src/reader/claim-extractor.js';
import { Signer } from '../src/shared/signer.js';
import { EntityModel } from '../src/shared/entity-model.js';
import { recordAccount, linkAccountToEntity } from '../src/shared/identity/account-registry.js';
import { equivalencePubkeys, wikidataFilter, wikidataMatches } from '../src/shared/entity-equivalence.js';
import { buildFeedFilters, scopedEvents, assembleFeed } from '../src/shared/entity-feed.js';
import { assembleNetworkFeed } from '../src/shared/network-feed.js';
import { extractProposals, acceptProposal, loadIncorporated } from '../src/shared/incorporation.js';
import { EvidenceLinker } from '../src/shared/evidence-linker.js';
import { FollowModel } from '../src/shared/follow-model.js';
import { queryCircleForUrl, circleMatches } from '../src/shared/context/circle-index.js';
import { authorDirectory } from '../src/network/author-directory.js';
import { prepareLink } from '../src/share/controls.js';

async function query(filter) {
    const { preferences } = await globalThis.chrome.storage.local.get('preferences');
    const relays = preferences.relays.map(r => r.url);
    if (relays.length !== 1 || !relays[0].startsWith('ws://127.0.0.1:')) throw new Error('Missing test relay');
    const response = await globalThis.chrome.runtime.sendMessage({ type: 'xray:relay:query', filter, relays });
    if (!response.ok) throw new Error(response.error);
    return response.events;
}

async function includeSubject() {
    const local = await EntityModel.create({ name: 'Jane Roe', type: 'person', wikidata: 'Q9999999999999' });
    const account = await recordAccount('youtube', { channelId: 'UCabc' });
    await linkAccountToEntity(account.key, local.id);
    const remote = await query(wikidataFilter(local));
    const [match] = wikidataMatches(local, remote, (await equivalencePubkeys(local.id)).pubkeys);
    const eq = await equivalencePubkeys(local.id, match.event);
    const rows = [];
    for (const filter of buildFeedFilters(eq.pubkeys)) {
        rows.push(...scopedEvents(filter, await query(filter), match.key));
    }
    const feed = assembleFeed(rows);
    const author = await authorDirectory([match.signer]);
    return {
        name: author(match.signer).name, signer: match.signer, subject: match.key,
        claims: feed.claims.map(row => row.event.id),
        accounts: feed.accounts.map(row => row.event.id),
        accountKey: account.accountPubkey, linkedKeys: eq.breakdown.accountPubkeys,
        persisted: (await equivalencePubkeys(local.id)).pubkeys.includes(match.key)
    };
}

async function incorporate(url, pubkey) {
    const { events } = await queryCircleForUrl(url);
    const feed = assembleNetworkFeed(events, { followedPubkeys: [pubkey] });
    const { proposals } = extractProposals(feed);
    const accepted = await acceptProposal(proposals.find(p => p.class === 'claim'));
    if (!accepted.localId) throw new Error('Claim proposal failed');
    const claim = await ClaimModel.get(accepted.localId);
    const verdict = proposals.find(p => p.class === 'verdict');
    const result = await acceptProposal(verdict);
    if (result.status !== 'incorporated') throw new Error('Proposal failed');
    return {
        verdictAuthor: (await loadIncorporated())[verdict.ref].author,
        claimOrigin: claim.suggested_by,
        claimHtml: await renderClaimsBar([claim])
    };
}

async function checkLink() {
    const [claim] = Object.values(await ClaimModel.getAll());
    const [link] = Object.values(await EvidenceLinker.getAll());
    const [label] = await circleMatches(await Signer.getPublicKey(), await FollowModel.getSet({ scope: 'global' }));
    return { claim, link, label };
}

window.groupWalk = { checkLink, sign: Signer.signEvent, includeSubject, incorporate, prepareLink };
