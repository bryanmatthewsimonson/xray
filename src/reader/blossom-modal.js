// Blossom media & asset archive modals — Slices B.1–B.3.
//
// Self-styled, DOM-built (zero untrusted innerHTML), Promise-returning overlays:
//   - openBlossomStartModal: pick target Blossom server (+ optional multi-server
//     mirroring), streamable video/audio quality override (+ integrated
//     transcription engine selector matching Settings → Advanced → Transcription),
//     and direct page assets (WebVTT transcript sidecar, screenshot, source
//     PDF/EPUB, figures/article images, or attached local files).
//   - openBlossomConfirmModal: shown after Phase A prepares the faststart file,
//     displaying exact byte size, resolution, codecs, sha256, and target
//     server disclosure BEFORE signing kind-24242 or uploading bytes.
//
// Theme contract: matches X-Ray's dark-default (`:root`) + light-mode
// (`@media (prefers-color-scheme: light)`) tokens (`--xr-bg`, `--xr-surface`,
// `--xr-surface-2`, `--xr-text`, `--xr-text-dim`, `--xr-border`, `--xr-primary`)
// with >= 7:1 contrast in both daytime and nighttime OS modes.

import {
    BLOSSOM_QUALITY_PRESETS,
    BLOSSOM_QUALITY_LABELS,
    normalizeBlossomQuality,
    formatBytes
} from '../shared/blossom.js';

let _stylesInjected = false;

function ensureStyles() {
    if (_stylesInjected || typeof document === 'undefined') return;
    _stylesInjected = true;
    const style = document.createElement('style');
    style.textContent = `
.xr-blossom {
  position: fixed; inset: 0; z-index: 10050; display: flex; align-items: center; justify-content: center;
  font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  color-scheme: dark;
  --xr-b-surface: var(--xr-surface, #242424);
  --xr-b-subtle: var(--xr-surface-2, #2e2e2e);
  --xr-b-input: var(--xr-bg, #181a1f);
  --xr-b-text: var(--xr-text, #f3f4f6);
  --xr-b-muted: #c4c9d4;
  --xr-b-border: #454b56;
  --xr-b-primary: #7c3aed;
  --xr-b-primary-hover: #6d28d9;
  --xr-b-warn-bg: rgba(251, 191, 36, 0.16);
  --xr-b-warn-border: rgba(251, 191, 36, 0.55);
  --xr-b-warn-text: #fef3c7;
  --xr-b-ok-bg: rgba(52, 211, 153, 0.16);
  --xr-b-ok-border: rgba(52, 211, 153, 0.45);
  --xr-b-ok-text: #a7f3d0;
  --xr-b-link: #c4b5fd;
}
@media (prefers-color-scheme: light) {
  .xr-blossom {
    color-scheme: light;
    --xr-b-surface: var(--xr-surface, #ffffff);
    --xr-b-subtle: var(--xr-surface-2, #f3f4f6);
    --xr-b-input: #ffffff;
    --xr-b-text: var(--xr-text, #111827);
    --xr-b-muted: #4b5563;
    --xr-b-border: #cbd5e1;
    --xr-b-primary: #6d28d9;
    --xr-b-primary-hover: #5b21b6;
    --xr-b-warn-bg: #fef3c7;
    --xr-b-warn-border: #d97706;
    --xr-b-warn-text: #78350f;
    --xr-b-ok-bg: #dcfce7;
    --xr-b-ok-border: #16a34a;
    --xr-b-ok-text: #14532d;
    --xr-b-link: #5b21b6;
  }
}
.xr-blossom [hidden] { display: none !important; }
.xr-blossom__backdrop { position: absolute; inset: 0; background: rgba(6, 8, 12, 0.68); }
.xr-blossom__card {
  position: relative; z-index: 1; width: min(560px, 94vw); max-height: 88vh; overflow: auto;
  background: var(--xr-b-surface); color: var(--xr-b-text);
  border: 1px solid var(--xr-b-border); border-radius: 10px;
  box-shadow: 0 18px 44px rgba(0, 0, 0, 0.42);
  padding: 18px 20px; display: flex; flex-direction: column; gap: 12px;
}
.xr-blossom__title { margin: 0; font-size: 16px; font-weight: 600; color: var(--xr-b-text); }
.xr-blossom__hint { margin: 0; font-size: 12.5px; color: var(--xr-b-muted); }
.xr-blossom__field { display: flex; flex-direction: column; gap: 5px; }
.xr-blossom__check { display: flex; align-items: flex-start; gap: 8px; font-size: 13px; color: var(--xr-b-text); cursor: pointer; }
.xr-blossom__check input { margin-top: 3px; accent-color: var(--xr-b-primary); }
.xr-blossom__label { font-size: 12.5px; font-weight: 600; color: var(--xr-b-text); }
.xr-blossom__select, .xr-blossom__file {
  padding: 7px 9px; border: 1px solid var(--xr-b-border); border-radius: 6px;
  background: var(--xr-b-input); color: var(--xr-b-text); font: inherit;
}
.xr-blossom__select option { background: var(--xr-b-input); color: var(--xr-b-text); }
.xr-blossom__select:disabled { opacity: 0.55; cursor: not-allowed; }
.xr-blossom__box {
  padding: 10px 12px; border-radius: 7px; border: 1px solid var(--xr-b-border);
  background: var(--xr-b-subtle); color: var(--xr-b-text); font-size: 12.5px;
  display: flex; flex-direction: column; gap: 7px;
}
.xr-blossom__box--warn { border-color: var(--xr-b-warn-border); background: var(--xr-b-warn-bg); color: var(--xr-b-warn-text); }
.xr-blossom__box--ok { border-color: var(--xr-b-ok-border); background: var(--xr-b-ok-bg); color: var(--xr-b-ok-text); }
.xr-blossom__sub { padding-left: 22px; display: flex; flex-direction: column; gap: 6px; }
.xr-blossom__link { color: var(--xr-b-link); text-decoration: underline; cursor: pointer; background: none; border: none; padding: 0; font: inherit; text-align: left; }
.xr-blossom__mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; word-break: break-all; color: var(--xr-b-text); }
.xr-blossom__foot { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; margin-top: 4px; }
.xr-blossom__btn {
  padding: 7px 13px; border-radius: 6px; border: 1px solid var(--xr-b-border);
  background: var(--xr-b-subtle); color: var(--xr-b-text); font: 500 13px/1.2 inherit; cursor: pointer;
}
.xr-blossom__btn:hover:not(:disabled) { border-color: var(--xr-b-primary); }
.xr-blossom__btn--primary { background: var(--xr-b-primary); border-color: var(--xr-b-primary); color: #ffffff; font-weight: 600; }
.xr-blossom__btn--primary:hover:not(:disabled) { background: var(--xr-b-primary-hover); border-color: var(--xr-b-primary-hover); }
.xr-blossom__btn:disabled { opacity: 0.48; cursor: not-allowed; }
`;
    document.head.appendChild(style);
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

function scopeBadge(scope) {
    if (scope === 'loopback') return 'local';
    if (scope === 'lan') return 'LAN';
    return 'public HTTPS';
}

function makeCheckboxRow(labelText, checked = false) {
    const row = el('label', 'xr-blossom__check');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !!checked;
    row.appendChild(cb);
    row.appendChild(el('span', null, labelText));
    return { row, cb };
}

const TX_ENGINES = [
    {
        id: 'local',
        label: 'Local (WhisperX — on this device, free)',
        disclosure: 'Extracts audio locally and runs WhisperX + speaker diarization on your machine. Nothing leaves this device.'
    },
    {
        id: 'assemblyai',
        label: 'AssemblyAI (cloud — ~$0.28/hr)',
        disclosure: 'Extracts audio from the downloaded video and uploads audio to AssemblyAI (fast, no GPU required).'
    },
    {
        id: 'deepgram',
        label: 'Deepgram (cloud — ~$0.26/hr)',
        disclosure: 'Extracts audio from the downloaded video and uploads audio to Deepgram (fast, no GPU required).'
    }
];

function mapDefaultCompanionEngine(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (s === 'assemblyai-direct' || s === 'assemblyai') return 'assemblyai';
    if (s === 'deepgram-direct' || s === 'deepgram') return 'deepgram';
    if (s === 'local') return 'local';
    return null; // 'ask' or unset
}

function describeEngineAvailability(engineId, txInfo) {
    const keys = (txInfo && txInfo.keys) || {};
    const envProvs = (txInfo && txInfo.envProviders) || {};
    if (engineId === 'local') {
        if (txInfo && txInfo.localBlocked) {
            return {
                ready: false,
                message: 'Local WhisperX needs HF_TOKEN set on the companion service — pick AssemblyAI/Deepgram or set HF_TOKEN and restart companion.'
            };
        }
        return { ready: true, message: TX_ENGINES[0].disclosure };
    }
    if (engineId === 'assemblyai') {
        if (keys.assemblyai || envProvs.assemblyai) {
            return { ready: true, message: TX_ENGINES[1].disclosure };
        }
        return { ready: false, needsKey: true, message: 'No AssemblyAI API key saved yet — add one in Settings → Advanced → Transcription.' };
    }
    if (engineId === 'deepgram') {
        if (keys.deepgram || envProvs.deepgram) {
            return { ready: true, message: TX_ENGINES[2].disclosure };
        }
        return { ready: false, needsKey: true, message: 'No Deepgram API key saved yet — add one in Settings → Advanced → Transcription.' };
    }
    return { ready: false, message: 'Unknown transcription engine.' };
}

function pickInitialEngine(txInfo) {
    const pref = mapDefaultCompanionEngine(txInfo && txInfo.defaultEngine);
    if (pref && describeEngineAvailability(pref, txInfo).ready) return pref;
    for (const eng of TX_ENGINES) {
        if (describeEngineAvailability(eng.id, txInfo).ready) return eng.id;
    }
    return pref || 'local';
}

/**
 * Open the archive-start (or pre-publish) modal.
 */
export function openBlossomStartModal({
    article,
    servers = [],
    defaultQuality = '720',
    existingArchive = null,
    existingCount = 0,
    hasStreamable = true,
    canTranscribe = false,
    transcribeInfo = null,
    directCandidates = {},
    mode = 'archive'
} = {}) {
    ensureStyles();
    const activeServers = servers.filter((s) => s && s.enabled !== false && s.url);
    const initialQuality = normalizeBlossomQuality(defaultQuality);
    const cand = directCandidates || {};
    const imageList = Array.isArray(cand.images) ? cand.images : [];
    const txInfo = transcribeInfo || {};
    const showTranscribeSection = Boolean(
        mode === 'archive' && hasStreamable && (
            canTranscribe
            || txInfo.enabled
            || txInfo.directEnabled
            || (txInfo.keys && (txInfo.keys.assemblyai || txInfo.keys.deepgram))
            || txInfo.alreadyTranscribed
        )
    );

    return new Promise((resolve) => {
        const host = el('div', 'xr-blossom');
        const backdrop = el('div', 'xr-blossom__backdrop');
        const card = el('div', 'xr-blossom__card');
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');

        const titleText = mode === 'publish'
            ? (initialQuality === 'audio'
                ? 'Archive audio to Blossom before publishing?'
                : 'Archive video to Blossom before publishing?')
            : (hasStreamable ? 'Archive media & assets to Blossom' : 'Archive page assets to Blossom');
        card.appendChild(el('h3', 'xr-blossom__title', titleText));
        card.appendChild(el('p', 'xr-blossom__hint',
            mode === 'publish'
                ? 'This capture does not have an archived media binary yet. Archive it now (with a one-off quality override if needed) so the published kind-30023 event carries its verified SHA-256 imeta tag, or publish text/transcript only.'
                : (hasStreamable
                    ? 'Video/audio streams via your local companion (faststart MP4 for HTTP range-seeking); page assets (screenshots, PDFs/EPUBs, figures, images, WebVTT transcripts, local files) upload directly from X-Ray. Your Nostr key stays in X-Ray.'
                    : 'Uploads selected assets directly from X-Ray to your Blossom server and attaches verified SHA-256 imeta tags on publish. No companion service needed.')));

        if (existingArchive && existingArchive.sha256) {
            const box = el('div', 'xr-blossom__box');
            box.appendChild(el('strong', null,
                existingCount > 1
                    ? `Currently archived on this capture (${existingCount} Blossom blobs)`
                    : 'Currently archived on this capture'));
            const metaParts = [
                existingArchive.dim || existingArchive.quality || '',
                existingArchive.size ? formatBytes(existingArchive.size) : '',
                existingArchive.faststart ? 'faststart MP4' : (existingArchive.mime || '')
            ].filter(Boolean);
            if (metaParts.length) box.appendChild(el('span', null, metaParts.join(' · ')));
            box.appendChild(el('span', 'xr-blossom__mono', `sha256: ${existingArchive.sha256}`));
            if (existingArchive.url) box.appendChild(el('span', 'xr-blossom__mono', existingArchive.url));
            card.appendChild(box);
        } else if (existingCount > 0) {
            const box = el('div', 'xr-blossom__box');
            box.appendChild(el('strong', null, `${existingCount} Blossom asset${existingCount === 1 ? '' : 's'} already attached to this capture.`));
            card.appendChild(box);
        }

        if (article && article.title) {
            card.appendChild(el('p', 'xr-blossom__hint', `Capture: ${article.title}`));
        }

        // Primary server selector
        const srvWrap = el('label', 'xr-blossom__field');
        srvWrap.appendChild(el('span', 'xr-blossom__label', 'Primary Blossom server'));
        const srvSel = el('select', 'xr-blossom__select');
        srvSel.id = 'xr-blossom-server-select';
        for (let i = 0; i < activeServers.length; i++) {
            const s = activeServers[i];
            const opt = document.createElement('option');
            opt.value = String(i);
            opt.textContent = `${s.url} (${scopeBadge(s.scope)})`;
            srvSel.appendChild(opt);
        }
        if (activeServers.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = 'No Blossom server configured — add one in Settings → Relays';
            srvSel.appendChild(opt);
            srvSel.disabled = true;
        }
        srvWrap.appendChild(srvSel);
        card.appendChild(srvWrap);

        // Optional multi-server mirroring (Slice B.2)
        let mirrorCb = null;
        if (activeServers.length > 1) {
            const mirrorRow = makeCheckboxRow(
                `Also mirror to ${activeServers.length - 1} other enabled Blossom server${activeServers.length - 1 === 1 ? '' : 's'}`,
                false
            );
            mirrorCb = mirrorRow.cb;
            card.appendChild(mirrorRow.row);
        }

        // Streamable media section (YouTube / podcasts / video / embeds)
        let mediaCb = null;
        let qSel = null;
        let alsoTxCb = null;
        let txEngineSel = null;
        let txReady = true;

        if (hasStreamable) {
            const mediaBox = el('div', 'xr-blossom__box');
            if (mode === 'archive') {
                const mRow = makeCheckboxRow(
                    existingArchive ? 'Re-archive streamable video/audio via companion' : 'Archive streamable video/audio via companion',
                    !existingArchive
                );
                mediaCb = mRow.cb;
                mediaBox.appendChild(mRow.row);
            }

            const qWrap = el('label', 'xr-blossom__field');
            qWrap.appendChild(el('span', 'xr-blossom__label',
                'Quality for this archive (one-off override — Settings default unchanged)'));
            qSel = el('select', 'xr-blossom__select');
            qSel.id = 'xr-blossom-quality-select';
            for (const preset of BLOSSOM_QUALITY_PRESETS) {
                const opt = document.createElement('option');
                opt.value = preset;
                opt.textContent = BLOSSOM_QUALITY_LABELS[preset] || preset;
                if (preset === initialQuality) opt.selected = true;
                qSel.appendChild(opt);
            }
            qWrap.appendChild(qSel);
            mediaBox.appendChild(qWrap);

            const highResWarn = el('div', 'xr-blossom__box xr-blossom__box--warn',
                '4K and Original downloads can be multi-gigabyte and slower to upload. The companion remuxes losslessly (no slow CPU re-encode) and shows the exact file size before uploading.');
            highResWarn.hidden = !(initialQuality === '2160' || initialQuality === 'max');
            mediaBox.appendChild(highResWarn);
            qSel.addEventListener('change', () => {
                highResWarn.hidden = !(qSel.value === '2160' || qSel.value === 'max');
            });

            if (showTranscribeSection) {
                if (txInfo.alreadyTranscribed) {
                    const segStr = txInfo.segmentCount ? `${txInfo.segmentCount} segments` : 'diarized';
                    const spkStr = txInfo.speakerCount ? `, ${txInfo.speakerCount} speaker(s)` : '';
                    mediaBox.appendChild(el('div', 'xr-blossom__box xr-blossom__box--ok',
                        `Already transcribed (${segStr}${spkStr}) — existing diarized transcript will be preserved. Check WebVTT below to archive captions alongside the video.`));
                }

                const txRow = makeCheckboxRow(
                    txInfo.alreadyTranscribed
                        ? 'Re-transcribe while downloading (replaces existing transcript)'
                        : 'Also transcribe while downloading (zero double-download — uses your Transcription settings)',
                    false
                );
                alsoTxCb = txRow.cb;
                mediaBox.appendChild(txRow.row);

                const txSub = el('div', 'xr-blossom__sub');
                txSub.hidden = true;

                const engWrap = el('label', 'xr-blossom__field');
                engWrap.appendChild(el('span', 'xr-blossom__label', 'Transcription engine (matches Settings → Advanced → Transcription)'));
                txEngineSel = el('select', 'xr-blossom__select');
                txEngineSel.id = 'xr-blossom-tx-engine';
                const initialEng = pickInitialEngine(txInfo);
                for (const eng of TX_ENGINES) {
                    const avail = describeEngineAvailability(eng.id, txInfo);
                    const opt = document.createElement('option');
                    opt.value = eng.id;
                    opt.textContent = avail.ready ? eng.label : `${eng.label} [not configured]`;
                    if (eng.id === initialEng) opt.selected = true;
                    txEngineSel.appendChild(opt);
                }
                engWrap.appendChild(txEngineSel);
                txSub.appendChild(engWrap);

                const txNote = el('div', 'xr-blossom__hint', '');
                txSub.appendChild(txNote);

                const txSettingsBtn = el('button', 'xr-blossom__link', 'Open Settings → Advanced → Transcription');
                txSettingsBtn.type = 'button';
                txSettingsBtn.hidden = true;
                txSettingsBtn.addEventListener('click', () => {
                    if (typeof txInfo.onOpenSettings === 'function') txInfo.onOpenSettings();
                });
                txSub.appendChild(txSettingsBtn);

                const syncTxEngineUi = () => {
                    const active = Boolean(alsoTxCb.checked && !alsoTxCb.disabled);
                    txSub.hidden = !active;
                    if (!active) {
                        txReady = true;
                        return;
                    }
                    const avail = describeEngineAvailability(txEngineSel.value, txInfo);
                    txReady = avail.ready;
                    txNote.textContent = avail.message;
                    txNote.className = avail.ready ? 'xr-blossom__hint' : 'xr-blossom__box xr-blossom__box--warn';
                    txSettingsBtn.hidden = !avail.needsKey || typeof txInfo.onOpenSettings !== 'function';
                };
                txEngineSel.addEventListener('change', () => { syncTxEngineUi(); updateGoState(); });
                alsoTxCb.addEventListener('change', () => { syncTxEngineUi(); updateGoState(); });
                mediaBox.appendChild(txSub);
            }

            if (mediaCb) {
                const syncMediaControls = () => {
                    qSel.disabled = !mediaCb.checked;
                    if (alsoTxCb) {
                        alsoTxCb.disabled = !mediaCb.checked;
                        alsoTxCb.dispatchEvent(new Event('change'));
                    }
                };
                mediaCb.addEventListener('change', syncMediaControls);
                syncMediaControls();
            }

            card.appendChild(mediaBox);
        }

        // Direct page-assets section (Slice B.3 + WebVTT sidecar) — archive mode
        let vttCb = null;
        let shotCb = null;
        let docCb = null;
        let imgsCb = null;
        let fileInput = null;
        if (mode === 'archive') {
            const assetsBox = el('div', 'xr-blossom__box');
            assetsBox.appendChild(el('strong', null, 'Page & local assets (direct upload — no companion needed)'));

            if (cand.hasTranscriptVtt || alsoTxCb) {
                const vttRow = makeCheckboxRow(
                    cand.hasTranscriptVtt
                        ? 'Diarized transcript captions (WebVTT sidecar for embedded player)'
                        : 'Attach WebVTT transcript sidecar after combined transcription',
                    Boolean(cand.hasTranscriptVtt)
                );
                vttCb = vttRow.cb;
                if (!cand.hasTranscriptVtt && alsoTxCb) {
                    vttCb.disabled = !alsoTxCb.checked;
                    alsoTxCb.addEventListener('change', () => {
                        const on = Boolean(alsoTxCb.checked && !alsoTxCb.disabled);
                        vttCb.disabled = !on;
                        if (on) vttCb.checked = true;
                        updateGoState();
                    });
                }
                assetsBox.appendChild(vttRow.row);
            }

            if (cand.hasScreenshot) {
                const sRow = makeCheckboxRow('Captured page screenshot', !hasStreamable);
                shotCb = sRow.cb;
                assetsBox.appendChild(sRow.row);
            }

            if (cand.hasSourceDoc) {
                const dRow = makeCheckboxRow(
                    cand.sourceDocLabel || 'Original source document (PDF / EPUB)',
                    true
                );
                docCb = dRow.cb;
                assetsBox.appendChild(dRow.row);
            }

            if (imageList.length > 0) {
                const iRow = makeCheckboxRow(
                    `Article images & extracted figures (${imageList.length})`,
                    !hasStreamable
                );
                imgsCb = iRow.cb;
                assetsBox.appendChild(iRow.row);
            }

            const fileWrap = el('label', 'xr-blossom__field');
            fileWrap.appendChild(el('span', 'xr-blossom__label', 'Attach local file(s) (image, audio, video, PDF — up to 50 MB each)'));
            fileInput = document.createElement('input');
            fileInput.className = 'xr-blossom__file';
            fileInput.type = 'file';
            fileInput.multiple = true;
            fileWrap.appendChild(fileInput);
            const fileHint = el('span', 'xr-blossom__hint', '');
            fileHint.hidden = true;
            fileWrap.appendChild(fileHint);
            fileInput.addEventListener('change', () => {
                const files = Array.from(fileInput.files || []);
                if (files.length === 0) {
                    fileHint.hidden = true;
                } else {
                    const total = files.reduce((s, f) => s + (f.size || 0), 0);
                    fileHint.textContent = `${files.length} file${files.length === 1 ? '' : 's'} selected (${formatBytes(total)})`;
                    fileHint.hidden = false;
                }
                updateGoState();
            });
            assetsBox.appendChild(fileWrap);

            card.appendChild(assetsBox);
        }

        const foot = el('div', 'xr-blossom__foot');
        const cancelBtn = el('button', 'xr-blossom__btn', 'Cancel');
        cancelBtn.type = 'button';
        foot.appendChild(cancelBtn);

        let skipBtn = null;
        if (mode === 'publish') {
            skipBtn = el('button', 'xr-blossom__btn', 'Publish without archiving');
            skipBtn.type = 'button';
            foot.appendChild(skipBtn);
        }

        const goBtn = el('button', 'xr-blossom__btn xr-blossom__btn--primary',
            mode === 'publish'
                ? 'Archive & publish'
                : (hasStreamable ? 'Archive selected' : 'Upload assets'));
        goBtn.type = 'button';
        foot.appendChild(goBtn);
        card.appendChild(foot);

        function hasAnythingSelected() {
            if (mode === 'publish') return true;
            if (mediaCb && mediaCb.checked) return true;
            if (vttCb && !vttCb.disabled && vttCb.checked) return true;
            if (shotCb && shotCb.checked) return true;
            if (docCb && docCb.checked) return true;
            if (imgsCb && imgsCb.checked) return true;
            if (fileInput && fileInput.files && fileInput.files.length > 0) return true;
            return false;
        }

        function updateGoState() {
            const txBlocked = Boolean(alsoTxCb && !alsoTxCb.disabled && alsoTxCb.checked && !txReady);
            goBtn.disabled = activeServers.length === 0 || !hasAnythingSelected() || txBlocked;
        }
        for (const cb of [mediaCb, vttCb, shotCb, docCb, imgsCb]) {
            if (cb) cb.addEventListener('change', updateGoState);
        }
        updateGoState();

        host.appendChild(backdrop);
        host.appendChild(card);
        document.body.appendChild(host);

        const close = (result) => {
            document.removeEventListener('keydown', onKey);
            if (host.parentNode) host.parentNode.removeChild(host);
            resolve(result);
        };
        const onKey = (ev) => { if (ev.key === 'Escape') close(null); };
        document.addEventListener('keydown', onKey);
        backdrop.addEventListener('click', () => close(null));
        cancelBtn.addEventListener('click', () => close(null));
        if (skipBtn) skipBtn.addEventListener('click', () => close({ action: 'skip' }));
        goBtn.addEventListener('click', () => {
            const idx = Number(srvSel.value);
            const server = activeServers[idx];
            if (!server) return;
            const mirrorServers = mirrorCb && mirrorCb.checked
                ? activeServers.filter((_, i) => i !== idx)
                : [];
            const archiveMedia = mode === 'publish' ? true : Boolean(mediaCb && mediaCb.checked);
            const alsoTranscribe = Boolean(archiveMedia && alsoTxCb && !alsoTxCb.disabled && alsoTxCb.checked);
            close({
                action: 'archive',
                server,
                mirrorServers,
                archiveMedia,
                quality: qSel ? normalizeBlossomQuality(qSel.value) : initialQuality,
                alsoTranscribe,
                transcribeProvider: alsoTranscribe && txEngineSel ? txEngineSel.value : null,
                direct: {
                    transcriptVtt: Boolean(vttCb && !vttCb.disabled && vttCb.checked),
                    screenshot: Boolean(shotCb && shotCb.checked),
                    sourceDoc: Boolean(docCb && docCb.checked),
                    images: Boolean(imgsCb && imgsCb.checked) ? imageList : [],
                    files: fileInput ? Array.from(fileInput.files || []) : []
                }
            });
        });
    });
}

/**
 * Open the pre-upload confirmation modal after Phase A completes (`awaiting_auth`).
 * Displays exact prepared bytes, codecs, faststart status, SHA-256, and target
 * server disclosure before signing BUD-02 kind-24242.
 *
 * @returns {Promise<boolean>} true to sign & upload, false to cancel & clean temp file
 */
export function openBlossomConfirmModal({ prepared, server, mirrorServers = [] } = {}) {
    ensureStyles();
    const mirrors = Array.isArray(mirrorServers) ? mirrorServers.filter((m) => m && m.url) : [];
    const allTargets = [server, ...mirrors].filter(Boolean);
    const anyPublic = allTargets.some((s) => s.scope !== 'loopback' && s.scope !== 'lan');

    return new Promise((resolve) => {
        const host = el('div', 'xr-blossom');
        const backdrop = el('div', 'xr-blossom__backdrop');
        const card = el('div', 'xr-blossom__card');
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');

        card.appendChild(el('h3', 'xr-blossom__title', 'Confirm Blossom upload'));

        const info = el('div', 'xr-blossom__box');
        info.appendChild(el('strong', null,
            `Ready: ${formatBytes(prepared && prepared.size)} · ${(prepared && prepared.dim) || (prepared && prepared.quality) || 'media'}`));
        const codecLine = [
            prepared && prepared.mime,
            prepared && prepared.vcodec ? `video: ${prepared.vcodec}` : null,
            prepared && prepared.acodec ? `audio: ${prepared.acodec}` : null,
            prepared && prepared.faststart ? 'faststart (range-seek ready)' : 'original container'
        ].filter(Boolean).join(' · ');
        info.appendChild(el('span', null, codecLine));
        info.appendChild(el('span', 'xr-blossom__mono', `sha256: ${(prepared && prepared.sha256) || ''}`));
        info.appendChild(el('span', null, `Primary server: ${(server && server.url) || ''} (${scopeBadge(server && server.scope)})`));
        if (mirrors.length > 0) {
            info.appendChild(el('span', null,
                `Mirror servers (${mirrors.length}): ${mirrors.map((m) => `${m.url} (${scopeBadge(m.scope)})`).join(', ')}`));
        }
        if (prepared && prepared.transcription && Array.isArray(prepared.transcription.segments)) {
            const prov = prepared.transcription.model_info && prepared.transcription.model_info.provider;
            info.appendChild(el('div', 'xr-blossom__box xr-blossom__box--ok',
                `Combined transcription ready (${prepared.transcription.segments.length} diarized segments${prov ? ` via ${prov}` : ''}) — will be adopted into this capture.`));
        }
        card.appendChild(info);

        const note = el(
            'div',
            anyPublic ? 'xr-blossom__box xr-blossom__box--warn' : 'xr-blossom__box',
            anyPublic
                ? 'Public Blossom server notice: uploaded blobs are publicly readable by anyone who knows the SHA-256 (and many servers expose /list/<pubkey>). Copyrighted third-party video may also be removed by the host.'
                : 'Local / LAN Blossom server: bytes stay on your own server. Signed kind-30023 events pin the SHA-256 hash and media metadata in imeta without leaking your local URL; your local X-Ray archive keeps the full URL.'
        );
        card.appendChild(note);

        const foot = el('div', 'xr-blossom__foot');
        const cancelBtn = el('button', 'xr-blossom__btn', 'Cancel (delete temp file)');
        cancelBtn.type = 'button';
        const uploadBtn = el('button', 'xr-blossom__btn xr-blossom__btn--primary', 'Sign & upload');
        uploadBtn.type = 'button';
        foot.appendChild(cancelBtn);
        foot.appendChild(uploadBtn);
        card.appendChild(foot);

        host.appendChild(backdrop);
        host.appendChild(card);
        document.body.appendChild(host);

        const close = (ok) => {
            document.removeEventListener('keydown', onKey);
            if (host.parentNode) host.parentNode.removeChild(host);
            resolve(ok);
        };
        const onKey = (ev) => { if (ev.key === 'Escape') close(false); };
        document.addEventListener('keydown', onKey);
        backdrop.addEventListener('click', () => close(false));
        cancelBtn.addEventListener('click', () => close(false));
        uploadBtn.addEventListener('click', () => close(true));
    });
}
