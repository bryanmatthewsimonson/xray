import { applyProfile, readProfile } from '../shared/sharing-profile.js';
import { loadFlags, isEnabled, setOverride } from '../shared/metadata/feature-flags.js';

const $ = id => document.getElementById(id);
const CONTROLS = {
    'pref-assessment-publishing': 'assessmentPublishing',
    'pref-epistemic-auditing': 'epistemicAuditing',
    'pref-extraction-publishing': 'extractionAnalysisPublishing',
    'pref-forensic-publishing': 'forensicPublishing',
    'pref-truth-publishing': 'truthAdjudicationPublishing',
    'pref-entity-corpus-publishing': 'entityCorpusPublishing',
    'pref-account-publishing': 'platformAccountPublishing'
};

export function loadSharingControls() {
    $('pref-follow-publish').checked = isEnabled('followListPublishing');
    for (const [id, flag] of Object.entries(CONTROLS)) $(id).checked = isEnabled(flag);
}

let active;
export async function canSaveAdvanced() {
    try {
        if (active === await readProfile()) return true;
    } catch (_) { /* fail closed */ }
    $('advanced-status').textContent = 'Check your sharing profile and reload Settings before saving changes.';
    return false;
}

export function customSharing() {
    return !active || active === 'custom';
}

export async function saveSharingControls() {
    for (const [id, flag] of Object.entries(CONTROLS)) {
        await setOverride(flag, $(id).checked ? true : null);
    }
}

export async function bindSetup() {
    const reader = $('setup-reader');
    const select = $('setup-sharing');
    const apply = $('setup-apply');
    const status = $('setup-status');
    const selected = () => reader.checked ? 'reader' : select.value;

    function refresh() {
        $('setup-reader-info').hidden = !reader.checked;
        $('setup-investigator').hidden = reader.checked;
        document.querySelectorAll('[data-summary]').forEach(el => {
            el.hidden = el.dataset.summary !== select.value;
        });
        $('setup-pack').hidden = !(reader.checked && active === 'reader');
        $('setup-next').hidden = reader.checked || selected() !== active;
        apply.textContent = reader.checked ? 'Use Reader mode' : 'Save sharing profile';
        status.textContent = '';
    }

    function showActive() {
        reader.checked = !active || active === 'reader';
        $('setup-research').checked = !reader.checked;
        select.value = reader.checked ? 'private' : active;
        if (active) {
            const label = reader.checked ? 'Read & Verify' : select.selectedOptions[0].text;
            $('setup-current').textContent = 'Current setting · ' + label;
        }
        const custom = customSharing();
        $('setup-locked').hidden = custom;
        document.querySelectorAll('[data-custom-sharing]').forEach(el => { el.hidden = !custom; });
        refresh();
    }

    try {
        active = await readProfile();
        showActive();
    } catch (err) {
        status.textContent = err.message;
    }
    for (const el of [reader, $('setup-research'), select]) el.addEventListener('change', refresh);
    document.querySelectorAll('[data-setup-tab]').forEach(button => {
        button.onclick = () => document.querySelector('[data-tab="' + button.dataset.setupTab + '"]').click();
    });

    apply.onclick = async () => {
        const profile = selected();
        apply.disabled = true;
        try {
            await applyProfile(profile);
            active = profile;
            await loadFlags();
            // Sync only fields touched by the preset. Leave unrelated drafts alone.
            if (profile !== 'custom') loadSharingControls();
            if (profile === 'reader') {
                $('pref-inline-overlay').checked = true;
                $('pref-network-overlay').checked = true;
                $('pref-live-url-discovery').checked = false;
                $('coverage-mode').value = 'off';
                $('coverage-settings').hidden = true;
                $('coverage-origin').value = '';
                $('coverage-pin').value = '';
            }
            showActive();
            status.textContent = profile === 'reader'
                ? 'Reader enabled. Reload open articles to see highlights.'
                : 'Saved. Reload open X-Ray tabs to refresh their controls.';
        } catch (err) {
            status.textContent = err.message;
        } finally {
            apply.disabled = false;
        }
    };
    return active;
}
