import { Crypto } from '../shared/crypto.js';
import { BRIDGES } from '../shared/context/bridges.js';
import { readDirectory } from '../shared/context/bridge-directory.js';

export function bindBridgeDirectory(refresh) {
    const file = document.getElementById('bridge-directory');
    const list = document.getElementById('bridge-packs');
    const status = document.getElementById('bridge-status');
    const send = (action, fields) => chrome.runtime.sendMessage({ type: 'xray:overlay:syncCircle', action, ...fields });
    let preview = [], revision = 0;

    async function render() {
        const current = ++revision;
        list.replaceChildren();
        const response = await send('bridge-list');
        if (current !== revision) return;
        if (!response?.ok) throw new Error('Unable to load subscriptions.');
        const entries = new Map(preview.map(p => [p.pubkey, p]));
        for (const p of response.entries) entries.set(p.pubkey, p);
        for (const { family, pubkey, event } of entries.values()) {
            const config = BRIDGES[family];
            const card = document.createElement('div');
            const name = document.createElement('strong');
            name.textContent = 'Automated bridge · ' + config.title;
            const details = document.createElement('p');
            details.style.overflowWrap = 'anywhere';
            details.textContent = Object.values(config.sources).join(' · ') + ' — ' + Crypto.hexToNpub(pubkey);
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'xr-opt__btn';
            button.textContent = event ? 'Follow & sync' : 'Unfollow';
            button.onclick = async () => {
                button.disabled = true;
                try {
                    const res = await (event ? send('follow-bridge', { pack: event }) : send('unfollow-bridge', { pubkey }));
                    status.textContent = res?.ok ? (event ? 'Following. Sync complete.' : 'Unfollowed.')
                        : res?.error || 'Sync unavailable. Check the subscription and configured relays.';
                    await render();
                    await refresh();
                } catch (err) { status.textContent = err.message; }
                finally { button.disabled = false; }
            };
            card.append(name, details, button);
            list.append(card);
        }
        if (!entries.size) list.textContent = 'Supported packs · ' + Object.values(BRIDGES).map(b => b.title).join(' and ');
    }

    file.onchange = async () => {
        const current = ++revision;
        list.replaceChildren();
        preview = [];
        status.textContent = '';
        const selected = file.files[0];
        try {
            if (!selected || selected.size > 131072) throw new Error('Choose a directory up to 128 KiB.');
            const input = JSON.parse(await selected.text());
            const entries = await readDirectory(input.kind === 30000 ? { version: 1, packs: [input] } : input);
            if (current !== revision) return;
            preview = entries;
            status.textContent = 'Pack signatures verified. Choose whom to follow.';
        } catch {
            if (current !== revision) return;
            status.textContent = 'Invalid directory. Choose a signed pack or directory up to 128 KiB.';
        }
        render().catch(err => { status.textContent = err.message; });
    };
    render().catch(err => { status.textContent = err.message; });
}
