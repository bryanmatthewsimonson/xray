import { action, el } from './dom.js';
import { buildTextIndex, locate, resolve } from '../shared/context/anchor-resolve.js';
import { loadReview, location } from './review-model.js';
import { markTurns, turnAt } from './speakers.js';
import { reviewClaim } from './claim-review.js';
import { parseClaimCoord } from '../shared/claim-ref.js';

export function textIndex(body) {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const segments = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.parentElement.closest('.article-picture')) segments.push({ ref: node, text: node.data });
    }
    return buildTextIndex(segments);
}

export function findPassage(index, item) {
    const quote = item.quote || (item.kind === 'Claim' && item.text.length >= 12 ? item.text : '');
    if (item.otherEdition || !quote) return {};
    const result = resolve(index, { ...item, quote }, { allowFuzzy: false });
    if (!result.range) return { reason: result.reason };
    const hit = locate(index, result.range.start, result.range.end);
    const range = document.createRange();
    range.setStart(hit.startRef, hit.startOffset);
    range.setEnd(hit.endRef, hit.endOffset);
    return { range };
}

function selectionIn(body) {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || !body.contains(selection.anchorNode) ||
        !body.contains(selection.focusNode)) return null;
    const range = selection.getRangeAt(0);
    const quote = selection.toString().trim();
    if (!quote) return null;
    const before = range.cloneRange(), after = range.cloneRange();
    before.selectNodeContents(body);
    before.setEnd(range.startContainer, range.startOffset);
    after.selectNodeContents(body);
    after.setStart(range.endContainer, range.endOffset);
    return {
        kind: 'Passage', quote, text: quote,
        anchor: [{ type: 'TextQuoteSelector', exact: quote, prefix: before.toString().slice(-64), suffix: after.toString().slice(0, 64) }]
    };
}

export function mountReview({ body, entry, events, top, workspace, compare, citation, linkReference, onReview }) {
    const controller = new AbortController();
    const { signal } = controller;
    const narrow = matchMedia('(max-width: 1130px)');
    const panel = el('aside', 'research');
    panel.setAttribute('aria-label', 'Captured research');
    panel.id = 'article-research';
    const heading = el('div', 'research-head');
    const count = el('span', 'research-count');
    const close = action('×', () => setOpen(false));
    close.setAttribute('aria-label', 'Hide research');
    heading.append(el('h2', '', 'Research'), count, close);
    const filter = el('div', 'research-filter');
    const rows = el('div', 'research-rows');
    const status = el('span', 'research-status');
    status.setAttribute('role', 'status');
    const pin = action('Compare passage', () => compare.pin(entry, selection, status), 'compare-passage');
    pin.hidden = true;
    const toggle = action('Research', () => setOpen(panel.hidden), 'review-toggle');
    toggle.setAttribute('aria-controls', panel.id);
    const showCompare = action('Compare', null, 'compare-open');
    const toolbar = el('div', 'research-tools');
    const link = action('Link reference', () => {
        if (selection) linkReference(selection.quote, selection.href);
    });
    link.hidden = true;
    if (linkReference) toolbar.append(link);
    link.addEventListener('mousedown', e => e.preventDefault(), { signal });
    if (citation?.resumeInvestigation) toolbar.append(action('Back to investigation', citation.resumeInvestigation));
    toolbar.append(pin, showCompare, toggle);
    top.append(toolbar);
    compare.attach(showCompare, entry);
    workspace.before(status);
    panel.append(heading, filter, rows);
    workspace.append(panel);
    let selection = null, turns = new Map();
    const selected = () => {
        selection = selectionIn(body);
        if (selection) {
            const range = window.getSelection().getRangeAt(0);
            const node = range.commonAncestorContainer;
            selection.href = (node.nodeType === 1 ? node : node.parentElement)?.closest('a[href]')?.href;
            const { speaker, selector } = turnAt(range, turns);
            selection.speaker = speaker;
            if (selector) selection.anchor.push(selector);
            selection.location = location(selection.anchor);
        }
        pin.hidden = !selection;
        link.hidden = !selection;
        showCompare.hidden = !!selection;
        pin.disabled = selection?.quote.length > 4000;
        pin.title = pin.disabled ? 'Select up to 4,000 characters' : 'Make a claim from this passage';
    };
    document.addEventListener('selectionchange', selected, { signal });
    pin.addEventListener('mousedown', e => e.preventDefault(), { signal });
    const highlights = globalThis.CSS?.highlights;
    let items = [], activeKind = '', query = '';
    function setOpen(value) {
        panel.hidden = !value;
        workspace.classList.toggle('reviewing', value);
        toggle.setAttribute('aria-expanded', String(value));
        if (!value && panel.contains(document.activeElement)) toggle.focus({ preventScroll: true });
    }
    setOpen(!narrow.matches);
    narrow.addEventListener('change', () => setOpen(!narrow.matches), { signal });

    function pointTo(range) {
        if (highlights) highlights.set('research-active', new Highlight(range));
        else {
            window.getSelection().removeAllRanges();
            window.getSelection().addRange(range);
        }
        if (narrow.matches) setOpen(false);
        const top = range.getBoundingClientRect().top + window.scrollY - window.innerHeight * .45;
        window.scrollTo({ top });
    }

    async function judge(mode, item, node) {
        if (node.inert) return;
        const message = node.querySelector('.claim-status');
        node.inert = true;
        try {
            const result = await reviewClaim(mode, item, events, body);
            if (signal.aborted) return;
            // The proposition can have been saved independently of a
            // ruling. Also reload after a signed claim was brought local.
            onReview?.();
            const { records } = await loadReview(entry, events);
            if (signal.aborted) return;
            const local = parseClaimCoord(item.claimId)?.d;
            const fresh = records.find(r => r.kind === 'Claim' && (r.claimId === item.claimId || r.claimId === local));
            if (!fresh || fresh.text !== item.text || fresh.otherEdition) throw new Error('The claim has changed. Reopen the article.');
            const scroll = rows.scrollTop;
            Object.assign(item, { ...fresh, speaker: fresh.speaker || item.speaker });
            const replacement = card(item);
            replacement.classList.toggle('active', node.classList.contains('active'));
            node.replaceWith(replacement);
            rows.scrollTop = scroll;
            replacement.querySelector('[data-review=' + mode + ']').focus({ preventScroll: true });
            if (result) replacement.querySelector('.claim-status').textContent = mode === 'assess'
                ? result.deleted ? 'Assessment removed' : 'Assessment saved'
                : result.verdict ? 'Ruling saved' : 'Proposition saved';
        } catch (error) { message.textContent = error.message; }
        finally { node.inert = false; }
    }

    function card(item) {
        const node = el('article', 'research-card');
        item.node = node;
        const meta = el('div', 'research-label');
        meta.append(el('span', '', item.key ? 'Key claim' : item.kind));
        if (item.location) meta.append(item.location);
        node.append(meta);
        if (item.speaker) node.append(el('strong', '', item.speaker));
        node.append(el('p', 'research-text', item.text));
        if (item.quote && item.quote !== item.text) node.append(el('blockquote', '', item.quote));
        for (const line of item.details) node.append(el('p', 'research-detail', line));
        const actions = el('div', 'research-actions');
        if (item.range) actions.append(action('Show passage', () => pointTo(item.range)));
        else if (item.otherEdition || item.quote) {
            actions.append(el('span', '', item.otherEdition ? 'Different edition' :
                item.reason === 'ambiguous' ? 'Repeated wording' : 'Passage not located'));
        }
        if (!item.otherEdition && (item.kind === 'Claim' && item.claimId || item.kind === 'Quote' && item.quote)) {
            const add = action(item.kind === 'Claim' ? 'Compare claim' : 'Use as claim', () => compare.pin(entry, item, status));
            add.title = 'Compare with a claim from another source';
            actions.append(add);
        }
        node.append(actions);
        if (!item.otherEdition && item.kind === 'Claim' && item.claimId) {
            const review = el('div', 'claim-review');
            const message = el('p', 'claim-status');
            message.setAttribute('role', 'status');
            for (const [mode, label, title] of [
                ['assess', item.assessedLocally ? 'Edit assessment' : 'Assess', 'Record your stance, labels and rationale'],
                ['adjudicate', item.hasRuling ? 'Review ruling' : 'Adjudicate', 'Define a proposition and weigh evidence for and against it']
            ]) {
                const button = action(label, () => judge(mode, item, node));
                button.dataset.review = mode;
                button.title = title;
                review.append(button);
            }
            node.append(review, message);
        }
        return node;
    }

    const search = el('input');
    search.type = 'search';
    search.placeholder = 'Search research';
    search.setAttribute('aria-label', search.placeholder);
    const select = el('select');
    select.setAttribute('aria-label', 'Research type');
    function display(focus) {
        rows.replaceChildren();
        const matching = items.filter(i => (!activeKind || i.kind === activeKind) && (!query ||
            [i.speaker, i.text, i.quote, ...i.details].join(' ').toLowerCase().includes(query)));
        if (!matching.length) rows.append(el('p', 'research-empty', items.length ? 'No matches' :
            'Select a passage in the article and choose Compare passage to draft a claim.'));
        let offset = 0;
        function more() {
            const end = Math.max(offset + 30, focus ? matching.indexOf(focus) + 1 : 0);
            for (const item of matching.slice(offset, end)) rows.append(card(item));
            offset = end;
            if (offset < matching.length) rows.append(action('Show more', e => { e.target.remove(); more(); }));
        }
        more();
        rows.scrollTop = 0;
    }
    function showItem(item) {
        if (!item) return;
        setOpen(true);
        activeKind = select.value = query = search.value = '';
        display(item);
        item.node.classList.add('active');
        rows.scrollTop = item.node.offsetTop - rows.offsetTop;
        if (item.range && highlights) highlights.set('research-active', new Highlight(item.range));
    }
    async function populate() {
        rows.append(el('p', 'research-empty', 'Finding captured research…'));
        const { records, audits, speakers, timeMap } = await loadReview(entry, events);
        if (signal.aborted) return;
        turns = markTurns(body, speakers, timeMap);
        selected();
        const index = textIndex(body);
        items = records.map(item => {
            const hit = findPassage(index, item);
            if (!item.otherEdition && ['Claim', 'Quote', 'Question', 'Extraction'].includes(item.kind)) {
                const turn = turnAt(hit.range, turns);
                item.speaker = speakers?.get(item.speaker) || item.speaker || turn.speaker;
                if (item.kind === 'Quote' && !item.location && turn.selector) {
                    item.anchor = [...(item.anchor || []), turn.selector];
                    item.location = location(item.anchor);
                }
            }
            return { ...item, ...hit };
        });
        const anchored = items.filter(item => item.range);
        if (highlights) highlights.set('research-mark', new Highlight(...anchored.map(item => item.range)));
        body.addEventListener('click', event => {
            if (selectionIn(body) || event.target.closest('a')) return;
            const pos = document.caretPositionFromPoint?.(event.clientX, event.clientY);
            if (pos) showItem(anchored.find(i => i.range.isPointInRange(pos.offsetNode, pos.offset)));
        }, { signal });
        count.textContent = items.length;
        toggle.textContent = 'Research · ' + items.length;
        // Audits retain their own provenance, scope and caveats. Keep them
        // separate from the researcher's claims, even for identical text.
        if (audits.length) {
            const disclosure = el('details', 'research-audits');
            disclosure.append(el('summary', '', 'Audits of this edition · ' + audits.length));
            for (const run of audits) {
                disclosure.append(el('p', '', [run.auditor?.id, run.runAt].filter(Boolean).join(' · ')));
                for (const m of run.moduleResults || []) {
                    const module = el('details');
                    module.append(el('summary', '', m.module.replaceAll('_', ' ') + ' · v' + (m.module_version || '?')));
                    for (const caveat of m.auditor_caveats || []) module.append(el('p', '', caveat));
                    for (const q of m.evidence_quotes || []) {
                        const hit = findPassage(index, q);
                        module.append(hit.range ? action(q.quote, () => pointTo(hit.range)) : el('p', '', q.quote));
                    }
                    disclosure.append(module);
                }
            }
            panel.insertBefore(disclosure, rows);
            if (!items.length) toggle.textContent = 'Research · Audits';
        }
        if (items.length) {
            select.add(new Option('All types', ''));
            for (const kind of new Set(items.map(i => i.kind))) {
                const n = items.filter(i => i.kind === kind).length;
                const text = n === 1 ? kind : kind === 'Entity' ? 'Entities' : kind + 's';
                select.add(new Option(text + ' · ' + n, kind));
            }
            filter.append(select, search);
            select.onchange = () => { activeKind = select.value; display(); };
            search.oninput = () => { query = search.value.toLowerCase().trim(); display(); };
        } else if (!citation && !audits.length) setOpen(false);
        display();
        if (citation) {
            const item = items.find(i => i.id === citation.itemId || (citation.claimId && i.claimId === citation.claimId));
            const hit = findPassage(index, citation);
            if (item) showItem(item);
            if (hit.range) pointTo(hit.range);
            else if (citation.quote) status.textContent = 'The original passage could not be located unambiguously.';
        }
    }
    populate().catch(() => {
        rows.replaceChildren(el('p', 'research-empty', 'Could not load research. Reopen the source to retry.'));
    });
    return () => {
        controller.abort();
        highlights?.delete('research-mark');
        highlights?.delete('research-active');
    };
}
