// Extension-only UI. No messages to the embedding page, relay hints or
// implicit publishing. The operator chooses which HTTPS Lens serves links.
import { lensBase, addressPath } from '../shared/context/lens-links.js';

function sheet(title, lines, label, field, option) {
    return new Promise(resolve => {
        const dialog = document.createElement('dialog');
        dialog.style.cssText = 'width:min(470px,92vw);max-height:90vh;overflow:auto;box-sizing:border-box;padding:20px;border:1px solid #83948e;border-radius:14px;background:#fafbf8;color:#172e29;font:14px/1.5 system-ui;text-align:left;overflow-wrap:anywhere;box-shadow:0 8px 60px #0004';
        const put = (tag, text) => {
            const node = document.createElement(tag);
            node.textContent = text;
            dialog.append(node);
            return node;
        };
        const heading = put('strong', title);
        heading.style.fontSize = '18px';
        dialog.setAttribute('aria-label', title);
        for (const line of lines) put('p', line).style.whiteSpace = 'pre-line';
        if (option) dialog.append(option);
        if (field) {
            field.style.cssText = 'width:100%;box-sizing:border-box;margin:8px 0;padding:8px;color:#172e29;background:white;border:1px solid #83948e';
            field.setAttribute('aria-label', title);
            dialog.append(field);
        }
        const button = (text, ok) => {
            const b = put('button', text);
            b.type = 'button';
            b.style.cssText = 'cursor:pointer;margin:8px 8px 0 0;padding:9px 13px;border-radius:8px;border:0;font:600 14px system-ui;'
                + (ok ? 'color:white;background:#116757' : 'color:#172e29;background:#dfe8e4');
            b.onclick = () => dialog.close(ok ? 'yes' : '');
            return b;
        };
        if (label) button('Cancel', false).autofocus = true;
        button(label || 'Close', true);
        dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue === 'yes'); };
        document.body.append(dialog);
        dialog.showModal();
        field?.select();
    });
}

export function shareError(error) {
    return sheet('Could not share', [error.message || String(error)]);
}

export async function prepareLink(target, edit = false) {
    const path = target.path || addressPath(target.coord);
    const { webLensBase } = await chrome.storage.local.get('webLensBase');
    if (!webLensBase || edit) {
        const field = document.createElement('input');
        field.placeholder = 'https://your-viewer.example/';
        field.value = webLensBase || '';
        const ok = await sheet('Web Lens address', [
            'Enter the HTTPS address of a deployed X-Ray Web Lens you trust. It and its relays can see the record or source URL when a link is opened.',
            'Hold Shift while clicking Copy share link to change this address.'
        ], 'Use this viewer', field);
        if (!ok) return null;
        const base = lensBase(field.value.trim());
        await chrome.storage.local.set({ webLensBase: base });
        return base + path;
    }
    return lensBase(webLensBase) + path;
}

export async function copyLink(link) {
    if (!link) return;
    try {
        await navigator.clipboard.writeText(link);
        const note = document.createElement('div');
        note.setAttribute('role', 'status');
        note.style.cssText = 'position:fixed;bottom:16px;left:12px;right:12px;z-index:2147483647;padding:12px;background:#124d42;color:white;border-radius:8px;text-align:center;font:14px system-ui';
        note.textContent = 'Share link copied. Only records available on the viewer’s relays will appear.';
        document.body.append(note);
        setTimeout(() => note.remove(), 3500);
    } catch {
        const field = document.createElement('input');
        field.readOnly = true;
        field.value = link;
        await sheet('Copy the link manually', ['Clipboard access was unavailable. Select and copy this address.'], null, field);
    }
}

export async function share(target, edit) {
    try { await copyLink(await prepareLink(target, edit)); }
    catch (err) { await shareError(err); }
}

export async function openForShare(open) {
    if (await sheet('Local copy', ['Local material has no public link. Open the Reader and choose Copy share link to review what would be published.'], 'Open Reader')) {
        try {
            const result = await open();
            if (result && !result.ok) throw new Error(result.error || 'Could not open the capture.');
        } catch (err) { await shareError(err); }
    }
}

export function reviewPublish({ lines, pubkey, relays, link, option }) {
    if (!relays.length) throw new Error('Enable a write relay in Settings before publishing.');
    return sheet('Review public release', [
        ...lines, 'Signing identity (public key)\n' + pubkey, 'Write relays\n' + relays.join('\n'),
        'Public records can be copied permanently. Deletion cannot recall other copies.',
        ...(link ? ['Copy after relay confirmation only. Availability depends on the viewer’s relays.\n' + link] : [])
    ], link ? 'Publish & copy link' : 'Publish', null, option);
}

export function confirmPublishWithoutMedia(error) {
    return sheet('Could not archive the media file', [
        error,
        'You can still publish the capture with its text, any existing transcript and previously archived assets.'
    ], 'Publish without the media file');
}
