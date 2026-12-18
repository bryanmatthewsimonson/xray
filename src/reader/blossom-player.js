// Embedded playable Blossom media player + archived assets strip for the
// Reader (and reusable in Preview mode).
//
// Renders strictly OUTSIDE `.xr-article__body` (in `#xr-blossom-player-host`),
// so mounting or updating the player never mutates `state.htmlDraft`,
// `state.markdownDraft`, or the canonical article hash (`x` tag).
//
// Features:
//   - Native HTML5 `<video controls>` or `<audio controls>` backed by
//     `resolveBlossomPlaybackUrls(entry, configuredServers)` — works both for
//     fresh local captures AND for relay-reconstructed `kind: 30023` events
//     whose `imeta` pinned only `x <sha256>`.
//   - Transcript timestamp click-to-seek: clicking `[MM:SS]` / `&t=Ns` / `#t=Ns`
//     links in `.xr-article__body` seeks the embedded Blossom player directly
//     (Cmd/Ctrl-click still opens the external link in a new tab).
//   - Compact archived-assets strip for WebVTT transcript sidecars,
//     screenshots, PDFs/EPUBs, figures, images, and attached files.

import {
    resolveBlossomPlaybackUrls,
    resolveArchivedImageUrls,
    inlineDataSourceRef,
    formatBytes
} from '../shared/blossom.js';

let _stylesInjected = false;

function ensurePlayerStyles() {
    if (_stylesInjected || typeof document === 'undefined') return;
    _stylesInjected = true;
    const style = document.createElement('style');
    style.textContent = `
.xr-bplayer {
  margin: 16px 0 20px; border-radius: 10px; overflow: hidden;
  color-scheme: dark;
  --xr-bp-surface: var(--xr-surface, #242424);
  --xr-bp-subtle: var(--xr-surface-2, #2e2e2e);
  --xr-bp-text: var(--xr-text, #f3f4f6);
  --xr-bp-muted: #c4c9d4;
  --xr-bp-border: #454b56;
  --xr-bp-primary: #8b5cf6;
  --xr-bp-badge-bg: rgba(96, 165, 250, 0.22);
  --xr-bp-badge-text: #bfdbfe;
  --xr-bp-badge-border: rgba(147, 197, 253, 0.4);
  --xr-bp-ok-bg: rgba(52, 211, 153, 0.2);
  --xr-bp-ok-text: #a7f3d0;
  --xr-bp-ok-border: rgba(52, 211, 153, 0.45);
  --xr-bp-err-bg: rgba(251, 191, 36, 0.16);
  --xr-bp-err-text: #fef3c7;
  --xr-bp-err-border: rgba(251, 191, 36, 0.5);
  border: 1px solid var(--xr-bp-border);
  background: var(--xr-bp-surface);
  color: var(--xr-bp-text);
}
@media (prefers-color-scheme: light) {
  .xr-bplayer {
    color-scheme: light;
    --xr-bp-surface: var(--xr-surface, #ffffff);
    --xr-bp-subtle: var(--xr-surface-2, #f3f4f6);
    --xr-bp-text: var(--xr-text, #111827);
    --xr-bp-muted: #374151;
    --xr-bp-border: #cbd5e1;
    --xr-bp-primary: #6d28d9;
    --xr-bp-badge-bg: #dbeafe;
    --xr-bp-badge-text: #1e3a8a;
    --xr-bp-badge-border: #93c5fd;
    --xr-bp-ok-bg: #dcfce7;
    --xr-bp-ok-text: #14532d;
    --xr-bp-ok-border: #86efac;
    --xr-bp-err-bg: #fef3c7;
    --xr-bp-err-text: #78350f;
    --xr-bp-err-border: #f59e0b;
  }
}
.xr-bplayer [hidden] { display: none !important; }
.xr-bplayer__stage { background: #0c0e14; display: flex; align-items: center; justify-content: center; }
.xr-bplayer__video { width: 100%; max-height: 540px; display: block; background: #000; }
.xr-bplayer__audio-wrap { padding: 14px 16px; background: var(--xr-bp-surface); }
.xr-bplayer__audio { width: 100%; display: block; }
.xr-bplayer__bar { padding: 10px 14px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; font-size: 12.5px; color: var(--xr-bp-muted); background: var(--xr-bp-subtle); border-top: 1px solid var(--xr-bp-border); }
.xr-bplayer__badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 600; background: var(--xr-bp-badge-bg); color: var(--xr-bp-badge-text); border: 1px solid var(--xr-bp-badge-border); }
.xr-bplayer__badge--ok { background: var(--xr-bp-ok-bg); color: var(--xr-bp-ok-text); border-color: var(--xr-bp-ok-border); }
.xr-bplayer__mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: var(--xr-bp-text); }
.xr-bplayer__spacer { flex: 1; }
.xr-bplayer__action { padding: 3px 9px; border-radius: 5px; border: 1px solid var(--xr-bp-border); background: var(--xr-bp-surface); color: var(--xr-bp-text); font-size: 12px; font-weight: 500; cursor: pointer; text-decoration: none; }
.xr-bplayer__action:hover { border-color: var(--xr-bp-primary); }
.xr-bplayer__err { padding: 10px 14px; font-size: 12.5px; color: var(--xr-bp-err-text); background: var(--xr-bp-err-bg); border-top: 1px solid var(--xr-bp-err-border); }
.xr-bplayer__assets { padding: 10px 14px; border-top: 1px solid var(--xr-bp-border); background: var(--xr-bp-surface); color: var(--xr-bp-text); font-size: 12.5px; }
.xr-bplayer__assets summary { cursor: pointer; font-weight: 600; user-select: none; color: var(--xr-bp-text); }
.xr-bplayer__asset-list { margin-top: 8px; display: flex; flex-direction: column; gap: 8px; }
.xr-bplayer__asset-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 7px 9px; border-radius: 6px; background: var(--xr-bp-subtle); color: var(--xr-bp-text); border: 1px solid var(--xr-bp-border); }
.xr-bplayer__thumb { width: 52px; height: 38px; object-fit: cover; border-radius: 4px; border: 1px solid var(--xr-bp-border); }
`;
    document.head.appendChild(style);
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
}

const ROLE_LABELS = {
    primary: 'Primary media',
    transcript: 'Transcript (WebVTT)',
    screenshot: 'Screenshot',
    'source-doc': 'Source document',
    figure: 'Figure',
    image: 'Image',
    attachment: 'Attachment'
};

/**
 * Parse a timestamp link href (`?t=123`, `&t=123s`, `#t=12.5`) or `[MM:SS]` /
 * `[H:MM:SS]` text into seconds, or null if not a timestamp link.
 */
export function parseSeekSecondsFromLink(href, linkText = '') {
    const rawHref = String(href || '');
    const qMatch = /[?&#]t=(\d+(?:\.\d+)?)s?\b/i.exec(rawHref);
    if (qMatch) {
        const secs = Number(qMatch[1]);
        if (Number.isFinite(secs) && secs >= 0) return secs;
    }
    const text = String(linkText || '').trim();
    const hms = /^\[?(\d{1,2}):(\d{2})(?::(\d{2}))?\]?$/.exec(text);
    if (hms) {
        if (hms[3] != null) {
            return parseInt(hms[1], 10) * 3600 + parseInt(hms[2], 10) * 60 + parseInt(hms[3], 10);
        }
        return parseInt(hms[1], 10) * 60 + parseInt(hms[2], 10);
    }
    return null;
}

function isAudioEntry(entry) {
    const mime = String((entry && entry.mime) || '').toLowerCase();
    return mime.startsWith('audio/') || (entry && entry.quality === 'audio');
}

function isVideoEntry(entry) {
    const mime = String((entry && entry.mime) || '').toLowerCase();
    if (mime.startsWith('video/')) return true;
    return (entry && (entry.role || 'primary') === 'primary' && !isAudioEntry(entry) && !mime.startsWith('image/') && !mime.startsWith('text/') && mime !== 'application/pdf' && mime !== 'application/epub+zip');
}

function bindImageFallbackChain(img, chain) {
    if (!img || !Array.isArray(chain) || chain.length === 0) return;
    const current = img.getAttribute('src') || '';
    if (current === chain[0]) return;
    let idx = 0;
    const onError = () => {
        idx += 1;
        if (idx < chain.length) {
            img.src = chain[idx];
        } else if (typeof img.removeEventListener === 'function') {
            img.removeEventListener('error', onError);
        }
    };
    if (typeof img.addEventListener === 'function') {
        img.addEventListener('error', onError);
    }
    img.src = chain[0];
}

/**
 * Display-layer hydration for header (`.xr-article__featured`) and inline
 * article images (`bodyEl img`): swaps each archived image's `src` to its
 * Blossom URL (with automatic fallback to remaining Blossom mirrors and then
 * the original URL if the Blossom server is offline) while preserving the
 * original URL on `data-xray-origin-src` so HTML→Markdown round-trips and the
 * canonical article hash (`x`) stay byte-identical.
 *
 * Returns the number of `<img>` elements linked to Blossom archives.
 */
export function hydrateBlossomArticleImages(articleEl, article, configuredServers = [], { bodyEl = null } = {}) {
    if (!article || !Array.isArray(article.mediaArchive) || article.mediaArchive.length === 0) return 0;
    const imgs = [];
    const seen = new Set();
    const pushImgs = (list) => {
        if (!list) return;
        for (const img of list) {
            if (img && !seen.has(img)) {
                seen.add(img);
                imgs.push(img);
            }
        }
    };
    if (articleEl && typeof articleEl.querySelectorAll === 'function') {
        pushImgs(articleEl.querySelectorAll('.xr-article__featured, .xr-video__thumb img'));
    }
    if (bodyEl && typeof bodyEl.querySelectorAll === 'function') {
        pushImgs(bodyEl.querySelectorAll('img'));
    }

    let linked = 0;
    for (const img of imgs) {
        const curSrc = img.getAttribute('src') || '';
        const figHash = img.getAttribute('data-xray-figure')
            || (curSrc.startsWith('xray-figure:') ? curSrc.slice('xray-figure:'.length) : '');
        if (figHash) {
            // Local IndexedDB hydration (blob: URL) already has the bytes;
            // fall back to Blossom when the local byte cache is missing
            // (e.g. relay-reconstructed article on another device).
            if (curSrc.startsWith('blob:')) continue;
            const resolved = resolveArchivedImageUrls(`xray-figure:${figHash}`, article, configuredServers);
            if (!resolved) continue;
            img.setAttribute('data-xray-figure', figHash);
            img.setAttribute('data-xray-blossom-sha256', resolved.entry.sha256);
            bindImageFallbackChain(img, resolved.urls);
            linked++;
            continue;
        }

        const originSrc = img.getAttribute('data-xray-origin-src') || curSrc;
        if (!originSrc || originSrc.startsWith('blob:')) continue;
        const lookupRef = originSrc.startsWith('data:') ? inlineDataSourceRef(originSrc) : originSrc;
        const resolved = resolveArchivedImageUrls(lookupRef, article, configuredServers);
        if (!resolved) continue;

        img.setAttribute('data-xray-origin-src', originSrc);
        img.setAttribute('data-xray-blossom-sha256', resolved.entry.sha256);
        const chain = [...resolved.urls];
        if (!chain.includes(originSrc)) chain.push(originSrc);
        bindImageFallbackChain(img, chain);
        linked++;
    }
    return linked;
}

/**
 * Render the embedded playable Blossom player (for archived video/audio) and
 * the archived-assets strip into `hostEl`.
 *
 * Returns `{ mediaEl }` (the `<video>` or `<audio>` element if one was mounted,
 * else `null`) so the caller can hook transcript timestamp click-to-seek.
 */
export function renderBlossomPlayer(hostEl, article, configuredServers = [], { bodyEl = null } = {}) {
    if (!hostEl) return { mediaEl: null };
    hostEl.replaceChildren();
    const archive = article && Array.isArray(article.mediaArchive)
        ? article.mediaArchive.filter((e) => e && (e.sha256 || e.url))
        : [];
    if (archive.length === 0) {
        hostEl.hidden = true;
        return { mediaEl: null };
    }
    ensurePlayerStyles();
    hostEl.hidden = false;

    const primary = archive.find((e) => (e.role || 'primary') === 'primary' && (isVideoEntry(e) || isAudioEntry(e))) || null;
    const transcriptVtt = archive.find((e) => e.role === 'transcript') || null;
    const others = archive.filter((e) => e !== primary);

    const card = el('section', 'xr-bplayer');
    card.setAttribute('aria-label', 'Archived Blossom media');

    let mediaEl = null;

    if (primary) {
        const urls = resolveBlossomPlaybackUrls(primary, configuredServers);
        const audioOnly = isAudioEntry(primary);

        const errBox = el('div', 'xr-bplayer__err');
        errBox.hidden = true;

        if (urls.length > 0) {
            mediaEl = document.createElement(audioOnly ? 'audio' : 'video');
            mediaEl.className = audioOnly ? 'xr-bplayer__audio' : 'xr-bplayer__video';
            mediaEl.controls = true;
            mediaEl.preload = 'metadata';
            if (!audioOnly) {
                mediaEl.playsInline = true;
                if (article && article.featuredImage && /^https?:\/\//i.test(article.featuredImage)) {
                    const archivedPoster = resolveArchivedImageUrls(article.featuredImage, article, configuredServers);
                    mediaEl.poster = (archivedPoster && archivedPoster.urls[0]) || article.featuredImage;
                }
            }
            for (const u of urls) {
                const src = document.createElement('source');
                src.src = u;
                if (primary.mime) src.type = primary.mime;
                mediaEl.appendChild(src);
            }
            // Attach WebVTT captions track when a transcript sidecar is also archived.
            if (transcriptVtt && !audioOnly) {
                const vttUrls = resolveBlossomPlaybackUrls(transcriptVtt, configuredServers);
                if (vttUrls.length > 0) {
                    const track = document.createElement('track');
                    track.kind = 'subtitles';
                    track.label = 'Transcript (Blossom)';
                    track.src = vttUrls[0];
                    mediaEl.appendChild(track);
                }
            }
            const lastSource = mediaEl.querySelector('source:last-of-type');
            if (lastSource) {
                lastSource.addEventListener('error', () => {
                    errBox.textContent = `Could not play archived media from ${urls[0]} — verify your Blossom server is running and pins ${primary.sha256 ? primary.sha256.slice(0, 12) + '…' : 'this blob'}.`;
                    errBox.hidden = false;
                });
            }
            const stage = el('div', audioOnly ? 'xr-bplayer__audio-wrap' : 'xr-bplayer__stage');
            stage.appendChild(mediaEl);
            card.appendChild(stage);
        } else {
            errBox.textContent = `Archived media hash pinned (${primary.sha256 ? primary.sha256.slice(0, 16) + '…' : ''}), but no Blossom server URL is configured in Settings → Relays to stream it.`;
            errBox.hidden = false;
        }

        // Metadata bar
        const bar = el('div', 'xr-bplayer__bar');
        bar.appendChild(el('span', 'xr-bplayer__badge xr-bplayer__badge--ok',
            audioOnly ? 'Archived audio (Blossom)' : 'Archived video (Blossom)'));
        const metaParts = [
            primary.dim || (primary.quality ? (primary.quality === 'max' ? 'Original' : primary.quality === 'audio' ? 'Audio' : `${primary.quality}p`) : ''),
            primary.size ? formatBytes(primary.size) : '',
            primary.faststart ? 'faststart' : '',
            primary.vcodec && primary.acodec ? `${primary.vcodec}/${primary.acodec}` : (primary.mime || '')
        ].filter(Boolean);
        if (metaParts.length) bar.appendChild(el('span', null, metaParts.join(' · ')));
        if (primary.sha256) {
            bar.appendChild(el('span', 'xr-bplayer__mono', `sha256: ${primary.sha256.slice(0, 12)}…`));
        }
        bar.appendChild(el('span', 'xr-bplayer__spacer'));

        if (primary.sha256 && navigator.clipboard && navigator.clipboard.writeText) {
            const copyHash = el('button', 'xr-bplayer__action', 'Copy sha256');
            copyHash.type = 'button';
            copyHash.addEventListener('click', () => {
                navigator.clipboard.writeText(primary.sha256).then(() => {
                    copyHash.textContent = 'Copied';
                    setTimeout(() => { copyHash.textContent = 'Copy sha256'; }, 1500);
                }).catch(() => {});
            });
            bar.appendChild(copyHash);
        }
        if (urls.length > 0) {
            const openLink = el('a', 'xr-bplayer__action', 'Open file ↗');
            openLink.href = urls[0];
            openLink.target = '_blank';
            openLink.rel = 'noopener';
            bar.appendChild(openLink);
        }
        card.appendChild(bar);
        card.appendChild(errBox);
    }

    if (others.length > 0) {
        const details = el('details', 'xr-bplayer__assets');
        // Keep the assets strip compact/collapsed by default so text articles
        // (e.g. Substack with auto-archived images) stay uncluttered above the body.
        details.open = false;
        details.appendChild(el('summary', null,
            `📦 Archived to Blossom (${others.length} asset${others.length === 1 ? '' : 's'})`));
        const list = el('div', 'xr-bplayer__asset-list');
        for (const item of others) {
            const row = el('div', 'xr-bplayer__asset-row');
            const urls = resolveBlossomPlaybackUrls(item, configuredServers);
            const isImg = String(item.mime || '').toLowerCase().startsWith('image/');
            if (isImg && urls.length > 0) {
                const img = document.createElement('img');
                img.className = 'xr-bplayer__thumb';
                img.src = urls[0];
                img.alt = item.alt || item.role || 'Archived image';
                img.loading = 'lazy';
                row.appendChild(img);
            }
            row.appendChild(el('span', 'xr-bplayer__badge', ROLE_LABELS[item.role] || item.role || 'Asset'));
            const descParts = [
                item.alt || item.mime || '',
                item.size ? formatBytes(item.size) : ''
            ].filter(Boolean);
            if (descParts.length) row.appendChild(el('span', null, descParts.join(' · ')));
            if (item.sha256) row.appendChild(el('span', 'xr-bplayer__mono', item.sha256.slice(0, 12) + '…'));
            row.appendChild(el('span', 'xr-bplayer__spacer'));
            if (urls.length > 0) {
                const a = el('a', 'xr-bplayer__action', 'Open ↗');
                a.href = urls[0];
                a.target = '_blank';
                a.rel = 'noopener';
                row.appendChild(a);
            }
            list.appendChild(row);
        }
        details.appendChild(list);
        card.appendChild(details);
    }

    hostEl.appendChild(card);

    // When a playable Blossom <video> is mounted right below the platform
    // video header, hide the duplicate static YouTube/TikTok thumbnail card
    // (the player itself already displays `article.featuredImage` as poster).
    const parentEl = hostEl.parentElement;
    if (parentEl) {
        const staticThumb = parentEl.querySelector('.xr-video__thumb');
        if (staticThumb) {
            staticThumb.hidden = Boolean(mediaEl && mediaEl.tagName === 'VIDEO');
        }
    }

    // Link header (.xr-article__featured) and inline body images to their
    // archived Blossom URLs (preserving data-xray-origin-src for round-trips).
    hydrateBlossomArticleImages(parentEl, article, configuredServers, { bodyEl });

    // Bind transcript timestamp click-to-seek on the article body when a
    // playable Blossom media element is present.
    if (mediaEl && bodyEl && !bodyEl.dataset.xrBlossomSeekBound) {
        bodyEl.dataset.xrBlossomSeekBound = '1';
        bodyEl.addEventListener('click', (ev) => {
            if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
            const anchor = ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('a[href]') : null;
            if (!anchor) return;
            const livePlayer = hostEl.querySelector('video, audio');
            if (!livePlayer) return;
            const secs = parseSeekSecondsFromLink(anchor.getAttribute('href'), anchor.textContent);
            if (secs == null) return;
            ev.preventDefault();
            try {
                livePlayer.currentTime = secs;
                const p = livePlayer.play();
                if (p && typeof p.catch === 'function') p.catch(() => {});
                livePlayer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            } catch (_) { /* ignore seek before metadata */ }
        });
    }

    return { mediaEl };
}
