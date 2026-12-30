/* global document, window, location */
import { readReceipt, playback, MAX_RECEIPT } from './evidence.mjs';
import { show } from './card.mjs';

const parent = document.getElementById('evidence');
let version = 0;
async function render() {
    const current = ++version;
    parent.textContent = 'Checking signatures…';
    try {
        if (location.hash.length > MAX_RECEIPT * 3) throw new Error();
        const data = await readReceipt(decodeURIComponent(location.hash.slice(1)));
        if (!playback(data)) throw new Error();
        if (current === version) show(parent, data);
    } catch {
        if (current === version) parent.textContent = 'Cannot verify this timestamped source.';
    }
}
window.addEventListener('hashchange', render);
render();
