// Shared with encrypted side-panel sync, which has no remote signer client.
import { isRetiredKind } from './nostr-events.js';
import { Storage } from './storage.js';
import { Crypto } from './crypto.js';

export async function getSigningMethod() {
  const prefs = await Storage.getStrict('preferences', {});
  const m = prefs?.signing_method ?? 'local';
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs) || !['nip07', 'nsecbunker', 'local'].includes(m)) {
    throw new Error('Invalid signing settings. Review Settings → Signing.');
  }
  return m;
}

// The relay must see exactly the reviewed event, even with a remote signer.
export async function verifySignedPayload(unsigned, signed) {
  if (!signed || signed.pubkey !== unsigned.pubkey ||
      signed.id !== await Crypto.getEventHash(unsigned) || !await Crypto.verifySignature(signed)) {
    throw new Error('Signature or signing key does not match the reviewed event.');
  }
  return { ...unsigned, id: signed.id, sig: signed.sig };
}

// Self-encryption still requires the matching local secret. Reading old
// ciphertext remains independent of the currently selected signing method.
async function matchingLocalIdentity(pubkey) {
  const id = await Storage.primaryIdentity.get();
  if (await getSigningMethod() !== 'local' || !pubkey || !id?.privateKey || id.pubkey !== pubkey) {
    throw new Error('Signing identity changed or unavailable. Check the Local identity in Settings → Signing.');
  }
  return id;
}

export async function requireLocalSigner(pubkey) {
  await matchingLocalIdentity(pubkey);
}

export async function signLocalEvent(event) {
  if (isRetiredKind(event.kind)) throw new Error('Signatures for retired event kinds are disabled.');
  const id = await matchingLocalIdentity(event.pubkey);
  const signed = await Crypto.signEvent(event, id.privateKey);
  await requireLocalSigner(event.pubkey);
  return verifySignedPayload(event, signed);
}
