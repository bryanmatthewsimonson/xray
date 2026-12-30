// The sharing decision is device-local. A Cloud Vault settings sync can
// supply flags, but must never lift a private publishing restriction.
import { Storage } from './storage.js';
import { COVERAGE_CONFIG } from './context/coverage-settings.js';

export const PROFILE_KEY = 'xray:sharing-profile';
const FLAGS_KEY = 'xray:flags';
const PROFILES = ['reader', 'private', 'public', 'custom'];

// Core articles, claims, entities and cases have their own publish actions.
// These switches add the optional families named in Strategy §1B.
const RESEARCH = [
    'assessmentPublishing', 'forensicPublishing', 'truthAdjudicationPublishing',
    'entityCorpusPublishing', 'platformAccountPublishing'
];
const SEPARATE = ['epistemicAuditing', 'extractionAnalysisPublishing', 'followListPublishing'];

export async function readProfile(store = Storage) {
    const value = await store.getStrict(PROFILE_KEY);
    if (value !== null && !PROFILES.includes(value)) {
        throw new Error('Unrecognized sharing profile. Review Settings → Setup.');
    }
    return value; // No profile on upgrades. Keep their existing choices.
}

export async function requirePublicSharing(store = Storage) {
    const profile = await readProfile(store);
    if (profile === 'reader' || profile === 'private') {
        throw new Error('Public sharing is off. Choose Research & Publish and a sharing profile in Settings → Setup.');
    }
}

export function profileFlags(profile, previous) {
    if (!PROFILES.includes(profile)) throw new Error('Choose a sharing profile.');
    if (!previous || typeof previous !== 'object' || Array.isArray(previous)) {
        throw new Error('Could not read your feature settings. No changes saved.');
    }
    const flags = { ...previous };
    if (profile === 'custom') return flags;
    for (const key of RESEARCH) flags[key] = profile === 'public';
    for (const key of SEPARATE) flags[key] = false;
    if (profile === 'reader') {
        flags.inlineOverlay = true;
        flags.networkOverlay = true;
        flags.liveUrlDiscovery = false;
    }
    return flags;
}

export async function applyProfile(profile, store = Storage) {
    const flags = profileFlags(profile, await store.getStrict(FLAGS_KEY, {}));
    // One storage operation. Never expose half a preset to an open tab.
    const settings = { [PROFILE_KEY]: profile, [FLAGS_KEY]: flags };
    if (profile === 'reader') settings[COVERAGE_CONFIG] = null;
    if (!await store.setMany(settings)) {
        throw new Error('Could not save your setup. Check browser storage and retry.');
    }
    return flags;
}
