import { publicSource } from './lens-source.js';
import { isSafeForLiveDiscovery } from './relay-pull.js';
import { discoveryUrlKey } from './anchor-resolve.js';
import { resolveUrlIdentityFromUrl, mirrorDiscoverySource } from '../url-identity.js';

// One page, one key. Never issue extra probes for aliases, DOM hints or
// canonical links supplied by the page. Apply policy before and after recovery.
export function coverageUrl(url, blocklist) {
    if (!publicSource(url) || !isSafeForLiveDiscovery(url, blocklist)) return null;
    const cleaned = mirrorDiscoverySource(url);
    const source = resolveUrlIdentityFromUrl(cleaned)?.original || cleaned;
    const key = publicSource(source) && discoveryUrlKey(source);
    return key && isSafeForLiveDiscovery(key, blocklist) ? key : null;
}
