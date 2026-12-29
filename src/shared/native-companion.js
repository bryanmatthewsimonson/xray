// One Native Messaging connection in the background worker for every reader.
// The browser's optional permission doubles as the per-profile transport choice.
// A failed native request must never replay a job or a key over HTTP.
const HOST = 'com.xray.companion';
export const COMPANION_PERMISSION = { permissions: ['nativeMessaging'] };

export async function onDemandEnabled() {
    const api = globalThis.browser || globalThis.chrome;
    if (!api?.permissions?.contains) return false;
    return api.permissions.contains(COMPANION_PERMISSION);
}

const unavailable = () => ({
    ok: false,
    unreachable: true,
    error: 'Could not start the X-Ray companion. Run the install command in Settings → Advanced for this browser, then click Recheck now.'
});

export function createNativeClient({ connect, idleMs = 15000, timeoutMs = 30000 }) {
    const pending = new Map();
    let port = null;
    let sequence = 0;
    let idleTimer;

    function close(failure) {
        clearTimeout(idleTimer);
        const previous = port;
        port = null;
        for (const entry of pending.values()) {
            clearTimeout(entry.timer);
            entry.resolve(failure);
        }
        pending.clear();
        try { previous?.disconnect(); } catch (_) { /* browser already disconnected */ }
    }

    function receive({ id, chunk, more, active }) {
        const entry = pending.get(id);
        if (!entry) return;
        entry.parts.push(chunk);
        if (more) return;
        let result;
        try { result = JSON.parse(entry.parts.join('')); }
        catch (_) {
            close({ ok: false, error: 'Invalid response from the X-Ray companion.' });
            return;
        }
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.resolve(result);
        // The server counts queued, running AND awaiting_auth jobs. If a
        // reader is closed, let the job finish and its result reach disk.
        if (!pending.size) {
            idleTimer = setTimeout(() => {
                if (active > 0) request('/health');
                else close();
            }, idleMs);
        }
    }

    function request(path, body = {}) {
        clearTimeout(idleTimer);
        return new Promise((resolve) => {
            const id = ++sequence;
            const timer = setTimeout(() => {
                close({ ok: false, unreachable: true, error: 'The X-Ray companion stopped responding. Check its installation in Settings → Advanced.' });
            }, timeoutMs);
            pending.set(id, { resolve, timer, parts: [] });
            try {
                if (!port) {
                    const current = connect(HOST);
                    port = current;
                    current.onMessage.addListener((msg) => { if (port === current) receive(msg); });
                    current.onDisconnect.addListener(() => {
                        // Read Chrome's callback-scoped lastError. Firefox uses port.error.
                        void globalThis.chrome?.runtime?.lastError;
                        if (port === current) close(unavailable());
                    });
                }
                port.postMessage({ id, path, body });
            } catch (_) {
                close(unavailable());
            }
        });
    }
    return { request };
}

export const nativeCompanion = createNativeClient({
    connect: (name) => (globalThis.browser || globalThis.chrome).runtime.connectNative(name)
});
