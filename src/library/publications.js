import { Storage } from '../shared/storage.js';
import { PUBLICATION_KINDS } from './browse-model.js';
import { lastCheck, storePublications } from './database.js';

export async function currentSigningIdentity() {
    // The worker owns signing and remote connections. With no capture
    // tab, NIP-07 publications are identified by local publish receipts.
    const reply = await chrome.runtime.sendMessage({ type: 'xray:capture:getPubkey', id: null });
    if (!reply?.ok || !/^[a-f0-9]{64}$/.test(reply.pubkey)) return { pubkey: '', method: null };
    return { pubkey: reply.pubkey, method: reply.method };
}

export async function currentSigner() {
    return (await currentSigningIdentity()).pubkey;
}

// The shared worker verifies relay signatures. Recheck the request scope
// here before any event can enter the Library's private, author-indexed cache.
export async function ask(relay, filter) {
    const result = await chrome.runtime.sendMessage({
        type: 'xray:relay:query', filter, relays: [relay], timeoutMs: 6500
    });
    if (!result?.ok) throw new Error('Unable to check relay');
    const stat = result.byRelay?.[relay];
    return { events: result.events || [], complete: !!stat?.eose && !stat.failed && !stat.error };
}

export async function pullAuthor({ author, relay, db, query = ask, time = Math.floor(Date.now() / 1000) }) {
    const key = [author, relay];
    const previous = db && await lastCheck(db, key);
    const filter = { authors: [author], kinds: PUBLICATION_KINDS, limit: 300 };
    if (previous) filter.since = Math.max(0, previous - 3600);
    const fetched = new Map();
    let complete = false;
    for (let round = 0; round < 100; round++) {
        const page = await query(relay, { ...filter });
        const before = fetched.size;
        let oldest = Infinity;
        for (const event of page.events) {
            if (!event?.id || event.pubkey !== author || !PUBLICATION_KINDS.includes(event.kind)
                || !Number.isSafeInteger(event.created_at) || event.created_at < (filter.since || 0)
                || event.created_at > (filter.until ?? Infinity)) continue;
            fetched.set(event.id, event);
            oldest = Math.min(oldest, event.created_at);
        }
        if (!page.complete) break;
        if (before === fetched.size) {
            complete = page.events.length < filter.limit;
            break;
        }
        // The boundary is inclusive to retain different events published
        // in the same second when a server silently caps a page.
        filter.until = oldest;
    }
    const events = [...fetched.values()];
    if (db) await storePublications(db, events, complete ? { key, time } : null);
    return { events, complete };
}

export async function refreshPublications(db, authors) {
    const relays = await Storage.relays.getReadUrls();
    const results = await Promise.allSettled(relays.map(async relay => {
        const group = [];
        for (const author of authors) group.push(await pullAuthor({ author, relay, db }));
        return group;
    }));
    const batches = results.flatMap(r => r.status === 'fulfilled' ? r.value : []);
    return {
        events: batches.flatMap(batch => batch.events),
        partial: !relays.length || results.some(r => r.status === 'rejected') || batches.some(b => !b.complete)
    };
}
