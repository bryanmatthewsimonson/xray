import { parseSameAsLabelEvent } from '../shared/identity-builders.js';
import { requirePublicSharing } from '../shared/sharing-profile.js';
import { parseClaimCoord } from '../shared/claim-ref.js';
import { EVIDENCE_RELATIONSHIPS } from '../shared/evidence-linker.js';
import { Signer } from '../shared/signer.js';
import { Crypto } from '../shared/crypto.js';
import { Storage } from '../shared/storage.js';
import { loadFlags } from '../shared/metadata/feature-flags.js';
import { gatePublish } from '../shared/publish-gate.js';

// One explicitly reviewed event. Never run the Reader's batch publisher
// or substitute default relays if the user has disabled writing.
export async function publishReviewed({ event, id, method, relays, storeFirst }, publish) {
    const { kind, pubkey, content, tags, created_at } = event;
    const unsigned = { kind, pubkey, content, tags, created_at };
    const tag = key => tags.find(t => t[0] === key)?.[1];
    const refs = tags.filter(t => t[0] === 'a').map(t => t[1]);
    const identity = kind === 1985;
    if ((identity ? !parseSameAsLabelEvent(unsigned) : ![30040, 30055].includes(kind) || !tag('d') || !tag('r')) ||
        (kind === 30040 && !content.trim()) ||
        (kind === 30055 && (!EVIDENCE_RELATIONSHIPS.includes(tag('relationship')) ||
            refs.length !== 2 || refs[0] === refs[1] || !refs.every(parseClaimCoord))) ||
        await Crypto.getEventHash(unsigned) !== id) throw new Error('Invalid comparison event.');

    async function checkSettings() {
        const flags = await loadFlags();
        if (identity) await requirePublicSharing();
        else if (!flags.assessmentPublishing) throw new Error('Claim publishing is disabled.');
        if (flags.storeFirstPublish !== storeFirst || !relays?.length || await Signer.getMethod() !== method ||
            JSON.stringify(await Storage.relays.getWriteUrls()) !== JSON.stringify(relays) ||
            await Signer.getPublicKey() !== pubkey) {
            throw new Error('Publishing settings changed. Review the connection again.');
        }
    }
    await checkSettings();
    const signed = await Signer.signEvent(structuredClone(unsigned), method);
    const signedEvent = { ...unsigned, id, sig: signed?.sig };
    if (signed?.id !== id || !await Crypto.verifySignature(signedEvent)) {
        throw new Error('The signature does not match the reviewed event.');
    }
    await checkSettings();
    const articleUrl = tag('r');
    const result = await gatePublish({
        signedEvent, relays, publish, articleUrl, legacyJournalOnSuccess: true
    });
    return { ok: true, ...result };
}

export function respondCompare(message, sender, respond, publish) {
    const identity = message.event?.kind === 1985;
    const path = identity ? 'src/sidepanel/index.html' : 'src/library/index.html';
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL(path)) {
        respond({ ok: false, error: identity ? 'Open the entity side panel.' : 'Open Compare in the Research Library.' });
        return false;
    }
    publishReviewed(message, publish).then(respond, err => respond({ ok: false, error: err.message }));
    return true;
}
