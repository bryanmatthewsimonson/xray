/* global document, location, navigator, URL, Blob, WebSocket, window, fetch */
import { coverage, groupFor, groups, matchesSelection, outcomes, record, report, restore } from './report.mjs';

const el = id => document.getElementById(id);
const relay = 'ws://' + location.host;
function add(parent, tag, text, cls) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (cls) node.className = cls;
    parent.append(node);
    return node;
}
let timer;
function status(message) {
    el('status').textContent = message;
    el('status').hidden = false;
    clearTimeout(timer);
    timer = setTimeout(() => { el('status').hidden = true; }, 4500);
}
async function copy(text) {
    try {
        await navigator.clipboard.writeText(text);
        status('Copied to clipboard.');
    } catch { status('Clipboard unavailable. Select the text and copy manually.'); }
}

// Exercise the real socket and check every returned signed field against
// the fixture, independently from observations in the user's chosen app.
function probe(kit) {
    const ws = new WebSocket(relay);
    el('probe').textContent = 'Checking the local relay…';
    el('retry').disabled = true;
    const requests = new Map(kit.checks.map(c => [c.name, new Set(c.ids)]));
    const records = new Map(kit.records.map(r => [r.event.id, r.event]));
    const fields = e => JSON.stringify([e.id, e.pubkey, e.created_at, e.kind, e.tags, e.content, e.sig]);
    const timeout = setTimeout(() => ws.close(), 5000);
    ws.onopen = () => {
        for (const { name, filter } of kit.checks) ws.send(JSON.stringify(['REQ', name, filter]));
    };
    ws.onmessage = msg => {
        const [type, name, event] = JSON.parse(msg.data);
        const ids = requests.get(name);
        if (type === 'EVENT' && ids?.has(event.id) && fields(event) === fields(records.get(event.id))) {
            ids.delete(event.id);
        } else if (type === 'EOSE' && ids?.size === 0) {
            requests.delete(name);
            if (!requests.size) ws.close();
        } else ws.close();
    };
    ws.onclose = () => {
        clearTimeout(timeout);
        el('retry').disabled = false;
        el('probe').textContent = requests.size ? 'Local relay check failed. Retry before testing a client.'
            : 'Local relay ready · 5 lookups matched 6 signed records';
    };
}

const plugins = {
    Obsidian: ['Copy obsidian/xray-workflows/ into the test vault’s .obsidian/plugins/ folder. Reload and enable X-Ray Workflows.',
        'Select the passage in the editor. Run “Copy selection for public review”.',
        'Use “Insert signed citation from clipboard” in the same file.'],
    Logseq: ['Use developer mode to load logseq/ as an unpacked plugin.',
        'Select the sample Markdown block. Run “X-Ray • Export current block” and copy its JSON.',
        'Select the same block. Run “X-Ray • Import signed receipt”, paste and choose “Verify and insert”.'],
    Zotero: ['Use the Zotero 8 plugin manager to install zotero.xpi from file.',
        'Create a bibliographic item with the test title and URL. Add only the passage to a child note. Right-click the note and choose “X-Ray • Copy note for public review”.',
        'Right-click the matching parent item and choose “X-Ray • Import signed citation”.']
};
function instructions(kit, app, task) {
    const box = el('instructions');
    box.replaceChildren();
    const say = message => add(box, 'p', message);
    function sample(label, text) {
        add(box, 'pre', text);
        add(box, 'button', label, 'secondary').onclick = () => copy(text);
    }
    if (plugins[app]) {
        const [install, send, receive] = plugins[app];
        if (task === 'install') {
            say('Start in packages/workflows/dist/. ' + install);
            say('Check that both the export and import commands appear after restarting the app.');
        } else if (task === 'selection') {
            say(send);
            const { title, url, content } = kit;
            const value = { Obsidian: `---\ntitle: ${title}\nsource: ${url}\n---\n\n${content}`,
                Logseq: `${content}\ntitle:: ${title}\nsource:: ${url}`, Zotero: content };
            if (app === 'Zotero') say(title + ' · ' + url);
            sample('Copy sample', value[app]);
            const label = add(box, 'label', 'Paste the exported test JSON');
            const input = add(label, 'textarea');
            input.rows = 2;
            input.spellcheck = false;
            const result = add(box, 'small');
            result.setAttribute('role', 'status');
            add(box, 'button', 'Compare and clear').onclick = () => {
                result.textContent = matchesSelection(input.value, kit.selection)
                    ? 'Exact selection. Only the expected title, URL and passage were exported.'
                    : 'Mismatch. Check the title, URL, passage and any extra fields.';
                input.value = '';
            };
        } else {
            say(receive);
            if (task === 'tamper') {
                say('The claim was changed after signing. Expect a rejection and no new text, child block or note.');
                sample('Copy altered receipt', kit.tampered);
            } else {
                say('Expect one citation matching the text below, including the signing npub and event ID.');
                add(box, 'pre', kit.citation);
                sample('Copy signed receipt', kit.receipt);
            }
        }
        return;
    }
    say('Use only the read-only relay above. The records are dated 14 November 2023. If this client requires WSS or another device, record a blocker.');
    const find = kind => kit.records.find(r => r.event.kind === kind).uri;
    const steps = {
        article: ['Look up the author’s long-form articles. Verify the title, passage and source.', kit.signer],
        mention: ['Look up the kind 1 note. Check the quotation and the subject public key ' + kit.subject, find(1)],
        label: ['Look up the claim label. Expect “ambiguous” in xray/assessment on the claim, attributed to the signer.', find(1985)],
        link: ['Open this Nostr address in the test client. Confirm it resolves to the signed article.', find(30023)],
        url: ['Use external URL discovery. Look for the signed article and its related records.', kit.url],
        episode: ['Use episode discovery. Expect the signed article for this exact, case-sensitive identifier.', 'podcast:item:guid:' + kit.guid]
    };
    const [description, value] = steps[task];
    say(description);
    sample('Copy lookup value', value);
    add(box, 'h3', kit.title);
    add(box, 'blockquote', kit.content);
    add(box, 'small', kit.url);
}

function start(kit) {
    let rows = [];
    const app = el('app'), task = el('task');
    const option = (parent, [key, name]) => { add(parent, 'option', name).value = key; };
    el('revision').textContent = 'X-Ray · ' + kit.revision.slice(0, 10);
    el('address').textContent = relay + ' · read only';
    el('details').textContent = JSON.stringify({ checks: kit.checks, records: kit.records }, null, 2);
    el('retry').onclick = () => probe(kit);
    el('copy').onclick = () => copy(relay);
    probe(kit);
    for (const group of groups) {
        const list = add(app, 'optgroup');
        list.label = group.name;
        for (const name of group.apps) option(list, [name, name]);
    }
    for (const entry of Object.entries(outcomes)) option(el('outcome'), entry);
    function selectTask() {
        instructions(kit, app.value, task.value);
        el('outcome').value = el('evidence').value = '';
        el('detail').textContent = '';
    }
    function selectApp() {
        el('observation').reset();
        el('date').value = new Date().toISOString().slice(0, 10);
        task.replaceChildren();
        for (const entry of Object.entries(groupFor(app.value).tasks)) option(task, entry);
        selectTask();
    }
    function edit(r) {
        app.value = r.app;
        selectApp();
        task.value = r.task;
        selectTask();
        for (const key of ['version', 'platform', 'date', 'outcome', 'evidence']) el(key).value = r[key];
        el('detail').textContent = [r.app, r.version, r.platform, r.date, r.evidence].join(' · ');
        el('walk').scrollIntoView();
    }
    function render() {
        el('matrix').replaceChildren();
        el('download').disabled = !rows.length;
        el('total').textContent = rows.length === 1 ? '1 field observation' : rows.length + ' field observations';
        for (const group of groups) {
            const table = add(add(el('matrix'), 'div', '', 'scroll'), 'table');
            const headings = add(add(table, 'thead'), 'tr');
            for (const title of [group.name, ...Object.values(group.tasks)]) add(headings, 'th', title);
            const body = add(table, 'tbody');
            for (const build of coverage(rows, group)) {
                const tr = add(body, 'tr');
                const name = add(tr, 'th', build.app);
                if (build.version) add(name, 'small', build.version + ' · ' + build.platform);
                for (const key of Object.keys(group.tasks)) {
                    const result = build.cells[key], cell = add(tr, 'td', result ? '' : '—');
                    if (result) {
                        const button = add(cell, 'button', outcomes[result.outcome], result.outcome);
                        button.setAttribute('aria-label', [build.app, group.tasks[key], outcomes[result.outcome]].join(' · '));
                        button.onclick = () => edit(result);
                    }
                }
            }
        }
    }
    app.onchange = selectApp;
    task.onchange = selectTask;
    el('observation').onsubmit = e => {
        e.preventDefault();
        const values = Object.fromEntries(['app', 'task', 'version', 'platform', 'date', 'outcome', 'evidence'].map(k => [k, el(k).value]));
        try {
            rows = record(kit, rows, values);
            render();
            status('Recorded in this tab. Download the report to keep it.');
        } catch (error) { status(error.message); }
    };
    el('download').onclick = () => {
        const data = JSON.stringify(report(kit, rows), null, 2);
        const a = document.createElement('a');
        a.download = 'xray-field-' + kit.revision.slice(0, 10) + '.json';
        a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
    el('load').onclick = () => el('file').click();
    el('file').onchange = async () => {
        const file = el('file').files[0];
        el('file').value = '';
        if (!file) return;
        try {
            if (file.size > 262144) throw new Error('Report too large.');
            const loaded = restore(kit, await file.text());
            if (rows.length && !window.confirm('Replace all observations in this tab with the loaded report?')) return;
            rows = loaded;
            selectApp();
            render();
            status('Loaded report.');
        } catch (error) { status(error instanceof SyntaxError ? 'Invalid JSON report.' : error.message); }
    };
    selectApp();
    render();
    el('walk').hidden = false;
}

fetch('/fixtures.json').then(res => res.json()).then(start).catch(() => {
    el('probe').textContent = 'Could not load the test kit. Restart the field server.';
});
