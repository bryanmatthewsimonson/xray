import { openDisputes } from '../share/disputes.js';
import { requirePublicSharing } from '../shared/sharing-profile.js';
import { loadFlags } from '../shared/metadata/feature-flags.js';
import { Storage } from '../shared/storage.js';
import { Crypto } from '../shared/crypto.js';
import { ask, currentSigningIdentity } from './publications.js';

async function identity() {
    await requirePublicSharing();
    const flags = await loadFlags();
    if (!flags.epistemicAuditing) throw new Error('Enable “Publish audit events to relays” in Settings to file a reply.');
    const { pubkey, method } = await currentSigningIdentity();
    if (!pubkey) throw new Error('Choose a signing identity in Settings.');
    const relays = await Storage.relays.getWriteUrls();
    if (!relays.length) throw new Error('Choose a write relay in Settings.');
    return { pubkey, method, relays, storeFirst: flags.storeFirstPublish };
}

async function publish({ event, filing, method, relays, storeFirst }) {
    const id = await Crypto.getEventHash(event);
    const result = await chrome.runtime.sendMessage({
        type: 'xray:library:publish', id, event, filing, method, relays, storeFirst
    });
    if (!result?.ok) throw new Error(result?.error || 'Reply failed.');
    const message = result.confirmedOk ? 'Relay confirmed this reply. Check replies to refresh.'
        : storeFirst && result.journaled ? 'Queued. No relay confirmation yet.' : 'No relay confirmed this reply.';
    return { message, signed: result.confirmedOk ? result.signed : null };
}

export async function openReplies(initial) {
    const readRelays = await Storage.relays.getReadUrls().catch(() => []);
    async function query(filter) {
        if (!readRelays.length) throw new Error('Choose a read relay in Settings.');
        const pages = await Promise.allSettled(readRelays.map(url => ask(url, filter)));
        const events = pages.flatMap(p => p.value?.events || []);
        return { events, complete: pages.every(p => p.value?.complete) && events.length < filter.limit };
    }
    openDisputes({ readRelays, query, identity, publish }, initial);
}
