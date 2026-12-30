/* global document */
import '@logseq/libs';
import { logseqCommands } from './sync.mjs';

// Embedded plugin frames may not have system clipboard access. Keep
// copy/paste explicit instead of asking for privileged Electron access.
const api = globalThis.logseq;
const form = document.querySelector('form');
const box = form.querySelector('textarea');
function close() {
    form.reset();
    form.onsubmit = null;
    api.hideMainUI();
}
form.querySelector('button[type=button]').onclick = close;
api.ready(() => logseqCommands(api, (text, insert) => {
    box.value = text;
    box.readOnly = !insert;
    form.querySelector('label').textContent = insert ? 'Paste a signed X-Ray receipt' : 'Copy this selection to X-Ray Workflows';
    form.querySelector('button[type=submit]').hidden = !insert;
    form.onsubmit = async event => {
        event.preventDefault();
        try {
            await insert(box.value);
            close();
        } catch (error) { api.UI.showMsg(error.message, 'error'); }
    };
    api.showMainUI();
    box.select();
}));
