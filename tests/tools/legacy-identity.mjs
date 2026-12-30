// Test-only constructors for validating pre-migration wire formats.
// These never enter an extension bundle.
import { Crypto } from '../../src/shared/crypto.js';
import { OWNED_KEYS_D, OWNED_KEYS_KIND, delegationString } from '../../src/shared/identity-builders.js';

export const buildProfileEvent = (entity, canonicalNpub, about = null, externalIds = []) => {
    const tags = [];
    if (canonicalNpub) {
      tags.push(['refers_to', canonicalNpub]);
    }
    for (const extId of (externalIds || [])) {
      if (extId) tags.push(['i', String(extId), '']);
    }
    return {
      kind: 0,
      pubkey: entity.keypair.pubkey,
      created_at: Math.floor(Date.now() / 1000),
      tags,
      content: JSON.stringify({
        name: entity.name,
        about: about || `${entity.type} entity created by X-Ray`,
        nip05: entity.nip05 || undefined
      })
    };
  };

export function buildOwnedKeysManifest({ entities = [], createdAt = Math.floor(Date.now() / 1000) } = {}) {
    const rows = [...entities]
        .filter((e) => e && e.pubkey)
        .sort((a, b) => (a.pubkey < b.pubkey ? -1 : a.pubkey > b.pubkey ? 1 : 0));
    const tags = [
        ['d', OWNED_KEYS_D],
        ['client', 'xray']
    ];
    for (const e of rows) {
        tags.push(['p', e.pubkey, '', 'owned']);
        tags.push(['owned', e.pubkey, String(e.id || ''), String(e.name || '')]);
    }
    return { kind: OWNED_KEYS_KIND, created_at: createdAt, tags, content: '' };
}

export function entityDelegationConditions({ kinds = [0], from, until } = {}) {
    const parts = [...kinds].sort((a, b) => a - b).map((k) => `kind=${k}`);
    if (from != null) parts.push(`created_at>${from}`);
    if (until != null) parts.push(`created_at<${until}`);
    return parts.join('&');
}

export async function mintDelegationTag(primaryPrivHex, delegateePubkey, conditions) {
    const delegatorPubkey = Crypto.getPublicKey(primaryPrivHex);
    const hash = await Crypto.sha256(delegationString(delegateePubkey, conditions));
    const token = await Crypto.schnorrSignHash(hash, primaryPrivHex);
    return ['delegation', delegatorPubkey, conditions, token];
}
