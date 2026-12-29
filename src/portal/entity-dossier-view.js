// Entity dossier view — Phase 19.4 (docs/ENTITY_DOSSIER_DESIGN.md §5).
// The full-page dossier: identity, the entity page (EP.3), content
// timeline, judgment distributions, relationships. A thin projection
// of the pure `assembleEntityDossier` — all logic lives in
// entity-dossier.js; this file only paints.
//
// Firewall note (§3.5): the judgments block routes to
// renderIntegrityBlock (the coverage-capped record) and paints
// DISTRIBUTIONS — no score, no person-grade, nothing fused.

import { el, clear } from './dom.js';
import { openArchivedInReader } from './open-archived.js';
import { bandISO } from '../shared/dossier-time.js';
import { assembleEntityDossier } from '../shared/entity-dossier.js';
import { renderIntegrityBlock } from './integrity-block.js';
import { Utils } from '../shared/utils.js';
import { loadFlags, isEnabled } from '../shared/metadata/feature-flags.js';
import { Storage } from '../shared/storage.js';
import { EntityModel } from '../shared/entity-model.js';
import { Signer } from '../shared/signer.js';
import { planEntityRecords, confirmEntityRecord } from '../shared/entity-publication.js';
import { reviewPublish, shareError } from '../share/controls.js';
import { mountEntityPageBlock } from './entity-page-block.js';
import { gatePublish, relayPublishTransport } from '../shared/publish-gate.js';

function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch (_) { return url || ''; }
}

export function renderEntityDossierView(host, params) {
    const { entityId, callbacks } = params;
    clear(host);

    // Skeleton first (the router's render() is synchronous); fill when
    // the assembler resolves; the caller guards stale view-state.
    const head = el('div', 'xr-view__head');
    const back = el('button', 'xr-portal__btn xr-portal__btn--ghost', '← Back');
    back.type = 'button';
    back.addEventListener('click', () => callbacks.onBack());
    head.appendChild(back);
    head.appendChild(el('span', 'xr-view__title', 'Dossier'));
    host.appendChild(head);
    const bodyHost = el('div', 'xr-dossier');
    host.appendChild(bodyHost);
    bodyHost.appendChild(el('p', 'xr-view__empty', 'Assembling dossier…'));

    (async () => {
        const dossier = await assembleEntityDossier(entityId);
        clear(bodyHost);

        // --- header identity line ---
        head.querySelector('.xr-view__title').textContent = dossier.subject.name;
        head.appendChild(el('span', 'xr-badge', dossier.subject.type));
        if (dossier.subject.foreign) head.appendChild(el('span', 'xr-badge xr-badge--muted', 'foreign'));
        head.appendChild(el('span', 'xr-view__counts',
            `${dossier.coverage.claims} claim(s) · ${dossier.coverage.articles} article(s)`));

        renderIdentityBlock(bodyHost, dossier);
        // EP.3 — the grounded entity page (generate / review / publish).
        // Mounted on the CANONICAL subject id so alias opens share one
        // page record.
        mountEntityPageBlock(bodyHost, { entityId: dossier.subject.id });
        renderRelationshipsBlock(bodyHost, dossier, callbacks);
        renderJudgmentsBlock(bodyHost, dossier);
        renderContentBlock(bodyHost, dossier);
        await mountRepublishButton(head, dossier);
    })().catch((err) => {
        Utils.error('Entity dossier render failed', err);
        clear(bodyHost);
        bodyHost.appendChild(el('p', 'xr-view__empty', 'Dossier failed to assemble — see console.'));
    });
}

// --- 19.7 manual republish ---------------------------------------------

async function mountRepublishButton(head, dossier) {
    await loadFlags();
    if (!isEnabled('entityCorpusPublishing') || dossier.subject.foreign || !dossier.subject.pubkey) return;
    const btn = el('button', 'xr-portal__btn xr-portal__btn--ghost', 'Republish entity record');
    btn.type = 'button';
    btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
            const method = await Signer.getMethod();
            const pubkey = await Signer.getPublicKey();
            const relays = await Storage.relays.getWriteUrls();
            const plan = await planEntityRecords({
                ids: [dossier.subject.id], entities: await EntityModel.getAll(),
                pubkey, relays, enriched: true, force: true
            });
            const item = plan.records.find(r => r.entity.id === dossier.subject.id);
            if (!item || item.entity.canonical_id || item.entity.keypair.pubkey !== dossier.subject.pubkey) {
                throw new Error('Subject changed or unavailable. Reopen the dossier.');
            }
            const body = JSON.parse(item.event.content);
            if (!await reviewPublish({ pubkey, relays, lines: [
                '1 public entity record · ' + item.entity.name,
                [body.about, body.nip05, body.entity_pubkey, ...(item.entity.external_ids || [])].filter(Boolean).join('\n'),
                'This subject reference may link publications across identities.'
            ] })) return;
            const signedEvent = await Signer.signEvent(item.event, method);
            if (JSON.stringify(await Storage.relays.getWriteUrls()) !== JSON.stringify(relays)) {
                throw new Error('Write relays changed. Review publication again.');
            }
            const result = await gatePublish({
                signedEvent, relays, publish: relayPublishTransport(),
                ledger: item.ledger, legacyJournalOnSuccess: true
            });
            if (!result.confirmedOk) throw new Error('No relay confirmed the entity record.');
            await confirmEntityRecord(item, signedEvent, result.results);
            btn.textContent = 'Republished ✓';
        } catch (err) {
            await shareError(err);
        } finally {
            btn.disabled = false;
        }
    });
    head.appendChild(btn);
}

// --- §5.1 identity ----------------------------------------------------

function renderIdentityBlock(host, dossier) {
    const block = el('div', 'xr-dossier__block');
    block.appendChild(el('h3', 'xr-case__heading', 'Identity'));
    if (dossier.subject.description) {
        block.appendChild(el('p', 'xr-dossier__desc', dossier.subject.description));
    }
    const family = dossier.identity.family;
    if (family.length > 1) {
        const row = el('div', 'xr-case__dist');
        for (const member of family) {
            row.appendChild(el('span',
                member.relation === 'self' ? 'xr-badge' : 'xr-badge xr-badge--muted',
                `${member.name}${member.relation === 'self' ? '' : ` (${member.relation})`}`));
        }
        block.appendChild(row);
    }
    if (dossier.identity.accounts.length > 0) {
        const row = el('div', 'xr-case__dist');
        for (const a of dossier.identity.accounts) {
            row.appendChild(el('span', 'xr-badge xr-badge--muted', `${a.platform}: ${a.handle || a.display_name}`));
        }
        block.appendChild(row);
    }
    if (dossier.subject.npub) {
        block.appendChild(el('div', 'xr-view__dossier-line', `npub: ${dossier.subject.npub}`));
    }
    host.appendChild(block);
}

// --- §5.5 relationships ------------------------------------------------

function renderRelationshipsBlock(host, dossier, callbacks) {
    const { co_tagged } = dossier.relationships;
    if (co_tagged.length === 0) return;
    const block = el('div', 'xr-dossier__block');
    block.appendChild(el('h3', 'xr-case__heading', 'Relationships'));

    if (co_tagged.length > 0) {
        const row = el('div', 'xr-case__dist');
        for (const co of co_tagged.slice(0, 12)) {
            row.appendChild(el('span', 'xr-badge xr-badge--muted',
                `${co.entity_id.slice(0, 14)}… · ${co.shared_claims} shared`));
        }
        block.appendChild(row);
    }
    host.appendChild(block);
}

// --- §5.4 judgments — distributions + the routed record ---------------

function renderJudgmentsBlock(host, dossier) {
    const j = dossier.judgments;
    const hasAny = j.assessments.total > 0 || j.verdicts.length > 0 || j.forensic.length > 0;
    const block = el('div', 'xr-dossier__block');
    if (hasAny) {
        block.appendChild(el('h3', 'xr-case__heading', 'Judgments — distributions, never a score'));
        if (j.assessments.total > 0) {
            const row = el('div', 'xr-case__dist');
            for (const [stance, n] of Object.entries(j.assessments.by_stance)) {
                row.appendChild(el('span', 'xr-badge xr-badge--muted', `stance ${stance}: ${n}`));
            }
            block.appendChild(row);
        }
        for (const v of j.verdicts) {
            const states = (v.variance && v.variance.states_present) || [];
            const phrase = states.length === 0 ? 'unadjudicated'
                : states.map((s) => `${s}: ${v.variance.by_state[s]}`).join(' · ');
            block.appendChild(el('div', 'xr-view__dossier-line',
                `${(v.proposition || '').slice(0, 80)} — ${phrase}`));
        }
        if (j.forensic.length > 0) {
            const row = el('div', 'xr-case__dist');
            for (const f of j.forensic.slice(0, 8)) {
                row.appendChild(el('span', 'xr-badge xr-badge--muted',
                    `${f.maneuver || f.role || 'finding'} (${f.matched_via})`));
            }
            block.appendChild(row);
        }
        host.appendChild(block);
    }
    // The §3.5 route: the coverage-capped integrity record renders via
    // its own block, computed from local models — never re-derived here.
    renderIntegrityBlock(host, j.integrity_record_ref);
}

// --- §5.3 content -------------------------------------------------------

function renderContentBlock(host, dossier) {
    const { articles, unprocessed } = dossier.content;
    if (articles.length === 0 && unprocessed.length === 0) return;
    const block = el('div', 'xr-dossier__block');
    block.appendChild(el('h3', 'xr-case__heading', 'Captured content'));
    for (const row of articles) {
        const line = el('div', 'xr-view__dossier-line');
        // Clickable into the reader (field-found 2026-08-23: a book's
        // whole chapter list was inert text).
        const link = el('a', 'xr-view__dossier-link', `${row.title || hostOf(row.url)} · ${row.claims.length} claim(s)`
            + (row.published ? ` · ${bandISO(row.published.at, row.published.precision).slice(0, 10)}` : ''));
        link.href = '#';
        link.addEventListener('click', async (ev) => {
            ev.preventDefault();
            const out = await openArchivedInReader(row.url);
            // Surface the refusal — a click that silently does nothing
            // is the exact bug this link replaces.
            if (!out.ok) { Utils.error('open chapter:', out.error); alert(out.error); }
        });
        line.appendChild(link);
        block.appendChild(line);
    }
    if (unprocessed.length > 0) {
        block.appendChild(el('div', 'xr-view__dossier-line',
            `Unprocessed sources: ${unprocessed.length} tagged article(s) with no claims yet`));
    }
    host.appendChild(block);
}
