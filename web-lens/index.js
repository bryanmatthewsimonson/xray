import { researcher, shortNpub } from '../src/shared/researcher.js';
import { parseClaimEvent } from '../src/shared/claim-model.js';
import { parseQuestionEvent, parseQuoteEvent } from '../src/shared/atom-builders.js';
import { briefDocument, renderDocument } from './markdown.js';
import { parseRelationshipEvent } from '../src/shared/evidence-linker.js';
import { parseAdjudicatedVerdictEvent } from '../src/shared/truth-builders.js';
import { parseEntityRecordEvent } from '../src/shared/identity-builders.js';
import { parseImetaTags } from '../src/shared/blossom.js';
import { eventCoord } from '../src/shared/context/lens-links.js';
import { bridgeMarker } from '../src/shared/context/bridges.js';
import { lensPath, publicSource } from '../src/shared/context/lens-source.js';
import { renderCard, renderAuditFence, renderCorpusSection } from '../src/overlay/render.js';
import { lookup, route } from './lookup.js';
import { reader } from './query.js';

const base = document.baseURI;
const byId = id => document.getElementById(id);
const results = byId('results'), status = byId('status'), input = byId('address');
const hosts = LENS_RELAYS.map(r => new URL(r).host).join(', ');
byId('privacy').textContent = 'The viewer host and these read relays can see your lookup — ' + hosts + '.';
function el(parent, tag, content, cls) {
    const node = document.createElement(tag);
    if (content != null) node.textContent = content;
    if (cls) node.className = cls;
    parent.append(node);
    return node;
}
function details(parent, title, text) {
    const box = el(parent, 'details');
    el(box, 'summary', title);
    if (text) el(box, 'pre', text);
    return box;
}
function link(parent, label, url) {
    const a = el(parent, 'a', label);
    a.href = url;
    a.rel = 'noreferrer noopener';
    return a;
}
function copy(parent, label, text) {
    const btn = el(parent, 'button', label);
    btn.onclick = async () => {
        try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; }
        catch { btn.remove(); el(parent, 'pre', text); }
    };
}

// Paint immediately. A missing profile must never hide a verified record.
const signers = new Map();
function paintSigner(node, key, profile) {
    const identity = researcher(key, null, profile);
    node.textContent = identity.text;
    node.title = identity.title;
}
async function showProfiles(data, query) {
    const paint = (key, profile) => {
        for (const node of signers.get(key) || []) paintSigner(node, key, profile);
    };
    if (data.profiles) {
        for (const [key, profile] of Object.entries(data.profiles)) paint(key, profile);
        return;
    }
    // Only signers of displayed records, never the keys listed inside a pack.
    const authors = [...signers.keys()].slice(0, 40);
    if (!authors.length) return;
    const { events } = await query({ kinds: [0], authors, limit: 40 });
    for (const event of events) {
        try { paint(event.pubkey, JSON.parse(event.content)); } catch { /* retain npub */ }
    }
}
function provenance(parent, event) {
    const meta = el(parent, 'div', null, 'meta');
    const line = el(meta, 'div', 'Signed by ');
    const signer = el(line, 'bdi');
    paintSigner(signer, event.pubkey);
    if (!signers.has(event.pubkey)) signers.set(event.pubkey, []);
    signers.get(event.pubkey).push(signer);
    line.append(' · Kind ' + event.kind);
    const coord = eventCoord(event);
    if (coord) {
        const path = base + lensPath({ coord });
        if (location.href !== path) link(meta, 'Open record', path);
        copy(meta, 'Copy share link', path);
    }
    details(meta, 'Inspect signed event', JSON.stringify(event, null, 2));
}
function documentView(card, doc, title) {
    const { html, metadata } = renderDocument(doc);
    const body = document.createElement('div');
    body.className = 'prose';
    body.innerHTML = html;
    const first = body.firstElementChild;
    if (first?.matches('h1') && (!title || first.textContent.trim() === title.trim())) card.append(first);
    else el(card, 'h2', title || 'Untitled');
    if (metadata) el(card, 'div', null, 'capture-info').innerHTML = metadata;
    card.append(body);
    details(card, 'View raw Markdown', doc.markdown);
}
function record(parent, ev) {
    if (!ev) return el(parent, 'p', 'Referenced claim unavailable on these relays.');
    const card = el(parent, 'article', null, 'record');
    const tag = k => ev.tags.find(t => t[0] === k)?.[1];
    const label = { 30023: 'Article snapshot', 30040: 'Claim', 30055: 'Claim relationship',
        30063: 'Verdict', 30068: 'Case brief', 30071: 'Entity record', 30072: 'Question', 30073: 'Quote' };
    el(card, 'div', bridgeMarker(ev) ? 'Automated bridge · ' + bridgeMarker(ev) : label[ev.kind], 'label');
    try {
        switch (ev.kind) {
            case 30023:
                documentView(card, { markdown: ev.content }, tag('title'));
                for (const media of parseImetaTags(ev.tags)) {
                    if (!publicSource(media.url)) continue;
                    link(card, 'Open archived media ↗', media.url);
                    el(card, 'p', 'Publisher’s media hash · ' + (media.sha256 || 'unavailable'), 'meta');
                }
                break;
            case 30040: {
                const claim = parseClaimEvent(ev);
                el(card, 'h2', claim.text);
                if (claim.quote && claim.quote !== claim.text) el(card, 'blockquote', claim.quote);
                if (claim.anchor) details(card, 'Source anchor', JSON.stringify(claim.anchor, null, 2));
                break;
            }
            case 30055: {
                const rel = parseRelationshipEvent(ev);
                el(card, 'h2', rel.relationship);
                el(card, 'p', rel.note);
                break;
            }
            case 30063: {
                const v = parseAdjudicatedVerdictEvent(ev);
                el(card, 'h2', v.verdict);
                el(card, 'p', 'Standard of proof · ' + v.standardOfProof);
                el(card, 'p', v.rationale);
                if (v.caveats) el(card, 'p', v.caveats);
                break;
            }
            case 30068:
                documentView(card, briefDocument(ev));
                break;
            case 30071: {
                const subject = parseEntityRecordEvent(ev);
                el(card, 'h2', subject.name);
                el(card, 'p', subject.about);
                link(card, 'Subject key · ' + subject.entityPubkey, lensPath({ entity: subject.entityPubkey }));
                break;
            }
            case 30072:
                el(card, 'h2', parseQuestionEvent(ev).canonical_question);
                break;
            case 30073: {
                const q = parseQuoteEvent(ev);
                el(card, 'blockquote', q.verbatim);
                el(card, 'p', [q.speaker, q.context_note].filter(Boolean).join(' · '));
                break;
            }
        }
    } catch { el(card, 'p', 'This record has an unsupported payload. Inspect the signed event below.'); }
    if (publicSource(tag('r'))) link(card, 'Original source ↗', tag('r'));
    provenance(card, ev);
}
function packView(event, pack) {
    const card = el(results, 'section', null, 'packet');
    el(card, 'div', 'Follow pack', 'label');
    el(card, 'h2', pack.title);
    if (bridgeMarker(event)) {
        el(card, 'p', 'Check the operator key, then open this file in Advanced → Community Follow Pack directory.');
        el(card, 'p', researcher(event.pubkey).npub);
        const download = el(card, 'a', 'Download signed pack');
        download.href = URL.createObjectURL(new Blob([JSON.stringify(event)], { type: 'application/json' }));
        download.download = 'bridge-pack.json';
        return provenance(card, event);
    }
    el(card, 'p', 'Review these keys, then paste the list into X-Ray’s Follow Pack importer.');
    const list = el(card, 'ol');
    for (const p of pack.entries) el(list, 'li', [p.label, researcher(p.pubkey).npub].filter(Boolean).join(' · '));
    if (pack.entries.length) copy(card, 'Copy for import', pack.entries.map(p => researcher(p.pubkey).npub).join('\n'));
    else el(card, 'p', 'No public members in this pack.');
    provenance(card, event);
}
function pageView({ projection, events }) {
    const { items, pageContext } = projection;
    const audit = items.filter(i => i.family === 'audit');
    const context = renderCorpusSection({ ...pageContext, audits: [] });
    // Only the overlay's escaping renderers produce markup here.
    const section = el(results, 'section');
    section.innerHTML = items.map(i => renderCard(i, { actions: false })).join('') + context
        + renderAuditFence(audit, pageContext.audits);
    if (!section.textContent.trim()) el(results, 'p', 'No page annotations in these records.');
    for (const quote of section.querySelectorAll('.xr-ov-quote')) {
        const next = quote.nextElementSibling;
        if (next?.classList.contains('xr-ov-text') && quote.textContent === '“' + next.textContent + '”') next.remove();
    }
    for (const a of section.querySelectorAll('a')) if (!publicSource(a.href)) a.removeAttribute('href');
    for (const ev of events.filter(e => e.kind === 30023 && !bridgeMarker(e))) record(details(results, 'Article · ' +
        (ev.tags.find(t => t[0] === 'title')?.[1] || shortNpub(ev.pubkey))), ev);
    const all = details(results, 'Signed records and individual links');
    for (const ev of events) provenance(all, ev);
}

function message(text, warn = false) {
    status.textContent = text;
    status.className = warn ? 'warn' : '';
}
function show(target, data, stats) {
    if (data.missingPack) return message('No verified public members were available for this pack. No source query was sent.', true);
    const count = data.events.length + (data.records?.length || 0) + (data.claims?.filter(Boolean).length || 0);
    const coverage = stats.answered.size + '/' + LENS_RELAYS.length + ' relays answered.';
    const caveat = (stats.incomplete ? ' Results may be incomplete.' : '')
        + (stats.invalid ? ' Invalid signatures rejected · ' + stats.invalid + '.' : '');
    message((count ? 'Signature checked on ' + count + (count === 1 ? ' record. ' : ' records. ')
        : stats.answered.size ? 'No matching verified records returned. ' : 'Could not reach the relays. Try again. ')
        + coverage + caveat, !count || stats.incomplete);
    if (data.authors) el(results, 'p', target.author ? 'Scoped to ' + target.author : 'Scoped to a pack of ' + data.authors.length + ' public keys.');
    if (!count) return;
    el(results, 'p', 'Signatures identify signing keys. Check the evidence before trusting a claim.', 'meta');
    if (data.projection) return pageView(data);
    if (data.pack) return packView(data.events[0], data.pack);
    if (target.type === 'entity') {
        el(results, 'h2', 'Entity dossier · ' + target.value);
        el(results, 'p', 'Each researcher asserts their own subject link. Check the key on each record.');
        for (const ev of data.records) record(results, ev);
        el(results, 'h2', 'Claims about or from this subject');
        if (!data.events.length) el(results, 'p', 'No matching claims returned.');
    }
    for (const ev of data.events) record(results, ev);
    if (data.claims?.length) {
        const pair = el(results, 'div', null, data.claims.length > 1 ? 'pair' : '');
        for (const claim of data.claims) record(pair, claim);
    }
}
byId('search').onsubmit = ev => {
    ev.preventDefault();
    const value = input.value.trim();
    try {
        let path;
        if (/^naddr1/.test(value)) {
            path = ['a/', 'pack/'].map(prefix => prefix + value).find(p => route(base + p, base));
        } else if (value.startsWith(base)) path = value.slice(base.length);
        else path = lensPath({ entity: value, url: value });
        if (!path || !route(base + path, base)) throw new Error('Invalid address');
        location.assign(base + path);
    } catch { message('Use a public HTTPS source, QID, entity key or supported naddr.', true); }
};
const target = route(location.href, base);
if (target?.type !== 'home') {
    byId('guide').hidden = byId('intro').hidden = true;
    if (!target) message('Invalid or unsupported link. No relay query was sent.', true);
    else {
        input.value = target.url || target.value || location.pathname.split('/').pop();
        const controller = new AbortController();
        window.addEventListener('pagehide', () => controller.abort(), { once: true });
        const { stats, query } = reader(LENS_RELAYS, controller.signal);
        message('Reading public relays and checking signatures…');
        lookup(target, query, LENS_RELAYS).then(data => {
            show(target, data, stats);
            showProfiles(data, query).catch(() => { /* optional attribution */ });
        }).catch(() => {
            if (!controller.signal.aborted) message('Unable to read these records. Please retry.', true);
        });
    }
}
