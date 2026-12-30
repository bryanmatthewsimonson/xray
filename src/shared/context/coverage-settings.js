export const COVERAGE_CONFIG = 'overlay_coverage_config';
export const COVERAGE_STATUS = 'overlay_coverage_status';
export const COVERAGE_SNAPSHOT = 'overlay_coverage_snapshot';

// The destination is chosen in Options. Never honor a host, path or key
// from a web page, event, URL hint, redirect or prefix response.
export function coverageSettings(input) {
    if (!['offline', 'prefix'].includes(input?.mode) || typeof input.origin !== 'string') return null;
    try {
        const raw = input.origin.trim();
        const u = new URL(raw);
        const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
        if (!/^https?:\/\/[^/?#\\@\s]+\/?$/i.test(raw) || u.username || u.password ||
            !(u.protocol === 'https:' || (local && u.protocol === 'http:'))) return null;
        const pin = input.mode === 'offline' ? input.pin : '';
        if (input.mode === 'offline' && (typeof pin !== 'string' || !/^[a-f0-9]{64}$/.test(pin))) return null;
        return { mode: input.mode, origin: u.origin, pin };
    } catch { return null; }
}
