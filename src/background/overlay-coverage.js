// Tier 1.5. Page checks cannot trigger a filter download or a full URL lookup.
// A positive result goes to the toolbar only, never to the content script.
import { Storage } from '../shared/storage.js';
import { Crypto } from '../shared/crypto.js';
import { loadFlags } from '../shared/metadata/feature-flags.js';
import { matches } from '../shared/nostr-events.js';
import { verifyBundle } from '../shared/context/verified-bundle.js';
import { coverageSettings, COVERAGE_CONFIG, COVERAGE_STATUS, COVERAGE_SNAPSHOT } from '../shared/context/coverage-settings.js';
import { verifyCoverage, SNAPSHOT_AGE, MAX_FILTER_BYTES } from '../shared/context/coverage-filter.js';
import { coverageUrl } from '../shared/context/coverage-url.js';

const ALARM = 'xray-coverage-hourly';
const now = () => Math.floor(Date.now() / 1000);

async function download(fetchFn, url, max) {
    const res = await fetchFn(url, {
        credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
        cache: 'no-store', signal: AbortSignal.timeout(10000)
    });
    if (res.status !== 200 || res.redirected || Number(res.headers.get('content-length')) > max) {
        await res.body?.cancel();
        throw new Error('Coverage request failed');
    }
    const stream = res.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
        const { done, value } = await stream.read();
        if (done) break;
        size += value.byteLength;
        if (size > max) {
            await stream.cancel();
            throw new Error('Coverage response too large');
        }
        chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
}

function base64(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 16384) out += String.fromCharCode(...bytes.subarray(i, i + 16384));
    return btoa(out);
}

function bucketMatch(rows, hash) {
    if (!Array.isArray(rows) || rows.length > 2048) return null;
    const hits = rows.filter(r => r?.fullHashPrefix12 === hash);
    if (hits.length !== 1) return null;
    const { authorCount, countsByFamily } = hits[0];
    if (!Number.isSafeInteger(authorCount) || authorCount < 1 || !countsByFamily ||
        typeof countsByFamily !== 'object' || Array.isArray(countsByFamily)) return null;
    const counts = Object.values(countsByFamily);
    if (!counts.every(n => Number.isSafeInteger(n) && n > 0) || counts.reduce((a, b) => a + b, 0) < authorCount) return null;
    return { authorCount };
}

export function createCoverageClient(store = Storage, fetchFn = (...args) => fetch(...args)) {
    let checked = null;
    const config = async () => coverageSettings(await store.getStrict(COVERAGE_CONFIG));
    const same = (a, b) => a?.origin === b?.origin && a?.mode === b?.mode && a?.pin === b?.pin;
    const parse = bytes => JSON.parse(new TextDecoder().decode(bytes));

    async function cached(settings) {
        if (same(checked, settings) && checked.filter.issued + SNAPSHOT_AGE > now()) return checked.filter;
        const saved = await store.getStrict(COVERAGE_SNAPSHOT);
        if (!same(saved, settings) || typeof saved?.data !== 'string' || saved.data.length > MAX_FILTER_BYTES * 2) return null;
        const bytes = Uint8Array.from(atob(saved.data), c => c.charCodeAt(0));
        const filter = await verifyCoverage(bytes, settings.pin);
        checked = { ...settings, filter };
        return filter;
    }

    async function refresh() {
        const settings = await config();
        if (settings?.mode !== 'offline') {
            checked = null;
            await store.delete(COVERAGE_SNAPSHOT);
            await store.delete(COVERAGE_STATUS);
            return;
        }
        try {
            const bytes = await download(fetchFn, settings.origin + '/v1/filter.gcs', MAX_FILTER_BYTES);
            const filter = await verifyCoverage(bytes, settings.pin);
            if (!same(settings, await config())) return;
            const old = await cached(settings).catch(() => null);
            if (old && old.issued > filter.issued) throw new Error('Stale snapshot');
            if (!await store.set(COVERAGE_SNAPSHOT, { ...settings, data: base64(bytes) })) throw new Error('Storage failed');
            checked = { ...settings, filter };
            await store.set(COVERAGE_STATUS, { ...settings, count: filter.count, issued: filter.issued });
        } catch {
            // Keep a still-valid filter from this exact origin and key.
            if (same(settings, await config())) await store.set(COVERAGE_STATUS, { ...settings, failed: true });
        }
    }

    async function check(rawUrl, blocklist) {
        const settings = await config();
        if (!settings || !Array.isArray(blocklist)) return null;
        const url = coverageUrl(rawUrl, blocklist);
        if (!url) return null;
        const hash = (await Crypto.sha256(url)).slice(0, 12);
        let hint;
        if (settings.mode === 'offline') {
            const filter = await cached(settings);
            hint = filter?.has(hash) ? { authorCount: null } : null;
        } else {
            const bytes = await download(fetchFn, settings.origin + '/v1/prefix/' + hash.slice(0, 4), 524288);
            hint = bucketMatch(parse(bytes), hash);
        }
        return hint && same(settings, await config()) ? hint : null;
    }

    // Called only on a separate, disclosed side-panel action. Recheck every
    // signature, including repeats, then reuse the existing graph filters.
    async function readBundle(origin, url) {
        const settings = await config();
        if (!settings || settings.origin !== origin) throw new Error('Indexer changed');
        const data = await download(fetchFn, origin + '/v1/url-bundle?url=' + encodeURIComponent(url), 8 * 1024 * 1024);
        const inputs = parse(data)?.events;
        if (!Array.isArray(inputs) || inputs.length > 256) throw new Error('Invalid bundle');
        const { events, rejected } = await verifyBundle(inputs);
        if (rejected) throw new Error('Invalid event');
        return filter => ({ events: events.filter(e => matches(e, filter)).slice(0, filter.limit) });
    }

    // Conflicting or unreadable settings must not upgrade a hint to an
    // automatic plaintext query, even after a flags restore.
    const allowsLive = async () => (await store.getStrict(COVERAGE_CONFIG)) === null;
    return { config, check, refresh, readBundle, allowsLive };
}

export const coverage = createCoverageClient();

export async function coverageTarget(raw, blocklist) {
    const focus = (await chrome.storage.session.get('overlay_sidepanel_focus')).overlay_sidepanel_focus;
    if (!focus || focus.url !== raw || !Array.isArray(blocklist)) return null;
    const tab = await chrome.tabs.get(focus.tabId);
    if (tab.incognito || tab.url !== raw || !tab.active) return null;
    const url = coverageUrl(raw, blocklist);
    const settings = url && await coverage.config();
    return settings ? { url, origin: settings.origin } : null;
}

export function registerCoverageRefresh() {
    async function schedule() {
        const flags = await loadFlags();
        const enabled = flags.inlineOverlay && flags.networkOverlay && !flags.liveUrlDiscovery;
        const settings = await coverage.config();
        if (enabled && settings?.mode === 'offline') {
            await chrome.alarms.create(ALARM, { periodInMinutes: 60 });
            await coverage.refresh();
        } else {
            await chrome.alarms.clear(ALARM);
            if (settings?.mode !== 'offline') await coverage.refresh();
        }
    }
    const trigger = () => schedule().catch(() => {});
    chrome.runtime.onStartup?.addListener(trigger);
    chrome.runtime.onInstalled.addListener(trigger);
    chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === ALARM) trigger(); });
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && (changes[COVERAGE_CONFIG] || changes['xray:flags'])) trigger();
    });
}
