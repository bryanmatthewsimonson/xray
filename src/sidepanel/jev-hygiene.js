// Sidepanel Entity Health — TypeSafe Jev fast duplicate scanner (Slice J.4).
//
// Extracted from sidepanel/index.js (respecting structure-guards rule 5's
// ceiling on sidepanel/index.js). Queries `xray:jev:config`; when `jevAssist`
// is ready, adds a "⚡ Quick scan (Jev)" button beside "🤖 Audit with LLM…"
// inside Entity Health. Every alias link or dismissal is explicitly
// human-clicked (CONSTITUTION Art. 6 never-merge).

import { EntityModel, ENTITY_ICONS } from '../shared/entity-model.js';
import { DedupeDismissals } from '../shared/entity-health.js';
import { buildRegistryHygienePairs } from '../shared/jev-entity.js';

function escapeHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function runtimeApi() {
    return (typeof chrome !== 'undefined' && chrome.runtime)
        || (typeof browser !== 'undefined' && browser.runtime)
        || null;
}

/**
 * Mount the optional Jev quick-duplicate button + review surface inside
 * the Entity Health panel. Zero-op when Jev is disabled or keyless.
 */
export async function mountJevHygieneScanner({ entities, dismissals, summaryEl, reviewHost, onMutated, toast }) {
    const rt = runtimeApi();
    if (!rt || !summaryEl || !reviewHost) return;

    let cfg = null;
    try { cfg = await rt.sendMessage({ type: 'xray:jev:config' }); }
    catch (_) { cfg = null; }
    if (!cfg || !cfg.ready) return;
    if (!summaryEl.isConnected) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'xr-side__ghost-btn';
    btn.id = 'xr-jev-hygiene-scan';
    btn.textContent = '⚡ Quick scan (Jev)';
    btn.title = 'Fast acronym/nickname/near-duplicate check across your entity registry using TypeSafe Jev. Nothing merges without your click.';
    summaryEl.appendChild(btn);

    const dismissedSet = new Set(
        Array.isArray(dismissals)
            ? dismissals.map((d) => Array.isArray(d) ? [...d].sort().join('|') : String(d || ''))
            : (dismissals instanceof Set ? [...dismissals] : Object.keys(dismissals || {}))
    );

    btn.addEventListener('click', async () => {
        const pairs = buildRegistryHygienePairs(entities, { maxPairs: 24, dismissedKeys: dismissedSet });
        if (pairs.length === 0) {
            reviewHost.innerHTML = '<div class="xr-side__empty">⚡ Jev quick scan: no candidate near-duplicate pairs found.</div>';
            return;
        }
        btn.disabled = true;
        btn.textContent = '⚡ Scanning…';
        try {
            const resp = await rt.sendMessage({ type: 'xray:jev:hygiene-scan', pairs });
            if (!resp || !resp.ok) {
                if (typeof toast === 'function') toast((resp && resp.error) || 'Jev registry scan failed.', 'error');
                return;
            }
            const flagged = Array.isArray(resp.flagged) ? resp.flagged : [];
            renderFlagged(flagged);
        } catch (err) {
            if (typeof toast === 'function') toast((err && err.message) || 'Jev registry scan failed.', 'error');
        } finally {
            btn.disabled = false;
            btn.textContent = '⚡ Quick scan (Jev)';
        }
    });

    function renderFlagged(flagged) {
        if (!reviewHost.isConnected) return;
        if (!flagged.length) {
            reviewHost.innerHTML = '<div class="xr-side__empty">⚡ Jev quick scan checked candidate pairs — no likely duplicates flagged.</div>';
            return;
        }
        const rowsHtml = flagged.map((f, idx) => `
          <div class="xr-side__health-pair" data-jev-pair="${idx}">
            <div class="xr-side__health-names">
              <span>${ENTITY_ICONS[f.a.type] || '🔷'} ${escapeHtml(f.a.name)}</span>
              <span class="xr-side__health-vs">↔</span>
              <span>${ENTITY_ICONS[f.b.type] || '🔷'} ${escapeHtml(f.b.name)}</span>
            </div>
            <div class="xr-side__health-evidence">Estimate (Jev): ${Math.round((f.prob || 0) * 100)}% likely same entity — review before linking</div>
            <div class="xr-side__health-actions">
              <button type="button" class="xr-side__ghost-btn" data-jev-act="link-ab" data-idx="${idx}" title="Make ${escapeHtml(f.a.name)} an alias of ${escapeHtml(f.b.name)}">Alias → ${escapeHtml(f.b.name)}</button>
              <button type="button" class="xr-side__ghost-btn" data-jev-act="link-ba" data-idx="${idx}" title="Make ${escapeHtml(f.b.name)} an alias of ${escapeHtml(f.a.name)}">Alias → ${escapeHtml(f.a.name)}</button>
              <button type="button" class="xr-side__ghost-btn" data-jev-act="dismiss" data-idx="${idx}">Not duplicates</button>
            </div>
          </div>`).join('');

        reviewHost.innerHTML = `
          <div class="xr-side__health-cluster">
            <div class="xr-side__health-cluster-head">⚡ Jev duplicate suggestions (${flagged.length}) — human review required</div>
            ${rowsHtml}
          </div>`;

        reviewHost.querySelectorAll('[data-jev-act]').forEach((actionBtn) => {
            actionBtn.addEventListener('click', async () => {
                const idx = Number(actionBtn.dataset.idx);
                const item = flagged[idx];
                if (!item) return;
                const act = actionBtn.dataset.jevAct;
                actionBtn.disabled = true;
                try {
                    if (act === 'link-ab') {
                        await EntityModel.linkAlias(item.a.id, item.b.id);
                        if (typeof toast === 'function') toast(`Linked “${item.a.name}” → “${item.b.name}”`, 'success');
                        if (typeof onMutated === 'function') await onMutated();
                    } else if (act === 'link-ba') {
                        await EntityModel.linkAlias(item.b.id, item.a.id);
                        if (typeof toast === 'function') toast(`Linked “${item.b.name}” → “${item.a.name}”`, 'success');
                        if (typeof onMutated === 'function') await onMutated();
                    } else if (act === 'dismiss') {
                        await DedupeDismissals.dismiss(item.a.id, item.b.id);
                        flagged.splice(idx, 1);
                        renderFlagged(flagged);
                    }
                } catch (err) {
                    actionBtn.disabled = false;
                    if (typeof toast === 'function') toast((err && err.message) || 'Action failed.', 'error');
                }
            });
        });
    }
}
