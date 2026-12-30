/* global document, window, location, Option */
import { QUOTE_FUNCTION_LABELS } from '../../src/shared/quote-model.js';
import { ASSESSMENT_LABELS } from '../../src/shared/assessment-taxonomy.js';
import { check, playback, readReceipt } from './evidence.mjs';
import { draft } from './sync.mjs';
import { publicSource } from '../../src/shared/context/lens-source.js';
import { review, signReviewed, send, clientLink } from './release.mjs';
import { add, link, show } from './card.mjs';
import { openReplies } from './reply.mjs';

const byId = id => document.getElementById(id);
const form = byId('draft');
const field = key => form.elements.namedItem(key);
const labels = { 30023: 'Source', 30040: 'Claim', 30073: 'Quote', 1: 'Mention', 30054: 'Assessment', 1985: 'Label' };
const results = byId('results');
byId('reply').onclick = () => openReplies(field('relay').value);
for (const [key, text] of Object.entries(QUOTE_FUNCTION_LABELS)) field('role').add(new Option(text, key));
for (const label of ASSESSMENT_LABELS) field('label').add(new Option(label, label));

let release, receipt, timer;
function status(message) {
    const box = byId('status');
    box.textContent = message;
    box.hidden = !message;
    clearTimeout(timer);
    timer = setTimeout(() => { box.hidden = true; }, 7000);
}

function busy(value) {
    for (const id of ['fields', 'load', 'consent', 'cancel', 'publish']) byId(id).disabled = value;
    if (!value) byId('publish').disabled = !byId('consent').checked;
}

function clear() {
    release = receipt = null;
    byId('consent').checked = false;
    byId('publish').disabled = true;
    byId('publish').textContent = 'Sign and publish';
    byId('review').hidden = true;
    byId('pending').hidden = false;
    results.replaceChildren();
    status('');
}

function copy(parent, text, value) {
    const button = add(parent, 'button', text, 'secondary');
    button.onclick = async () => {
        try {
            await navigator.clipboard.writeText(typeof value === 'function' ? value() : value);
            status('Copied.');
        } catch (error) { status(error.message); }
    };
}

function outputs(parent, data) {
    add(parent, 'h3', data.claim ? 'Claim receipt' : 'Quote receipt');
    copy(parent, 'Copy signed receipt', data.receipt);
    if (data.claim) {
        const replies = add(parent, 'button', 'Right of reply', 'secondary');
        replies.onclick = () => openReplies(field('relay').value, JSON.parse(data.receipt)[1]);
    }
    if (playback(data)) {
        const src = new URL('embed.html', location.href);
        src.hash = encodeURIComponent(data.receipt);
        add(parent, 'small', 'Embeds include the full signed excerpt. Set a public card directory under Creator cards before copying for a public site. Otherwise the embed runs on this computer.');
        copy(parent, 'Copy embed HTML', () => {
            const base = byId('base').value.trim();
            const frame = document.createElement('iframe');
            frame.title = 'Signed X-Ray evidence';
            frame.width = '100%';
            frame.height = '420';
            frame.loading = 'lazy';
            frame.sandbox = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';
            frame.referrerPolicy = 'no-referrer';
            if (base) check(publicSource(base) && base.endsWith('/') && !/[?#]/.test(base),
                'Use a public HTTPS card directory ending in a slash.');
            frame.src = new URL('embed.html' + src.hash, base || location.href).href;
            return frame.outerHTML;
        });
        link(parent, 'Preview card', src.href);
    }
}

byId('verify').onclick = async () => {
    const card = byId('card');
    const raw = byId('receipt').value;
    card.replaceChildren();
    try {
        const data = await readReceipt(raw);
        if (raw !== byId('receipt').value) return;
        show(card, data);
        outputs(card, data);
    } catch { status('Could not verify both signatures and the source passage.'); }
};
byId('receipt').oninput = () => byId('card').replaceChildren();
byId('load').onclick = () => {
    try {
        const values = draft(byId('selection').value);
        form.reset();
        clear();
        for (const [key, value] of Object.entries(values)) field(key).value = value;
        byId('selection').value = '';
        field('title').focus();
    } catch { status('Check your selection JSON and public source URL.'); }
};
byId('use').onclick = () => {
    const box = field('content');
    field('exact').value = box.value.slice(box.selectionStart, box.selectionEnd) || box.value;
    clear();
};
form.oninput = clear;
byId('cancel').onclick = clear;
byId('consent').onchange = () => { byId('publish').disabled = !byId('consent').checked; };
const values = () => Object.fromEntries(new FormData(form));

form.onsubmit = async event => {
    event.preventDefault();
    const input = values();
    clear();
    busy(true);
    try {
        check(window.nostr?.getPublicKey, 'Enable a NIP-07 browser signer to review this release.');
        const plan = await review(input, await window.nostr.getPublicKey());
        release = { input, plan };
        byId('identity').textContent = [plan.npub, '→ ' + plan.relay].join('\n');
        byId('summary').textContent = [
            plan.events.map(e => labels[e.kind] + ' (' + e.kind + ')').join(' · '),
            input.claim && 'Claim · ' + input.claim,
            input.role && 'Reported quote · ' + QUOTE_FUNCTION_LABELS[input.role],
            input.mention && 'Notify · ' + input.mention,
            input.label && 'Public assessment · ' + input.label
        ].filter(Boolean).join('\n');
        byId('source').textContent = input.title + ' · ' + plan.events[0].tags.find(t => t[0] === 'r')[1];
        byId('passage').textContent = input.content;
        byId('preview').textContent = JSON.stringify(plan.events, null, 2);
        byId('pending').hidden = true;
        byId('review').hidden = false;
        byId('review').scrollIntoView({ block: 'nearest' });
    } catch (error) { status(error.message); }
    finally { busy(false); }
};

byId('publish').onclick = async () => {
    if (!release || !byId('consent').checked) return;
    if (JSON.stringify(release.input) !== JSON.stringify(values())) {
        clear();
        return status('Draft changed. Review again.');
    }
    busy(true);
    try {
        const { plan } = release;
        results.textContent = 'Checking signatures…';
        receipt ??= await signReviewed(plan, window.nostr);
        results.textContent = 'Waiting for relay acknowledgements…';
        const { signed, cards } = receipt;
        const { count, reason } = await send(plan.relay, signed);
        results.replaceChildren();
        add(results, 'h3', `${count} of ${signed.length} acknowledged`);
        if (reason) {
            add(results, 'p', reason + '. Some records may be public. Retry sends the same signed events.');
            byId('publish').textContent = 'Retry signed events';
            return;
        }
        byId('review').hidden = true;
        for (const e of signed) {
            link(results, 'Open ' + labels[e.kind].toLowerCase() + ' in Nostr', clientLink(e));
            copy(results, 'Copy ' + labels[e.kind].toLowerCase() + ' link', clientLink(e));
        }
        for (const data of cards) outputs(results, data);
        release = null;
    } catch (error) {
        results.textContent = error.message;
    } finally {
        byId('consent').checked = false;
        busy(false);
    }
};
