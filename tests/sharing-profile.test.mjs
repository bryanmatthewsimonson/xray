import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyProfile, PROFILE_KEY, profileFlags, readProfile, requirePublicSharing } from '../src/shared/sharing-profile.js';
import { FLAGS_DEFAULTS } from '../src/shared/metadata/feature-flags.js';
import { VAULT_SETTINGS_KEYS } from '../src/shared/vault-sync.js';

const oldFlags = { liveUrlDiscovery: true, followListPublishing: true, llmAssist: true, epistemicAuditing: true, experimental: 'untouched' };
const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('Reader is a deliberate local preset, with no network discovery or signing requirement', async () => {
    const writes = [];
    const store = {
        getStrict: async k => k === 'xray:flags' ? oldFlags : null,
        setMany: async values => writes.push(values)
    };
    await applyProfile('reader', store);
    assert.equal(writes.length, 1);
    assert.deepEqual(Object.keys(writes[0]).sort(), ['overlay_coverage_config', 'xray:flags', PROFILE_KEY]);
    assert.equal(writes[0].overlay_coverage_config, null);
    assert.equal(VAULT_SETTINGS_KEYS.includes('overlay_coverage_config'), false);
    assert.equal(writes[0][PROFILE_KEY], 'reader');
    const f = writes[0]['xray:flags'];
    assert.equal(f.inlineOverlay, true);
    assert.equal(f.networkOverlay, true);
    assert.equal(f.liveUrlDiscovery, false);
    assert.equal(f.followListPublishing, false);
    assert.equal(f.llmAssist, true);
    assert.equal(f.experimental, 'untouched');
    assert.equal(oldFlags.liveUrlDiscovery, true);
    assert.equal(VAULT_SETTINGS_KEYS.includes(PROFILE_KEY), false);
    for (const flag of ['networkOverlay', 'inlineOverlay', 'liveUrlDiscovery']) {
        assert.equal(FLAGS_DEFAULTS[flag], false, 'upgrades keep the global defaults');
    }
});

test('public enables the specified research families only, private clears them and custom preserves choices', () => {
    const research = profileFlags('public', {});
    assert.deepEqual(Object.keys(research).filter(k => research[k]).sort(), [
        'assessmentPublishing', 'entityCorpusPublishing', 'forensicPublishing',
        'platformAccountPublishing', 'truthAdjudicationPublishing'
    ]);
    for (const key of Object.keys(research)) assert.equal(FLAGS_DEFAULTS[key], false, key);
    const prior = { ...research, ...oldFlags, extractionAnalysisPublishing: true };
    assert.deepEqual(profileFlags('custom', prior), prior);
    for (const profile of ['reader', 'private', 'public']) {
        const next = profileFlags(profile, prior);
        for (const flag of ['followListPublishing', 'extractionAnalysisPublishing', 'epistemicAuditing']) {
            assert.equal(next[flag], false);
        }
        if (profile !== 'public') for (const key of Object.keys(research)) assert.equal(next[key], false);
    }
});

test('upgrades retain existing publish behavior, unreadable and unknown profiles fail closed', async () => {
    for (const value of [null, 'custom', 'public']) {
        const store = { getStrict: async () => value };
        assert.equal(await readProfile(store), value);
        await requirePublicSharing(store);
    }
    for (const value of ['reader', 'private', 'surprise', {}]) {
        await assert.rejects(requirePublicSharing({ getStrict: async () => value }), /sharing/i);
    }
    await assert.rejects(requirePublicSharing({ getStrict: async () => { throw new Error('unavailable'); } }), /unavailable/);
});

test('a failed setup write is reported and damaged overrides are never overwritten', async () => {
    await assert.rejects(applyProfile('reader', { getStrict: async () => ({}), setMany: async () => false }), /Could not save/);
    await assert.rejects(applyProfile('public', { getStrict: async () => 'broken' }), /No changes saved/);
    assert.throws(() => profileFlags('typo', {}), /Choose a sharing profile/);
});

test('install opens Setup only for first install and the Reader uses the reviewed batch selection', () => {
    const worker = read('src/background/index.js');
    assert.match(worker, /if \(reason === 'install'\) \{\s*chrome.tabs.create\(\{ url: chrome.runtime.getURL\('src\/options\/options.html#setup'\)/);
    const reader = read('src/reader/index.js');
    const publish = reader.slice(reader.indexOf('async function publish(link)'), reader.indexOf('async function publishOwnedKeysManifest'));
    assert.match(publish, /await requirePublicSharing\(\)[\s\S]*await reviewCapture\(/);
    assert.match(publish, /await reviewCapture\(\{\s*\.\.\.reviewed, link, releaseFlags,/);
    assert.doesNotMatch(publish, /isEnabled\('[^']+(Publishing|Auditing)'\)/);
});

test('legacy header changes are disabled and CSP removal is restricted to YouTube even if re-enabled', () => {
    const manifest = JSON.parse(read('manifest.json'));
    const resources = manifest.declarative_net_request?.rule_resources ?? [];
    for (const resource of resources) {
        for (const rule of JSON.parse(read(resource.path))) {
            if (resource.id === 'csp_strip') assert.equal(resource.enabled, false);
            const removes = rule.action.responseHeaders?.some(h =>
                /content-security-policy|csp/i.test(h.header) && h.operation === 'remove');
            if (removes) {
                assert.deepEqual(rule.condition.requestDomains, ['youtube.com']);
                assert.equal(resource.enabled, false);
            }
        }
    }
});
