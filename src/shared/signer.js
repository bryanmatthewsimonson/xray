// Unified signing façade. Reads `preferences.signing_method` and dispatches
// to one of three concrete signers:
//   'local'      — Storage.primaryIdentity + Crypto.signEvent
//   'nip07'      — NIP07Client.{getPublicKey,signEvent} (content-script only)
//   'nsecbunker' — NSecBunkerClient.{getPublicKey,signEvent}
//
// NIP07Client lives in the content-script bundle (it talks to a MAIN-world
// page bridge over postMessage), so contexts that need NIP-07 must inject
// it via `Signer.configure({ nip07Client })`. Other contexts (options,
// background, the extension pages) use the façade for Local and NSecBunker, and
// route NIP-07 sign requests through an active tab via the existing
// `xray:sign` message — see [content/index.js].

import { isRetiredKind } from './nostr-events.js';
import { Storage } from './storage.js';
import { getSigningMethod, signLocalEvent, verifySignedPayload } from './local-signer.js';
export { requireLocalSigner, verifySignedPayload } from './local-signer.js';
import { NSecBunkerClient } from './nsecbunker-client.js';

let _nip07Client = null;
let _bunkerClient = NSecBunkerClient;
let _signRequestForwarder = null; // optional: ({type:'xray:sign',event}) => Promise<signedEvent>

export const Signer = {
  /**
   * Optional dependency injection. Call from the content script with
   * `{ nip07Client: NIP07Client }`. Other contexts can pass a forwarder
   * that proxies sign requests to a tab via chrome.tabs.sendMessage.
   */
  configure: ({ nip07Client, nsecBunkerClient, signRequestForwarder } = {}) => {
    if (nip07Client) _nip07Client = nip07Client;
    if (nsecBunkerClient) _bunkerClient = nsecBunkerClient;
    if (signRequestForwarder) _signRequestForwarder = signRequestForwarder;
  },

  getMethod: getSigningMethod,

  /**
   * Does this signing method need an actual web page — a NIP-07
   * `window.nostr` bridge — to sign? ONLY NIP-07 does. Local and
   * NSecBunker sign in any context (service worker, extension page),
   * so they never need a tab.
   *
   * This is WHY the capture→publish flow routes signing back through the
   * source tab: it is a NIP-07-only requirement, not a general one.
   * Callers must gate tab-routing on this — routing a Local/NSecBunker
   * sign through a tab (or failing for lack of one) is a bug, and breaks
   * publishing captures that have no live web page (imported EPUB
   * chapters, transcript imports, PDFs, portal reconstructions).
   */
  methodRequiresPageContext: (method) => method === 'nip07',

  isConfigured: async () => {
    const prefs = await Storage.get('preferences', {});
    return prefs && prefs.signing_method_configured === true;
  },

  /**
   * Probe each method's availability without changing the user's selection.
   * Useful for the Signing tab status indicators.
   */
  probe: async () => {
    const out = { local: false, nip07: false, nsecbunker: false };
    try {
      const id = await Storage.primaryIdentity.get();
      out.local = !!(id && id.privateKey);
    } catch (_) { /* ignore */ }
    if (_nip07Client && typeof _nip07Client.probe === 'function') {
      try { out.nip07 = !!(await _nip07Client.probe()); } catch (_) { /* ignore */ }
    }
    try {
      // NSecBunker probe is intentionally lazy — we don't auto-connect
      // here, just report whether a URL is configured. Real connection
      // happens in `signEvent` / Test connection.
      const prefs = await Storage.get('preferences', {});
      out.nsecbunker = !!(prefs && prefs.nsecbunker_url);
    } catch (_) { /* ignore */ }
    return out;
  },

  /** Resolve hex pubkey for the user's currently selected method. */
  getPublicKey: async () => {
    const method = await Signer.getMethod();
    if (method === 'local') {
      const id = await Storage.primaryIdentity.get();
      if (!id || !id.pubkey) {
        throw new Error('No local identity. Generate or import a key in Settings → Signing.');
      }
      return id.pubkey;
    }
    if (method === 'nip07') {
      if (!_nip07Client) {
        // Only the content script ever configures a nip07Client, so
        // every extension page (portal, network, options) lands here
        // under NIP-07. Say what works instead of "not available"
        // (Option C, NIP07_IDENTITY_KICKOFF ratified 2026-08-11).
        throw new Error(
          'NIP-07 signing works only from a captured web page (the signer '
          + 'extension lives in the tab). Publish this from the reader after a '
          + 'capture, or switch Settings → Signing to Local.');
      }
      return await _nip07Client.getPublicKey();
    }
    if (method === 'nsecbunker') {
      await ensureBunkerConnection();
      if (typeof _bunkerClient.getPublicKey === 'function') {
        return await _bunkerClient.getPublicKey();
      }
      throw new Error('NSecBunker client missing getPublicKey');
    }
    throw new Error('Unknown signing method: ' + method);
  },

  /** Sign an unsigned NOSTR event. Returns the signed event. */
  signEvent: async (event, expectedMethod = null) => {
    const method = await Signer.getMethod();
    if (expectedMethod && expectedMethod !== method) throw new Error('Signing method changed. Review publication again.');
    if (isRetiredKind(event.kind)) throw new Error('Signatures for retired event kinds are disabled.');
    const pubkey = event.pubkey || await Signer.getPublicKey();
    const unsigned = { ...event, pubkey };
    if (method === 'local') return signLocalEvent(unsigned);
    const signed = await signUsing(method, structuredClone(unsigned));
    if (await Signer.getMethod() !== method) throw new Error('Signing method changed. Review publication again.');
    return verifySignedPayload(unsigned, signed);
  },

  isReady: async () => {
    const method = await Signer.getMethod();
    if (method === 'local') {
      const id = await Storage.primaryIdentity.get();
      return !!(id && id.privateKey);
    }
    if (method === 'nip07') {
      if (!_nip07Client) return false;
      try { return !!(await _nip07Client.probe()); }
      catch (_) { return false; }
    }
    if (method === 'nsecbunker') {
      const prefs = await Storage.get('preferences', {});
      return !!(prefs && prefs.nsecbunker_url);
    }
    return false;
  }

  // RETIRED 2026-08-09 (T3, ratified): `recordSigningState` had zero
  // callers. It wrote `xr_signing_state` for a popup badge removed in
  // 2026-06, and content/index.js:218-231 has its own private writer
  // that is the live one (8 call sites). Two documented writers for one
  // key, one of them dead. The key itself is untouched — still written
  // by the content script, still read by options/index.js, still in
  // WORKSPACE_KEEP_KEYS.
};

async function ensureBunkerConnection() {
  const { nsecbunker_url: url } = await Storage.getStrict('preferences', {});
  if (_bunkerClient.url && _bunkerClient.url !== url) {
    _bunkerClient.disconnect();
    _bunkerClient.url = null;
    throw new Error('NSecBunker endpoint changed. Review signing settings and try again.');
  }
  if (!_bunkerClient.connected) await _bunkerClient.connect(url);
}

async function signUsing(method, event) {
  if (method === 'nip07') {
    if (_nip07Client) {
      return await _nip07Client.signEvent(event);
    }
    if (_signRequestForwarder) {
      return await _signRequestForwarder({ type: 'xray:sign', event });
    }
    throw new Error(
      'NIP-07 signing works only from a captured web page (the signer '
      + 'extension lives in the tab). Publish this from the reader after a '
      + 'capture, or switch Settings → Signing to Local.');
  }

  if (method === 'nsecbunker') {
    await ensureBunkerConnection();
    // Existing signature: signEvent(event, publicationId). Pass null
    // since the user's primary identity has no publicationId.
    return await _bunkerClient.signEvent(event, null);
  }

  throw new Error('Unknown signing method: ' + method);
}
