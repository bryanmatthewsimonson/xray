// Portal Inspector — Blossom media playback, liveness check (HEAD), and
// one-click cross-server mirroring (Slice B.4: supports local self-hosted
// Blossom -> remote Cloudflare R2 migration as well as public BUD-04 /mirror).
//
// Kept in its own module beside inspector.js so portal/index.js never grows
// past its shrink-only structure-guards ceiling.

import { el } from './dom.js';
import {
    parseImetaTag,
    resolveBlossomPlaybackUrls,
    formatBytes
} from '../shared/blossom.js';
import { getArticle } from '../shared/archive-cache.js';

let _stylesInjected = false;

function ensurePortalBlossomStyles() {
    if (_stylesInjected || typeof document === 'undefined') return;
    _stylesInjected = true;
    const style = document.createElement('style');
    style.textContent = `
.xr-pblossom {
  margin: 14px 0; padding: 12px 14px; border-radius: 8px; display: flex; flex-direction: column; gap: 10px;
  color-scheme: dark;
  --xr-pb-surface: var(--xr-surface, #242424);
  --xr-pb-subtle: var(--xr-surface-2, #2e2e2e);
  --xr-pb-text: var(--xr-text, #f3f4f6);
  --xr-pb-border: #454b56;
  --xr-pb-ok-bg: rgba(52, 211, 153, 0.2);
  --xr-pb-ok-border: rgba(52, 211, 153, 0.45);
  --xr-pb-ok-text: #a7f3d0;
  --xr-pb-miss-bg: rgba(251, 191, 36, 0.18);
  --xr-pb-miss-border: rgba(251, 191, 36, 0.5);
  --xr-pb-miss-text: #fef3c7;
  border: 1px solid var(--xr-pb-border);
  background: var(--xr-pb-subtle);
  color: var(--xr-pb-text);
}
@media (prefers-color-scheme: light) {
  .xr-pblossom {
    color-scheme: light;
    --xr-pb-surface: var(--xr-surface, #ffffff);
    --xr-pb-subtle: var(--xr-surface-2, #f3f4f6);
    --xr-pb-text: var(--xr-text, #111827);
    --xr-pb-border: #cbd5e1;
    --xr-pb-ok-bg: #dcfce7;
    --xr-pb-ok-border: #86efac;
    --xr-pb-ok-text: #14532d;
    --xr-pb-miss-bg: #fef3c7;
    --xr-pb-miss-border: #f59e0b;
    --xr-pb-miss-text: #78350f;
  }
}
.xr-pblossom__head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.xr-pblossom__video { width: 100%; max-height: 360px; border-radius: 6px; background: #000; display: block; }
.xr-pblossom__audio { width: 100%; display: block; }
.xr-pblossom__item { padding: 8px 10px; border: 1px solid var(--xr-pb-border); border-radius: 6px; background: var(--xr-pb-surface); color: var(--xr-pb-text); display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; }
.xr-pblossom__row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.xr-pblossom__servers { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.xr-pblossom__pill { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 500; border: 1px solid var(--xr-pb-border); color: var(--xr-pb-text); }
.xr-pblossom__pill--ok { background: var(--xr-pb-ok-bg); border-color: var(--xr-pb-ok-border); color: var(--xr-pb-ok-text); }
.xr-pblossom__pill--miss { background: var(--xr-pb-miss-bg); border-color: var(--xr-pb-miss-border); color: var(--xr-pb-miss-text); }
.xr-pblossom__thumb { width: 64px; height: 46px; object-fit: cover; border-radius: 4px; border: 1px solid var(--xr-pb-border); }
`;
    document.head.appendChild(style);
}

function sendBg(msg) {
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(msg, (r) => resolve(r || { ok: false, error: 'No response' }));
        } catch (err) {
            resolve({ ok: false, error: (err && err.message) || String(err) });
        }
    });
}

function mergeWireAndLocalEntries(eventTags, localMediaArchive) {
    const byKey = new Map();
    const order = [];
    const push = (entry) => {
        if (!entry || (!entry.sha256 && !entry.url)) return;
        const k = entry.sha256 ? entry.sha256.toLowerCase() : entry.url;
        if (byKey.has(k)) {
            const cur = byKey.get(k);
            // Local archive entries carry full local loopback URLs + codecs; fill gaps.
            byKey.set(k, {
                ...cur,
                ...entry,
                url: entry.url || cur.url,
                fallbacks: Array.from(new Set([...(cur.fallbacks || []), ...(entry.fallbacks || [])]))
            });
        } else {
            byKey.set(k, { ...entry });
            order.push(k);
        }
    };
    for (const tag of eventTags || []) {
        const parsed = parseImetaTag(tag);
        if (parsed) push(parsed);
    }
    for (const entry of localMediaArchive || []) {
        push(entry);
    }
    return order.map((k) => byKey.get(k));
}

/**
 * Render the Portal Inspector Blossom media section (playable preview,
 * per-server `HEAD` liveness checks, and one-click cross-server mirroring).
 */
export function renderPortalBlossomSection(host, item) {
    if (!host || !item || item.kind !== 30023 || !item.event) return;
    const wireEntries = (item.event.tags || []).map(parseImetaTag).filter(Boolean);
    const placeholder = el('div');
    host.appendChild(placeholder);

    Promise.all([
        sendBg({ type: 'xray:blossom:config' }),
        item.url ? getArticle(item.url).catch(() => null) : Promise.resolve(null)
    ]).then(([cfgResp, localRec]) => {
        if (!placeholder.isConnected) return;
        const localMedia = localRec && localRec.article && Array.isArray(localRec.article.mediaArchive)
            ? localRec.article.mediaArchive : [];
        const entries = mergeWireAndLocalEntries(item.event.tags, localMedia);
        if (entries.length === 0 && wireEntries.length === 0) {
            placeholder.remove();
            return;
        }

        ensurePortalBlossomStyles();
        const servers = Array.isArray(cfgResp && cfgResp.servers) ? cfgResp.servers : [];
        const enabledServers = servers.filter((s) => s && s.enabled !== false);
        const blossomEnabled = Boolean(cfgResp && cfgResp.enabled);

        const box = el('section', 'xr-pblossom');
        const head = el('div', 'xr-pblossom__head');
        head.appendChild(el('h3', 'xr-case__heading', `Blossom media archive (${entries.length})`));

        const checkBtn = el('button', 'xr-portal__btn', 'Check server health (HEAD)');
        checkBtn.type = 'button';
        checkBtn.disabled = !blossomEnabled || enabledServers.length === 0;
        checkBtn.title = !blossomEnabled
            ? 'Enable Blossom archiving in Settings → Relays to run server health checks and mirroring'
            : (enabledServers.length === 0 ? 'Add at least one Blossom server in Settings → Relays' : 'Probe every enabled Blossom server with HEAD /<sha256>');
        head.appendChild(checkBtn);
        box.appendChild(head);

        // Playable primary media preview (video or audio)
        const primary = entries.find((e) => {
            const m = String(e.mime || '').toLowerCase();
            return (e.role || 'primary') === 'primary' && (m.startsWith('video/') || m.startsWith('audio/'));
        });
        if (primary) {
            const urls = resolveBlossomPlaybackUrls(primary, servers);
            if (urls.length > 0) {
                const isAudio = String(primary.mime || '').toLowerCase().startsWith('audio/');
                const media = document.createElement(isAudio ? 'audio' : 'video');
                media.className = isAudio ? 'xr-pblossom__audio' : 'xr-pblossom__video';
                media.controls = true;
                media.preload = 'metadata';
                for (const u of urls) {
                    const s = document.createElement('source');
                    s.src = u;
                    if (primary.mime) s.type = primary.mime;
                    media.appendChild(s);
                }
                box.appendChild(media);
            }
        }

        const itemContainers = [];
        for (const entry of entries) {
            const card = el('div', 'xr-pblossom__item');
            const row = el('div', 'xr-pblossom__row');
            const urls = resolveBlossomPlaybackUrls(entry, servers);
            if (String(entry.mime || '').toLowerCase().startsWith('image/') && urls.length > 0) {
                const img = document.createElement('img');
                img.className = 'xr-pblossom__thumb';
                img.src = urls[0];
                img.alt = entry.alt || entry.role || 'Blossom image';
                img.loading = 'lazy';
                row.appendChild(img);
            }
            row.appendChild(el('span', 'xr-badge', entry.role || 'media'));
            const meta = [
                entry.dim || '',
                entry.size ? formatBytes(entry.size) : '',
                entry.mime || ''
            ].filter(Boolean).join(' · ');
            if (meta) row.appendChild(el('span', null, meta));
            if (entry.sha256) row.appendChild(el('span', 'xr-inspector__mono', `sha256: ${entry.sha256.slice(0, 14)}…`));
            if (urls.length > 0) {
                const a = el('a', 'xr-portal__btn', 'Open ↗');
                a.href = urls[0];
                a.target = '_blank';
                a.rel = 'noopener';
                row.appendChild(a);
            }
            card.appendChild(row);
            const srvStrip = el('div', 'xr-pblossom__servers');
            card.appendChild(srvStrip);
            box.appendChild(card);
            itemContainers.push({ entry, srvStrip });
        }

        checkBtn.addEventListener('click', async () => {
            checkBtn.disabled = true;
            checkBtn.textContent = 'Checking servers…';
            try {
                for (const { entry, srvStrip } of itemContainers) {
                    if (!entry.sha256) continue;
                    srvStrip.replaceChildren();
                    const probes = await Promise.all(enabledServers.map(async (srv) => {
                        const res = await sendBg({
                            type: 'xray:blossom:head',
                            serverUrl: srv.url,
                            sha256: entry.sha256,
                            ext: entry.ext || '',
                            allowLan: !!srv.allowLan
                        });
                        return { srv, res };
                    }));

                    const pinnedSource = probes.find((p) => p.res && p.res.ok && p.res.exists);
                    const fallbackSourceUrl = (pinnedSource && pinnedSource.res.url) || entry.url || null;
                    const fallbackSourceAllowLan = pinnedSource ? !!pinnedSource.srv.allowLan : false;

                    for (const { srv, res } of probes) {
                        const present = Boolean(res && res.ok && res.exists);
                        const pill = el(
                            'span',
                            `xr-pblossom__pill ${present ? 'xr-pblossom__pill--ok' : 'xr-pblossom__pill--miss'}`,
                            `${srv.url}: ${present ? 'Pinned ✓' : (res && res.ok ? 'Missing' : 'Unreachable')}`
                        );
                        if (!present && res && res.ok && fallbackSourceUrl) {
                            const mBtn = el('button', 'xr-portal__btn', 'Mirror here');
                            mBtn.type = 'button';
                            mBtn.style.padding = '1px 6px';
                            mBtn.style.fontSize = '11px';
                            mBtn.addEventListener('click', async () => {
                                mBtn.disabled = true;
                                mBtn.textContent = 'Mirroring…';
                                const mRes = await sendBg({
                                    type: 'xray:blossom:mirror',
                                    sha256: entry.sha256,
                                    sourceUrl: fallbackSourceUrl,
                                    sourceAllowLan: fallbackSourceAllowLan,
                                    targetServerUrl: srv.url,
                                    targetAllowLan: !!srv.allowLan,
                                    mime: entry.mime || '',
                                    ext: entry.ext || ''
                                });
                                if (mRes && mRes.ok) {
                                    pill.className = 'xr-pblossom__pill xr-pblossom__pill--ok';
                                    pill.textContent = `${srv.url}: Mirrored ✓ (${mRes.method || 'ok'})`;
                                } else {
                                    mBtn.disabled = false;
                                    mBtn.textContent = `Retry (${(mRes && mRes.error) ? mRes.error.slice(0, 40) : 'failed'})`;
                                }
                            });
                            pill.appendChild(mBtn);
                        }
                        srvStrip.appendChild(pill);
                    }
                }
            } finally {
                checkBtn.disabled = false;
                checkBtn.textContent = 'Re-check server health (HEAD)';
            }
        });

        placeholder.replaceWith(box);
    }).catch(() => {
        if (placeholder.isConnected) placeholder.remove();
    });
}
