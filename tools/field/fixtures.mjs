// Node only. Build the same records as Workflows with public test keys.
// No host input, signing endpoint, relay hints or production signer.
import { TV1, TV2, signWith, FIXED_TIME_S } from '../../tests/tools/fixture-keys.mjs';
import { review, signReviewed, clientLink } from '../../packages/workflows/release.mjs';
import { tag } from '../../packages/workflows/evidence.mjs';
import { citation, selection } from '../../packages/workflows/sync.mjs';

export async function fixtures() {
    const title = 'Breakwater survey (test recording)';
    const url = 'https://example.org/breakwater.mp3';
    const content = 'At noon the tide covered the outer rocks.';
    const guid = 'breakwater-test-3';
    const plan = await review({
        relay: 'ws://127.0.0.1:1', title, url, content, exact: content, start: '67', guid,
        claim: 'The tide reached the outer rocks at noon.', role: 'eyewitness',
        mention: TV2.npub, label: 'ambiguous'
    }, TV1.pubkey, FIXED_TIME_S);
    const { signed, cards } = await signReviewed(plan, {
        getPublicKey: () => TV1.pubkey, signEvent: e => signWith(e, TV1)
    });
    const [article, claim, quote, mention, assessment, label] = signed;
    const receipt = cards[0].receipt;
    const changed = JSON.parse(receipt);
    changed[1].content = 'Altered after signing';
    const checks = [
        ['Article', { kinds: [30023], authors: [article.pubkey], '#d': [tag(article, 'd')] }, [article]],
        ['Mention', { kinds: [1], '#p': [TV2.pubkey] }, [mention]],
        ['Label', { kinds: [1985], '#a': [tag(label, 'a')], '#l': ['ambiguous'] }, [label]],
        ['URL', { '#i': [url] }, [article, claim, quote, assessment]],
        ['Episode', { '#i': ['podcast:item:guid:' + guid] }, [article]]
    ].map(([name, filter, events]) => ({ name, filter, ids: events.map(e => e.id) }));
    return {
        title, url, content, guid, signer: TV1.npub, subject: TV2.npub, checks,
        selection: selection(content, { title, source: url }),
        receipt, tampered: JSON.stringify(changed), citation: await citation(receipt, url),
        records: signed.map(event => ({ event, uri: clientLink(event) }))
    };
}
