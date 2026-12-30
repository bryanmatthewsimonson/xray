/* global document */
import { playback } from './evidence.mjs';

export function add(parent, tag, text, cls = '') {
    const el = document.createElement(tag);
    el.className = cls;
    el.textContent = text;
    parent.append(el);
    return el;
}

export function link(parent, title, href, cls) {
    const a = add(parent, 'a', title, cls);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
}

export function show(parent, data) {
    parent.replaceChildren();
    add(parent, 'p', data.claim ? 'X-Ray  /  Claim' : 'X-Ray  /  Reported quote', 'eyebrow');
    add(parent, 'h2', data.title);
    if (data.claim) add(parent, 'p', data.claim);
    add(parent, 'blockquote', '“' + data.exact + '”');
    const url = playback(data);
    if (url) {
        const start = data.time.startSec;
        link(parent, '▶  Open at ' + Math.floor(start / 60) + ':' + String(start % 60).padStart(2, '0'), url, 'play');
    }
    link(parent, new URL(data.url).hostname, data.url);
    if (data.guid) add(parent, 'small', 'Episode GUID · ' + data.guid);
    add(parent, 'small', 'Signatures and passage verified against the signed excerpt. Content and timing are the signer’s assertions.');
    const details = add(parent, 'details', '');
    add(details, 'summary', 'Signer and Nostr records');
    add(details, 'small', data.npub);
    link(details, 'Open source', data.source);
    details.append(' · ');
    link(details, 'Open ' + (data.claim ? 'claim' : 'quote'), data.item);
    add(details, 'small', 'Event ID · ' + data.id);
}
