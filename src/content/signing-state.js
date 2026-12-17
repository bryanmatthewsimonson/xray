// Persist the resolved signing state to chrome.storage.local so Options →
// Signing can display an accurate live status.

import { Utils } from '../shared/utils.js';

export function recordSigningState(method, pubkey = null) {
    try {
        const payload = JSON.stringify({
            method,
            pubkey,
            detectedAt: Date.now()
        });
        chrome.storage.local.set({ xr_signing_state: payload });
    } catch (err) {
        Utils.log('Failed to persist signing state:', err && err.message);
    }
}
