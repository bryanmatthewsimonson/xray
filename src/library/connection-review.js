import { shortNpub } from '../shared/researcher.js';
import { action, dialog, el, shortKey } from './dom.js';
import { exactFromAnchor, parseClaimEvent } from '../shared/claim-model.js';
import { prepareConnection, publishConnection } from './connection.js';
import { location } from './review-model.js';

function citation(pin, step, side) {
    const card = el('section', 'compare-side');
    const line = el('div', 'compare-row');
    const claim = parseClaimEvent(step.event);
    const status = step.reuse ? 'Reuse published claim' : 'Publish claim';
    line.append(el('b', '', side), el('span', 'pin-kind', status));
    card.append(line, el('h3', '', claim.text));
    const attribution = [claim.source, location(claim.anchor)].filter(Boolean);
    if (attribution.length) card.append(el('strong', '', attribution.join(' · ')));
    const words = claim.quote || exactFromAnchor(claim.anchor);
    if (words) card.append(el('blockquote', '', words));
    if (claim.about.length) card.append(el('small', '', 'About ' + claim.about.join(', ')));
    if (!step.reuse && claim.anchor?.some(s => s?.prefix || s?.suffix)) {
        card.append(el('small', '', 'The saved locator includes surrounding words. Inspect the tags below.'));
    }
    if (step.reuse) card.append(el('small', '', 'Signed by ' + shortNpub(step.event.pubkey)));
    card.append(el('small', '', pin.title), el('small', '', pin.url));
    if (pin.hash) card.append(el('small', '', 'Edition ' + shortKey(pin.hash)));
    return card;
}

export async function reviewConnection({ input, sentence, events, back, refresh, checkPins }, explanation = '') {
    const host = dialog('Review for Nostr');
    host.classList.add('comparison');
    host.scrollTop = 0;
    const goBack = action('Back to Compare', back);
    const status = el('p', 'message', 'Checking the sources and publishing settings…');
    status.setAttribute('role', 'status');
    const body = el('section', 'publish-review');
    const actions = el('div', 'compare-row');
    actions.append(goBack);
    host.append(body, status, actions);
    const live = () => host.open && body.isConnected;
    let plan;
    try { plan = await prepareConnection(input, events()); }
    catch (err) {
        if (!live()) return;
        status.textContent = err.message;
        if (err.message.includes('Settings')) {
            actions.append(action('Settings', () => chrome.runtime.openOptionsPage()));
        }
        return;
    }
    if (!live()) return;
    const { steps, blocked } = plan;
    const slots = el('div', 'compare-slots');
    slots.append(citation(input.a, steps[0], 'A'), citation(input.b, steps[1], 'B'));
    const summary = el('div', 'publish-summary');
    summary.append(el('strong', '', sentence), el('span', '', 'Claim connection'));
    body.append(summary, slots);
    const note = el('textarea');
    const label = el('label', 'public-note', 'Public explanation (optional)');
    note.placeholder = 'What should a reader notice when comparing these claims?';
    note.maxLength = 4000;
    note.value = explanation;
    label.append(note);
    body.append(label);
    const details = el('details', 'publish-details');
    const count = steps.filter(s => !s.reuse).length;
    details.append(el('summary', '', 'Inspect ' + count + ' outgoing event' + (count === 1 ? '' : 's') + ' and all tags'));
    const raw = el('pre');
    const preview = () => {
        raw.textContent = steps.filter(s => !s.reuse).map(s =>
            JSON.stringify(s.event.kind === 30055 ? { ...s.event, content: note.value } : s.event, null, 2)).join('\n\n');
    };
    details.ontoggle = () => { if (details.open) preview(); };
    note.oninput = () => { if (details.open) preview(); };
    details.append(el('small', '', 'Signing key · ' + plan.pubkey),
        el('small', '', 'Check publication on ' + plan.reads.join(', ')), raw);
    const byline = el('div', 'publish-byline');
    byline.append(el('b', '', 'Signing as ' + shortNpub(plan.pubkey)), el('span', '', 'To ' + plan.relays.join(', ')));
    body.append(byline, details, el('small', '', 'Public on Nostr. Copies may persist. Private reasoning stays here.'));
    if (plan.storeFirst) body.append(el('small', '', 'Signed events may be retried automatically by the outbox.'));
    const receipt = el('div', 'publish-receipt');
    const lines = steps.map((step, i) => {
        const row = el('div', 'compare-row');
        const name = ['Claim A', 'Claim B', 'Connection'][i];
        const value = el('span', '', step.reuse ? 'Already published' : 'Waiting');
        row.append(el('b', '', name), value);
        receipt.append(row);
        return value;
    });
    receipt.hidden = true;
    body.append(receipt);
    status.textContent = blocked || '';
    const restart = () => reviewConnection({ input, sentence, events, back, refresh, checkPins }, note.value);
    if (blocked) {
        actions.append(action('Settings', () => chrome.runtime.openOptionsPage()), action('Check again', restart));
        return;
    }
    async function publish() {
        if (publishButton.disabled) return;
        publishButton.disabled = note.disabled = goBack.disabled = true;
        const close = host.querySelector('header button');
        close.disabled = true;
        const hold = e => e.preventDefault();
        host.addEventListener('cancel', hold);
        status.textContent = 'Checking current editions and relay history…';
        receipt.hidden = false;
        actions.scrollIntoView({ block: 'nearest' });
        try {
            await checkPins();
            const fresh = await prepareConnection(input, events(), plan.now);
            if (JSON.stringify(plan) !== JSON.stringify(fresh)) {
                throw new Error('A claim, edition or publishing setting changed. Check the new review before sending.');
            }
            const result = await publishConnection(plan, note.value, {
                progress(i, value) { lines[i].textContent = value; }
            });
            status.textContent = [result.verified ? 'Published. Retrieved all signed events from your read relays.'
                : 'Relay confirmed. Independent lookup is still unverified.', ...result.warnings].join(' ');
            publishButton.replaceWith(action('Done', () => host.close(), 'primary'));
        } catch (err) {
            status.textContent = err.message;
            const sending = lines.find(line => line.textContent.endsWith('…'));
            if (sending) sending.textContent = 'Stopped';
            publishButton.replaceWith(action('Review again', restart, 'primary'));
        } finally {
            try { await refresh(); } catch { status.textContent += ' Refresh the Library to update your local view.'; }
            close.disabled = goBack.disabled = false;
            host.removeEventListener('cancel', hold);
            actions.scrollIntoView({ block: 'nearest' });
        }
    }
    const publishButton = action('Publish to Nostr', publish, 'primary');
    actions.append(publishButton);
}
