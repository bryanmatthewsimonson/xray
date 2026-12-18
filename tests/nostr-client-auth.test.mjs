// NIP-42 AUTH handshake, CLOSED handling, duplicate OK confirmation, and
// Storage.relays read/write URL resolution tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Crypto } from '../src/shared/crypto.js';

// Scriptable WebSocket stub simulating NIP-42 AUTH challenges, CLOSED frames,
// and OK responses (including duplicate: and auth-required:).
class AuthFakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    static behaviors = new Map();
    static createdCount = new Map();

    constructor(url) {
        this.url = url;
        AuthFakeWebSocket.createdCount.set(url, (AuthFakeWebSocket.createdCount.get(url) || 0) + 1);
        this.readyState = 0;
        this.authenticated = false;
        this.sent = [];
        const cfg = AuthFakeWebSocket.behaviors.get(url) || {};
        this.cfg = cfg;
        setTimeout(() => {
            this.readyState = AuthFakeWebSocket.OPEN;
            if (this.onopen) this.onopen();
            if (cfg.proactiveChallenge) {
                setTimeout(() => {
                    this.onmessage({ data: JSON.stringify(['AUTH', cfg.proactiveChallenge]) });
                }, 5);
            }
        }, 0);
    }

    send(frame) {
        const parsed = JSON.parse(frame);
        this.sent.push(parsed);
        const type = parsed[0];
        if (type === 'AUTH') {
            const ev = parsed[1];
            const expectedChallenge = this.cfg.proactiveChallenge || this.cfg.lazyChallenge;
            const chTag = (ev.tags || []).find((t) => t[0] === 'challenge');
            const relayTag = (ev.tags || []).find((t) => t[0] === 'relay');
            const ok = ev.kind === 22242
                && chTag && chTag[1] === expectedChallenge
                && relayTag && relayTag[1] === this.url
                && !this.cfg.rejectAuth;
            setTimeout(() => {
                if (ok) this.authenticated = true;
                this.onmessage({ data: JSON.stringify(['OK', ev.id, ok, ok ? '' : 'restricted: bad auth']) });
            }, 5);
            return;
        }
        if (type === 'EVENT') {
            const ev = parsed[1];
            setTimeout(() => {
                if (this.cfg.requireAuth && !this.authenticated) {
                    if (this.cfg.lazyChallenge) {
                        this.onmessage({ data: JSON.stringify(['AUTH', this.cfg.lazyChallenge]) });
                    }
                    this.onmessage({ data: JSON.stringify(['OK', ev.id, false, 'auth-required: authenticate first']) });
                    return;
                }
                if (this.cfg.duplicateOk) {
                    this.onmessage({ data: JSON.stringify(['OK', ev.id, false, 'duplicate: already have this event']) });
                    return;
                }
                this.onmessage({ data: JSON.stringify(['OK', ev.id, true, '']) });
            }, 5);
            return;
        }
        if (type === 'REQ') {
            const subId = parsed[1];
            setTimeout(() => {
                if (this.cfg.requireAuth && !this.authenticated) {
                    if (this.cfg.lazyChallenge) {
                        this.onmessage({ data: JSON.stringify(['AUTH', this.cfg.lazyChallenge]) });
                    }
                    this.onmessage({ data: JSON.stringify(['CLOSED', subId, 'auth-required: restricted relay']) });
                    return;
                }
                if (this.cfg.closedError) {
                    this.onmessage({ data: JSON.stringify(['CLOSED', subId, this.cfg.closedError]) });
                    return;
                }
                for (const ev of this.cfg.events || []) {
                    this.onmessage({ data: JSON.stringify(['EVENT', subId, ev]) });
                }
                this.onmessage({ data: JSON.stringify(['EOSE', subId]) });
            }, 5);
        }
    }

    close() {
        this.readyState = AuthFakeWebSocket.CLOSED;
        if (this.onclose) this.onclose({ code: 1000 });
    }
}

globalThis.WebSocket = AuthFakeWebSocket;

// Minimal chrome.storage.local stub for Storage.relays tests.
const memStore = {};
globalThis.chrome = {
    storage: {
        local: {
            get(keys, cb) {
                const out = {};
                const list = Array.isArray(keys) ? keys : (typeof keys === 'string' ? [keys] : Object.keys(memStore));
                for (const k of list) if (k in memStore) out[k] = memStore[k];
                cb(out);
            },
            set(obj, cb) { Object.assign(memStore, obj); if (cb) cb(); },
            remove(keys, cb) {
                for (const k of (Array.isArray(keys) ? keys : [keys])) delete memStore[k];
                if (cb) cb();
            }
        }
    }
};

const { NostrClient } = await import('../src/shared/nostr-client.js');
const { Storage } = await import('../src/shared/storage.js');
const { EventBuilder } = await import('../src/shared/event-builder.js');

const priv = Crypto.generatePrivateKey();
const pubkey = Crypto.getPublicKey(priv);

function installSigner() {
    NostrClient.setAuthSigner(async (relayUrl, challenge) => {
        const unsigned = EventBuilder.buildAuthEvent(relayUrl, challenge, pubkey);
        return await Crypto.signEvent(unsigned, priv);
    });
}

async function makeSigned(content) {
    return await Crypto.signEvent({ kind: 1, pubkey, created_at: 1700000000, tags: [], content }, priv);
}

test('NIP-42: publishToRelays completes lazy AUTH challenge and retries EVENT once', async () => {
    NostrClient.closeAll();
    installSigner();
    const url = 'wss://auth.relay.example/pub';
    AuthFakeWebSocket.behaviors.set(url, { requireAuth: true, lazyChallenge: 'chal-pub-1' });

    const ev = await makeSigned('needs auth to publish');
    const res = await NostrClient.publishToRelays([url], ev);
    assert.equal(res.confirmed, 1);
    assert.equal(res.failed, 0);
    assert.equal(NostrClient.getAuthStatus(url).status, 'authenticated');
    NostrClient.closeAll();
});

test('NIP-42: queryRelays completes AUTH on CLOSED auth-required and retries REQ', async () => {
    NostrClient.closeAll();
    installSigner();
    const url = 'wss://auth.relay.example/query';
    const ev = await makeSigned('private relay content');
    AuthFakeWebSocket.behaviors.set(url, { requireAuth: true, lazyChallenge: 'chal-q-1', events: [ev] });

    const out = await NostrClient.queryRelays([url], { kinds: [1] }, 3000);
    assert.equal(out.events.length, 1);
    assert.equal(out.events[0].id, ev.id);
    assert.equal(out.byRelay[url].failed, undefined);
    assert.equal(NostrClient.getAuthStatus(url).status, 'authenticated');
    NostrClient.closeAll();
});

test('NIP-42: non-auth CLOSED resolves promptly and marks relay failed', async () => {
    NostrClient.closeAll();
    const url = 'wss://closed.relay.example/err';
    AuthFakeWebSocket.behaviors.set(url, { closedError: 'restricted: banned' });

    const started = Date.now();
    const out = await NostrClient.queryRelays([url], { kinds: [1] }, 4000);
    assert.ok(Date.now() - started < 2000, 'resolved promptly on CLOSED');
    assert.equal(out.events.length, 0);
    assert.equal(out.byRelay[url].failed, true);
    assert.match(out.byRelay[url].error, /banned/);
    NostrClient.closeAll();
});

test('OK false duplicate: is treated as confirmed success', async () => {
    NostrClient.closeAll();
    const url = 'wss://dup.relay.example/ok';
    AuthFakeWebSocket.behaviors.set(url, { duplicateOk: true });

    const ev = await makeSigned('already stored');
    const res = await NostrClient.publishToRelays([url], ev);
    assert.equal(res.confirmed, 1);
    assert.equal(res.successful, 1);
    assert.equal(res.failed, 0);
    assert.equal(res.results[0].duplicate, true);
    NostrClient.closeAll();
});

test('Storage.relays.getReadUrls and getWriteUrls honor read/write/enabled flags', async () => {
    await Storage.relays.set([
        { url: 'wss://read-only.example', read: true, write: false, enabled: true },
        { url: 'wss://write-only.example', read: false, write: true, enabled: true },
        { url: 'wss://both.example', read: true, write: true, enabled: true },
        { url: 'wss://disabled.example', read: true, write: true, enabled: false }
    ]);
    const reads = await Storage.relays.getReadUrls();
    const writes = await Storage.relays.getWriteUrls();
    assert.deepEqual(reads, ['wss://read-only.example', 'wss://both.example']);
    assert.deepEqual(writes, ['wss://write-only.example', 'wss://both.example']);
});

test('NIP-42: 6 concurrent publishes on a fresh socket share ONE WebSocket and ONE AUTH handshake', async () => {
    NostrClient.closeAll();
    installSigner();
    const url = 'wss://concurrent.relay.example/pub';
    AuthFakeWebSocket.createdCount.delete(url);
    AuthFakeWebSocket.behaviors.set(url, { requireAuth: true, lazyChallenge: 'chal-concurrent-1' });

    const events = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => makeSigned(`parallel-${i}`)));
    const results = await Promise.all(events.map((ev) => NostrClient.publishToRelays([url], ev)));

    assert.equal(AuthFakeWebSocket.createdCount.get(url), 1, 'should open exactly one WebSocket');
    for (const r of results) {
        assert.equal(r.confirmed, 1);
        assert.equal(r.failed, 0);
    }
    assert.equal(NostrClient.getAuthStatus(url).status, 'authenticated');
    NostrClient.closeAll();
});
