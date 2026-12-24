import { action, dialog, el } from './dom.js';
import { filterRows, webUrl } from './browse-model.js';
import { sourceLink } from './browse-article.js';
import { getArticle } from '../shared/archive-cache.js';
import { EntityModel } from '../shared/entity-model.js';
import { parseUrlList, importUrlList } from '../shared/url-import.js';
import { attachSources, setCaseQuestion } from './projects.js';

export async function openLocalCopy(url) {
    const record = await getArticle(url);
    if (!record?.article) throw new Error('Local copy unavailable. Refresh your library.');
    const result = await chrome.runtime.sendMessage({
        type: 'xray:reader:open', id: crypto.randomUUID(), readOnly: false,
        article: { ...record.article, _articleHash: record.articleHash }
    });
    if (!result?.ok) throw new Error(result?.error || 'Could not open the reader.');
}

export function details(entry) {
    const host = dialog(entry.type + ' details');
    host.append(el('h3', '', entry.title));
    if (webUrl(entry.url)) host.append(sourceLink(webUrl(entry.url), entry.url));
    const meta = el('dl');
    for (const [label, value] of [
        ['Source', entry.outlet], ['Byline', entry.byline],
        ['Published', entry.time && new Date(entry.time * 1000).toLocaleString()],
        ['Signed by', entry.owner], ['Event ID', entry.id]
    ]) if (value) meta.append(el('dt', '', label), el('dd', '', value));
    host.append(meta);
    const raw = el('details');
    raw.append(el('summary', '', 'Signed event'), el('pre', '', JSON.stringify(entry.event, null, 2)));
    if (!entry.readable) raw.open = true;
    host.append(raw);
}

function editor(title, label, onSave) {
    const host = dialog(title);
    const form = el('form');
    const message = el('p', 'message');
    message.setAttribute('role', 'status');
    const save = el('button', 'primary', label);
    const fields = el('div', 'fields');
    form.append(fields, message, save);
    host.append(form);
    form.onsubmit = async event => {
        event.preventDefault();
        if (save.disabled) return;
        save.disabled = true;
        try {
            const result = await onSave(message);
            if (result && form.isConnected) host.close();
        } catch (error) {
            message.textContent = error.message;
        } finally { save.disabled = false; }
    };
    return fields;
}

function input(fields, placeholder, multiline = false) {
    const node = el(multiline ? 'textarea' : 'input');
    node.setAttribute('aria-label', placeholder);
    node.placeholder = placeholder;
    node.required = true;
    node.maxLength = multiline ? 10000 : 160;
    fields.append(node);
    node.focus();
    return node;
}

export function newProject(done) {
    const fields = editor('New project', 'Create project', async () => {
        const project = await EntityModel.create({ name: name.value.trim(), type: 'case' });
        if (EntityModel.isForeign(project)) throw new Error('That name is in use. Choose another project name.');
        if (focus.value.trim() && !project.authored_fields?.scope_question && !project.canonical_id) {
            await setCaseQuestion(project.id, focus.value, '');
        }
        await done(project.id);
        return true;
    });
    const name = input(fields, 'Project name');
    const focus = input(fields, 'What are you investigating? (optional)');
    focus.required = false;
    name.focus();
}

export function addSources(project, available, done) {
    const selected = new Set();
    const fields = editor('Add sources', 'Add to project', async () => {
        if (!selected.size) throw new Error('Select at least one source.');
        await attachSources(project.id, [...selected]);
        await done();
        return true;
    });
    fields.append(el('p', '', 'Local copies receive a project tag. Published editions are saved privately in this project.'));
    const search = input(fields, 'Search all sources');
    search.type = 'search';
    search.required = false;
    const results = el('div', 'choices');
    const count = el('div', 'message');
    fields.append(results, count);
    const showCount = () => { count.textContent = selected.size + ' selected'; };
    const list = () => {
        const rows = filterRows(available, { query: search.value });
        results.replaceChildren();
        if (!rows.length) results.append(el('p', '', 'No more matching sources in your library.'));
        let offset = 0;
        function more() {
            for (const row of rows.slice(offset, offset + 50)) {
                const label = el('label');
                const check = el('input');
                check.type = 'checkbox';
                check.checked = selected.has(row);
                check.onchange = () => {
                    if (check.checked) selected.add(row);
                    else selected.delete(row);
                    showCount();
                };
                const copy = el('span', '', row.title);
                copy.append(el('small', '', row.outlet + (row.local ? ' · Local copy' : ' · Published')));
                label.append(check, copy);
                results.append(label);
            }
            offset += 50;
            if (rows.length > offset) results.append(action('Show more', e => { e.target.remove(); more(); }));
        }
        more();
    };
    search.oninput = list;
    list();
    showCount();
}

export function importSources(done, projectId) {
    const fields = editor('Add to library', 'Import links', async message => {
        const urls = parseUrlList(text.value);
        if (!urls.length) throw new Error('Enter an article URL.');
        message.textContent = 'Importing…';
        const results = await importUrlList(urls, { caseEntityId: projectId });
        const failed = results.filter(row => !['imported', 'thin', 'already-archived'].includes(row.status));
        const added = results.length - failed.length;
        if (added) await done();
        if (failed.length) {
            message.textContent = added + ' available on this device. ' + failed.map(r => r.url + ' — ' + (r.error || r.status)).join('\n');
            text.value = failed.map(r => r.url).join('\n');
        }
        return !failed.length;
    });
    fields.append(el('p', '', 'Paste article URLs, one per line. ' +
        (projectId ? 'Captures will be added to this project.' : 'Captures are saved on this device.')));
    const text = input(fields, 'Article URLs', true);
}
