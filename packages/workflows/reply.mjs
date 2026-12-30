/* global window */
import { openDisputes } from '../../src/share/disputes.js';
import { reader } from '../../web-lens/query.js';
import { destination, send, signReviewed } from './release.mjs';

export function openReplies(relay, initial) {
    openDisputes({
        relay,
        async query(filter, url, signal) {
            const { query, stats } = reader([destination(url)], signal);
            const { events } = await query(filter);
            return { events, complete: !stats.incomplete && !stats.invalid };
        },
        async identity(url) {
            const relays = [destination(url)];
            if (!window.nostr?.getPublicKey) throw new Error('Enable a NIP-07 browser signer to file a reply.');
            return { pubkey: await window.nostr.getPublicKey(), relays };
        },
        async publish({ event, relays }) {
            const { signed } = await signReviewed({ events: [event] }, window.nostr);
            const { count, reason } = await send(relays[0], signed);
            if (!count) throw new Error(reason + '. No relay confirmation. Check replies before retrying.');
            return { signed: signed[0], message: 'Relay confirmed your reply.' };
        }
    }, initial);
}
