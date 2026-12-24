import { Storage } from '../shared/storage.js';
import { EVIDENCE_RELATIONSHIPS, EVIDENCE_RELATIONSHIP_LABELS, DEPENDENCY_AUTHORING_HELP } from '../shared/evidence-linker.js';
import { isSymmetricRelationship } from '../shared/assessment-taxonomy.js';
import { action, dialog, el } from './dom.js';
import { reviewConnection } from './connection-review.js';
import { claimPicker, workKey } from './claim-picker.js';
import { linkLocally } from './connection.js';
import { sourceDate } from './browse-model.js';
import { sourceCompare } from './source-compare.js';
import { investigation } from './investigation.js';

const STORE = 'library_comparisons';
const label = relation => relation === 'duplicates' ? 'Same assertion' : EVIDENCE_RELATIONSHIP_LABELS[relation];
const eligible = p => p?.url && (p.kind === 'Claim' ? p.claimId && p.text : ['Passage', 'Quote'].includes(p.kind) && p.quote);

export function pinFor(entry, item) {
    if (!entry || !item) return null;
    const pin = {
        type: 'pin', sourceId: entry.id, hash: entry.articleHash || '', url: entry.url,
        sourceTime: entry.sourceTime, speakerId: item.speakerId, subjects: item.subjects,
        title: entry.title, outlet: entry.outlet, byline: entry.byline, time: entry.time, local: !!entry.local,
        itemId: item.id || '', kind: item.kind, text: item.text || '', quote: item.quote || '',
        anchor: item.anchor || null, speaker: item.speaker || '', location: item.location || '',
        claimId: item.claimId || '', eventId: item.eventId || '', claimOnly: !!entry.claimOnly, assessed: !!item.assessed
    };
    return eligible(pin) ? pin : null;
}

export function choicesFor(a, b, assertions = {}) {
    if (!eligible(a) || !eligible(b) || workKey(a.url) === workKey(b.url)) return [];
    return [a, b].every(p => p.kind === 'Claim' || assertions[p.id]?.trim()) ? EVIDENCE_RELATIONSHIPS : [];
}

export function editionFor(pin, sources) {
    return sources.find(s => s.id === pin.sourceId && (s.articleHash || '') === pin.hash);
}

export function comparisons({ button, sources, events, project, refresh, open }) {
    let data = {}, pair = [], failed = false;
    // Opening a preview is read-only. Persist a selection only with
    // an explicit draft, independently of the Reader's evidence graph.
    const temporary = new Map();
    const selected = id => temporary.get(id) || data[id];
    const edits = new Map();
    const listeners = new Map([[button, null]]);
    let returnToLeads;
    function compareRows(left, right, back) {
        pair = [left, right].map(r => remember(pinFor(r.entry, r.item)));
        returnToLeads = back;
        paint();
        show();
    }
    function investigate(left, right, back) {
        investigation({ left, right, back, sources, events, open, compare: compareRows });
    }
    const board = sourceCompare({ sources, events, paint, open, compare: compareRows, investigate,
        unpin() { pair = []; returnToLeads = null; paint(); show(); } });
    const drafts = () => Object.values(data).filter(d => d.type === 'draft' && d.pins?.length === 2 &&
        d.pins.every(id => eligible(data[id]))).sort((a, b) => b.updated - a.updated);

    function paint() {
        for (const [b, entry] of listeners) {
            if (!b.isConnected && b !== button) { listeners.delete(b); continue; }
            b.textContent = failed ? 'Retry comparisons' : board.count() ? 'Pinned sources · ' + board.count() :
                pair.length === 1 ? 'Choose claim B' : 'Compare claims';
            b.onclick = () => failed ? reload() : board.count() ? board.show() : show(entry);
        }
    }
    async function read() {
        const records = await Storage.getStrict(STORE, {});
        if (!records || Array.isArray(records) || typeof records !== 'object') throw new Error('Cannot read comparisons.');
        return records;
    }
    async function reload() {
        try {
            data = await read();
            // Older private drafts can contain two works or non-claim research.
            // Leave them in storage, never offer them as claim relationships.
            pair = pair.filter(id => eligible(selected(id)));
            failed = false;
        } catch { failed = true; }
        paint();
    }
    async function update(change) {
        const write = async () => {
            const next = await read();
            change(next);
            if (!await Storage.set(STORE, next)) throw new Error('Could not save this comparison.');
            data = next;
            paint();
        };
        return navigator.locks ? navigator.locks.request('xray.library_comparisons', write) : write();
    }
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes[STORE]) reload();
    });
    reload();

    function choose(entry, item, status, index) {
        const record = pinFor(entry, item);
        if (!record) return;
        const other = selected(pair[1 - index]);
        if (other && workKey(other.url) === workKey(record.url)) {
            status.textContent = 'Choose a claim from a different source.';
            return;
        }
        returnToLeads = null;
        pair[index] = remember(record);
        status.textContent = '';
        paint();
        show();
    }

    function remember(record) {
        const existing = [...temporary.values(), ...Object.values(data)].find(p =>
            p.type === 'pin' && p.sourceId === record.sourceId && p.hash === record.hash &&
            p.itemId === record.itemId && p.text === record.text && p.quote === record.quote &&
            p.speaker === record.speaker && (p.eventId || '') === record.eventId &&
            JSON.stringify(p.anchor) === JSON.stringify(record.anchor));
        const id = existing?.id || crypto.randomUUID();
        if (!existing) temporary.set(id, { ...record, id, created: Date.now() });
        return id;
    }

    function show(current, changeIndex) {
        const host = dialog('Compare claims');
        host.classList.add('comparison');
        host.scrollTop = 0;
        const [a, b] = pair.map(selected);
        const picking = changeIndex ?? (!a ? 0 : !b ? 1 : null);
        const slots = el('div', 'compare-slots');
        const editor = el('div', 'comparison-editor');
        const message = el('p', 'message');
        message.setAttribute('role', 'status');
        const bar = el('div', 'compare-bar');
        const history = el('div', 'compare-history');
        host.append(bar, slots, editor, message, history);
        const start = () => { pair = []; returnToLeads = null; paint(); show(current); };
        const asRow = pin => ({ entry: editionFor(pin, sources()), item: pin });
        if (returnToLeads) bar.append(action('Back to investigation', returnToLeads));
        bar.append(action(board.count() ? 'Pinned sources' : 'Pin sources', () => board.show()));
        if (a) {
            bar.append(el('span', '', picking === null ? 'How do these claims relate?' : 'Compare across sources'));
            if (picking === null) bar.append(action('Swap claims', () => { pair.reverse(); show(); }));
            else if (b) bar.append(action('Cancel change', () => show()));
            bar.append(action('Start over', start));
        }
        function showHistory() {
            history.replaceChildren();
            for (const d of drafts()) {
                const words = d.pins.map(id => d.assertions?.[id] || data[id].text);
                if (!history.childElementCount) history.append(el('strong', '', 'Private comparisons'));
                history.append(action([words[0], label(d.relationship) || 'Undecided', words[1]].join('  ·  '),
                    () => { pair = d.pins.slice(); returnToLeads = null; paint(); show(); }));
            }
        }
        showHistory();

        const key = b && 'pair:' + a.id + ':' + b.id;
        const prior = edits.get(key) || data[key];
        const draft = { assertions: { ...prior?.assertions }, reasoning: prior?.reasoning || '',
            relationship: prior?.relationship || '' };
        const input = () => ({ a, b, relationship: draft.relationship, assertions: { ...draft.assertions } });
        function changed() {
            message.textContent = 'Unsaved changes';
            edits.set(key, draft);
        }
        function side(pin, index) {
            const card = el('section', 'compare-side');
            const row = el('div', 'compare-row');
            const letter = index ? 'B' : 'A';
            row.append(el('b', '', letter), el('span', 'pin-kind', pin.assessed ? 'Assessed claim' : pin.kind));
            if (picking === null) row.append(action('Change ' + letter, () => show(null, index)));
            card.append(row);
            if (pin.kind === 'Claim') card.append(el('h3', '', pin.text));
            if (pin.speaker || pin.location) card.append(el('strong', '', [pin.speaker, pin.location].filter(Boolean).join(' · ')));
            if (pin.quote && (pin.kind !== 'Claim' || pin.quote !== pin.text)) card.append(el('blockquote', '', pin.quote));
            if (pin.kind !== 'Claim' && picking === null) {
                const assertion = el('textarea');
                assertion.setAttribute('aria-label', 'Draft claim ' + letter);
                assertion.placeholder = 'What one claim do these words make?';
                assertion.maxLength = 2000;
                assertion.value = draft.assertions[pin.id] || '';
                assertion.oninput = () => {
                    draft.assertions[pin.id] = assertion.value;
                    changed();
                    updateChoices();
                };
                card.append(assertion);
                if (pin.quote.length <= assertion.maxLength) card.append(action('Use exact words', () => {
                    assertion.value = pin.quote;
                    assertion.oninput();
                }));
            }
            card.append(el('small', 'claim-source', [pin.title, pin.outlet, sourceDate(pin.sourceTime)].filter(Boolean).join(' · ')));
            const source = editionFor(pin, sources());
            if (source) card.append(action('View in context', () => { host.close(); open(source, pin); }));
            else card.append(el('small', '', 'Source edition unavailable'));
            return card;
        }
        if (picking !== null) {
            const other = picking ? a : b;
            const picker = claimPicker({
                index: picking, other, sources: sources(), events: events(), project: project(), current,
                choose: (entry, item) => choose(entry, item, message, picking),
                investigate: rows => investigate(picking ? [asRow(other)] : rows, picking ? rows : [asRow(other)],
                    () => show(current, changeIndex)),
                browse() {
                    pair = other ? [other.id] : [];
                    paint();
                    host.close();
                    open();
                }
            });
            if (!other) slots.classList.add('choosing-first');
            if (other && picking) slots.append(side(other, 0));
            slots.append(picker);
            if (other && !picking) slots.append(side(other, 1));
            picker.querySelector('input').focus({ preventScroll: true });
            return;
        }

        const select = el('select');
        select.setAttribute('aria-label', 'Relationship from A to B');
        const hint = el('p', 'compare-hint');
        const summary = el('p', 'compare-sentence');
        const controls = el('div', 'compare-row');
        if (a.kind === 'Claim' && b.kind === 'Claim') {
            bar.append(action('Investigate', () => investigate([asRow(a)], [asRow(b)], () => show())));
        }
        const local = action('Link claims', async () => {
            local.disabled = true;
            try {
                await checkPins();
                await linkLocally(input());
                message.textContent = 'Linked in X-Ray. Nothing was published.';
                await refresh();
            } catch (err) { message.textContent = err.message; }
            finally { local.disabled = false; }
        });
        async function checkPins() {
            const pins = await read();
            if ([a, b].some(p => JSON.stringify(temporary.get(p.id) || pins[p.id]) !== JSON.stringify(p))) {
                throw new Error('A claim changed. Open Compare again.');
            }
        }
        const review = action('Review for Nostr', () => {
            edits.set(key, draft);
            reviewConnection({ input: input(), sentence: summary.textContent, events, back: () => show(), refresh, checkPins });
        }, 'primary');
        function updateChoices() {
            const choices = choicesFor(a, b, draft.assertions);
            select.replaceChildren(new Option('Choose a relationship…', ''));
            for (const value of choices) select.add(new Option(label(value), value));
            select.disabled = !choices.length;
            if (!choices.includes(draft.relationship)) draft.relationship = '';
            select.value = draft.relationship;
            const value = select.value;
            const verb = label(value)?.toLowerCase();
            summary.textContent = value ? isSymmetricRelationship(value) ?
                value === 'duplicates' ? 'A and B make the same assertion' : 'A and B contradict each other' : 'A ' + verb + ' B' : '';
            hint.textContent = select.disabled ? 'Write a claim for each passage or use its exact words.'
                : value === 'depends-on' ? DEPENDENCY_AUTHORING_HELP
                : value === 'contradicts' ? 'Could both be true? Check the time, subject, scope and definitions.'
                : value === 'updates' ? 'A should be the later account. Check what changed and when.'
                : value === 'supports' ? 'Check whether the two accounts rely on the same underlying evidence.'
                : 'Leave the relationship undecided if the evidence is incomplete.';
            local.hidden = review.hidden = !value;
        }
        select.onchange = () => { draft.relationship = select.value; changed(); updateChoices(); };
        slots.append(side(a, 0), side(b, 1));
        editor.append(select, summary, hint);
        updateChoices();
        const text = el('textarea');
        text.setAttribute('aria-label', 'Comparison reasoning');
        text.placeholder = 'Private reasoning for this comparison (optional)';
        text.value = draft.reasoning;
        text.oninput = () => { draft.reasoning = text.value; changed(); };
        text.maxLength = 8000;
        const save = action('Keep private draft', async () => {
            save.disabled = true;
            try {
                await update(next => {
                    for (const pin of [a, b]) {
                        if (temporary.has(pin.id)) next[pin.id] = pin;
                        else if (!next[pin.id]) throw new Error('A claim was removed. Open Compare again.');
                    }
                    next[key] = { ...draft, type: 'draft', id: key, pins: [a.id, b.id],
                        reasoning: text.value.trim(), updated: Date.now() };
                });
                edits.delete(key);
                temporary.delete(a.id);
                temporary.delete(b.id);
                message.textContent = 'Draft saved. Nothing was published.';
                showHistory();
            } catch (err) { message.textContent = err.message; }
            finally { save.disabled = false; }
        });
        controls.append(save, local, review);
        editor.append(text, controls, el('small', '', 'Link claims adds both claims and their relationship to X-Ray for later sync. Your reasoning stays private.'));
    }

    return {
        compareRows,
        sourceButton: board.sourceButton,
        pin(entry, item, status) {
            if (board.selectClaim(entry, item)) return;
            if (pair.length !== 1) pair = [];
            return choose(entry, item, status, pair.length);
        },
        attach(b, entry) { listeners.set(b, entry); paint(); }
    };
}
