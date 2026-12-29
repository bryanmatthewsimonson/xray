import { isQid } from '../identity/wikidata.js';
import { addressPath } from './lens-links.js';
import { isSafeForLiveDiscovery } from './relay-pull.js';

export function publicSource(value) {
    if (typeof value !== 'string' || /[\p{Cc}\p{Cf}]/u.test(value) || value.length > 2048 || !isSafeForLiveDiscovery(value)) return null;
    const u = new URL(value);
    for (const key of u.searchParams.keys()) {
        if (/token|password|signature|secret|session|auth|api[_-]?key|^key$|^code$/i.test(key)) return null;
    }
    u.hash = '';
    return u.href;
}

export function lensPath({ url, coord, entity }) {
    if (coord) return addressPath(coord);
    if (isQid(entity) || /^[0-9a-f]{64}$/.test(entity)) return 'e/' + entity;
    const source = publicSource(url);
    if (!source) throw new Error('Only public HTTPS sources without access tokens can be shared.');
    return '?url=' + encodeURIComponent(source);
}
