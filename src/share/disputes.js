import { Crypto } from '../shared/crypto.js';
import { findTarget, findingPaths, prepareDispute, verifiedReplies, verifiedTarget } from '../shared/audit/disputes.js';
import { naddr } from '../shared/context/lens-links.js';

function add(parent, tag, text = '', cls = '') {
    const node = document.createElement(tag);
    node.className = cls;
    node.textContent = text;
    parent.append(node);
    return node;
}

const choices = {
    url: 'Public HTTPS URL', quote: 'Verbatim quote', nostr_event: 'Nostr ID or coordinate', document_hash: 'Document SHA-256'
};

// Both clients use the same review. Only the host knows how to get a
// signer, choose relays, or send the one reviewed event.
export function openDisputes(host, initial) {
    const dialog = add(document.body, 'dialog', '', 'xr-reply');
    dialog.setAttribute('aria-label', 'Right of reply');
    const header = add(dialog, 'header');
    add(header, 'strong', 'Right of reply');
    const close = add(header, 'button', 'Close');
    close.onclick = () => dialog.close();
    const stage = add(dialog, 'fieldset');
    const notice = add(dialog, 'p', '', 'reply-status');
    notice.setAttribute('role', 'status');
    const controller = new AbortController();
    dialog.onclose = () => { controller.abort(); dialog.remove(); };
    dialog.showModal();
    let target, replies = [], latest = [], source = '', relay = host.relay || '';

    function page(title) {
        stage.replaceChildren();
        add(stage, 'h2', title);
        notice.textContent = '';
        dialog.scrollTop = 0;
    }
    async function run(action) {
        if (stage.disabled) return;
        stage.disabled = true;
        notice.textContent = 'Working…';
        try {
            await action();
            if (notice.textContent === 'Working…') notice.textContent = '';
        } catch (error) {
            notice.textContent = error.message || 'Could not complete this action.';
        } finally { stage.disabled = false; }
    }
    function button(label, action, primary = false, parent = stage) {
        const node = add(parent, 'button', label, primary ? 'reply-primary' : '');
        node.onclick = () => run(action);
        return node;
    }
    function field(label, value = '', rows = 0, parent = stage) {
        const wrapper = add(parent, 'label', label);
        const node = add(wrapper, rows ? 'textarea' : 'input');
        if (rows) node.rows = rows;
        node.value = value;
        node.autocomplete = 'off';
        node.spellcheck = false;
        return node;
    }
    function select(label, options, value, parent = stage) {
        const node = add(add(parent, 'label', label), 'select');
        for (const [key, title] of options) {
            const option = add(node, 'option', title);
            option.value = key;
            option.selected = key === value;
        }
        return node;
    }
    function details(label, value, parent = stage) {
        const more = add(parent, 'details');
        add(more, 'summary', label);
        add(more, 'pre', value);
    }
    function relayField() {
        if (host.readRelays) {
            add(stage, 'small', 'Read relays · ' + (host.readRelays.join(', ') || 'None configured'));
        } else {
            const box = field('Relay for this session', relay);
            box.placeholder = 'wss://…';
            box.oninput = () => { relay = box.value.trim(); };
        }
    }
    function lookup() {
        page('Choose a signed record');
        add(stage, 'p', 'Claims, module results, aggregate audits, prediction resolutions, verdicts and integrity findings can receive replies.');
        const box = field('Nostr address, coordinate or signed event JSON', source, 4);
        relayField();
        add(stage, 'small', 'JSON is verified locally. Looking up an address sends its author, kind and identifier to the read relays. Relay hints are ignored.');
        button('Verify target', async () => {
            source = box.value.trim();
            load(await findTarget(source, query));
        }, true);
    }
    const query = filter => host.query(filter, relay, controller.signal);

    function load(record) {
        target = record;
        replies = latest = [];
        overview();
    }
    function subject() {
        add(stage, 'small', target.kind.replaceAll('_', ' ') + ' · signed by ' + Crypto.hexToNpub(target.event.pubkey));
        if (target.event.content) add(stage, 'blockquote', target.event.content.slice(0, 900));
        details('Inspect signed target and event ID', JSON.stringify(target.event, null, 2));
    }
    function display({ event, parsed }) {
        const card = add(stage, 'section');
        add(card, 'strong', parsed.status === 'withdrawn' ? 'Withdrawn by filer' : 'Open challenge');
        add(card, 'small', Crypto.hexToNpub(event.pubkey));
        if (parsed.supersedesEventId) add(card, 'small', 'Supersedes · ' + parsed.supersedesEventId);
        if (!parsed.targetEventId) add(card, 'small', 'Legacy address only. Target version unspecified.');
        add(card, 'p', parsed.disputeSummary);
        for (const value of parsed.contested) add(card, 'blockquote', value);
        for (const e of parsed.evidence) add(card, 'p', [choices[e.kind], e.value, e.description].filter(Boolean).join(' · '));
        details('Signed reply', JSON.stringify(event, null, 2), card);
        add(card, 'small', 'Only the filing key can change this reply.');
        button('Amend my reply', () => compose({ ...parsed, previous: event }), false, card);
        if (parsed.status === 'open') {
            button('Withdraw my reply', () => review({ target: target.event, previous: event, status: 'withdrawn' }, overview), false, card);
        }
    }
    function overview() {
        page('Verified target');
        subject();
        button('Write a reply', () => compose(), true);
        button('Copy address', async () => {
            await navigator.clipboard.writeText('nostr:' + naddr(target.coord, [target.event.kind]));
            notice.textContent = 'Target address copied.';
        });
        button('Change target', lookup);
        add(stage, 'h3', 'Replies to this record');
        relayField();
        add(stage, 'small', 'Checking sends the target coordinate to the read relays. Results show filer statements only. A reply cannot change the target or settle its accuracy.');
        button('Check replies', async () => {
            const result = await query({ kinds: [30061], '#a': [target.coord], limit: 40 });
            latest = [...result.events, ...latest];
            replies = await verifiedReplies(latest, target);
            latest = replies.map(r => r.event);
            overview();
            notice.textContent = `${replies.length} verified for this target.${result.complete ? '' : ' Partial relay results.'}`;
        });
        for (const reply of replies) display(reply);
    }

    function compose(draft = {}) {
        page(draft.previous ? 'Amend your reply' : 'Challenge or correct a finding');
        subject();
        const paths = findingPaths(target.event);
        const value = draft.contested?.[0];
        const selectPath = select('Contested finding', [['', 'Quote the exact passage'], ...paths],
            paths.has(value) ? value : '');
        const passage = field('Exact passage from the signed content or quote', paths.has(value) ? '' : value, 2);
        selectPath.onchange = () => { passage.parentElement.hidden = !!selectPath.value; };
        selectPath.onchange();
        const summary = field('What should be corrected, and why?', draft.summary ?? draft.disputeSummary, 4);
        const evidence = add(stage, 'div');
        const references = new Map();
        function reference(entry = {}) {
            if (references.size >= 12) throw new Error('Use at most 12 references.');
            const row = add(evidence, 'section');
            const kind = select('Evidence', Object.entries(choices), entry.kind, row);
            const ref = field('Quote or reference', entry.value, 2, row);
            const description = field('Context or citation (optional)', entry.description, 0, row);
            references.set(row, () => ({ kind: kind.value, value: ref.value, description: description.value.trim() }));
            button('Remove', () => { references.delete(row); row.remove(); }, false, row);
        }
        for (const entry of draft.evidence || [{}]) reference(entry);
        button('Add evidence', () => reference());
        relayField();
        add(stage, 'small', 'Everything in this reply will be public. Use evidence you can share. Review requests your public key.');
        button('Review reply', () => {
            const filing = {
                target: target.event, previous: draft.previous, status: 'open', summary: summary.value,
                contested: [selectPath.value || passage.value, ...(draft.contested || []).slice(1)],
                evidence: [...references.values()].map(get => get())
            };
            return review(filing, () => compose(filing));
        }, true);
        button('Cancel', overview);
    }

    async function review(filing, back) {
        const identity = await host.identity(relay);
        if (!filing.previous) {
            const own = replies.find(r => r.event.pubkey === identity.pubkey);
            if (own) filing.previous = own.event;
        }
        const event = await prepareDispute(filing, identity.pubkey);
        if (controller.signal.aborted) return;
        const withdrawal = filing.status === 'withdrawn';
        page(withdrawal ? 'Review public withdrawal' : 'Review public reply');
        add(stage, 'small', 'Signing as ' + Crypto.hexToNpub(identity.pubkey));
        add(stage, 'p', 'Write relays · ' + identity.relays.join(', '));
        add(stage, 'p', 'Target · ' + target.coord);
        add(stage, 'blockquote', event.content);
        for (const [name, key, value, context] of event.tags) {
            if (name === 'contested') add(stage, 'p', 'Contested · ' + key);
            if (name === 'evidence') add(stage, 'p', [choices[key], value, context].filter(Boolean).join(' · '));
            if (name === 'e' && context === 'supersedes') add(stage, 'small', 'Supersedes · ' + key);
        }
        details('Inspect the exact event, evidence and target ID', JSON.stringify(event, null, 2));
        add(stage, 'p', 'One public reply per signer and target. This replaces any earlier filing at that address. Withdrawals retain the evidence and mark your reply withdrawn. Others can keep copies permanently.');
        const confirm = add(stage, 'label', 'I approve this event, signer and destination.');
        const box = document.createElement('input');
        box.type = 'checkbox';
        confirm.prepend(box);
        const submit = button(withdrawal ? 'Sign and withdraw' : 'Sign and publish', async () => {
            if (!box.checked) return;
            box.checked = false;
            submit.disabled = true;
            const result = await host.publish({ event, filing, ...identity });
            if (result.signed) {
                latest.unshift(result.signed);
                replies = await verifiedReplies(latest, target);
            }
            overview();
            notice.textContent = result.message;
        }, true);
        submit.disabled = true;
        box.onchange = () => { submit.disabled = !box.checked; };
        button('Back', back);
    }

    lookup();
    if (initial) run(async () => load(await verifiedTarget(initial)));
}
