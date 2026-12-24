import { action, dialog, el } from './dom.js';
import { claimCandidates, workKey } from './claim-picker.js';
import { suggestClaims } from './claim-suggestions.js';
import { comparisonBody } from './browse-article.js';
import { sourceDate } from './browse-model.js';
import { matchesCandidateQuery } from '../shared/claim-candidates.js';

const letter = i => i ? 'B' : 'A';
const same = (a, b) => a && b && a.id === b.id && a.articleHash === b.articleHash;

export function claimsForEdition(rows, source) {
    const key = workKey(source.url);
    return rows.filter(({ entry, item }) => workKey(entry.url) === key &&
        (!item.articleHash || item.articleHash === source.articleHash))
        .map(row => ({ ...row, entry: source }));
}

// Ephemeral reading filters only. Source pins cannot enter the private
// claim draft store, EvidenceLinker or a publication plan.
export function sourceCompare({ sources, events, paint, open, compare, investigate, unpin }) {
    const slot = entry => ({ entry, query: '', selected: null, reading: false });
    let sides = [slot(), slot()];
    const count = () => sides.filter(s => s.entry).length;
    const indexOf = entry => sides.findIndex(s => same(s.entry, entry));

    function update() {
        paint();
        for (const b of document.querySelectorAll('.pin-source')) b.updatePin();
    }
    function set(i, entry) {
        sides[i] = slot(entry);
        update();
    }
    function clear() {
        sides = [slot(), slot()];
        update();
        unpin();
    }
    function sourceButton(entry) {
        const b = action('', () => {
            const pinned = indexOf(entry);
            if (pinned >= 0) {
                set(pinned);
                return;
            }
            const edition = sides.findIndex(s => s.entry && workKey(s.entry.url) === workKey(entry.url));
            const free = edition >= 0 ? edition : sides.findIndex(s => !s.entry);
            if (free < 0) return show(entry);
            set(free, entry);
            show();
        }, 'pin-source');
        b.updatePin = () => {
            const i = indexOf(entry);
            b.textContent = i >= 0 ? 'Unpin source ' + letter(i) : 'Pin source';
            b.setAttribute('aria-pressed', i >= 0);
            b.title = i >= 0 ? 'Remove from comparison' : 'Compare this source’s claims side by side';
        };
        b.updatePin();
        return b;
    }

    async function show(replacement) {
        const host = dialog('Compare sources');
        host.classList.add('comparison', 'wide-compare');
        host.scrollTop = 0;
        const controls = el('div', 'compare-bar');
        const hint = el('span', '', replacement ? 'Which source should this replace?' :
            'Choose one claim on each side. Select a claim to rank the other side.');
        controls.append(hint);
        if (count() === 2) controls.append(action('Swap sources', () => { sides.reverse(); update(); show(); }));
        controls.append(action(count() ? 'Clear pins' : 'Back to claims', clear));
        const panes = el('div', 'compare-slots');
        const footer = el('div', 'compare-row source-actions');
        const status = el('span', '', 'Loading claims…');
        status.setAttribute('role', 'status');
        footer.append(status);
        host.append(controls, panes, footer);
        const live = () => host.open && panes.isConnected;
        const available = sources();
        let rows;
        try { rows = await claimCandidates(available, events()); }
        catch { status.textContent = 'Could not load claims. Reopen Compare to retry.'; return; }
        if (!live()) return;
        const sourceList = available.filter(e => e.url);
        const pools = sides.map(s => s.entry && sourceList.some(e => same(e, s.entry)) ? claimsForEdition(rows, s.entry) : []);
        for (const [i, side] of sides.entries()) {
            side.selected = pools[i].find(r => r.item.claimId === side.selected?.item.claimId &&
                r.item.text === side.selected.item.text && r.item.quote === side.selected.item.quote);
        }
        const filtered = i => pools[i].filter(r => matchesCandidateQuery(r.hay, sides[i].query));
        const chosen = i => sides[i].selected ? [sides[i].selected] : filtered(i);
        const analyze = action('Investigate', () => investigate(chosen(0), chosen(1), () => show()));
        const review = action('Compare selected claims', () => compare(sides[0].selected, sides[1].selected), 'primary');
        footer.append(analyze, review);
        function buttons() {
            const ready = sides.every(s => s.selected);
            review.hidden = !ready;
            analyze.hidden = !chosen(0).length || !chosen(1).length;
            status.textContent = count() < 2 ? 'Pick two different sources.' : ready ? 'Two claims selected' :
                analyze.hidden ? 'Select or find a claim on each side.' : 'Investigate the selected claims or the filtered lists.';
        }
        function sourceSearch(i, panel) {
            const input = el('input');
            input.type = 'search';
            input.placeholder = 'Search titles, publications or URLs';
            input.setAttribute('aria-label', 'Find source ' + letter(i));
            const list = el('div', 'candidate-list');
            const render = () => {
                list.replaceChildren();
                const other = sides[1 - i].entry;
                const matches = sourceList.filter(e => (!other || workKey(e.url) !== workKey(other.url)) &&
                    matchesCandidateQuery([e.title, e.byline, e.outlet, e.url].join(' '), input.value));
                let offset = 0;
                function more() {
                    for (const e of matches.slice(offset, offset + 24)) {
                        const b = action('', () => { set(i, e); show(); }, 'candidate');
                        b.append(el('strong', '', e.title), el('small', '', [e.outlet, sourceDate(e.sourceTime),
                            e.local ? 'Local copy' : 'Published edition'].filter(Boolean).join(' · ')));
                        list.append(b);
                    }
                    offset += 24;
                    if (offset < matches.length) list.append(action('More sources', ev => { ev.target.remove(); more(); }));
                }
                more();
                if (!matches.length) list.append(el('p', '', 'No other sources found.'));
            };
            input.oninput = render;
            panel.append(input, list, action('Browse Library', () => { host.close(); open(); }));
            render();
        }

        function pane(side, i) {
            const panel = el('section', 'claim-picker source-pane');
            panel.setAttribute('aria-label', 'Source ' + letter(i));
            const entry = side.entry;
            const head = el('div', 'compare-row');
            head.append(el('b', '', letter(i)), el('strong', '', entry ? entry.title : 'Choose a source'));
            panel.append(head);
            panes.append(panel);
            if (!entry) return sourceSearch(i, panel);
            if (replacement) {
                panel.append(action('Replace ' + letter(i) + ' with ' + replacement.title, () => { set(i, replacement); show(); }));
                return;
            }
            head.append(action('Change', () => { set(i); show(); }));
            panel.append(el('small', '', [entry.outlet, sourceDate(entry.sourceTime),
                entry.local ? 'Local copy' : 'Published edition'].filter(Boolean).join(' · ')));
            if (!sourceList.some(e => same(e, entry))) {
                panel.append(el('p', '', 'This edition is unavailable. Choose another source.'));
                return;
            }
            const actions = el('div', 'source-switch');
            actions.append(action(side.reading ? 'Claims (' + pools[i].length + ')' : 'Read text', () => {
                side.reading = !side.reading;
                show();
            }), action('Open source', () => { host.close(); open(entry, side.selected?.item); }));
            panel.append(actions);
            if (side.reading) {
                const body = el('div', 'source-body', 'Loading edition…');
                panel.append(body);
                comparisonBody(entry).then(result => {
                    if (body.isConnected) body.replaceChildren(result.body);
                }).catch(err => { body.textContent = err.message; });
                return;
            }
            const query = el('input');
            query.type = 'search';
            query.placeholder = 'Filter ' + pools[i].length + (pools[i].length === 1 ? ' claim' : ' claims');
            query.setAttribute('aria-label', 'Filter claims in ' + letter(i));
            query.value = side.query;
            const list = el('div', 'candidate-list');
            panel.append(query, list);
            function render() {
                list.replaceChildren();
                const matches = side.selected ? [side.selected] :
                    filtered(i);
                query.hidden = !!side.selected;
                if (!matches.length) list.append(el('p', '', pools[i].length ?
                    'No matches. Try fewer words.' : 'No captured claims for this edition. Open the source to select a passage.'));
                let offset = 0;
                function more() {
                    for (const row of matches.slice(offset, offset + 18)) {
                        const { item } = row;
                        const b = action('', () => { side.selected = side.selected ? null : row; show(); }, 'candidate');
                        b.setAttribute('aria-pressed', !!side.selected);
                        if (side.selected) b.append(el('small', 'suggestion-why', 'Selected · Choose another'));
                        else if (row.reason?.length) b.append(el('small', 'suggestion-why', row.reason.slice(0, 2).join(' · ')));
                        b.append(el('strong', '', item.text));
                        if (item.quote && item.quote !== item.text) b.append(el('span', '', item.quote));
                        b.append(el('small', '', [item.speaker, item.location].filter(Boolean).join(' · ')));
                        list.append(b);
                    }
                    offset += 18;
                    if (offset < matches.length) list.append(action('More claims', ev => { ev.target.remove(); more(); }));
                }
                more();
                buttons();
            }
            query.oninput = () => { side.query = query.value; render(); };
            render();
            const other = sides[1 - i].selected;
            if (other && !side.selected) {
                suggestClaims({ ...other.item, url: other.entry.url, hash: other.entry.articleHash }, pools[i], events())
                    .then(results => {
                        if (!live()) return;
                        const ids = new Set(results.map(r => r.item.claimId));
                        pools[i] = [...results, ...pools[i].filter(r => !ids.has(r.item.claimId))];
                        render();
                    }).catch(() => { /* Keep the ordinary claim list. */ });
            }
        }
        sides.forEach(pane);
        buttons();
        if (replacement) footer.replaceChildren(action('Cancel', () => show()));
    }
    function selectClaim(entry, item) {
        if (!count() || item?.kind !== 'Claim') return false;
        let i = indexOf(entry);
        if (i < 0 && count() === 1 && !sides.some(s => s.entry && workKey(s.entry.url) === workKey(entry.url))) {
            i = sides.findIndex(s => !s.entry);
            set(i, entry);
        }
        if (i < 0) return false;
        sides[i].reading = false;
        sides[i].selected = { entry, item };
        show();
        return true;
    }
    return { sourceButton, show, count, selectClaim };
}
