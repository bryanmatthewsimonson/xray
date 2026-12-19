// Reader-side Research Atoms panel — quick capture & display of
// Attributed Quotes (`kind 30073`) directly beneath `#xr-claims-host`
// while reading any captured article or diarized transcript.
//
// Extracted from `src/reader/index.js` so reader/index.js stays under
// `structure-guards` rule 5's line ceiling.

import { createGroundingIndex } from '../shared/quote-grounding.js';
import {
    QuoteModel,
    QUOTE_ATTRIBUTION_CHAINS,
    QUOTE_ATTRIBUTION_LABELS,
    QUOTE_FUNCTIONS,
    QUOTE_FUNCTION_LABELS
} from '../shared/quote-model.js';
import { extractQuoteCandidates } from '../shared/rag/quote-extract.js';
import { Utils } from '../shared/utils.js';

function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
}

function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
}

let stylesInjected = false;
function ensureStyles() {
    if (stylesInjected || typeof document === 'undefined') return;
    stylesInjected = true;
    const style = document.createElement('style');
    style.id = 'xr-atoms-panel-styles';
    style.textContent = `
.xr-atoms {
  max-width: 780px;
  margin: 10px auto 0;
  padding: 10px 14px;
  border: 1px solid var(--xr-border, #333);
  border-radius: 10px;
  background: var(--xr-surface, #1e1e24);
  color: var(--xr-text, #e6e6e6);
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
.xr-atoms__head {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
}
.xr-atoms__title { font-weight: 600; margin-right: auto; }
.xr-atoms__btn {
  padding: 4px 9px; font-size: 12px; border-radius: 6px; cursor: pointer;
  border: 1px solid var(--xr-border, #444); background: transparent; color: inherit;
}
.xr-atoms__btn--primary {
  background: var(--xr-accent, #6366f1); border-color: transparent; color: #fff;
}
.xr-atoms__form {
  display: flex; flex-direction: column; gap: 8px; margin-top: 10px;
  padding-top: 10px; border-top: 1px solid var(--xr-border, #333);
}
.xr-atoms__row { display: flex; gap: 6px; flex-wrap: wrap; }
.xr-atoms__input, .xr-atoms__select, .xr-atoms__textarea {
  padding: 6px 8px; font-size: 12.5px; border-radius: 6px;
  border: 1px solid var(--xr-border, #444); background: var(--xr-bg, #141418); color: inherit;
}
.xr-atoms__textarea { width: 100%; box-sizing: border-box; resize: vertical; }
.xr-atoms__list { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.xr-atoms__item {
  padding: 8px 10px; border-radius: 6px; border: 1px solid var(--xr-border, #333);
  background: var(--xr-bg, #141418);
}
.xr-atoms__meta { font-size: 11.5px; opacity: 0.78; margin-top: 4px; display: flex; gap: 8px; flex-wrap: wrap; }
.xr-atoms__badge {
  font-size: 11px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--xr-border, #444);
}
`;
    document.head.appendChild(style);
}

/**
 * Create and mount the Reader Atoms controller right after `#xr-claims-host`.
 */
export function createReaderAtomsController({ chromeApi, getState, getBodyText, toast } = {}) {
    let hostEl = null;

    function sendMsg(msg) {
        return new Promise((resolve) => {
            try {
                const api = chromeApi || (typeof chrome !== 'undefined' ? chrome : null);
                if (!api || !api.runtime || !api.runtime.sendMessage) return resolve({ ok: false });
                api.runtime.sendMessage(msg, (resp) => {
                    const err = api.runtime.lastError;
                    if (err) return resolve({ ok: false, error: err.message });
                    resolve(resp || { ok: false });
                });
            } catch (err) {
                resolve({ ok: false, error: (err && err.message) || String(err) });
            }
        });
    }

    function ensureHost() {
        if (hostEl && document.contains(hostEl)) return hostEl;
        const claimsHost = document.getElementById('xr-claims-host');
        if (!claimsHost || !claimsHost.parentNode) return null;
        ensureStyles();
        hostEl = el('div', 'xr-atoms');
        hostEl.id = 'xr-atoms-host';
        claimsHost.parentNode.insertBefore(hostEl, claimsHost.nextSibling);
        return hostEl;
    }

    async function refresh() {
        const host = ensureHost();
        if (!host) return;
        const st = (typeof getState === 'function' ? getState() : null) || {};
        const art = st.article || null;
        const url = Utils.normalizeUrl((art && art.url) || st.url || '');
        if (!url) { host.hidden = true; return; }
        host.hidden = false;

        const quotes = await QuoteModel.getForUrl(url).catch(() => []);
        clear(host);

        const head = el('div', 'xr-atoms__head');
        head.appendChild(el('span', 'xr-atoms__title', `💬 Attributed Quotes (${quotes.length})`));
        const addBtn = el('button', 'xr-atoms__btn', '+ Capture quote');
        addBtn.type = 'button';
        const jevBtn = el('button', 'xr-atoms__btn', '⚡ Jev scan quotes');
        jevBtn.type = 'button';
        head.appendChild(addBtn);
        head.appendChild(jevBtn);
        host.appendChild(head);

        const form = el('form', 'xr-atoms__form');
        form.hidden = true;
        const verbInput = el('textarea', 'xr-atoms__textarea');
        verbInput.rows = 2;
        verbInput.placeholder = 'Exact verbatim quote (tip: highlight text in the article before clicking + Capture quote)…';
        verbInput.required = true;
        const row1 = el('div', 'xr-atoms__row');
        const speakerInput = el('input', 'xr-atoms__input');
        speakerInput.placeholder = 'Speaker (originator)';
        speakerInput.value = String((art && (art.author || art.byline)) || '');
        const citedInput = el('input', 'xr-atoms__input');
        citedInput.placeholder = 'Cited by (if secondary)';
        const chainSelect = el('select', 'xr-atoms__select');
        for (const c of QUOTE_ATTRIBUTION_CHAINS) chainSelect.appendChild(new Option(QUOTE_ATTRIBUTION_LABELS[c], c));
        const fnSelect = el('select', 'xr-atoms__select');
        for (const f of QUOTE_FUNCTIONS) fnSelect.appendChild(new Option(QUOTE_FUNCTION_LABELS[f], f));
        row1.appendChild(speakerInput);
        row1.appendChild(citedInput);
        row1.appendChild(chainSelect);
        row1.appendChild(fnSelect);

        const row2 = el('div', 'xr-atoms__row');
        const ctxInput = el('input', 'xr-atoms__input');
        ctxInput.style.flex = '1';
        ctxInput.placeholder = 'Context note (optional)';
        const saveBtn = el('button', 'xr-atoms__btn xr-atoms__btn--primary', 'Save quote (30073)');
        saveBtn.type = 'submit';
        row2.appendChild(ctxInput);
        row2.appendChild(saveBtn);

        form.appendChild(verbInput);
        form.appendChild(row1);
        form.appendChild(row2);
        host.appendChild(form);

        addBtn.addEventListener('click', () => {
            const sel = (typeof window !== 'undefined' && window.getSelection) ? String(window.getSelection()).trim() : '';
            if (sel && sel.length >= 8) verbInput.value = sel;
            form.hidden = !form.hidden;
            if (!form.hidden) verbInput.focus();
        });

        form.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const raw = verbInput.value.trim();
            if (!raw) return;
            const bodyText = typeof getBodyText === 'function' ? String(getBodyText() || '') : '';
            let exact = raw;
            let anchor = null;
            if (bodyText) {
                const hit = createGroundingIndex(bodyText).locate(raw);
                if (hit && hit.status !== 'missing' && hit.exact) {
                    exact = hit.exact;
                    const prefix = bodyText.slice(Math.max(0, hit.start - 48), hit.start);
                    const suffix = bodyText.slice(hit.end, Math.min(bodyText.length, hit.end + 48));
                    anchor = {
                        start: hit.start,
                        end: hit.end,
                        selector: [
                            { type: 'TextQuoteSelector', exact, prefix, suffix },
                            { type: 'TextPositionSelector', start: hit.start, end: hit.end }
                        ]
                    };
                }
            }
            try {
                await QuoteModel.create({
                    verbatim: exact,
                    speaker: speakerInput.value.trim(),
                    cited_by: citedInput.value.trim(),
                    attribution_chain: chainSelect.value,
                    quote_function: fnSelect.value,
                    context_note: ctxInput.value.trim(),
                    source_url: url,
                    source_title: (art && art.title) || url,
                    article_hash: st.articleHash || '',
                    anchor
                });
                if (toast) toast('Saved attributed quote (kind 30073).', 'ok');
                await refresh();
            } catch (err) {
                if (toast) toast(`Quote save failed: ${(err && err.message) || err}`, 'error');
            }
        });

        jevBtn.addEventListener('click', async () => {
            const bodyText = typeof getBodyText === 'function' ? String(getBodyText() || '') : '';
            const cands = extractQuoteCandidates(art || {}, bodyText);
            if (!cands.length) {
                if (toast) toast('No candidate quote spans detected in this capture.', 'info');
                return;
            }
            jevBtn.disabled = true;
            jevBtn.textContent = 'Scanning with Jev…';
            try {
                const res = await sendMsg({
                    type: 'xray:rag:detect',
                    mode: 'quotes',
                    article: { title: (art && art.title) || '', author: (art && (art.author || art.byline)) || '' },
                    candidates: cands
                });
                if (!res || !res.ok) {
                    if (toast) toast((res && res.error) || 'Enable TypeSafe Jev in Settings → Advanced to scan quotes.', 'error');
                    return;
                }
                const hits = res.detected || [];
                if (!hits.length) {
                    if (toast) toast(`Jev screened ${cands.length} spans — no standout quotes flagged.`, 'info');
                    return;
                }
                // Pre-fill the top detected quote into the capture form for human review
                const top = hits[0];
                verbInput.value = top.excerpt;
                if (top.speakerHint) speakerInput.value = top.speakerHint;
                chainSelect.value = top.attribution_chain;
                fnSelect.value = top.quote_function;
                form.hidden = false;
                if (toast) toast(`Jev flagged ${hits.length} notable quote(s) — top hit loaded for review (or extract all in Portal → Ask / Retrieve → Quotes).`, 'ok', 6000);
            } finally {
                jevBtn.disabled = false;
                jevBtn.textContent = '⚡ Jev scan quotes';
            }
        });

        if (quotes.length > 0) {
            const ul = el('ul', 'xr-atoms__list');
            for (const q of quotes) {
                const li = el('li', 'xr-atoms__item');
                li.appendChild(el('div', null, `“${q.verbatim}”`));
                const meta = el('div', 'xr-atoms__meta');
                meta.appendChild(el('span', 'xr-atoms__badge', QUOTE_FUNCTION_LABELS[q.quote_function] || q.quote_function));
                meta.appendChild(el('span', 'xr-atoms__badge', QUOTE_ATTRIBUTION_LABELS[q.attribution_chain] || q.attribution_chain));
                if (q.speaker) meta.appendChild(el('span', null, `Speaker: ${q.speaker}`));
                if (q.cited_by) meta.appendChild(el('span', null, `Cited by: ${q.cited_by}`));
                if (q.context_note) meta.appendChild(el('span', null, `Context: ${q.context_note}`));
                li.appendChild(meta);
                ul.appendChild(li);
            }
            host.appendChild(ul);
        }
    }

    return { refresh };
}
