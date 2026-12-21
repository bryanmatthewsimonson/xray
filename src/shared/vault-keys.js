// Zero-dependency constants & dirty-notification bus for X-Ray Cloud Vault.
//
// Kept dependency-free so backup.js, archive-cache.js, audit-cache.js,
// event-journal.js, vault-sync.js, and background/vault-handlers.js can all
// share key names and trigger auto-sync debouncing without import cycles.
// PURE: zero DOM references, zero nostr-client.js imports.

export const VAULT_CONFIG_KEY = 'xray:vault:config';
export const VAULT_STATE_KEY = 'xray:vault:state';
export const VAULT_ALARM_PERIODIC = 'xray:vault:periodic';
export const VAULT_ALARM_DEBOUNCE = 'xray:vault:debounce';

export const VAULT_LABEL = 'xray/vault';
export const VAULT_MANIFEST_DTAG = 'xray-vault:manifest';

/** True for device-local vault bookkeeping keys that must never enter backups or sync payloads. */
export function isVaultTransientKey(key) {
    return key === VAULT_STATE_KEY;
}

/** True for any vault-owned storage key (`xray:vault:config` or `xray:vault:state`). */
export function isVaultStorageKey(key) {
    return key === VAULT_CONFIG_KEY || key === VAULT_STATE_KEY;
}

let _localDirtyHook = null;
let _suppressDirty = 0;

/** Register an in-process dirty callback (used by the background service worker). */
export function setLocalVaultDirtyHook(fn) {
    _localDirtyHook = typeof fn === 'function' ? fn : null;
}

/** True while a Vault pull/restore is actively applying remote state. */
export function isVaultDirtySuppressed() {
    return _suppressDirty > 0;
}

/** Temporarily suppress dirty notifications (e.g. while applying a Vault pull/restore). */
export async function withVaultDirtySuppressed(fn) {
    _suppressDirty++;
    try {
        return await fn();
    } finally {
        _suppressDirty = Math.max(0, _suppressDirty - 1);
    }
}

/**
 * Best-effort notification that precious IndexedDB content changed locally.
 * Safe in Node tests, extension pages, and the service worker; never throws.
 */
export function notifyVaultDirty(hint = 'idb') {
    if (_suppressDirty > 0) return;
    if (_localDirtyHook) {
        try { _localDirtyHook(hint); } catch (_) { /* best-effort */ }
        return;
    }
    try {
        const api = (typeof browser !== 'undefined' && browser.runtime && browser.runtime.sendMessage)
            ? browser
            : ((typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) ? chrome : null);
        if (!api) return;
        const ret = api.runtime.sendMessage({ type: 'xray:vault:notifyDirty', hint }, () => {
            // Read lastError so Chromium never logs an unchecked runtime error
            // when no service-worker listener is active (e.g. unit tests).
            try { void api.runtime.lastError; } catch (_) { /* noop */ }
        });
        if (ret && typeof ret.catch === 'function') ret.catch(() => {});
    } catch (_) { /* non-extension or torn-down context */ }
}
