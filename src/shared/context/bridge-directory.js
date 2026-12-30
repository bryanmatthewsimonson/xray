import { verified } from './verified-bundle.js';
import { bridgeMarker, bridgePackTags } from './bridges.js';

// A community directory is an untrusted envelope over independently signed
// follow sets. Never take names, relay hints or members from the envelope.
export async function readDirectory(input) {
    const entries = [], seen = new Set();
    if (input?.version !== 1 || !Array.isArray(input.packs) || !input.packs.length || input.packs.length > 32) {
        throw new Error('Expected a directory with 1–32 signed packs.');
    }
    for (const pack of input.packs) {
        const event = pack?.kind === 30000 && await verified(pack);
        const family = event && bridgeMarker(event)?.slice(7);
        if (!family || event.content || seen.has(event.pubkey)
            || JSON.stringify(event.tags) !== JSON.stringify(bridgePackTags(family, event.pubkey))) {
            throw new Error('Invalid, unsigned or duplicate bridge pack.');
        }
        seen.add(event.pubkey);
        entries.push({ event, family, pubkey: event.pubkey, label: event.tags[1][1] });
    }
    return entries;
}
