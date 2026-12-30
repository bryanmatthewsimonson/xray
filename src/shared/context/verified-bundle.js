import { Crypto } from '../crypto.js';
import { isSignedEventShape, matches } from '../nostr-events.js';

// Retain only signed fields, including a snapshot of the tags. Never trust
// adapter-added properties or cache verification by a claimed id.
export async function verified(input, filter) {
    if (!isSignedEventShape(input)) return null;
    const { id, sig, kind, pubkey, content, created_at, tags } = input;
    const event = { id, sig, kind, pubkey, content, created_at, tags: tags.map(tag => [...tag]) };
    if (filter && !matches(event, filter)) return null;
    return await Crypto.verifySignature(event) ? event : null;
}

export async function verifyEvent(input) {
    return !!await verified(input);
}

export async function verifyBundle(inputs) {
    const events = [];
    let rejected = 0;
    for (const input of inputs) {
        const event = await verified(input);
        if (event) events.push(event);
        else rejected++;
    }
    return { events, rejected };
}
