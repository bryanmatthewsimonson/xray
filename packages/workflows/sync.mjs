import { check, field, readReceipt, sourceUrl } from './evidence.mjs';

// Clipboard transport carries no host path, library ID, attachment, sibling,
// relay, author, judgment or publishing preference.
export function selection(content, metadata = {}) {
    const excerpt = field(content, 12000, 'selection');
    const title = typeof metadata.title === 'string' ? field(metadata.title, 240, 'title') : '';
    const url = typeof metadata.source === 'string' && metadata.source ? sourceUrl(metadata.source) : '';
    return JSON.stringify({ title, url, content: excerpt });
}

export function draft(raw) {
    check(raw.length < 64000, 'Selection too large.');
    const { title, url, content } = JSON.parse(raw);
    const clean = JSON.parse(selection(content, { title: title || undefined, source: url }));
    return { ...clean, exact: clean.content.length <= 2400 ? clean.content : '' };
}

export async function citation(raw, expectedUrl) {
    const data = await readReceipt(raw);
    if (expectedUrl) check(sourceUrl(expectedUrl) === data.url, 'This receipt belongs to another source.');
    return [
        'X-Ray • ' + (data.claim ? 'Claim' : 'Reported quote') + ' • ' + data.title,
        data.claim, '“' + data.exact + '”', data.url, data.npub, data.source, data.item,
        'Signed event ' + data.id
    ].filter(Boolean).join('\n');
}

// Keep signed, untrusted Markdown and macros inert inside a literal block.
export async function note(raw, url) {
    const text = await citation(raw, url);
    let fence = '```';
    for (const run of text.match(/`{3,}/g) || []) {
        if (run.length >= fence.length) fence = run + '`';
    }
    return '\n' + fence + 'text\n' + text + '\n' + fence + '\n';
}

export function logseqCommands(api, exchange) {
    const command = (key, label, run) => api.App.registerCommandPalette({ key, label }, async () => {
        try {
            const selected = await api.Editor.getSelectedBlocks();
            check(!selected || selected.length <= 1, 'Select one block.');
            const block = selected?.[0] || await api.Editor.getCurrentBlock();
            check(block?.uuid && block.format !== 'org', 'Choose a Markdown block first.');
            await run(block);
        } catch (error) { api.UI.showMsg(error.message, 'error'); }
    });
    command('xray-export', 'X-Ray • Export current block', block => {
        const text = (block.content ?? block.title ?? '').split('\n').filter(line => !/^\s*[^:]+::/.test(line)).join('\n');
        exchange(selection(text, block.properties));
    });
    command('xray-import', 'X-Ray • Import signed receipt', block => exchange('', async raw => {
        const text = await note(raw, block.properties?.source);
        const inserted = await api.Editor.insertBlock(block.uuid, text.trim(), { sibling: false });
        check(inserted, 'Unable to insert a child block.');
    }));
}
