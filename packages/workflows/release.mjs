import { buildEvent, verifyBundle } from '../core/index.js';
import { generateClaimId } from '../../src/shared/claim-model.js';
import { generateQuoteId, QUOTE_FUNCTIONS } from '../../src/shared/quote-model.js';
import { eventCoord } from '../../src/shared/context/lens-links.js';
import { Crypto, encodeBech32 } from '../../src/shared/crypto.js';
import { address, check, episodeId, field, locatePassage, readReceipt, sourceUrl, tag } from './evidence.mjs';

export function destination(value) {
    const relay = new URL(field(value, 512, 'write relay'));
    check((relay.protocol === 'wss:' || (relay.protocol === 'ws:' && relay.hostname === '127.0.0.1')) &&
        !relay.username && !relay.password && !relay.hash && !relay.search,
    'Use a WSS relay or ws://127.0.0.1 for local testing. Omit credentials, query and fragment.');
    return relay.href;
}

export async function review(input, userPubkey, createdAt = Math.floor(Date.now() / 1000)) {
    check(/^[a-f0-9]{64}$/.test(userPubkey), 'Check the signer public key.');
    const relay = destination(input.relay);
    const title = field(input.title, 240, 'title');
    const url = sourceUrl(input.url);
    const content = field(input.content, 12000, 'source excerpt');
    const exact = field(input.exact, 2400, 'passage');
    const anchor = [{ type: 'TextQuoteSelector', exact }];
    if (input.start || input.end) {
        anchor.push({ type: 'FragmentSelector', value: 't=' + input.start + (input.end ? ',' + input.end : '') });
    }
    locatePassage(content, exact, anchor);
    const article = { title, url, content, publishedAt: createdAt };
    if (input.guid) {
        const guid = field(input.guid, 512, 'episode GUID');
        episodeId(guid);
        article.podcast = { episode_guid: guid };
    }
    const build = (shape, data) => buildEvent(shape, { ...data, userPubkey, createdAt });
    const source = await build('capture-article', { article });
    const article_hash = tag(source, 'x');
    const events = [source];
    check(input.claim || input.role, 'Write a claim, choose a quote function, or do both.');
    if (input.claim) {
        const text = field(input.claim, 1600, 'claim');
        const id = await generateClaimId(url, text);
        events.push(await build('claim', {
            articleUrl: url, articleTitle: title,
            claim: { id, text, quote: exact, article_hash, anchor, created: createdAt }
        }));
    }
    if (input.role) {
        check(QUOTE_FUNCTIONS.includes(input.role), 'Choose a quote function.');
        events.push(await build('quote', { quote: {
            id: await generateQuoteId(url, exact), source_title: title, source_url: url, article_hash,
            verbatim: exact, anchor, quote_function: input.role,
            attribution_chain: 'reported_secondary', verified_against_primary: 'unverified_secondary'
        } }));
    }
    if (input.mention) {
        const entityPubkey = Crypto.npubToHex(input.mention);
        check(entityPubkey?.length === 64 && Crypto.hexToNpub(entityPubkey) === input.mention,
            'Enter a subject’s public npub.');
        events.push(await build('article-note', {
            publisherPubkey: userPubkey, entityPubkey, articleTitle: title, articleUrl: url,
            articleCoord: eventCoord(source), articleHash: article_hash, quote: exact
        }));
    }
    if (input.label) {
        check(input.claim, 'A label requires a claim.');
        const assessment = { claimCoord: eventCoord(events[1]), claimUrl: url, labels: [input.label] };
        events.push(await build('assessment', assessment), await build('assessment-mirror', assessment));
    }
    return { relay, npub: Crypto.hexToNpub(userPubkey), events };
}

export function clientLink(event) {
    return eventCoord(event) ? address(event) : 'nostr:' + encodeBech32('note', Crypto.hexToBytes(event.id));
}

const fields = e => JSON.stringify([e.pubkey, e.created_at, e.kind, e.tags, e.content]);

export async function signReviewed(plan, signer) {
    const signed = [];
    for (const event of plan.events) {
        check(await signer.getPublicKey() === event.pubkey, 'Signer changed. Review again.');
        const result = await signer.signEvent(JSON.parse(JSON.stringify(event)));
        const { events: [verified] } = await verifyBundle([result]);
        check(verified && fields(verified) === fields(event), 'Signer returned an invalid or changed event.');
        signed.push(verified);
    }
    const cards = [];
    for (const item of signed.filter(e => [30040, 30073].includes(e.kind))) {
        cards.push(await readReceipt(JSON.stringify([signed[0], item])));
    }
    return { signed, cards };
}

// Stop on the first missing or negative acknowledgement. A retry can
// replay the same signed IDs, even for non-replaceable notes and labels.
export function send(relay, events, Socket = globalThis.WebSocket, timeout = 10000) {
    return new Promise(resolve => {
        const socket = new Socket(destination(relay));
        let count = 0, timer, done = false;
        function finish(reason) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve({ count, reason });
            socket.close();
        }
        function next() {
            clearTimeout(timer);
            if (count === events.length) return finish('');
            timer = setTimeout(() => finish('Timeout'), timeout);
            if (socket.readyState === 1) socket.send(JSON.stringify(['EVENT', events[count]]));
        }
        socket.onopen = next;
        socket.onclose = socket.onerror = () => finish('Disconnected');
        socket.onmessage = ({ data }) => {
            if (done || typeof data !== 'string' || data.length > 8192) return;
            let frame;
            try { frame = JSON.parse(data); } catch { return; }
            if (!Array.isArray(frame) || frame[0] !== 'OK' || frame[1] !== events[count].id) return;
            if (frame[2] !== true) return finish('Rejected by relay');
            count++;
            next();
        };
        timer = setTimeout(() => finish('Timeout'), timeout);
    });
}
