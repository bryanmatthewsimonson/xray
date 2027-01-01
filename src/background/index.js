// X-Ray background service worker (MV3) — bundle entry.
//
// Phase 0 responsibilities:
//   - Register context-menu items on install/update.
//   - Forward context-menu clicks to the content script in the active tab.
//   - Toolbar-icon click → `xray:capture` to the active tab (mirrors the
//     keyboard shortcut): capture the page and open it in the reader. On
//     non-injectable pages the click falls back to opening the options
//     page so it's never a silent no-op.
//   - Bridge xray:notify → chrome.notifications.
//   - Handle the keyboard-shortcut `command` (`Ctrl/Cmd+Shift+X`) by
//     capturing the active tab.
//   - **Publish signed events to NOSTR relays** on behalf of the content
//     script. Moving the WebSocket pool here matters because:
//       (a) relay connections survive tab navigations and can be kept
//           warm across publishes;
//       (b) the SW is not subject to page CSP, so relay connections work
//           on Facebook / Instagram / TikTok / YouTube where the page's
//           `connect-src` policy would block them from content scripts.
//
// Phase 1 (real crypto) and Phase 2 (capture parity) add more shared
// imports. Phase 3+ moves query subscriptions here alongside publish.

import { requirePublicSharing } from '../shared/sharing-profile.js';
import { Utils } from '../shared/utils.js';
import { Storage } from '../shared/storage.js';
import { NostrClient } from '../shared/nostr-client.js';
import { EventBuilder } from '../shared/event-builder.js';
import { fetchSubstackPost, fetchSubstackComments } from '../shared/platforms/substack-api.js';
import { handleScreenshotCapture } from '../shared/screenshot.js';
import { runAuditModulePass, getLlmConfig, runLensPass, getLensConfig, getCorpusConfig, runExtractPass, runVisionPass, getVisionConfig } from '../shared/llm-client.js';
import { respondLlmJob, fromExtensionPage } from './llm-jobs.js';
import { respondBlossom } from './blossom-handlers.js';
import { respondJev } from './jev-handlers.js';
import { respondRag } from './rag-handlers.js';
import { respondVault, initVaultBackground } from './vault-handlers.js';
initVaultBackground();
import { respondLlmModels } from './llm-models.js';
import { handleOverlayMessage, openPageResearch } from './overlay.js';
import { registerCoverageRefresh } from './overlay-coverage.js';
import { putSessionArticle } from '../shared/session-articles.js';
import { getSourceDocument } from '../shared/archive-cache.js';
import { MAX_EXTRACT_BYTES, MAX_EXTRACT_PAGES } from '../shared/llm-extract-prompts.js';
import { prepareImageForVision, decodeDataUrl, blockedImageUrl } from '../shared/vision-image.js';
import { pdfDocumentUrl } from '../shared/pdf-detect.js';
import { crossrefRequestFor, mapCrossrefWork } from '../shared/crossref.js';
import { lookupPodcastIdentity } from '../shared/podcast-identity.js';
import { buildArchiveReconstructFilters, pickReconstructedArticle, mergeRelayQueryResponses } from '../shared/context/relay-pull.js';
import { isRetiredKind } from '../shared/nostr-events.js';
import { Signer, verifySignedPayload } from '../shared/signer.js';
import { loadFlags, isEnabled } from '../shared/metadata/feature-flags.js';
import { publishConfirmed, IDENTITY_KINDS } from '../shared/confirmed-publish.js';
import { gatePublish } from '../shared/publish-gate.js';
import { respondCompare } from './compare-handlers.js';
import { onDemandEnabled } from '../shared/native-companion.js';
import { getTranscribeConfig, getTranscriberPort, pingTranscriber, startTranscription, getJobStatus, draftClaimCandidates } from '../shared/transcriber-client.js';
import { startDirectTranscription, getDirectJobStatus, resolveTranscribeRoute, DIRECT_ENGINE_ID } from '../shared/direct-transcribe.js';
import { transcribeDirectDeepgram, DEEPGRAM_ENGINE_ID } from '../shared/direct-transcribe-deepgram.js';

// Pull the debug preference on SW startup. MV3 service workers sleep
// and wake, so this runs each time the SW reloads. A chrome.storage
// onChanged listener below keeps it current across changes.
(function applyDebugPreference() {
    try {
        chrome.storage.local.get(['preferences'], (res) => {
            const raw = res && res.preferences;
            const prefs = typeof raw === 'string' ? safeParse(raw) : (raw || {});
            if (prefs && typeof prefs.debug === 'boolean') Utils.setDebug(prefs.debug);
        });
    } catch (_) { /* best-effort */ }
})();

// NIP-42 AUTH responder: when a relay challenges with `["AUTH", challenge]`,
// sign a kind-22242 ephemeral auth event with the active non-tab signer
// (Local or NSecBunker). NIP-07 requires a web tab, so it gracefully skips.
NostrClient.setAuthSigner(async (relayUrl, challenge) => {
    const method = await Signer.getMethod();
    if (Signer.methodRequiresPageContext(method)) return null;
    const pubkey = await Signer.getPublicKey();
    const unsigned = EventBuilder.buildAuthEvent(relayUrl, challenge, pubkey);
    return await Signer.signEvent(unsigned);
});

chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.preferences) {
        const raw = changes.preferences.newValue;
        const prefs = typeof raw === 'string' ? safeParse(raw) : (raw || {});
        if (prefs && typeof prefs.debug === 'boolean') Utils.setDebug(prefs.debug);
    }
    // Flag flips rebuild the context menus so flag-gated surfaces
    // (the Network page) appear/disappear without an extension reload.
    if (changes['xray:flags']) {
        try { registerContextMenus(); } catch (_) { /* best-effort */ }
    }
});

function safeParse(s) { try { return JSON.parse(s); } catch (_) { return null; } }

const MENU_IDS = {
    PAGE_RESEARCH: 'xray:page-research',
    OPEN_CAPTURE: 'xray:open-capture',
    TRANSCRIBE_CAPTURE: 'xray:transcribe-capture',
    OPEN_ENTITIES: 'xray:open-entities',
    OPEN_PORTAL: 'xray:open-portal',
    OPEN_LIBRARY: 'xray:open-library',
    OPEN_NETWORK: 'xray:open-network',
    OPEN_PDF: 'xray:open-pdf',
    OPEN_SETTINGS: 'xray:open-settings',
    CAPTURE_TIPS: 'xray:capture-tips'
};

const CAPTURE_TIPS_URL = 'https://github.com/bryanmatthewsimonson/xray/blob/main/docs/CAPTURE_GUIDE.md';

// ------------------------------------------------------------------
// Context menus
// ------------------------------------------------------------------

async function registerContextMenus() {
    // Keep toolbar capture intact. Rebuild gated actions on install,
    // startup and flag changes.
    let networkOn = false;
    let researchOn = false;
    let transcribeOn = false;
    try {
        await loadFlags();
        networkOn = isEnabled('networkPage');
        researchOn = isEnabled('inlineOverlay') && isEnabled('networkOverlay');
        transcribeOn = isEnabled('localTranscription');
    } catch (_) { /* default off */ }
    chrome.contextMenus.removeAll(() => {
        chrome.contextMenus.create({
            id: MENU_IDS.OPEN_CAPTURE,
            title: 'Capture this page with X-Ray',
            contexts: ['page', 'action']
        });
        if (transcribeOn) {
            // Any https page. `page` context, not `action` —
            // documentUrlPatterns is unreliable on the action context.
            // SPA navigation is fine: matching happens at menu-open time
            // against the frame's current URL.
            // NEUTRAL title: the engine (local WhisperX vs a cloud
            // provider) is companion-side config; the best-effort ping
            // below names it when the service is up. Never say
            // "locally" unless that's what will actually happen.
            chrome.contextMenus.create({
                id: MENU_IDS.TRANSCRIBE_CAPTURE,
                title: 'Capture & transcribe with X-Ray',
                contexts: ['page'],
                documentUrlPatterns: [
                    // Any https page: the companion hands the URL to
                    // yt-dlp, which resolves page URLs, embedded players
                    // and direct media files alike. https only — the
                    // companion admits nothing else. A page with no
                    // media fails the job with a named error, which is
                    // cheaper than hiding the item on the long-tail
                    // sites this exists for.
                    'https://*/*'
                ]
            });
            refreshTranscribeMenuTitle();
        }
        const pages = [
            [MENU_IDS.OPEN_ENTITIES, 'Open Entity Browser'],
            [MENU_IDS.OPEN_LIBRARY, 'Open Research Library'],
            [MENU_IDS.OPEN_PORTAL, 'Open My Archive']
        ];
        if (researchOn) pages.unshift([MENU_IDS.PAGE_RESEARCH, 'Review page research']);
        if (networkOn) pages.push([MENU_IDS.OPEN_NETWORK, 'Open Network']);
        for (const [id, title] of pages) {
            chrome.contextMenus.create({ id, title, contexts: ['action'] });
        }
        chrome.contextMenus.create({
            id: MENU_IDS.OPEN_PDF,
            title: 'Open a PDF by URL…',
            contexts: ['action']
        });
        chrome.contextMenus.create({
            id: MENU_IDS.OPEN_SETTINGS,
            title: 'Settings…',
            contexts: ['action']
        });
        chrome.contextMenus.create({
            id: 'xray:separator-1',
            type: 'separator',
            contexts: ['action']
        });
        chrome.contextMenus.create({
            id: MENU_IDS.CAPTURE_TIPS,
            title: 'Capture tips (Instagram, Facebook, …)',
            contexts: ['action']
        });
    });
}

/**
 * Best-effort: name the actual transcription engine in the context-menu
 * title once the companion answers /health. Fire-and-forget with a
 * short timeout — the SW registration path must never wait on a
 * socket, and an unreachable service just leaves the neutral title.
 */
function refreshTranscribeMenuTitle() {
    (async () => {
        if (await onDemandEnabled()) return; // startup must not launch the companion
        const port = await getTranscriberPort();
        const resp = await pingTranscriber({ port });
        if (!resp || !resp.ok) return;
        const provider = String((resp.health && resp.health.provider) || 'local').toLowerCase();
        const title = provider === 'assemblyai' ? 'Capture & transcribe via AssemblyAI with X-Ray'
            : provider === 'deepgram' ? 'Capture & transcribe via Deepgram with X-Ray'
            : 'Capture & transcribe locally with X-Ray';
        chrome.contextMenus.update(MENU_IDS.TRANSCRIBE_CAPTURE, { title }, () => {
            void chrome.runtime.lastError; // menu may be gone (flag flipped) — fine
        });
    })().catch(() => { /* best-effort only */ });
}

/**
 * Open the entity browser. Three openers, in preference order:
 *   1. browser.sidebarAction.toggle()   — Firefox sidebar (MV3)
 *   2. chrome.sidePanel.open()          — Chrome / Edge / Brave
 *   3. tabs.create()                    — last-resort tab
 * Both panel APIs require a user gesture; the menu/icon click qualifies.
 */
async function openEntityBrowser() {
    try {
        if (typeof browser !== 'undefined' && browser.sidebarAction && browser.sidebarAction.toggle) {
            await browser.sidebarAction.toggle();
            return;
        }
        if (chrome.sidePanel && chrome.sidePanel.open) {
            const win = await new Promise((resolve) => chrome.windows.getCurrent(resolve));
            await chrome.sidePanel.open({ windowId: win.id });
            return;
        }
    } catch (err) {
        console.warn('[X-Ray] entity-browser open failed:', err);
    }
    chrome.tabs.create({ url: chrome.runtime.getURL('src/sidepanel/index.html') });
}

/**
 * Open the "My Archive" portal (Phase 12) — a full-tab extension page,
 * same pattern as the reader: no manifest entry needed.
 */
function openPortal() {
    chrome.tabs.create({ url: chrome.runtime.getURL('src/portal/index.html') });
}

/**
 * Open the Network page (Phase 25) — a full-tab extension page, same
 * pattern as the portal. The surface is flag-gated (`networkPage`);
 * the page itself shows an enable hint when opened with the flag off.
 */
function openNetwork() {
    chrome.tabs.create({ url: chrome.runtime.getURL('src/network/index.html') });
}

/**
 * Capture the active tab and open it in the reader. If the content
 * script isn't loaded, the tab may be a PDF (browsers never inject
 * content scripts into their PDF viewers — Phase 18 C3): route those
 * to the reader's PDF capture path. Anything else (chrome://, file://,
 * extension pages, the WebStore…) falls back to opening the options
 * page so the icon click is never a no-op the user can't recover from.
 */
function captureActiveTab() {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tab = tabs && tabs[0];
        if (!tab || !tab.id) {
            chrome.runtime.openOptionsPage?.();
            return;
        }
        chrome.tabs.sendMessage(tab.id, { type: 'xray:capture' })
            .catch((err) => routeCaptureFallback(tab, err));
    });
}

/**
 * Shared fallback when the content script is unreachable: PDF tabs
 * route to the reader's PDF path — http(s) documents via ?pdf=<url>,
 * local file:// PDFs via the ?pdf=import picker (the reader can't
 * fetch file: URLs, but the user can hand it the file). Everything
 * else opens Settings so the action is never a silent no-op. Used by
 * the toolbar/keyboard path AND the context-menu capture item — the
 * menu used to dead-end PDF tabs at the options page.
 */
async function routeCaptureFallback(tab, err) {
    const url = (tab && tab.url) || '';
    const pdfUrl = pdfDocumentUrl(url) || await sniffPdfUrl(url);
    if (pdfUrl) {
        openPdfReader(pdfUrl);
        return;
    }
    if (isLocalPdfUrl(url)) {
        chrome.tabs.create({
            url: chrome.runtime.getURL('src/reader/index.html') + '?pdf=import'
        });
        return;
    }
    console.warn('[X-Ray] xray:capture delivery failed, opening Settings:', err && err.message);
    // Settings opening with no explanation reads as a broken click — this
    // is the common case (a tab that predates the extension load, or an
    // origin that blocks content scripts, e.g. the Chrome Web Store or a
    // chrome:// page), not a PDF. Name the real cause and the remedy so
    // the user isn't left guessing why the toolbar/context-menu capture
    // silently redirected them. Both context-menu items ("Capture" and
    // "Capture & transcribe") and the toolbar/keyboard path share this
    // fallback, so one fix covers all of them.
    try {
        chrome.notifications.create({
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
            title: 'X-Ray — Could not capture this page',
            message: "X-Ray couldn't reach this page — it may predate the extension load or "
                + 'block extensions. Reload the page and try again.'
        });
    } catch (_) { /* notifications permission may be declined */ }
    chrome.runtime.openOptionsPage?.();
}

/** A locally-opened PDF tab (file://…/doc.pdf). */
function isLocalPdfUrl(url) {
    try {
        const u = new URL(String(url || ''));
        return u.protocol === 'file:' && /\.pdf$/i.test(u.pathname);
    } catch (_) {
        return false;
    }
}

/** Open the reader on its PDF capture path (Phase 18 C3). */
function openPdfReader(pdfUrl) {
    chrome.tabs.create({
        url: chrome.runtime.getURL('src/reader/index.html') + '?pdf=' + encodeURIComponent(pdfUrl)
    });
}

/**
 * Open the reader's "Open a PDF by URL" landing (`?pdf=open`) — the
 * toolbar-menu entry so a remote PDF can be read without first landing
 * on its tab. The landing hands the pasted URL to the same `?pdf=<url>`
 * path openPdfReader uses.
 */
function openPdfEntry() {
    chrome.tabs.create({
        url: chrome.runtime.getURL('src/reader/index.html') + '?pdf=open'
    });
}

/**
 * Content-Type sniff for PDF URLs without a .pdf extension. HEAD only,
 * http(s) only, best-effort — a blocked or failing HEAD just means "not
 * provably a PDF" and the caller falls through to Settings.
 */
const SNIFF_TIMEOUT_MS = 5000;
async function sniffPdfUrl(url) {
    if (!/^https?:/i.test(url || '')) return null;
    try {
        // Bounded: without a timeout an unresponsive server left the
        // toolbar click/shortcut hanging silently for the platform's
        // full network timeout before anything opened.
        let resp = await fetch(url, {
            method: 'HEAD', credentials: 'include',
            signal: AbortSignal.timeout(SNIFF_TIMEOUT_MS)
        });
        if (!resp.ok) {
            // Some servers reject HEAD (405); a 1-byte ranged GET gets
            // the same headers without pulling the document.
            resp = await fetch(url, {
                method: 'GET', credentials: 'include',
                headers: { Range: 'bytes=0-0' },
                signal: AbortSignal.timeout(SNIFF_TIMEOUT_MS)
            });
            try { resp.body && resp.body.cancel(); } catch (_) { /* headers suffice */ }
            if (!resp.ok) return null;
        }
        const type = (resp.headers.get('content-type') || '').toLowerCase();
        return type.includes('application/pdf') ? url : null;
    } catch (_) {
        return null;
    }
}

function onLifecycleBoot() { Storage.initialize().catch((err) => Utils.error('Storage.initialize failed:', err)); registerContextMenus(); }
chrome.runtime.onInstalled.addListener(({ reason }) => {
    onLifecycleBoot();
    if (reason === 'install') {
        chrome.tabs.create({ url: chrome.runtime.getURL('src/options/options.html#setup') });
    }
});
chrome.runtime.onStartup?.addListener(onLifecycleBoot);
registerCoverageRefresh();

chrome.contextMenus.onClicked.addListener((info, tab) => {
    // Settings / Entity Browser / Capture tips don't need an active tab —
    // they target the extension itself.
    if (info.menuItemId === MENU_IDS.OPEN_SETTINGS) {
        chrome.runtime.openOptionsPage?.();
        return;
    }
    if (info.menuItemId === MENU_IDS.OPEN_ENTITIES) {
        openEntityBrowser();
        return;
    }
    if (info.menuItemId === MENU_IDS.OPEN_LIBRARY) {
        chrome.tabs.create({ url: chrome.runtime.getURL('src/library/index.html') });
        return;
    }
    if (info.menuItemId === MENU_IDS.OPEN_PORTAL) {
        openPortal();
        return;
    }
    if (info.menuItemId === MENU_IDS.OPEN_NETWORK) {
        openNetwork();
        return;
    }
    if (info.menuItemId === MENU_IDS.OPEN_PDF) {
        openPdfEntry();
        return;
    }
    if (info.menuItemId === MENU_IDS.CAPTURE_TIPS) {
        chrome.tabs.create({ url: CAPTURE_TIPS_URL });
        return;
    }

    if (!tab || !tab.id) return;

    if (info.menuItemId === MENU_IDS.PAGE_RESEARCH) {
        openPageResearch(tab).catch(() => {});
        return;
    }

    const messageForMenuId = {
        [MENU_IDS.OPEN_CAPTURE]: { type: 'xray:capture' },
        [MENU_IDS.TRANSCRIBE_CAPTURE]: { type: 'xray:capture:transcribe' }
    };

    const message = messageForMenuId[info.menuItemId];
    if (!message) return;

    chrome.tabs.sendMessage(tab.id, message).catch(err => {
        // Content script may not be loaded on this page (e.g. chrome://
        // URLs — or a PDF tab, which routes to the PDF reader exactly
        // like the toolbar path instead of dead-ending at Settings).
        console.warn('[X-Ray] Failed to deliver context-menu command:', err);
        if (message.type === 'xray:capture' || message.type === 'xray:capture:transcribe') {
            // Same fallback for both menu items. TRANSCRIBE_CAPTURE's
            // documentUrlPatterns (`https://*/*`) now matches PDF tabs
            // and any other https page a content script can't reach
            // (e.g. a browser-blocked origin like the Web Store) — a
            // regression review found the old branch here just told the
            // user to "reload the page and try again", which can never
            // work on either: browsers never inject content scripts into
            // their native PDF viewer, and a policy-blocked origin stays
            // blocked after a reload. routeCaptureFallback already
            // solves exactly this for the plain capture item (PDF →
            // reader's PDF capture path; local file PDF → the import
            // picker; anything else → Settings, a visible landing rather
            // than a silent no-op) — reusing it here means a PDF capture
            // still lands somewhere useful, and the Media & source
            // modal's "Transcribe from source" escape hatch (offered on
            // every capture) is reachable from there for anything that
            // does turn out to have fetchable media.
            routeCaptureFallback(tab, err);
        }
    });
});

// ------------------------------------------------------------------
// Toolbar-icon click — capture the active tab and open the reader (no popup).
// ------------------------------------------------------------------
chrome.action?.onClicked.addListener(captureActiveTab);

// ------------------------------------------------------------------
// Message routing between popup / content / worker
// ------------------------------------------------------------------

const publishThroughPool = NostrClient.publishToRelays;
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || !message.type) {
        sendResponse({ ok: false, error: 'missing message type' });
        return false;
    }

    // FAB / context-menu shortcuts that target the extension itself.
    // No tab routing needed; the SW just opens the relevant surface.
    if (message.type === 'xray:openEntities') {
        openEntityBrowser();
        sendResponse({ ok: true });
        return false;
    }
    if (message.type === 'xray:openPortal') {
        openPortal();
        sendResponse({ ok: true });
        return false;
    }
    if (message.type === 'xray:openNetwork') {
        openNetwork();
        sendResponse({ ok: true });
        return false;
    }
    if (message.type === 'xray:openCaptureTips') {
        chrome.tabs.create({ url: CAPTURE_TIPS_URL });
        sendResponse({ ok: true });
        return false;
    }

    // Forwarders — historically used by the popup. Kept because the
    // options page also forwards a couple of things into the active tab.
    if (message.type?.startsWith('xray:forward:')) {
        const forwarded = { ...message, type: message.type.slice('xray:forward:'.length) };
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            const tab = tabs && tabs[0];
            if (!tab || !tab.id) {
                sendResponse({ ok: false, error: 'no active tab' });
                return;
            }
            chrome.tabs.sendMessage(tab.id, forwarded)
                .then(resp => sendResponse({ ok: true, resp }))
                .catch(err => sendResponse({ ok: false, error: err && err.message }));
        });
        return true; // async sendResponse
    }

    // Content script → worker: open the reader page in a new tab,
    // with the extracted article pre-loaded via session storage.
    // Content script → worker: the tab is a PDF viewer that hosts
    // content scripts (Edge — Chrome and Firefox never inject there,
    // and their PDF tabs arrive via the sendMessage-failure fallback
    // instead). Route to the reader's PDF path, same as that fallback.
    if (message.type === 'xray:pdf:open') {
        let pdfUrl = pdfDocumentUrl(message.url);
        if (!pdfUrl) {
            // Suffix-less document URLs (arxiv.org/pdf/<id>): the viewer
            // itself proves the content type — no sniff needed. Fragments
            // are viewer instructions, never identity.
            try {
                const u = new URL(String(message.url || ''));
                if (u.protocol === 'https:' || u.protocol === 'http:') {
                    u.hash = '';
                    pdfUrl = u.href;
                }
            } catch (_) { /* falls through */ }
        }
        if (pdfUrl) openPdfReader(pdfUrl);
        else chrome.runtime.openOptionsPage?.();
        sendResponse({ ok: !!pdfUrl });
        return false;
    }

    if (message.type === 'xray:reader:open') {
        const { id, article } = message;
        if (!id || !article) {
            sendResponse({ ok: false, error: 'missing id or article' });
            return false;
        }
        // Track the source tab so the reader's publish flow can route
        // NIP-07 signing back through a tab that has the content script
        // + MAIN-world bridge loaded. ONLY a genuine web-page sender (the
        // content script's openReader) qualifies: an extension-page opener
        // (the portal — "Open in reader", transcript/book import, case
        // view) has no NIP-07 bridge, so recording its tab id would make
        // the publish flow try to sign through a page that can't, failing
        // with "Source tab unreachable". Those opens are tabless — the SW
        // signs Local/NSecBunker itself; NIP-07 gets a clear switch-to-Local
        // message instead of a misleading tab error.
        const sourceTabId = (!fromExtensionPage(sender) && sender && sender.tab && sender.tab.id != null)
            ? sender.tab.id
            : null;
        // readOnly (Phase 12.7): set by the portal's "Open in reader" —
        // the article is a relay reconstruction for VIEWING, and the
        // reader must not let it touch the local archive cache.
        // transcribe (local transcription): set by the "Capture &
        // transcribe locally" path — the reader starts the companion job
        // on load. Lives HERE beside the article (the readOnly pattern),
        // never ON it, so it can't leak into archive rows and re-fire.
        const record = {
            article,
            sourceTabId,
            createdAt: Date.now(),
            readOnly: !!message.readOnly,
            transcribe: !!message.transcribe
        };
        const area = chrome.storage.session || chrome.storage.local;
        // Quota-evicting write (session-articles.js, field-found
        // 2026-08-25): records were never removed, so a heavy day filled
        // the ~10MB session area and every NEW capture failed to
        // register. The reader still opens on a failed write — the
        // capture is readable, only publish lacks its record — and the
        // reader's own load path says so.
        putSessionArticle(area, 'xray:article:' + id, record).then((put) => {
            if (!put.ok) Utils.error('capture: session record write failed:', put.error);
            else if (put.evicted.length) Utils.log('capture: evicted', put.evicted.length, 'stale session records');
            const url = chrome.runtime.getURL('src/reader/index.html') + '?id=' + encodeURIComponent(id);
            chrome.tabs.create({ url }).then(
                () => sendResponse({ ok: true }),
                (err) => sendResponse({ ok: false, error: err && err.message })
            );
        });
        return true; // async sendResponse
    }

    // Reader page → worker: fetch the NIP-07 pubkey from the source tab.
    // Used to stamp the unsigned event with the correct author before
    // the round-trip sign call.
    if (message.type === 'xray:capture:getPubkey') {
        const id = message.id;
        (async () => {
            const area = chrome.storage.session || chrome.storage.local;
            const record = await new Promise((r) => {
                area.get(['xray:article:' + id], (res) => r(res && res['xray:article:' + id]));
            });
            // Only NIP-07 needs the source tab (its `window.nostr` lives in
            // the page). Local and NSecBunker resolve the pubkey right here
            // in the worker — so tabless captures (PDFs, imported EPUB
            // chapters, transcript imports, portal opens) work regardless of
            // whether a tab id was recorded. A NIP-07 method with no source
            // tab falls through to the façade, which throws the clear
            // "needs a web page — switch to Local" error.
            //
            // A MISSING record reads as "no tab" for the same reason the
            // publish path treats it that way — see handleCapturePublish.
            const sourceTabId = record && record.sourceTabId;
            const method = await Signer.getMethod();
            if (!Signer.methodRequiresPageContext(method) || sourceTabId == null) {
                try {
                    return sendResponse({ ok: true, method, pubkey: await Signer.getPublicKey() });
                } catch (err) {
                    return sendResponse({ ok: false, error: tablessSignError(err) });
                }
            }
            try {
                const resp = await chrome.tabs.sendMessage(sourceTabId, { type: 'xray:getPubkey' });
                if (!resp || !resp.ok) {
                    return sendResponse({ ok: false, error: (resp && resp.error) || 'Source tab refused' });
                }
                sendResponse({ ok: true, method, pubkey: resp.pubkey });
            } catch (err) {
                sendResponse({ ok: false, error: 'Source tab unreachable (likely closed)' });
            }
        })().catch(err => sendResponse({ ok: false, error: err.message }));
        return true;
    }

    if (message.type === 'xray:library:publish') return respondCompare(message, sender, sendResponse, publishThroughPool);
    // Reader page → worker: sign + publish a capture event.
    //
    // Orchestrates:
    //   1. Look up the source tab id from the session-storage record.
    //   2. Ask that tab's content script to sign the event via NIP-07.
    //   3. Publish the signed event through the publish gate (29.1) —
    //      the SW is the publishing context for this flow, so the gate
    //      journals here; the reader's publishOk skips its own journal
    //      write when storeFirstPublish is on.
    //   4. Respond to the reader with the aggregated per-relay results.
    //
    // `ledger` ({model, localId, extra}) and `articleUrl` are optional
    // reader-supplied descriptors the gate journals alongside the
    // signed event so the 29.2 flusher can run the local-model mark on
    // a late confirmation.
    if (message.type === 'xray:capture:publish') {
        const { id, event } = message;
        if (!id || !event) {
            sendResponse({ ok: false, error: 'missing id or event' });
            return false;
        }
        handleCapturePublish(id, event, {
            reviewed: message.reviewed, targets: message.targets,
            ledger: message.ledger || null,
            articleUrl: message.articleUrl || null
        }).then(
            (result) => sendResponse(result),
            (err) => sendResponse({ ok: false, stopRelease: true, error: err && err.message })
        );
        return true; // async sendResponse
    }

    // (`xray:llm:suggest` — the standalone suggestion pass — RETIRED
    // in UA.3: every Suggest surface now rides the ONE article pass
    // (`xray:llm:corpus-map` via shared/article-pass.js), so this
    // message type no longer exists. A stale sender gets the default
    // unhandled-message behavior, never a silent LLM spend.)

    // Reader → worker: LLM extraction assist over an ARCHIVED PDF
    // (Phase 18 C5). The reader sends the source-document HASH, never
    // the bytes — a 50MB PDF through runtime messaging is asking for a
    // dropped channel; the SW reads the same IndexedDB row the reader
    // archived. Returns RAW SPANS: the reader runs the dual-substrate
    // re-grounding (shared/llm-extract.js) where it holds the substrate
    // text, so the SW never decides what counts as verified.
    if (message.type === 'xray:llm:extract') {
        const sourceHash = String(message.sourceHash || '');
        const mode = message.mode === 'transcription' ? 'transcription' : 'structure';
        if (!sourceHash) { sendResponse({ ok: false, error: 'missing sourceHash' }); return false; }
        (async () => {
            try {
                const row = await getSourceDocument(sourceHash);
                const bytes = row && row.bytes;
                if (!bytes || !bytes.byteLength) {
                    sendResponse({ ok: false, error: 'The archived document bytes were not found (they may have been pruned). Re-capture the PDF first.' });
                    return;
                }
                // Anthropic PDF-input caps; chunking would require
                // splitting the PDF (no page-range API parameter) and
                // is a documented deferral — refuse honestly instead.
                if (bytes.byteLength > MAX_EXTRACT_BYTES) {
                    sendResponse({ ok: false, error: `This PDF is ${(bytes.byteLength / 1048576).toFixed(0)}MB — over the ${(MAX_EXTRACT_BYTES / 1048576).toFixed(0)}MB single-request limit for LLM extraction.` });
                    return;
                }
                const pageCount = Number(message.pageCount) || 0;
                if (pageCount > MAX_EXTRACT_PAGES) {
                    sendResponse({ ok: false, error: `This PDF has ${pageCount} pages — over the ${MAX_EXTRACT_PAGES}-page single-request limit for LLM extraction.` });
                    return;
                }
                // Chunked btoa: String.fromCharCode over a whole 30MB
                // buffer blows the argument-count limit.
                const u8 = new Uint8Array(bytes);
                let binary = '';
                const CHUNK = 32768;
                for (let i = 0; i < u8.length; i += CHUNK) {
                    binary += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
                }
                const result = await runExtractPass({ pdfBase64: btoa(binary), mode });
                sendResponse(result);
            } catch (err) {
                sendResponse({ ok: false, error: (err && err.message) || 'LLM extraction failed' });
            }
        })();
        return true; // async
    }

    // (The reader's Quick epistemic audit — the single-shot pass — runs
    // as the `audit-run` LLM job, below with the other jobs.)

    // Reader page → worker: ONE thorough-audit module call. The reader
    // orchestrates eight of these with bounded concurrency
    // (run-orchestrator.js) instead of one long-lived response channel —
    // each message resets the MV3 idle timer and a lost channel costs
    // one retryable module, never the whole paid run (the lens
    // topology, applied to audits).
    if (message.type === 'xray:audit:module') {
        runAuditModulePass(message.request || {}).then(
            (result) => sendResponse(result),
            (err) => sendResponse({ ok: false, error: (err && err.message) || 'Audit module call failed' })
        );
        return true; // async sendResponse
    }

    // Reader page → worker: LLM-assist gating snapshot — whether the flag
    // is on, whether a key is present (NEVER the key value), and the
    // chosen model. The reader uses it to show/enable the Suggest control.
    if (message.type === 'xray:llm:config') {
        getLlmConfig().then(
            (cfg) => sendResponse({ ok: true, ...cfg }),
            () => sendResponse({ ok: false, enabled: false, hasKey: false })
        );
        return true; // async sendResponse
    }

    // Options → worker: the models the saved key's Anthropic account
    // lists that are newer than the built-in roster (the Models API,
    // JOURNAL 2026-09-29). Extension pages only — checked in
    // ./llm-models.js with the LLM-job door's own test.
    if (message.type === 'xray:llm:models') return respondLlmModels(sendResponse, sender);

    // Reader page → worker: run ONE jurisdiction's lens reading
    // (Phase 16). Same home as Suggest/Audit (SW outside page CSP, key
    // never leaves the SW) but a DIFFERENT gate: the `moralLens` flag,
    // independent of `llmAssist`, checked inside runLensPass along with
    // the pre-flight refusals (ungrounded jurisdiction, living-person
    // guardrail — enforced in code before any network call). One
    // message per jurisdiction, so partial panels render incrementally
    // and each call resets the MV3 idle timer. Nothing is saved or
    // published here — the result is a derived view the reader
    // session-caches.
    if (message.type === 'xray:lens:read') {
        runLensPass(message.request || {}).then(
            (result) => sendResponse(result),
            (err) => sendResponse({ ok: false, error: (err && err.message) || 'Lens pass failed' })
        );
        return true; // async sendResponse
    }

    // Reader page → worker: describe ONE article image (the AI-vision
    // pass). The reader sends a REF, never bytes — the SW acquires them
    // itself (an <all_urls> fetch for web images, the IndexedDB byte
    // archive for xray-figure: refs — the extract path's reasoning) and
    // normalizes via OffscreenCanvas before the Anthropic call. Gated
    // by `aiVision` + key inside runVisionPass (the gate is ALSO
    // checked here first, so no image is fetched for a call that can't
    // run). One message per image — the lens/audit-module topology.
    // Returns the raw caption/transcription; the reader gates every
    // body merge behind a per-image human Accept.
    if (message.type === 'xray:vision:describe') {
        handleVisionDescribe(message).then(
            (result) => sendResponse(result),
            (err) => sendResponse({ ok: false, error: (err && err.message) || 'Vision pass failed' })
        );
        return true; // async sendResponse
    }

    // Reader page → worker: AI-vision gating snapshot — whether the
    // `aiVision` flag is on, whether a key is present (NEVER the key
    // value), and the chosen model.
    if (message.type === 'xray:vision:config') {
        getVisionConfig().then(
            (cfg) => sendResponse({ ok: true, ...cfg }),
            () => sendResponse({ ok: false, enabled: false, hasKey: false })
        );
        return true; // async sendResponse
    }

    // Reader page → worker: lens gating snapshot — whether the
    // `moralLens` flag is on, whether a key is present (NEVER the key
    // value), and the chosen model.
    if (message.type === 'xray:lens:config') {
        getLensConfig().then(
            (cfg) => sendResponse({ ok: true, ...cfg }),
            () => sendResponse({ ok: false, enabled: false, hasKey: false })
        );
        return true; // async sendResponse
    }

    // Page → worker: the LONG single-call LLM passes run as JOBS — never
    // a held-open message (JOURNAL 2026-09-05 and its 2026-09-25
    // addendum): the corpus map / reduce and the entity page; the
    // portal's hypothesis edges (H.4), claim links (28.3), and
    // per-subject forensic corpus pass (FA.1); the side panel's entity
    // audit (E2); the reader's Quick epistemic audit. The runner, its
    // pass table, and the rationale live in ./llm-jobs.js; each op
    // answers asynchronously (return true) but never across a model
    // call. Every pass keeps its own gates (flags + key) and returns RAW
    // output — the page validates, grounds, and human-Accepts; nothing
    // is saved or published here.
    if (message.type === 'xray:llm:job:start') return respondLlmJob('start', message, sendResponse, sender);
    if (message.type === 'xray:llm:job:status') return respondLlmJob('status', message, sendResponse, sender);
    if (message.type === 'xray:llm:job:find') return respondLlmJob('find', message, sendResponse, sender);
    if (message.type === 'xray:llm:job:ack') return respondLlmJob('ack', message, sendResponse, sender);

    // Extension pages → worker: Blossom binary media archiving (Slice B.1).
    if (message.type === 'xray:blossom:config') return respondBlossom('config', message, sendResponse, sender);
    if (message.type === 'xray:blossom:probe') return respondBlossom('probe', message, sendResponse, sender);
    if (message.type === 'xray:blossom:prepare') return respondBlossom('prepare', message, sendResponse, sender);
    if (message.type === 'xray:blossom:status') return respondBlossom('status', message, sendResponse, sender);
    if (message.type === 'xray:blossom:head') return respondBlossom('head', message, sendResponse, sender);
    if (message.type === 'xray:blossom:upload') return respondBlossom('upload', message, sendResponse, sender);
    if (message.type === 'xray:blossom:cancel') return respondBlossom('cancel', message, sendResponse, sender);
    if (message.type === 'xray:blossom:uploadBlob') return respondBlossom('uploadBlob', message, sendResponse, sender);
    if (message.type === 'xray:blossom:mirror') return respondBlossom('mirror', message, sendResponse, sender);
    if (message.type === 'xray:blossom:syncServers') return respondBlossom('syncServers', message, sendResponse, sender);
    // Extension pages → worker: TypeSafe Jev fast classification (Slices J.1–J.6).
    if (message.type === 'xray:jev:config') return respondJev('config', message, sendResponse, sender);
    if (message.type === 'xray:jev:ping') return respondJev('ping', message, sendResponse, sender);
    if (message.type === 'xray:jev:triage') return respondJev('triage', message, sendResponse, sender);
    if (message.type === 'xray:jev:resolve-entities') return respondJev('resolve-entities', message, sendResponse, sender);
    if (message.type === 'xray:jev:classify-entity') return respondJev('classify-entity', message, sendResponse, sender);
    if (message.type === 'xray:jev:citation-roles') return respondJev('citation-roles', message, sendResponse, sender);
    if (message.type === 'xray:jev:hygiene-scan') return respondJev('hygiene-scan', message, sendResponse, sender);
    if (message.type === 'xray:jev:detect-sponsors') return respondJev('detect-sponsors', message, sendResponse, sender);
    if (message.type === 'xray:jev:cleanup-scan') return respondJev('cleanup-scan', message, sendResponse, sender);
    if (message.type === 'xray:jev:vision-triage') return respondJev('vision-triage', message, sendResponse, sender);
    if (message.type === 'xray:llm:corpus-config') {
        getCorpusConfig().then(
            (cfg) => sendResponse({ ok: true, ...cfg }),
            () => sendResponse({ ok: false, enabled: false, hasKey: false })
        );
        return true; // async sendResponse
    }

    // ------------------------------------------------------------------
    // Only extension pages can start companion jobs or read their results.
    if (['xray:transcribe:ping', 'xray:transcribe:start', 'xray:transcribe:status'].includes(message.type)
        && !fromExtensionPage(sender)) {
        sendResponse({ ok: false, error: 'Extension pages only.' });
        return false;
    }
    if (message.type === 'xray:transcribe:config') {
        getTranscribeConfig().then(
            (cfg) => sendResponse({ ok: true, ...cfg }),
            () => sendResponse({ ok: false, enabled: false })
        );
        return true; // async sendResponse
    }
    if (message.type === 'xray:transcribe:ping') {
        (async () => {
            const port = await getTranscriberPort();
            // probeAuth is opt-in: the Options panel asks for it when
            // reachability CHANGES, not on every poll tick, so the
            // extra request stays rare.
            sendResponse(await pingTranscriber({ port, probeAuth: message.probeAuth === true }));
        })().catch((err) => sendResponse({ ok: false, error: (err && err.message) || 'ping failed' }));
        return true; // async sendResponse
    }
    if (message.type === 'xray:transcribe:start') {
        (async () => {
            await loadFlags();
            if (!isEnabled('localTranscription')) {
                sendResponse({ ok: false, error: 'Local transcription is off. Enable it in Options → Advanced → Local transcription.' });
                return;
            }
            const port = await getTranscriberPort();
            // Optional per-job engine override from the reader's picker;
            // absent = the stored engine preference.
            sendResponse(await startTranscription(message.url, { port, provider: message.provider }));
        })().catch((err) => sendResponse({ ok: false, error: (err && err.message) || 'transcribe start failed' }));
        return true; // async sendResponse
    }
    if (message.type === 'xray:transcribe:status') {
        (async () => {
            const port = await getTranscriberPort();
            sendResponse(await getJobStatus(message.jobId, { port }));
        })().catch((err) => sendResponse({ ok: false, error: (err && err.message) || 'transcribe status failed' }));
        return true; // async sendResponse
    }
    // ------------------------------------------------------------------
    // Direct cloud transcription — the xray:transcribe:direct:* pair.
    // DELIBERATELY SEPARATE MESSAGE TYPES rather than a provider value on
    // the companion messages: transcriber-client.js's normalizeEngine
    // collapses any engine id it does not recognize to 'local', so a
    // direct payload arriving on xray:transcribe:start would become a
    // SILENT local companion job — the durable-lie failure mode, and a
    // credentialed one. A stale sender instead gets ordinary
    // unhandled-message behavior.
    //
    // Both handlers re-check the flag, including the poll: an MV3 worker
    // wakes mid-job, and a credentialed request to a third party must
    // not outlive the flag that authorized it. Neither loops — the
    // reader drives the job, one short message per step.
    // ------------------------------------------------------------------
    if (message.type === 'xray:transcribe:direct:start') {
        (async () => {
            await loadFlags();
            const gate = resolveTranscribeRoute({
                engine: DIRECT_ENGINE_ID,
                flags: { directCloudTranscription: isEnabled('directCloudTranscription') }
            });
            if (gate.route !== 'direct') {
                sendResponse({ ok: false, error: gate.error });
                return;
            }
            sendResponse(await startDirectTranscription(message.url));
        })().catch((err) => sendResponse({ ok: false, error: (err && err.message) || 'direct transcribe start failed' }));
        return true; // async sendResponse
    }
    if (message.type === 'xray:transcribe:direct:status') {
        (async () => {
            await loadFlags();
            const gate = resolveTranscribeRoute({
                engine: DIRECT_ENGINE_ID,
                flags: { directCloudTranscription: isEnabled('directCloudTranscription') }
            });
            if (gate.route !== 'direct') {
                sendResponse({ ok: false, error: gate.error });
                return;
            }
            sendResponse(await getDirectJobStatus(message.jobId));
        })().catch((err) => sendResponse({ ok: false, error: (err && err.message) || 'direct transcribe status failed' }));
        return true; // async sendResponse
    }

    // Deepgram direct (DC.3). ONE handler, not a start/status pair: the
    // pre-recorded call is synchronous, so this returns the transcript
    // itself. Measured 12.9s for a 48-minute episode, which is why a
    // single awaited fetch is tolerable here where it would not be for a
    // minutes-long job — and why there is deliberately no poll loop.
    if (message.type === 'xray:transcribe:direct:deepgram') {
        (async () => {
            await loadFlags();
            const gate = resolveTranscribeRoute({
                engine: DEEPGRAM_ENGINE_ID,
                flags: { directCloudTranscription: isEnabled('directCloudTranscription') }
            });
            if (gate.route !== 'direct') {
                sendResponse({ ok: false, error: gate.error });
                return;
            }
            sendResponse(await transcribeDirectDeepgram(message.url));
        })().catch((err) => sendResponse({ ok: false, error: (err && err.message) || 'deepgram transcribe failed' }));
        return true; // async sendResponse
    }

    if (message.type === 'xray:transcribe:claims') {
        // The optional LM Studio post-pass. Deliberately NOT xray:llm:* —
        // that namespace means "Anthropic via llm-client.js, gated by
        // llmAssist + API key"; this one is loopback-only and free.
        draftClaimCandidates(message.request || {}).then(
            (result) => sendResponse(result),
            (err) => sendResponse({ ok: false, error: (err && err.message) || 'Claim draft call failed' })
        );
        return true; // async sendResponse
    }

    // Content script → worker: fetch a YouTube transcript (timedtext API).
    //
    // The SW's fetch has two advantages over a content-script fetch:
    //   1. It's outside the content-script's isolated world, so the
    //      standard Chrome networking stack handles cookies the way
    //      YouTube's own client expects.
    //   2. A declarativeNetRequest rule (rules/referer-youtube.json)
    //      rewrites the outgoing Referer header to
    //      https://www.youtube.com/. Without that, the signed baseUrl
    //      silently returns HTTP 200 with a 0-byte body even for logged-in
    //      users — the 0-byte response is YouTube's "sorry, wrong caller"
    //      signal.
    if (message.type === 'xray:youtube:fetchTranscript') {
        const url = message.url;
        const tabId = sender && sender.tab && sender.tab.id;
        if (!url)   { sendResponse({ ok: false, error: 'missing url' });   return false; }
        if (!tabId) { sendResponse({ ok: false, error: 'missing tabId' }); return false; }

        // YouTube gates the timedtext endpoint on browser context that
        // can only be satisfied from the page's own JS — cookies alone,
        // cookies + Referer, and cookies + Referer + client-version
        // headers all return HTTP 200 with a 0-byte body. The only
        // technique that reliably works is running the fetch in the
        // page's MAIN world via chrome.scripting.executeScript. That
        // makes the request indistinguishable from YouTube's own
        // client calls (Sec-Fetch-*, cookies, Origin, timing — all
        // identical because it IS the page).
        (async () => {
            console.error('[X-Ray SW] fetchTranscript via page-world injection, tab', tabId, 'url', url);
            try {
                const [injection] = await chrome.scripting.executeScript({
                    target: { tabId },
                    world: 'MAIN',
                    // Tries multiple URL variants and returns a breakdown
                    // so we can see which (if any) produce content. YouTube
                    // has been tightening the timedtext endpoint with
                    // PO-token gating since mid-2024; the signed baseUrl
                    // from ytInitialPlayerResponse is no longer always
                    // honoured even from the page's own JS context.
                    func: async (fetchUrl) => {
                        const variants = {
                            json3:    fetchUrl,
                            xml:      fetchUrl.replace(/(\?|&)fmt=json3/, ''),
                            srv3:     fetchUrl.replace(/(\?|&)fmt=json3/, '$1fmt=srv3'),
                            vtt:      fetchUrl.replace(/(\?|&)fmt=json3/, '$1fmt=vtt')
                        };
                        const out = {};
                        for (const [label, u] of Object.entries(variants)) {
                            try {
                                const r = await fetch(u, { credentials: 'include' });
                                const body = await r.text();
                                out[label] = {
                                    status: r.status, ok: r.ok,
                                    bodyLen: body.length,
                                    bodyStart: body.slice(0, 80)
                                };
                                // If one variant returns content, stop and
                                // deliver that.
                                if (r.ok && body.length > 8) {
                                    out.winner = label;
                                    out.body = body;
                                    out.status = r.status;
                                    return { ok: true, ...out };
                                }
                            } catch (err) {
                                out[label] = { error: err && err.message ? err.message : String(err) };
                            }
                        }
                        // Every variant came back empty (or threw). Include
                        // the full breakdown so the caller can surface a
                        // specific error.
                        return { ok: false, variants: out, error: 'All transcript URL variants returned empty (PO-token gating)' };
                    },
                    args: [url]
                });
                const result = injection && injection.result;
                if (!result) {
                    sendResponse({ ok: false, error: 'no result from page-world injection' });
                    return;
                }
                console.error('[X-Ray SW] fetchTranscript response:', {
                    ok: result.ok,
                    winner: result.winner,
                    status: result.status,
                    bodyLen: result.body ? result.body.length : 0,
                    bodyStart: result.body ? result.body.slice(0, 120) : null,
                    variants: result.variants,
                    error: result.error
                });
                if (result.ok) {
                    sendResponse({ ok: true, status: result.status, body: result.body, winner: result.winner });
                } else {
                    sendResponse({ ok: false, error: result.error, variants: result.variants });
                }
            } catch (err) {
                console.error('[X-Ray SW] executeScript threw:', err);
                sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
            }
        })();
        return true;
    }

    // Content script → worker: intercept YouTube's own InnerTube
    // `/youtubei/v1/get_transcript` POST response by patching
    // `window.fetch` in the page's MAIN world, then programmatically
    // clicking YouTube's "Show transcript" button to trigger the call.
    //
    // This is our primary transcript path since mid-2024: the signed
    // baseUrl from ytInitialPlayerResponse silently returns HTTP 200
    // with 0-byte bodies under PO-token gating even from the page's
    // own JS, so we piggyback on the request YouTube makes for its own
    // transcript panel. The response is structured InnerTube JSON —
    // cleaner than scraping the rendered DOM and immune to CSS-selector
    // churn.
    if (message.type === 'xray:youtube:captureTranscriptViaHook') {
        const tabId = sender && sender.tab && sender.tab.id;
        if (!tabId) { sendResponse({ ok: false, error: 'missing tabId' }); return false; }
        (async () => {
            console.error('[X-Ray SW] captureTranscriptViaHook, tab', tabId);
            try {
                const [injection] = await chrome.scripting.executeScript({
                    target: { tabId },
                    world: 'MAIN',
                    func: captureTranscriptInPage
                });
                const result = injection && injection.result;
                if (!result) { sendResponse({ ok: false, error: 'no result from page-world injection' }); return; }
                console.error('[X-Ray SW] captureTranscriptViaHook result:', {
                    ok: result.ok,
                    source: result.source,
                    eventCount: result.events ? result.events.length : 0,
                    error: result.error,
                    diag: result.diag
                });
                sendResponse(result);
            } catch (err) {
                console.error('[X-Ray SW] captureTranscriptViaHook executeScript threw:', err);
                sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
            }
        })();
        return true;
    }

    // Content script OR reader page → worker: fetch Substack post metadata
    // by slug. Uses credentials:'include' so the user's Substack session
    // cookie unlocks paywalled bodies automatically.
    if (message.type === 'xray:substack:fetchPost') {
        const { apiOrigin, slug } = message;
        fetchSubstackPost(apiOrigin, slug)
            .then((post) => sendResponse({ ok: true, post }))
            .catch((err) => sendResponse({ ok: false, error: err && err.message }));
        return true;
    }

    // Content script OR reader page → worker: fetch Substack comments.
    // Same credentials treatment as the post fetch so gated comment
    // threads on paid publications resolve for authed users.
    if (message.type === 'xray:substack:fetchComments') {
        const { apiOrigin, postId } = message;
        fetchSubstackComments(apiOrigin, postId)
            .then((result) => sendResponse({ ok: true, ...result }))
            .catch((err) => sendResponse({ ok: false, error: err && err.message }));
        return true; // async
    }

    // Content script → worker: fetch a scholarly rendition's HTML on
    // the capture pipeline's behalf (Phase 18 C2 tail — the arXiv
    // handler's ar5iv full-text preference). Lives here because MV3
    // content scripts have no cross-origin fetch; the SW does, via
    // host_permissions. HOST-ALLOWLISTED: this message must never
    // become a generic fetch proxy — only the scholarly hosts the C2
    // handlers actually consume. credentials:'omit' — public pages,
    // no cookie riding.
    if (message.type === 'xray:scholar:fetch') {
        const SCHOLAR_FETCH_HOSTS = new Set([
            'ar5iv.labs.arxiv.org', 'ar5iv.org', 'arxiv.org'
        ]);
        let target = null;
        try { target = new URL(String(message.url || '')); } catch (_) { /* rejected below */ }
        if (!target || target.protocol !== 'https:'
                || !SCHOLAR_FETCH_HOSTS.has(target.hostname.toLowerCase().replace(/^www\./, ''))) {
            sendResponse({ ok: false, error: 'host not allowed' });
            return false;
        }
        (async () => {
            try {
                const resp = await fetch(target.href, { credentials: 'omit' });
                if (!resp.ok) { sendResponse({ ok: false, error: 'HTTP ' + resp.status }); return; }
                sendResponse({ ok: true, html: await resp.text() });
            } catch (err) {
                sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
            }
        })();
        return true; // async
    }

    // Reader → worker: Crossref DOI lookup (Phase 18 C2 tail).
    // Accepts a DOI ONLY — the URL is built exclusively by
    // crossrefRequestFor, which hard-validates the shape; a
    // caller-supplied URL would make this an open proxy. The patch is
    // metadata-only and applyCrossref (shared/crossref.js) fills only
    // fields the page itself did not provide.
    if (message.type === 'xray:scholar:crossref') {
        const req = crossrefRequestFor(message.doi);
        if (!req) { sendResponse({ ok: false, error: 'invalid doi' }); return false; }
        (async () => {
            try {
                const resp = await fetch(req.url, { headers: { Accept: 'application/json' } });
                if (!resp.ok) { sendResponse({ ok: false, error: 'crossref HTTP ' + resp.status }); return; }
                const patch = mapCrossrefWork(await resp.json());
                sendResponse(patch ? { ok: true, patch } : { ok: false, error: 'unmappable response' });
            } catch (err) {
                sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
            }
        })();
        return true; // async
    }

    // Reader → worker: podcast identity discovery for the Media modal's
    // "Find identity" assist (Phase 22 tail). Fetches live here — house
    // rule, all network in the SW — and every URL is either built by the
    // module's hard-validated iTunes request builders or is a feed URL
    // that came from the capture's own links / Apple's response, fetched
    // credentials:'omit' and returned only as PARSED identity fields
    // (never raw bytes), so the message can't serve as a fetch proxy.
    // The result only ever PREFILLS the modal — media identity stays
    // user-declared (the NIP_DRAFT rule); nothing here writes.
    if (message.type === 'xray:media:lookup') {
        lookupPodcastIdentity(message.signals || {})
            .then((result) => sendResponse({ ok: true, ...result }))
            .catch((err) => sendResponse({
                ok: false,
                error: err && err.message ? err.message : String(err),
                // Diagnostics survive failure — including any egress
                // disclosure ('show name was sent…') the user is owed.
                notes: (err && Array.isArray(err.notes)) ? err.notes : []
            }));
        return true; // async
    }

    // Reader → worker: archive-reader flow. Given a URL, query the
    // configured relay pool for kind-30023 events tagged with that
    // URL, pick the most recent, reconstruct the article, and hand
    // it back. Phase 7 C4+C5 (issue #18).
    // Element-cropped screenshot capture. Content script measures
    // the rect; SW does the captureVisibleTab + crop because the
    // tabs API isn't available in content scripts. Phase 8a.
    if (message.type === 'xray:screenshot:capture') {
        handleScreenshotCapture(message, sender)
            .then((res) => sendResponse(res))
            .catch((err) => sendResponse({ ok: false, error: err && err.message }));
        return true;
    }

    if (message.type === 'xray:archive:reconstruct') {
        const url = message.url;
        if (!url) { sendResponse({ ok: false, error: 'missing url' }); return false; }
        const filters = buildArchiveReconstructFilters(url, { limit: 50 });
        if (filters.length === 0) { sendResponse({ ok: false, error: 'invalid url' }); return false; }
        (async () => {
            try {
                const prefs = await new Promise((r) => {
                    (chrome.storage.local).get(['preferences'], (res) => {
                        const raw = res && res.preferences;
                        try { r(typeof raw === 'string' ? JSON.parse(raw) : (raw || {})); }
                        catch (_) { r({}); }
                    });
                });
                const relays = Array.isArray(prefs.default_relays) && prefs.default_relays.length > 0
                    ? prefs.default_relays
                    : ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.nostr.band'];
                const settled = await Promise.allSettled(
                    filters.map((f) => Promise.resolve().then(() => NostrClient.queryRelays(relays, f, 6000)))
                );
                const merged = mergeRelayQueryResponses(settled.map((s) => (
                    s.status === 'fulfilled'
                        ? { ok: true, ...(s.value || {}), events: (s.value && s.value.events) || [] }
                        : { ok: false, error: (s.reason && s.reason.message) || String(s.reason || 'query failed') }
                )));
                if (merged.allUnreachable) {
                    sendResponse({ ok: false, error: merged.error });
                    return;
                }
                if (merged.events.length === 0) {
                    sendResponse({ ok: true, found: false });
                    return;
                }
                // `#r` is NOT an identity index (buildArticleEvent co-emits up to 25
                // outbound links + responds-to targets). `pickReconstructedArticle`
                // rejects citations, rebuttals, conflicting `r`/`i`, and synthetic
                // briefs/entity pages (Mandated by docs/NIP_DRAFT.md).
                const chosen = pickReconstructedArticle(merged.events, url, EventBuilder.reconstructArticleFromEvent);
                if (!chosen) {
                    sendResponse({ ok: true, found: false });
                    return;
                }
                const { pick, article, altCount } = chosen;
                sendResponse({
                    ok: true,
                    found: true,
                    article,
                    eventId: pick.id,
                    authorPubkey: pick.pubkey,
                    createdAt: pick.created_at,
                    altCount
                });
            } catch (err) {
                sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
            }
        })();
        return true; // async
    }

    // Reader / content script → worker: one-shot query across the
    // configured relay pool. Returns the de-duplicated set of events
    // + per-relay receive/EOSE stats. Used by Phase 5 C5's
    // "View others' claims" flow and the Phase 7 archive reader.
    if (message.type === 'xray:relay:query') {
        const relays  = Array.isArray(message.relays) ? message.relays : [];
        const filter  = message.filter;
        const timeout = Number.isFinite(message.timeoutMs) ? message.timeoutMs : 5000;
        if (!filter || typeof filter !== 'object') {
            sendResponse({ ok: false, error: 'missing or invalid filter' });
            return false;
        }
        if (relays.length === 0) {
            sendResponse({ ok: false, error: 'no relays configured' });
            return false;
        }
        NostrClient.queryRelays(relays, filter, timeout)
            .then((out) => sendResponse({ ok: true, events: out.events, byRelay: out.byRelay, invalid: out.invalid }))
            .catch((err) => sendResponse({ ok: false, error: err && err.message }));
        return true; // async
    }

    // Content script → worker: publish a signed event to relays.
    if (message.type === 'xray:relay:publish') {
        const relays = Array.isArray(message.relays) ? message.relays : [];
        const event = message.event;
        if (!event?.id || !event.pubkey || !event.sig || event.kind === 30061) {
            sendResponse({ ok: false, error: 'missing, unsigned or retired event' });
            return false;
        }
        if (relays.length === 0) {
            sendResponse({ ok: false, error: 'no relays configured' });
            return false;
        }
        // Includes replay and rebroadcast, which skip the normal signing gate.
        requirePublicSharing().then(() => NostrClient.publishToRelays(relays, event))
            .then((results) => sendResponse({ ok: true, results }))
            .catch((err) => sendResponse({ ok: false, error: err && err.message }));
        return true; // async
    }

    // Content script → worker: surface a desktop notification.
    if (message.type === 'xray:notify') {
        const opts = {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
            title: message.title || 'X-Ray',
            message: message.body || ''
        };
        chrome.notifications.create(opts, (id) => {
            sendResponse({ ok: true, id });
        });
        return true; // async
    }

    if (message.type === 'xray:rag:config' || message.type === 'xray:rag:embed' || message.type === 'xray:rag:rerank' || message.type === 'xray:rag:detect') {
        return respondRag(message.type.slice(9), message, sendResponse, sender);
    }
    if (message.type === 'xray:vault:status' || message.type === 'xray:vault:saveConfig' || message.type === 'xray:vault:probe' || message.type === 'xray:vault:sync' || message.type === 'xray:vault:restore' || message.type === 'xray:vault:notifyDirty') { return respondVault(message.type.slice(11), message, sendResponse, sender); }

    // Inline & YouTube overlay + Circle Sync + Doorbell handlers.
    if (message.type === 'xray:overlay:lookup'
        || message.type === 'xray:overlay:card'
        || message.type === 'xray:overlay:pull'
        || message.type === 'xray:overlay:incorporate'
        || message.type === 'xray:overlay:note:save'
        || message.type === 'xray:overlay:note:delete'
        || message.type === 'xray:overlay:openInSidePanel'
        || message.type === 'xray:overlay:openReader'
        || message.type === 'xray:overlay:syncCircle') {
        handleOverlayMessage(message, sender)
            .then(sendResponse)
            .catch(() => sendResponse({ ok: false, error: 'overlay handler error' }));
        return true; // async
    }

    sendResponse({ ok: false, error: 'unknown message type' });
    return false;
});

// ------------------------------------------------------------------
// Keyboard commands
// ------------------------------------------------------------------

chrome.commands?.onCommand.addListener((command) => {
    if (command === 'xray:toggle') { captureActiveTab(); return; }
    if (command === 'xray:overlay:addNote') {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            if (tabs && tabs[0] && tabs[0].id != null) {
                chrome.tabs.sendMessage(tabs[0].id, { type: 'xray:overlay:addNote' }).catch(() => {});
            }
        });
    }
});

// ------------------------------------------------------------------
// Reader → sign → publish orchestration
// ------------------------------------------------------------------

// ------------------------------------------------------------------
// Page-world transcript capture (injected via chrome.scripting)
// ------------------------------------------------------------------
//
// Runs INSIDE the YouTube tab's MAIN world — not the SW, not the
// content-script isolated world. It must be fully self-contained: no
// closures over outer scope, no imports, no references to `chrome.*`.
// Everything needed at runtime has to live inside the function body.
//
// Strategy:
//   1. Monkey-patch window.fetch once per tab (idempotent). The patch
//      captures any `/youtubei/v1/get_transcript` or `/get_panel`
//      response and stores the parsed JSON on a global hook object.
//   2. Locate the "Show transcript" button (expanding the description
//      first if it's collapsed) and programmatically click it. This
//      triggers YouTube's own get_transcript POST, which the fetch
//      patch intercepts.
//   3. Await the first captured response (8-second timeout).
//   4. Parse the InnerTube JSON into [{ startMs, durationMs, text }]
//      events.
//
// Returns the same shape the content script expects:
//   { ok: true,  events, source }     on success
//   { ok: false, error, diag }        on failure (diag aids debugging)

async function captureTranscriptInPage() {
    // ---- 1. Install the fetch hook (once per tab) ------------------
    if (!window.__xrayTranscriptHook) {
        const hook = {
            responses: [],                 // [{ url, json }]
            pendingResolvers: [],          // functions waiting for the next response
            installedAt: Date.now()
        };
        window.__xrayTranscriptHook = hook;

        const origFetch = window.fetch;
        window.fetch = async function (...args) {
            const resp = await origFetch.apply(this, args);
            try {
                const input = args[0];
                const url = typeof input === 'string'
                    ? input
                    : (input && (input.url || String(input))) || '';
                if (url && /\/youtubei\/v1\/(get_transcript|get_panel)\b/.test(url)) {
                    const clone = resp.clone();
                    clone.text().then((body) => {
                        try {
                            const json = JSON.parse(body);
                            hook.responses.push({ url, json, at: Date.now() }); if (hook.responses.length > 5) hook.responses.splice(0, hook.responses.length - 5);
                            const resolvers = hook.pendingResolvers.splice(0);
                            resolvers.forEach((r) => { try { r(json); } catch (_) {} });
                        } catch (_) { /* not JSON, ignore */ }
                    }).catch(() => { /* read failure, ignore */ });
                }
            } catch (_) { /* never let the hook break the page */ }
            return resp;
        };
    }
    const hook = window.__xrayTranscriptHook;

    // ---- Helpers ---------------------------------------------------

    // Walk InnerTube JSON for the transcript segments. YouTube has two
    // shipped shapes; support both.
    const extractEvents = (json) => {
        const events = [];

        // Unwrap a text node: either { simpleText } or { runs: [{ text }] }.
        const textOf = (node) => {
            if (!node) return '';
            if (typeof node.simpleText === 'string') return node.simpleText;
            if (Array.isArray(node.runs)) {
                return node.runs.map((r) => (r && r.text) || '').join('');
            }
            return '';
        };

        // Newer shape: initialSegments[].transcriptSegmentRenderer
        //   { startMs, endMs, snippet: { runs | simpleText } }
        const pushNew = (segments) => {
            if (!Array.isArray(segments)) return;
            for (const seg of segments) {
                const r = seg && seg.transcriptSegmentRenderer;
                if (!r) continue;
                const startMs = parseInt(r.startMs, 10);
                const endMs   = parseInt(r.endMs, 10);
                const text = textOf(r.snippet).trim();
                if (!text) continue;
                events.push({
                    startMs: Number.isFinite(startMs) ? startMs : 0,
                    durationMs: Number.isFinite(endMs) && Number.isFinite(startMs)
                        ? Math.max(0, endMs - startMs)
                        : 0,
                    text
                });
            }
        };

        // Older shape: body.transcriptBodyRenderer.cueGroups[]
        //   .transcriptCueGroupRenderer.cues[].transcriptCueRenderer
        //     { startOffsetMs, durationMs, cue: { simpleText } }
        const pushOld = (groups) => {
            if (!Array.isArray(groups)) return;
            for (const g of groups) {
                const gr = g && g.transcriptCueGroupRenderer;
                if (!gr || !Array.isArray(gr.cues)) continue;
                for (const c of gr.cues) {
                    const cr = c && c.transcriptCueRenderer;
                    if (!cr) continue;
                    const startMs = parseInt(cr.startOffsetMs, 10) || 0;
                    const durationMs = parseInt(cr.durationMs, 10) || 0;
                    const text = textOf(cr.cue).trim();
                    if (!text) continue;
                    events.push({ startMs, durationMs, text });
                }
            }
        };

        // Try both known paths. Support updateEngagementPanelAction
        // (get_panel / get_transcript) and the bare transcriptRenderer
        // (direct get_transcript at top level).
        const visit = (renderer) => {
            if (!renderer) return;
            const body = renderer.content
                && renderer.content.transcriptSearchPanelRenderer
                && renderer.content.transcriptSearchPanelRenderer.body;
            if (body && body.transcriptSegmentListRenderer) {
                pushNew(body.transcriptSegmentListRenderer.initialSegments);
            }
            const legacy = renderer.body && renderer.body.transcriptBodyRenderer;
            if (legacy) pushOld(legacy.cueGroups);
        };

        try {
            const actions = Array.isArray(json && json.actions) ? json.actions : [];
            for (const a of actions) {
                const up = a && a.updateEngagementPanelAction;
                if (up && up.content && up.content.transcriptRenderer) {
                    visit(up.content.transcriptRenderer);
                }
            }
            if (json && json.content && json.content.transcriptRenderer) {
                visit(json.content.transcriptRenderer);
            }
            if (json && json.transcriptRenderer) visit(json.transcriptRenderer);
        } catch (_) { /* ignore */ }

        return events;
    };

    const findEventsInCache = () => {
        for (const rec of hook.responses) {
            const evs = extractEvents(rec.json);
            if (evs && evs.length > 0) return { events: evs, url: rec.url };
        }
        return null;
    };

    // Locate and click "Show transcript". Returns one of:
    //   'clicked' | 'no-button' | 'click-failed'
    const clickShowTranscript = () => {
        const candidates = document.querySelectorAll(
            'button, yt-button-shape, tp-yt-paper-button, ytd-button-renderer, ytd-menu-service-item-renderer'
        );
        for (const el of candidates) {
            const aria = (el.getAttribute && el.getAttribute('aria-label')) || '';
            const txt = (el.textContent || '').trim();
            if (/show\s+transcript/i.test(aria) || /show\s+transcript/i.test(txt)) {
                try { el.click(); return 'clicked'; }
                catch (_) { return 'click-failed'; }
            }
        }
        return 'no-button';
    };

    // Try to expand the description so "Show transcript" is rendered.
    const expandDescription = () => {
        const sel = [
            'tp-yt-paper-button#expand',
            '#expand',
            'ytd-text-inline-expander #expand',
            'ytd-watch-metadata #expand'
        ];
        for (const s of sel) {
            const el = document.querySelector(s);
            if (el) { try { el.click(); return true; } catch (_) {} }
        }
        return false;
    };

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // ---- 2. Check if a prior fetch already landed ------------------

    let cached = findEventsInCache();
    if (cached) {
        return { ok: true, events: cached.events, source: 'fetch-hook-cached',
                 diag: { hookAgeMs: Date.now() - hook.installedAt, responseCount: hook.responses.length } };
    }

    // ---- 3. Arm a waiter, then click Show transcript ---------------

    const waitForNext = new Promise((resolve) => {
        hook.pendingResolvers.push(resolve);
    });

    const expanded = expandDescription();
    let clickResult = clickShowTranscript();
    if (clickResult === 'no-button') {
        // Description may not have rendered its transcript button yet.
        await sleep(400);
        clickResult = clickShowTranscript();
    }

    // ---- 4. Wait for the hook to fire ------------------------------

    const timedJson = await Promise.race([
        waitForNext,
        sleep(8000).then(() => null)
    ]);

    if (timedJson) {
        const events = extractEvents(timedJson);
        if (events.length > 0) {
            return { ok: true, events, source: 'fetch-hook',
                     diag: { expanded, clickResult, responseCount: hook.responses.length } };
        }
    }

    // Final sweep — a response may have arrived after the race resolved,
    // or before our waiter was registered.
    cached = findEventsInCache();
    if (cached) {
        return { ok: true, events: cached.events, source: 'fetch-hook-postwait',
                 diag: { expanded, clickResult, responseCount: hook.responses.length } };
    }

    // ---- 5. Report what we saw so the caller can diagnose ----------

    const responseSummary = hook.responses.map((rec) => ({
        url: rec.url,
        topKeys: rec.json && typeof rec.json === 'object' ? Object.keys(rec.json).slice(0, 8) : null,
        hasActions: !!(rec.json && Array.isArray(rec.json.actions))
    }));

    let error;
    if (clickResult === 'no-button') {
        error = '"Show transcript" button not found in the page. Videos without captions will not expose one; otherwise try manually clicking "…more" to expand the description, then re-run X-Ray.';
    } else if (clickResult === 'click-failed') {
        error = 'Found "Show transcript" button but click() threw (possibly disabled). Try clicking it manually, then re-run X-Ray.';
    } else if (hook.responses.length === 0) {
        error = 'Clicked "Show transcript" but YouTube did not fire a get_transcript fetch within 8s. Transcript panel may be cached from a prior open; close the panel and retry.';
    } else {
        error = 'Intercepted ' + hook.responses.length + ' InnerTube response(s) but none contained transcript segments. YouTube may have changed the JSON schema.';
    }

    return {
        ok: false,
        events: null,
        error,
        diag: { expanded, clickResult, responseCount: hook.responses.length, responseSummary }
    };
}

/**
 * Map a Signer failure on the tabless signing path to a message the user
 * can act on. NIP-07 structurally can't work here: the signer extension
 * lives in web pages, and these captures have none — PDFs, imported EPUB
 * chapters, transcript imports, and portal reconstructions.
 */
// The AI-vision describe handler: gate → acquire → normalize → call.
// The gate runs FIRST so a disabled feature never fetches an image;
// runVisionPass re-checks it (defense in depth). Byte acquisition by
// ref kind:
//   http(s)       — SW fetch, credentials OMITTED and non-public
//                   addresses refused (blockedImageUrl): the ref comes
//                   from the untrusted article body, and the scholar
//                   handler's open-proxy rule applies here as an
//                   address filter
//   xray-figure:  — the IndexedDB byte archive (figures dedupe there
//                   by content hash; getSourceDocument reads both PDFs
//                   and figure rows)
//   data:         — decoded in place (small inline images)
async function handleVisionDescribe(message) {
    const cfg = await getVisionConfig();
    if (!cfg.enabled) {
        return { ok: false, error: 'AI vision is off. Enable it in Options → Advanced → AI vision.' };
    }
    if (!cfg.hasKey) {
        return { ok: false, error: 'No Anthropic API key set. Add one in Options → Advanced → LLM assist.' };
    }

    const ref = String(message.ref || '');
    if (!ref) return { ok: false, error: 'missing image ref' };

    let bytes = null;
    if (ref.startsWith('xray-figure:')) {
        const hash = ref.slice('xray-figure:'.length);
        const row = await getSourceDocument(hash);
        if (!row || !row.bytes || !row.bytes.byteLength) {
            return { ok: false, error: 'The archived figure bytes were not found (they may have been pruned).' };
        }
        bytes = row.bytes;
    } else if (ref.startsWith('data:')) {
        const decoded = decodeDataUrl(ref);
        if (!decoded) return { ok: false, error: 'This inline image could not be decoded.' };
        bytes = decoded.bytes;
    } else if (/^https?:\/\//i.test(ref)) {
        const blocked = blockedImageUrl(ref);
        if (blocked) {
            return { ok: false, error: `This image URL points at ${blocked} — not fetched.` };
        }
        let resp;
        try {
            resp = await fetch(ref, { credentials: 'omit' });
        } catch (err) {
            return { ok: false, error: 'Could not fetch the image: ' + ((err && err.message) || 'network error') };
        }
        if (!resp.ok) {
            return { ok: false, error: `Could not fetch the image (HTTP ${resp.status}).` };
        }
        bytes = await resp.arrayBuffer();
    } else {
        return { ok: false, error: 'Unsupported image ref: ' + ref.slice(0, 64) };
    }

    let prepared;
    try {
        prepared = await prepareImageForVision(bytes);
    } catch (err) {
        return { ok: false, error: 'Could not prepare the image: ' + ((err && err.message) || err) };
    }

    return runVisionPass({
        imageBase64: prepared.base64,
        mediaType: prepared.mediaType,
        alt: message.alt || '',
        captionText: message.captionText || '',
        articleTitle: message.articleTitle || '',
        articleUrl: message.articleUrl || ''
    });
}

function tablessSignError(err) {
    const msg = (err && err.message) || String(err);
    if (/nip-?07|not available in this context/i.test(msg)) {
        return 'NIP-07 signing needs a normal web page, which this capture does not have. '
            + 'Switch Settings → Signing to Local (or NSecBunker) to publish it.';
    }
    return msg;
}

async function handleCapturePublish(id, unsignedEvent, { ledger = null, articleUrl = null, reviewed, targets } = {}) {
    await requirePublicSharing();
    // 1. Pull the source-tab id from the session-storage record the
    //    capture saved. That's where the content script + NIP-07 bridge
    //    live — and it is the ONLY thing this path reads from the
    //    record.
    //
    //    A MISSING record is not a refusal (field-found 2026-08-28: a
    //    reader tab holding hours of extracted claims failed to publish
    //    after the quota discipline evicted its record). The record is
    //    load-bearing for NIP-07 alone, whose `window.nostr` lives in
    //    the source page; Local and NSecBunker sign right here through
    //    the façade, which is why PDFs, EPUB chapters, transcript
    //    imports and portal reconstructions already publish with a null
    //    tab id. So a gone record degrades to exactly that tabless
    //    path, and NIP-07 still reaches its honest "needs a web page"
    //    error two lines below instead of a baffling one here.
    const area = chrome.storage.session || chrome.storage.local;
    const record = await new Promise((resolve) => {
        area.get(['xray:article:' + id], (res) => resolve(res && res['xray:article:' + id]));
    });
    const sourceTabId = record && record.sourceTabId;

    // 2. Sign. ONLY NIP-07 needs a page: its `window.nostr` bridge lives in
    //    the source tab, so a NIP-07 sign routes through that tab. Local and
    //    NSecBunker sign right here in the worker via the Signer façade — no
    //    tab required — so captures with no live web page (imported EPUB
    //    chapters, transcript imports, PDFs, portal reconstructions) publish
    //    fine. A NIP-07 method with no source tab falls through to the
    //    façade, which raises the clear "needs a web page — switch to Local"
    //    error rather than a misleading "tab unreachable".
    const method = await Signer.getMethod();
    if (!reviewed?.pubkey || !reviewed.relays?.length || method !== reviewed.method ||
        (unsignedEvent.pubkey && unsignedEvent.pubkey !== reviewed.pubkey) || isRetiredKind(unsignedEvent.kind)) {
        throw new Error('Signing identity changed or missing. Review publication again.');
    }
    unsignedEvent = { ...unsignedEvent, pubkey: reviewed.pubkey };
    const checkReview = async () => {
        if (await Signer.getMethod() !== reviewed.method ||
            JSON.stringify(await Storage.relays.getWriteUrls()) !== JSON.stringify(reviewed.relays)) {
            throw new Error('Signing method or write relays changed. Review publication again.');
        }
    };
    await checkReview();
    const relays = targets ?? reviewed.relays;
    if (!Array.isArray(relays) || !relays.length || relays.some(url => !reviewed.relays.includes(url))) {
        throw new Error('Invalid release destinations.');
    }
    let signed;
    if (!Signer.methodRequiresPageContext(method) || sourceTabId == null) {
        try {
            signed = { ok: true, event: await Signer.signEvent(unsignedEvent, method) };
        } catch (err) {
            return { ok: false, stopRelease: true, error: tablessSignError(err) };
        }
    } else {
        try {
            signed = await chrome.tabs.sendMessage(sourceTabId, {
                type: 'xray:sign',
                event: unsignedEvent
            });
        } catch (err) {
            return {
                ok: false, stopRelease: true,
                error: 'Source tab unreachable (likely closed). Keep the article tab open while publishing, or switch Settings → Signing to Local.'
            };
        }
    }
    if (!signed || !signed.ok || !signed.event) {
        return { ok: false, stopRelease: true, error: (signed && signed.error) || 'Signing failed' };
    }

    if (Signer.methodRequiresPageContext(method)) {
        signed.event = await verifySignedPayload(unsignedEvent, signed.event);
    }
    await checkReview();

    // 4. Publish through the gate (29.1): with storeFirstPublish ON
    //    the signed event journals as a 'pending' row BEFORE the relay
    //    leg (so a total relay failure can't lose the signature); OFF
    //    is the pre-29.1 attempt-only path (the reader's publishOk
    //    still journals on success — legacyJournalOnSuccess stays
    //    false here so flag-off journaling happens exactly where it
    //    did before). Identity kinds (kind 0, relay lists, account/
    //    relationship/owned-keys events — the rendezvous machinery
    //    strangers join through) require a relay CONFIRMATION and
    //    retry an assumed-only round once (KS.7, Phase 25.5), composed
    //    as the injected transport so the confirmed-retry still runs
    //    inside the gate; other kinds keep the single-shot path —
    //    reconcile catches losses.
    let results;
    let journaled;
    try {
        const transport = IDENTITY_KINDS.includes(signed.event.kind)
            ? async (rl, ev) => {
                const pc = await publishConfirmed(rl, ev);
                if (!pc.ok) {
                    Utils.log(`identity-kind ${ev.kind} publish got no relay confirmation after ${pc.attempts} attempts`);
                }
                return pc.result;
            }
            : publishThroughPool;
        const gated = await gatePublish({
            signedEvent: signed.event,
            relays,
            publish: transport,
            ledger,
            articleUrl,
            legacyJournalOnSuccess: false
        });
        results = gated.results;
        journaled = gated.journaled;
    } catch (err) {
        return { ok: false, error: 'Relay publish failed: ' + (err && err.message) };
    }

    // 5. Surface a native notification in addition to the reader toast.
    try {
        chrome.notifications.create({
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
            title: 'X-Ray — Published',
            message: `Event ${signed.event.id.slice(0, 8)}… published to ${results.successful}/${results.total} relays.`
        });
    } catch (_) { /* notifications permission may be declined */ }

    // `journaled` is the gate's per-event truth (29.1) — the reader's
    // publishOk trusts it over a fresh flag read, so a flag flip
    // during the relay leg can't leave an in-flight event unjournaled.
    return { ok: true, signedEvent: signed.event, results, journaled };
}
