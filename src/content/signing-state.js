// Persist the resolved signing state to chrome.storage.local so Options →
// Signing can display an accurate live status. Deduplicated so opening new
// tabs does not hammer chrome.storage.local / onChanged when nothing changed.

import { Utils } from '../shared/utils.js';

const SIGNING_STATE_REFRESH_MS = 10 * 60 * 1000;

export function recordSigningState(method, pubkey = null) {
    try {
        const area = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;
        if (!area) return;
        area.get(['xr_signing_state'], (res) => {
            try {
                const raw = res && res.xr_signing_state;
                const prev = typeof raw === 'string' ? JSON.parse(raw) : (raw && typeof raw === 'object' ? raw : null);
                const now = Date.now();
                if (prev
                    && prev.method === method
                    && (prev.pubkey || null) === (pubkey || null)
                    && typeof prev.detectedAt === 'number'
                    && (now - prev.detectedAt) < SIGNING_STATE_REFRESH_MS) {
                    return;
                }
                const payload = JSON.stringify({ method, pubkey, detectedAt: now });
                area.set({ xr_signing_state: payload });
            } catch (err) {
                Utils.log('Failed to persist signing state:', err && err.message);
            }
        });
    } catch (err) {
        Utils.log('Failed to persist signing state:', err && err.message);
    }
}
