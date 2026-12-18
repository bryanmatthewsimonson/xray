// Reader-side reviewable inline ad & boilerplate cleanup modal (Slice J.6).
//
// Maintainer ruling OQ.4 + CONSTITUTION Art. 4.2:
//   Explicit pre-publish reviewable strip — every flagged block is previewed
//   with a Keep/Remove checkbox; applying removals updates the capture body
//   and recomputes `articleHash` as a user edit.

function escapeHtml(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

let stylesInjected = false;
function ensureStyles() {
    if (stylesInjected || typeof document === 'undefined') return;
    stylesInjected = true;
    const style = document.createElement('style');
    style.id = 'xr-jev-cleanup-styles';
    style.textContent = `
.xr-cleanup { position: fixed; inset: 0; z-index: 10020; color-scheme: dark; }
.xr-cleanup__backdrop { position: absolute; inset: 0; background: rgba(0, 0, 0, 0.58); }
.xr-cleanup__card {
  position: relative; margin: 5vh auto 0; width: min(620px, calc(100vw - 32px));
  max-height: 88vh; display: flex; flex-direction: column;
  background: var(--xr-surface, #22242a); color: var(--xr-text, #e6e6e6);
  border: 1px solid var(--xr-border, #333); border-radius: 10px;
  font: 13.5px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
.xr-cleanup__head, .xr-cleanup__foot { display: flex; align-items: center; gap: 8px; padding: 12px 16px; }
.xr-cleanup__head { border-bottom: 1px solid var(--xr-border, #333); }
.xr-cleanup__foot { border-top: 1px solid var(--xr-border, #333); }
.xr-cleanup__title { margin: 0; font-size: 15px; flex: 1; }
.xr-cleanup__notice {
  margin: 10px 16px 0; padding: 8px 10px; border-radius: 6px;
  border: 1px solid var(--xr-warning, #fbbf24); font-size: 12px; opacity: 0.92;
}
.xr-cleanup__list { padding: 12px 16px; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; }
.xr-cleanup__item {
  border: 1px solid var(--xr-border, #3a3d45); border-radius: 8px; padding: 8px 10px;
  display: flex; gap: 10px; align-items: flex-start;
}
.xr-cleanup__item--checked .xr-cleanup__preview { text-decoration: line-through; opacity: 0.65; }
.xr-cleanup__meta { font-size: 12px; font-weight: 600; margin-bottom: 4px; }
.xr-cleanup__preview { font-size: 12.5px; white-space: pre-wrap; word-break: break-word; }
.xr-cleanup__gap { flex: 1; }
.xr-cleanup__btn {
  background: transparent; color: inherit; border: 1px solid var(--xr-border, #444);
  border-radius: 6px; padding: 6px 12px; cursor: pointer; font: inherit;
}
.xr-cleanup__btn:hover { border-color: var(--xr-accent, #7aa2f7); }
.xr-cleanup__btn--primary { background: var(--xr-accent, #7aa2f7); color: #111; border-color: transparent; font-weight: 600; }
@media (prefers-color-scheme: light) {
  .xr-cleanup { color-scheme: light; }
  .xr-cleanup__card { background: var(--xr-surface, #ffffff); color: var(--xr-text, #1a1c20); border-color: var(--xr-border, #d0d7de); }
  .xr-cleanup__item { border-color: var(--xr-border, #d0d7de); }
  .xr-cleanup__notice { border-color: #9a6700; }
  .xr-cleanup__btn--primary { background: #0969da; color: #fff; }
}
`;
    document.head.appendChild(style);
}

/**
 * Open the reviewable ad/boilerplate cleanup modal.
 * Resolves to an array of approved block indices to strip, or `null` on cancel.
 */
export function openCleanupModal({ flagged = [], totalBlocks = 0, model = 'jev' } = {}) {
    ensureStyles();
    const list = Array.isArray(flagged) ? flagged : [];

    return new Promise((resolve) => {
        const host = document.createElement('div');
        host.className = 'xr-cleanup';
        const rowsHtml = list.length === 0
            ? '<p style="margin:8px 0; opacity:.8;">No inline ads, subscribe CTAs, or boilerplate blocks were flagged.</p>'
            : list.map((item) => `
              <label class="xr-cleanup__item ${item.defaultRemove ? 'xr-cleanup__item--checked' : ''}" data-idx="${item.index}">
                <input type="checkbox" class="xr-cleanup__chk" value="${item.index}" ${item.defaultRemove ? 'checked' : ''} />
                <div>
                  <div class="xr-cleanup__meta">${escapeHtml(item.label)} · Estimate ${Math.round((item.junkProb || 0) * 100)}% (block #${item.index + 1})</div>
                  <div class="xr-cleanup__preview">${escapeHtml(item.preview)}</div>
                </div>
              </label>`).join('');

        host.innerHTML = `
          <div class="xr-cleanup__backdrop"></div>
          <div class="xr-cleanup__card" role="dialog" aria-modal="true" aria-label="Review inline ads and boilerplate">
            <header class="xr-cleanup__head">
              <h3 class="xr-cleanup__title">🧹 Inline ads &amp; boilerplate (${list.length} of ${totalBlocks} blocks)</h3>
              <button type="button" class="xr-cleanup__btn" data-act="close" aria-label="Close">✕</button>
            </header>
            <div class="xr-cleanup__notice">
              Estimate (${escapeHtml(model)}): Removing blocks edits this capture’s body and updates its canonical hash (<code>articleHash</code>) before publish. Uncheck anything you want to keep.
            </div>
            <div class="xr-cleanup__list">${rowsHtml}</div>
            <footer class="xr-cleanup__foot">
              <span class="xr-cleanup__gap"></span>
              <button type="button" class="xr-cleanup__btn" data-act="cancel">Cancel</button>
              <button type="button" class="xr-cleanup__btn xr-cleanup__btn--primary" data-act="apply" ${list.length ? '' : 'disabled'}>Remove selected</button>
            </footer>
          </div>`;
        document.body.appendChild(host);

        const applyBtn = host.querySelector('[data-act="apply"]');
        const updateBtn = () => {
            const count = host.querySelectorAll('.xr-cleanup__chk:checked').length;
            applyBtn.textContent = count ? `Remove ${count} block${count === 1 ? '' : 's'}` : 'Remove selected';
            applyBtn.disabled = count === 0;
        };
        updateBtn();

        host.querySelectorAll('.xr-cleanup__chk').forEach((chk) => {
            chk.addEventListener('change', () => {
                const row = chk.closest('.xr-cleanup__item');
                if (row) row.classList.toggle('xr-cleanup__item--checked', chk.checked);
                updateBtn();
            });
        });

        const close = (val) => {
            document.removeEventListener('keydown', onKey, true);
            if (host.parentNode) host.parentNode.removeChild(host);
            resolve(val);
        };
        const onKey = (ev) => {
            if (ev.key === 'Escape') { ev.preventDefault(); close(null); }
        };
        document.addEventListener('keydown', onKey, true);
        host.querySelector('.xr-cleanup__backdrop').addEventListener('click', () => close(null));
        host.querySelector('[data-act="close"]').addEventListener('click', () => close(null));
        host.querySelector('[data-act="cancel"]').addEventListener('click', () => close(null));
        applyBtn.addEventListener('click', () => {
            const selected = [...host.querySelectorAll('.xr-cleanup__chk:checked')].map((c) => Number(c.value));
            close(selected);
        });
    });
}

/**
 * Apply human-approved cleaned markdown to the Reader's live article state,
 * recompute `articleHash` + `auditableHash`, persist to ArchiveCache, and
 * repaint the active Reader/Markdown/Preview pane (Slice J.6, OQ.4).
 */
export async function applyCleanedArticleBody(cleanedMd, removedCount, {
    state,
    markdownToHtml,
    assembleBody,
    hashBody,
    sliceAuditable,
    onHashUpdated,
    saveArchive,
    rerender,
    toast
}) {
    const a = state && state.article;
    if (!a) return;
    a.markdown = cleanedMd;
    state.markdownDraft = cleanedMd;
    a.content = markdownToHtml(cleanedMd);
    state.htmlDraft = a.content;
    state.draftProven = false;
    state.dirtySource = 'markdown';
    state.hashDirty = false;

    try {
        const fullBody = assembleBody(a);
        const fullHash = await hashBody(fullBody);
        const slice = sliceAuditable(fullBody);
        state.articleHash = fullHash;
        state.auditableTotalChars = slice.totalChars;
        state.auditableHash = slice.truncated ? await hashBody(slice.text) : fullHash;
        if (typeof onHashUpdated === 'function') onHashUpdated();
    } catch (_) { /* best-effort hash update */ }

    if (!state.readOnlyOpen && a.url && typeof saveArchive === 'function') {
        Promise.resolve(saveArchive(state.articleHash ? { ...a, _articleHash: state.articleHash } : a)).catch(() => {});
    }
    if (typeof rerender === 'function') rerender();
    if (typeof toast === 'function') {
        toast(`Removed ${removedCount} approved block${removedCount === 1 ? '' : 's'} and updated capture hash.`, 'success', 3500);
    }
}
