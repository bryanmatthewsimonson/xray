// Inline Blossom media playback for X-Ray Network feed cards.
//
// Keeps src/network/index.js under its strict structure-guards line ceiling
// while mounting playable <video controls> / <audio controls> directly on
// kind-30023 feed rows carrying Blossom NIP-92 `imeta` tags (resolving both
// public HTTPS URLs and hash-only `imeta` against configured Blossom servers).

import {
    parseImetaTags,
    resolveBlossomPlaybackUrls,
    formatBytes
} from '../shared/blossom.js';

let _stylesInjected = false;

function ensureNetworkBlossomStyles() {
    if (_stylesInjected || typeof document === 'undefined') return;
    _stylesInjected = true;
    const style = document.createElement('style');
    style.textContent = `
.xr-netmedia {
  margin: 8px 0 6px; border-radius: 7px; overflow: hidden;
  color-scheme: dark;
  --xr-nm-surface: var(--xr-surface, #242424);
  --xr-nm-subtle: var(--xr-surface-2, #2e2e2e);
  --xr-nm-text: var(--xr-text, #f3f4f6);
  --xr-nm-muted: #c4c9d4;
  --xr-nm-border: #454b56;
  --xr-nm-primary: #8b5cf6;
  border: 1px solid var(--xr-nm-border);
  background: var(--xr-nm-surface);
  color: var(--xr-nm-text);
}
@media (prefers-color-scheme: light) {
  .xr-netmedia {
    color-scheme: light;
    --xr-nm-surface: var(--xr-surface, #ffffff);
    --xr-nm-subtle: var(--xr-surface-2, #f3f4f6);
    --xr-nm-text: var(--xr-text, #111827);
    --xr-nm-muted: #374151;
    --xr-nm-border: #cbd5e1;
    --xr-nm-primary: #6d28d9;
  }
}
.xr-netmedia__video { width: 100%; max-height: 360px; display: block; background: #000; }
.xr-netmedia__audio { width: 100%; display: block; padding: 8px 10px; box-sizing: border-box; }
.xr-netmedia__bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 7px 10px; font-size: 12px; color: var(--xr-nm-muted); background: var(--xr-nm-subtle); border-top: 1px solid var(--xr-nm-border); }
.xr-netmedia__link { margin-left: auto; color: var(--xr-nm-text); background: var(--xr-nm-surface); text-decoration: none; border: 1px solid var(--xr-nm-border); border-radius: 4px; padding: 2px 7px; font-weight: 500; }
.xr-netmedia__link:hover { border-color: var(--xr-nm-primary); }
`;
    document.head.appendChild(style);
}

function getBlossomServers() {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage({ type: 'xray:blossom:config' }, (resp) => {
                resolve(Array.isArray(resp && resp.servers) ? resp.servers : []);
            });
        } catch (_) {
            resolve([]);
        }
    });
}

/**
 * Hydrate any `kind: 30023` Network feed row whose signed event carries a
 * playable video/audio `imeta` tag with an embedded `<video>` / `<audio>` player.
 */
export function hydrateNetworkBlossomMedia(feedRootEl, items) {
    if (!feedRootEl || !Array.isArray(items) || items.length === 0) return;
    const candidates = [];
    for (const item of items) {
        if (!item || !item.event || item.event.kind !== 30023 || !item.event.id) continue;
        const entries = parseImetaTags(item.event.tags);
        const primary = entries.find((e) => {
            const m = String(e.mime || '').toLowerCase();
            return (e.role || 'primary') === 'primary' && (m.startsWith('video/') || m.startsWith('audio/'));
        });
        if (!primary) continue;
        const transcript = entries.find((e) => e.role === 'transcript') || null;
        const posterTag = (item.event.tags || []).find((t) => Array.isArray(t) && t[0] === 'image' && /^https?:\/\//i.test(String(t[1] || '')));
        candidates.push({
            eventId: item.event.id,
            primary,
            transcript,
            poster: posterTag ? String(posterTag[1]) : null
        });
    }
    if (candidates.length === 0) return;

    getBlossomServers().then((servers) => {
        if (!feedRootEl.isConnected) return;
        ensureNetworkBlossomStyles();
        for (const c of candidates) {
            const row = feedRootEl.querySelector(`li[data-ev-id="${CSS.escape(c.eventId)}"]`);
            if (!row || row.querySelector('.xr-netmedia')) continue;
            const urls = resolveBlossomPlaybackUrls(c.primary, servers);
            if (urls.length === 0) continue;

            const isAudio = String(c.primary.mime || '').toLowerCase().startsWith('audio/');
            const wrap = document.createElement('div');
            wrap.className = 'xr-netmedia';

            const media = document.createElement(isAudio ? 'audio' : 'video');
            media.className = isAudio ? 'xr-netmedia__audio' : 'xr-netmedia__video';
            media.controls = true;
            media.preload = 'metadata';
            if (!isAudio) {
                media.playsInline = true;
                if (c.poster) media.poster = c.poster;
            }
            for (const u of urls) {
                const src = document.createElement('source');
                src.src = u;
                if (c.primary.mime) src.type = c.primary.mime;
                media.appendChild(src);
            }
            if (!isAudio && c.transcript) {
                const vttUrls = resolveBlossomPlaybackUrls(c.transcript, servers);
                if (vttUrls.length > 0) {
                    const track = document.createElement('track');
                    track.kind = 'subtitles';
                    track.label = 'Transcript (Blossom)';
                    track.src = vttUrls[0];
                    media.appendChild(track);
                }
            }
            wrap.appendChild(media);

            const bar = document.createElement('div');
            bar.className = 'xr-netmedia__bar';
            const meta = [
                isAudio ? 'Archived audio (Blossom)' : 'Archived video (Blossom)',
                c.primary.dim || '',
                c.primary.size ? formatBytes(c.primary.size) : '',
                c.primary.sha256 ? `sha256: ${c.primary.sha256.slice(0, 12)}…` : ''
            ].filter(Boolean).join(' · ');
            const span = document.createElement('span');
            span.textContent = meta;
            bar.appendChild(span);

            const link = document.createElement('a');
            link.className = 'xr-netmedia__link';
            link.href = urls[0];
            link.target = '_blank';
            link.rel = 'noopener';
            link.textContent = 'Open ↗';
            bar.appendChild(link);
            wrap.appendChild(bar);

            const details = row.querySelector('details');
            if (details) row.insertBefore(wrap, details);
            else row.appendChild(wrap);
        }
    }).catch(() => {});
}
