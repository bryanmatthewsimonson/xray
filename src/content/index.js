// Content-script bundle entry. esbuild wraps this (and every file it
// transitively imports) into a single IIFE loaded into every tab's
// isolated world per manifest.content_scripts.
//
// Part of the v4.2 parity push — see roadmap: #20.

import { CONFIG, applyConfigOverrides } from '../shared/config.js';
import { Utils } from '../shared/utils.js';
import { Storage } from '../shared/storage.js';
import { Signer } from '../shared/signer.js';
import { NIP07Client } from './nip07-client.js';
import { installBufferListener, configureInterceptor } from '../shared/api-hook-buffer.js';
import { loadFlags, isEnabled } from '../shared/metadata/feature-flags.js';
import { recordSigningState } from './signing-state.js';
import { bootOverlay, capturePage, overlayAddNote } from './overlay-boot.js';
import { documentIdentifiers } from '../shared/platforms/scholar-meta.js';

async function init() {
    // Read preferences ONCE per tab (Storage.initialize() runs in the
    // background worker on install/startup so every web tab does not
    // deserialize platform_accounts or re-run migrations).
    let prefs = {};
    try {
        prefs = (await Storage.get('preferences', {})) || {};
        if (typeof prefs.debug === 'boolean') Utils.setDebug(prefs.debug);
        if (prefs.config_overrides) applyConfigOverrides(prefs.config_overrides);
    } catch (_) { /* preferences may not exist on first run */ }

    Utils.log('Starting X-Ray content script v' + CONFIG.version);

    // Phase 8c/8d — Wire the MAIN-world api-interceptor on platforms
    // where structured extraction needs API responses we missed.
    // The interceptor itself is loaded by a manifest content_script
    // at document_start (so it's in place before page JS fires);
    // here we install our buffer listener and configure which
    // request patterns to capture.
    const host = window.location.hostname;
    if (/(?:^|\.)instagram\.com$/i.test(host)) {
        installBufferListener();
        configureInterceptor([
            { urlIncludes: 'graphql' },
            { urlIncludes: '/api/v1/media/' }
        ]);
    } else if (/(?:^|\.)(?:facebook|fb)\.com$/i.test(host)) {
        installBufferListener();
        configureInterceptor([
            { urlIncludes: 'graphql' }
        ]);
    } else if (/(?:^|\.)youtube\.com$/i.test(host)) {
        installBufferListener();
        configureInterceptor([
            { urlIncludes: '/youtubei/v1/next' }
        ]);
    }

    // No keystore here (THREAT_MODEL G10, closed 2026-09-24): this
    // script runs on every web page and never signs with entity keys.

    // Wire the Signer façade to this context's NIP-07 client. Local and
    // NSecBunker work without injection.
    Signer.configure({ nip07Client: NIP07Client });

    // Resolve signing status from the already-loaded preferences without
    // opening eager NSecBunker WebSockets in every open browser tab.
    const method = (typeof prefs.signing_method === 'string' && prefs.signing_method) || 'local';
    const configured = prefs.signing_method_configured === true;

    if (!configured) {
        Utils.log('Signing method not yet configured by user');
        recordSigningState('unconfigured');
        NIP07Client.probe().catch(() => { /* ignore */ });
    } else if (method === 'local') {
        const id = await Storage.primaryIdentity.get();
        if (id && id.privateKey) {
            Utils.log('Local signing identity ready:', id.npub);
            recordSigningState('local', id.pubkey);
        } else {
            recordSigningState('local-missing');
            Utils.log('Local signing selected but no key present. Open Settings → Signing.');
        }
    } else if (method === 'nip07') {
        const nip07Available = await NIP07Client.probe();
        if (nip07Available) {
            Utils.log('NIP-07 extension detected');
            try {
                const pubkey = await NIP07Client.getPublicKey();
                recordSigningState('nip07', pubkey);
            } catch (_) {
                recordSigningState('nip07');
            }
        } else {
            recordSigningState('nip07-missing');
            Utils.log('NIP-07 selected but no provider. Install nos2x / Alby or switch method.');
        }
    } else if (method === 'nsecbunker') {
        // Connect lazily when signing is actually invoked instead of holding
        // an open bunker WebSocket in every browser tab.
        recordSigningState(prefs.nsecbunker_url ? 'nsecbunker' : 'nsecbunker-missing');
    }

    Utils.log('Initialization complete');
    bootOverlay();

    // Phase 27 K.4 — the automation capture marker. A driving agent
    // (the xray-capture skill) can neither reach extension pages nor
    // fire the command shortcut through the browser connector, so
    // NAVIGATION is its only verb: opening `<url>#xray:capture`
    // triggers the same capture the toolbar button would. Flag-gated,
    // default OFF (Options → Advanced → Capture automation). The
    // marker is navigation plumbing, not page identity — it is
    // stripped before capture (the URL normalizer would drop it from
    // stored URLs regardless), and the outcome is stamped on the DOM
    // (`data-xray-captured`) so the driver can verify from ordinary
    // page context. Captures the page, nothing more.
    await maybeAutomationCapture();
    // A hash-only navigation (same page, marker appended) does NOT
    // re-run init — the driver's capture would silently no-op. Listen
    // so the marker works from an already-loaded page too.
    window.addEventListener('hashchange', () => {
        maybeAutomationCapture().catch((err) =>
            Utils.error('Automation capture marker failed:', err));
    });
}

/**
 * The `#xray:capture` automation marker (Phase 27 K.4). Flag-gated,
 * default OFF. Triggers the same capture the toolbar button does, and
 * stamps the outcome on the DOM so a driving agent can verify from
 * ordinary page context.
 */
async function maybeAutomationCapture() {
    if (window.location.hash !== '#xray:capture') return;
    try {
        await loadFlags();
        if (!isEnabled('captureAutomation')) {
            document.documentElement.dataset.xrayCaptured = 'flag-off';
            Utils.log('#xray:capture marker present but captureAutomation is off');
            return;
        }
        stripCaptureMarker();
        // Give late-loading pages the settle time a human clicking the
        // toolbar would naturally allow.
        setTimeout(() => {
            try {
                capturePage();
                document.documentElement.dataset.xrayCaptured = 'ok';
            } catch (err) {
                document.documentElement.dataset.xrayCaptured = 'error';
                Utils.error('Automation capture failed:', err);
            }
        }, 1500);
    } catch (err) {
        document.documentElement.dataset.xrayCaptured = 'error';
        Utils.error('Automation capture marker failed:', err);
    }
}

/**
 * Drop the marker from the address bar. Cosmetic ONLY — the URL
 * normalizer strips fragments from stored URLs regardless — so it must
 * never block the capture it precedes. The URL is rebuilt ABSOLUTE
 * from the origin: a relative argument resolves against the document's
 * base URI, and a page whose `<base href>` points at another host
 * (archive.is serves content under a randomized subdomain) makes
 * replaceState throw SecurityError — which previously aborted the
 * whole capture.
 */
function stripCaptureMarker() {
    try {
        history.replaceState(null, '',
            window.location.origin + window.location.pathname + window.location.search);
    } catch (err) {
        Utils.log('Capture marker left in the address bar (harmless):', err && err.message);
    }
}

// Wire message handler for background-service-worker commands.
// The background worker dispatches:
//   { type: 'xray:capture' }            — capture this page and open the reader
//   { type: 'xray:capture:transcribe' } — capture + transcribe media
//   { type: 'xray:overlay:addNote' }    — add a local note to selection / timestamp
//   { type: 'xray:sign', event }        — sign an unsigned event via NIP-07.
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        try {
            switch (msg && msg.type) {
                case 'xray:capture':
                    capturePage();
                    sendResponse({ ok: true });
                    break;
                case 'xray:capture:transcribe':
                    capturePage({ transcribe: true });
                    sendResponse({ ok: true });
                    break;
                case 'xray:overlay:pageIdentifiers':
                    sendResponse({ ok: true, url: location.href, hints: documentIdentifiers(document) });
                    break;
                case 'xray:overlay:addNote':
                    overlayAddNote();
                    sendResponse({ ok: true });
                    break;
                case 'xray:getPubkey':
                    Signer.getPublicKey()
                        .then((pubkey) => sendResponse({ ok: true, pubkey }))
                        .catch((err) => sendResponse({ ok: false, error: err && err.message }));
                    return true;
                case 'xray:sign':
                    Signer.signEvent(msg.event, 'nip07')
                        .then((signed) => sendResponse({ ok: true, event: signed }))
                        .catch((err) => sendResponse({ ok: false, error: err && err.message }));
                    return true; // keep channel open for the async response
                default:
                    sendResponse({ ok: false, error: 'unknown message type' });
            }
        } catch (e) {
            Utils.error('onMessage handler failed:', e);
            sendResponse({ ok: false, error: e && e.message });
        }
        return true;
    });
}

// Wait for DOM to be ready.
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
