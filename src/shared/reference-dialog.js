// One picker for the Reader, Research Library and case. Search metadata
// first. Read full bodies only for the two captures a person chooses.
import { getArticleByHash, urlHash, listArticleSummaries } from './archive-cache.js';
import { EventBuilder } from './event-builder.js';
import { openArchivedInReader } from './open-archived.js';
import { normalize } from './metadata/url-normalizer.js';
import { loadAliasMap } from './url-aliases.js';
import { captureByline, captureTitle, createCaptureSearch } from './reference-search.js';
import { passagePicker, resolvePassage } from './reference-passage.js';
import {
    REFERENCE_TYPES, listSourceReferences, saveSourceReference, removeSourceReference, sameEdition
} from './source-references.js';

async function savedCapture(expected) {
    const record = await getArticleByHash(expected.urlHash || await urlHash(expected.url));
    if (!sameEdition(record, expected) || !record.article) {
        throw new Error('A capture changed. Reopen References to review the saved editions.');
    }
    return record.article;
}

export async function openReferenceDialog(doc, {
    source, target, mention = '', members, onChanged, citingQuote = '', href = '', onLocate
} = {}) {
    function node(tag, text = '', cls = '') {
        const n = doc.createElement(tag);
        if (cls) n.className = cls;
        if (text) n.textContent = text;
        return n;
    }
    function button(label, handler, cls) {
        const b = node('button', label, cls);
        b.type = 'button';
        b.onclick = handler;
        return b;
    }
    function field(label, control) {
        const l = node('label', label);
        l.append(control);
        return l;
    }
    function identity(record, reason = '') {
        const block = node('span', '', 'identity');
        block.append(node('strong', captureTitle(record)));
        const meta = [reason, captureByline(record)].filter(Boolean).join(' · ');
        if (meta) block.append(node('small', meta));
        if (captureTitle(record) !== record.url) block.append(node('small', record.url, 'address'));
        block.title = record.url;
        return block;
    }

    const dialog = node('dialog', '', 'xr-references');
    dialog.setAttribute('aria-label', 'Source references');
    const header = node('div', '', 'dialog-heading line');
    const content = node('div', 'Loading saved captures…', 'content');
    const status = node('p', '', 'notice');
    status.setAttribute('role', 'status');
    header.append(node('h2', 'Source references'), button('Done', () => dialog.close()));
    dialog.append(header, status, content);
    doc.body.append(dialog);
    let changed = false;
    dialog.onclose = () => {
        dialog.remove();
        if (changed) onChanged?.();
    };
    dialog.showModal();
    function fail(err) {
        status.textContent = err.message || 'Could not update references.';
        status.classList.add('error');
    }
    function reset() {
        status.textContent = '';
        status.classList.remove('error');
        content.replaceChildren();
        content.scrollTop = 0;
    }

    try {
        const [rows, aliases, saved] = await Promise.all([
            members || listArticleSummaries(), loadAliasMap().catch(() => ({})), listSourceReferences()
        ]);
        if (!dialog.open) return;
        const records = rows.filter(r => r?.url && r.articleHash);
        const byUrl = new Map(records.map(r => [normalize(r.url), r]));
        const search = createCaptureSearch(records, aliases);
        let current = source ? records.find(r => sameEdition(r, source)) : records[0];
        if (!current) {
            content.textContent = 'Open a current local capture to link references. The edition must be in your archive.';
            return;
        }
        let references = saved;
        const existing = to => references.find(r => sameEdition(r.from, current) && sameEdition(r.to, to));
        // Don't let a late read or a double click save against another pair.
        async function update(write, message) {
            content.inert = true;
            try {
                await write();
                changed = true;
                references = await listSourceReferences();
                content.inert = false;
                show(current);
                status.textContent = message;
            } catch (err) { fail(err); }
            finally { content.inert = false; }
        }

        function picker({ from, hint, link, onChoose }) {
            const host = node('div', '', 'picker');
            const query = node('input');
            query.type = 'search';
            query.placeholder = 'Title, URL, author or channel';
            query.autocomplete = 'off';
            query.spellcheck = false;
            query.setAttribute('role', 'combobox');
            query.setAttribute('aria-autocomplete', 'list');
            const label = from ? 'Find a referenced capture' : 'Find a citing capture';
            const count = node('small', '', 'count');
            count.setAttribute('role', 'status');
            const results = node('div', '', 'results');
            results.id = 'xr-reference-results';
            results.setAttribute('role', 'listbox');
            results.setAttribute('aria-label', 'Matching captures');
            query.setAttribute('aria-controls', results.id);
            let matches = [], active = -1;
            const more = button('Show more', () => appendPage(), 'plain');
            function highlight(index) {
                const old = results.children[active];
                if (old) old.setAttribute('aria-selected', 'false');
                const item = results.children[index];
                active = item ? index : -1;
                if (!item) return query.removeAttribute('aria-activedescendant');
                query.setAttribute('aria-activedescendant', item.id);
                item.setAttribute('aria-selected', 'true');
                item.scrollIntoView({ block: 'nearest' });
            }
            function appendPage() {
                const first = results.children.length;
                const end = Math.min(first + 20, matches.length);
                for (let i = first; i < end; i++) {
                    const { record, reason } = matches[i];
                    const row = node('div', '', 'result');
                    row.id = 'xr-ref-option-' + i;
                    row.setAttribute('role', 'option');
                    row.setAttribute('aria-selected', 'false');
                    row.append(identity(record, reason));
                    if (from && existing(record)) row.append(node('span', 'Linked', 'badge'));
                    row.onclick = () => onChoose(record);
                    results.append(row);
                }
                more.hidden = end === matches.length;
                if (first) highlight(first);
            }
            function filter() {
                highlight(-1);
                matches = search(query.value, { from, hint, href: link });
                results.replaceChildren();
                results.scrollTop = 0;
                const scope = members ? 'this case' : 'your archive';
                const n = matches.length;
                query.setAttribute('aria-expanded', String(!!n));
                count.textContent = !n ? 'No matches in ' + scope + '. Try a shorter title or save the missing capture first.'
                    : query.value.trim() ? n + (n === 1 ? ' match' : ' matches') + ' in ' + scope
                        : (matches[0].score ? 'Suggested and recent captures' : 'Recent captures') + ' · ' + n + ' in ' + scope;
                appendPage();
            }
            query.oninput = filter;
            query.onkeydown = event => {
                if (event.isComposing || !matches.length) return;
                const { key } = event;
                if (key === 'Enter') {
                    event.preventDefault();
                    onChoose(matches[Math.max(0, active)].record);
                } else if (key === 'ArrowDown' || key === 'ArrowUp') {
                    event.preventDefault();
                    const next = Math.max(0, Math.min(active + (key === 'ArrowDown' ? 1 : -1), matches.length - 1));
                    if (next >= results.children.length) appendPage();
                    highlight(next);
                }
            };
            host.append(field(label, query));
            if (hint || link) {
                const tools = node('div', '', 'line');
                const fill = value => {
                    query.value = value;
                    filter();
                    query.focus();
                    query.select();
                };
                if (hint) tools.append(button('Search these words', () => fill(hint), 'plain'));
                if (link) tools.append(button('Search link URL', () => fill(link), 'plain'));
                host.append(tools);
            }
            host.append(count, results, more);
            content.append(host);
            filter();
            query.focus({ preventScroll: true });
        }

        function connections(seed) {
            const url = normalize(current.url);
            for (const incoming of [false, true]) {
                const edges = references.filter(r => (incoming ? r.to : r.from).url === url
                    && (!members || byUrl.has((incoming ? r.from : r.to).url)));
                if (!edges.length) continue;
                content.append(node('h3', (incoming ? 'Referenced by' : 'References') + ' (' + edges.length + ')'));
                for (const ref of edges) {
                    const other = incoming ? ref.from : ref.to;
                    const item = byUrl.get(other.url);
                    const live = sameEdition(item, other) && sameEdition(incoming ? ref.to : ref.from, current);
                    const box = node('div', '', 'connection');
                    const line = node('div', '', 'line');
                    const next = button(item ? captureTitle(item) : other.url, () => show(item), 'plain link-title');
                    next.disabled = !item;
                    next.title = other.url;
                    line.append(node('small', incoming ? ref.relationship + ' this' : ref.relationship), next);
                    if (live) {
                        line.append(button('Open in Reader', async () => {
                            const resp = await openArchivedInReader(other.url, { expectedHash: other.articleHash });
                            if (!resp.ok) fail(new Error(resp.error));
                        }));
                        if (!incoming) line.append(button('Edit', () => edit(item, { quote: seed.quote })));
                    } else line.append(node('small', 'Edition unavailable or changed · excluded'));
                    line.append(button('Remove', () => update(() => removeSourceReference(ref.id), 'Reference removed.'), 'plain'));
                    box.append(line);
                    for (const [name, words] of [['Citing text', ref.citingQuote], ['Referenced text', ref.passage]]) {
                        if (words) box.append(node('small', name), node('blockquote', words));
                    }
                    const here = incoming ? ref.passage : ref.citingQuote;
                    if (live && here && onLocate && sameEdition(current, source)) {
                        box.append(button('Show in article', () => {
                            dialog.close();
                            onLocate(here);
                        }, 'plain'));
                    }
                    content.append(box);
                }
            }
        }

        function chooseOrigin() {
            reset();
            if (source) content.append(button('Back', () => show(current)));
            picker({ onChoose: r => show(r) });
        }

        function show(from, seed = {}) {
            current = from;
            reset();
            const origin = node('div', '', 'line capture');
            origin.append(identity(from), button('Change', chooseOrigin, 'plain'));
            content.append(node('small', 'Citing capture', 'eyebrow'), origin);
            if (seed.quote) content.append(node('blockquote', seed.quote));
            if (seed.label) content.append(node('small', 'Mention in this capture'), node('blockquote', seed.label));
            picker({ from, hint: seed.label || seed.quote, link: seed.href, onChoose: r => edit(r, seed) });
            connections(seed);
        }

        function edit(to, seed = {}) {
            reset();
            const prior = existing(to);
            const editor = node('div', '', 'editor');
            const relation = node('select');
            for (const type of REFERENCE_TYPES) relation.add(new doc.defaultView.Option(type, type));
            relation.value = prior?.relationship || REFERENCE_TYPES[0];
            const origin = node('div', '', 'line capture');
            origin.append(identity(current));
            const destination = node('div', '', 'line capture');
            destination.append(identity(to), button('Change', () => show(current, {
                ...seed, quote: citing.input.value.trim()
            }), 'plain'));
            editor.append(node('small', 'Citing capture', 'eyebrow'), origin,
                field('Relationship', relation), node('small', 'Referenced capture', 'eyebrow'), destination);
            if (seed.label) editor.append(node('blockquote', seed.label));
            editor.append(node('h3', 'Verbatim passages (optional)'));
            const newSelection = seed.quote && prior?.citingQuote && seed.quote !== prior.citingQuote;
            if (newSelection) editor.append(node('p', 'Updating replaces the previous citing passage.'), node('blockquote', prior.citingQuote));

            function passageField(record, label, text = '', start) {
                const wrapper = node('div', '', 'passage-field');
                const input = node('textarea');
                input.rows = 2;
                input.placeholder = 'Paste exact words or find them in the saved text';
                input.value = text;
                input.oninput = () => {
                    start = undefined;
                    input.removeAttribute('aria-invalid');
                    status.textContent = '';
                };
                const find = button('Find in text', async () => {
                    find.disabled = true;
                    try {
                        const body = EventBuilder.assembleArticleBody(await savedCapture(record));
                        if (!editor.isConnected || editor.hidden) return;
                        status.textContent = '';
                        const back = () => {
                            view.panel.remove();
                            editor.hidden = false;
                            find.focus();
                        };
                        const view = passagePicker({
                            doc, node, button, title: captureTitle(record), body, initial: input.value, start,
                            suggestion: record === to ? citing.input.value.trim() : '',
                            onCancel: back,
                            onPick(words, at) {
                                input.value = words;
                                start = at;
                                input.removeAttribute('aria-invalid');
                                status.textContent = '';
                                back();
                            }
                        });
                        editor.hidden = true;
                        content.append(view.panel);
                        view.focus();
                    } catch (err) { fail(err); }
                    finally { find.disabled = false; }
                }, 'plain');
                find.setAttribute('aria-label', 'Find in text · ' + label);
                wrapper.append(field(label, input), find);
                editor.append(wrapper);
                return {
                    input,
                    resolve(article, isCiting) {
                        const body = EventBuilder.assembleArticleBody(article);
                        try { return resolvePassage(body, input.value, { start, citing: isCiting }); }
                        catch (err) {
                            // A Reader selection can span an inline hyperlink or
                            // emphasis. Check the archived rendering in an inert
                            // template. Never read from the live editable draft.
                            if (isCiting && article.content && !article._contentIsMarkdown) {
                                const template = doc.createElement('template');
                                template.innerHTML = article.content;
                                try { return resolvePassage(template.content.textContent, input.value, { citing: true }); }
                                catch (_) { /* surface original validation error */ }
                            }
                            content.inert = false;
                            input.setAttribute('aria-invalid', 'true');
                            input.focus();
                            throw new Error(label + ' — ' + err.message);
                        }
                    }
                };
            }
            const citing = passageField(current, 'From the citing capture', seed.quote || prior?.citingQuote);
            const referenced = passageField(to, 'From the referenced capture', prior?.passage, prior?.passageStart);
            const actions = node('div', '', 'line actions');
            const save = button(prior ? 'Update reference' : 'Save reference', () => update(async () => {
                const [a, b] = await Promise.all([savedCapture(current), savedCapture(to)]);
                const quote = citing.resolve(a, true);
                const passage = referenced.resolve(b, false);
                await saveSourceReference({ from: current, to, relationship: relation.value, mention: seed.label,
                    citingQuote: quote.exact, passage: passage.exact, passageStart: passage.start });
            }, 'Saved. Run a Thorough audit on the citing capture to check this reference.'), 'primary');
            actions.append(button('Cancel', () => show(current)), save);
            editor.append(node('small', 'Private to your archive. A Thorough audit can send the cited excerpt and selected words to your model.'), actions);
            content.append(editor);
            relation.focus({ preventScroll: true });
        }
        const seed = { label: mention, quote: citingQuote, href };
        const match = target && records.find(r => sameEdition(r, target));
        if (!source) chooseOrigin();
        else if (match && match.articleHash !== current.articleHash) edit(match, seed);
        else show(current, seed);
    } catch (err) {
        content.textContent = '';
        fail(err);
    }
}
