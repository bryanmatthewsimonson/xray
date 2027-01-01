// Sidepanel Entity Health — TypeSafe Jev fast duplicate scanner (Slice J.4).
//
// Extracted from sidepanel/index.js (respecting structure-guards rule 5's
// ceiling on sidepanel/index.js). Queries `xray:jev:config`; when `jevAssist`
// is ready, adds a "⚡ Quick scan (Jev)" button beside "🤖 Audit with LLM…"
// inside Entity Health. Every alias link or dismissal is explicitly
// human-clicked (CONSTITUTION Art. 6 never-merge).

import { EntityModel, ENTITY_ICONS } from '../shared/entity-model.js';
import { DedupeDismissals } from '../shared/entity-health.js';
import { JEV_ENTITY_VERSION, buildRegistryHygienePairs, compactHygienePairs, pendingHygienePairs } from '../shared/jev-entity.js';
import { JEV_HYGIENE_REVIEW_STORAGE } from '../shared/jev-config.js';
import { Storage } from '../shared/storage.js';
import { escapeHtml } from './format.js';

function displayName(entity, scanned) {
    if (entity.id !== scanned.id) return `${scanned.name} (alias of ${entity.name})`;
    return entity.name;
}

function runtimeApi() {
    return (typeof chrome !== 'undefined' && chrome.runtime)
        || (typeof browser !== 'undefined' && browser.runtime)
        || null;
}

async function jevReady(rt) {
    try { return (await rt.sendMessage({ type: 'xray:jev:config' }))?.ready; }
    catch (_) { return false; }
}

/**
 * Mount once per Health visit. The returned function updates the local
 * review from fresh registry snapshots without sending another scan.
 */
export function mountJevHygieneScanner({ summaryEl, reviewHost, onMutated, toast }) {
    const rt = runtimeApi();
    if (!rt || !summaryEl || !reviewHost) return;

    let entities = null;
    let dismissedSet = new Set();
    let flagged = null;
    let restored = false;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'xr-side__ghost-btn';
    btn.id = 'xr-jev-hygiene-scan';
    btn.textContent = '⚡ Quick scan (Jev)';
    btn.title = 'Fast acronym/nickname/near-duplicate check across your entity registry using TypeSafe Jev. Nothing merges without your click.';
    Promise.all([jevReady(rt), Storage.get(JEV_HYGIENE_REVIEW_STORAGE)]).then(([ready, saved]) => {
        if (!ready || !summaryEl.isConnected) return;
        if (saved?.version === JEV_ENTITY_VERSION) {
            const pairs = compactHygienePairs(saved.flagged);
            if (pairs.length) {
                flagged = pairs;
                restored = true;
                if (entities) renderFlagged();
            }
        }
        summaryEl.appendChild(btn);
    });

    // Only a successful scan replaces the saved batch. Alias links and
    // dismissals already persist, so reapply those decisions on every open.
    async function replaceScan(pairs) {
        const saved = pairs.length
            ? await Storage.set(JEV_HYGIENE_REVIEW_STORAGE, { version: JEV_ENTITY_VERSION, flagged: pairs })
            : await Storage.delete(JEV_HYGIENE_REVIEW_STORAGE);
        if (!saved) toast?.('Could not save the Jev review. Changes may be lost when you close Health.', 'warning');
        flagged = pairs;
        restored = false;
    }

    btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = '⚡ Scanning…';
        try {
            const pairs = buildRegistryHygienePairs(entities, { dismissedKeys: dismissedSet });
            if (!pairs.length) {
                await replaceScan([]);
                reviewHost.innerHTML = '<div class="xr-side__empty">⚡ Jev quick scan: no candidate near-duplicate pairs found.</div>';
                return;
            }
            const resp = await rt.sendMessage({ type: 'xray:jev:hygiene-scan', pairs });
            if (!resp?.ok || !Array.isArray(resp.flagged)) {
                toast?.(resp?.error || 'Jev registry scan failed.', 'error');
                return;
            }
            await replaceScan(compactHygienePairs(resp.flagged));
            renderFlagged();
        } catch (err) {
            toast?.(err?.message || 'Jev registry scan failed.', 'error');
        } finally {
            btn.disabled = false;
            btn.textContent = '⚡ Quick scan (Jev)';
        }
    });

    return (records, dismissals) => {
        entities = records;
        dismissedSet = new Set(Object.keys(dismissals || {}));
        if (flagged) renderFlagged();
    };

    function renderFlagged() {
        if (!reviewHost.isConnected) return;
        if (!flagged.length) {
            reviewHost.innerHTML = '<div class="xr-side__empty">⚡ Jev quick scan checked candidate pairs — no likely duplicates flagged.</div>';
            return;
        }
        const pending = pendingHygienePairs(flagged, entities, dismissedSet);
        if (!pending.length) {
            if (restored && !reviewHost.childElementCount) return;
            reviewHost.innerHTML = '<div class="xr-side__empty">⚡ No more Jev suggestions to review.</div>';
            return;
        }
        const rowsHtml = pending.map((f, idx) => `
          <div class="xr-side__health-pair" data-jev-pair="${idx}">
            <div class="xr-side__health-names">
              <span>${ENTITY_ICONS[f.a.type] || '🔷'} ${escapeHtml(displayName(f.a, f.suggestion.a))}</span>
              <span class="xr-side__health-vs">↔</span>
              <span>${ENTITY_ICONS[f.b.type] || '🔷'} ${escapeHtml(displayName(f.b, f.suggestion.b))}</span>
            </div>
            <div class="xr-side__health-evidence">Estimate (Jev): ${Math.round((f.suggestion.prob || 0) * 100)}% likely same entity — review before linking</div>
            <div class="xr-side__health-actions">
              <button type="button" class="xr-side__ghost-btn" data-jev-act="link-ab" data-idx="${idx}" title="Make ${escapeHtml(f.a.name)} an alias of ${escapeHtml(f.b.name)}">Alias → ${escapeHtml(f.b.name)}</button>
              <button type="button" class="xr-side__ghost-btn" data-jev-act="link-ba" data-idx="${idx}" title="Make ${escapeHtml(f.b.name)} an alias of ${escapeHtml(f.a.name)}">Alias → ${escapeHtml(f.a.name)}</button>
              <button type="button" class="xr-side__ghost-btn" data-jev-act="dismiss" data-idx="${idx}">Not duplicates</button>
            </div>
          </div>`).join('');

        reviewHost.innerHTML = `
          <div class="xr-side__health-cluster">
            <div class="xr-side__health-cluster-head">⚡ ${restored ? 'Saved ' : ''}Jev duplicate suggestions (${pending.length}) — human review required</div>
            ${rowsHtml}
          </div>`;

        reviewHost.querySelectorAll('[data-jev-act]').forEach((actionBtn) => {
            actionBtn.addEventListener('click', async () => {
                const item = pending[Number(actionBtn.dataset.idx)];
                if (!item) return;
                const act = actionBtn.dataset.jevAct;
                reviewHost.inert = true;
                try {
                    if (act === 'dismiss') {
                        await DedupeDismissals.dismiss(item.a.id, item.b.id);
                    } else if (act === 'link-ab' || act === 'link-ba') {
                        const [alias, keep] = act === 'link-ab' ? [item.a, item.b] : [item.b, item.a];
                        await EntityModel.linkAlias(alias.id, keep.id);
                        toast?.(`Linked “${alias.name}” → “${keep.name}”`, 'success');
                    } else return;
                    await onMutated();
                } catch (err) {
                    toast?.(err?.message || 'Action failed.', 'error');
                } finally {
                    reviewHost.inert = false;
                }
            });
        });
    }
}
