import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeClient, COMPANION_PERMISSION } from '../src/shared/native-companion.js';
import { startTranscription, prepareMediaArchive, pingTranscriber } from '../src/shared/transcriber-client.js';
import { deriveCompanionState, localBlockedByHealth } from '../src/shared/companion-status.js';

function mockPort() {
    return {
        sent: [],
        closed: false,
        onDisconnect: { addListener(fn) { this.emit = fn; } },
        onMessage: { addListener(fn) { this.emit = fn; } },
        postMessage(msg) { this.sent.push(msg); },
        disconnect() { this.closed = true; },
        reply(index, body, active = 0) {
            const { id } = this.sent[index];
            const wire = JSON.stringify({ ok: true, body });
            this.onMessage.emit({ id, chunk: wire.slice(0, 9), active, more: true });
            this.onMessage.emit({ id, chunk: wire.slice(9), active, more: false });
        }
    };
}

test('one port multiplexes requests and stays up through the upload authorization window', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ports = [];
    const client = createNativeClient({
        connect: () => { ports.push(mockPort()); return ports.at(-1); },
        idleMs: 10, timeoutMs: 100
    });
    const a = client.request('/jobs/one');
    const b = client.request('/jobs/two');
    assert.equal(ports.length, 1);
    const [port] = ports;
    port.reply(1, { status: 'done', text: '🎤'.repeat(5000) }, 1);
    assert.equal((await b).body.text.length, 10000);
    t.mock.timers.tick(11);
    assert.equal(port.sent.length, 2, 'no idle probe during an outstanding request');
    port.reply(0, { status: 'awaiting_auth' }, 1);
    assert.equal((await a).body.status, 'awaiting_auth');
    t.mock.timers.tick(11);
    assert.equal(port.sent.at(-1).path, '/health');
    assert.equal(port.closed, false);
    port.reply(2, { queue_depth: 1 }, 1);
    const upload = client.request('/media/jobs/one/upload');
    port.reply(3, { status: 'queued' }, 1);
    assert.equal((await upload).body.status, 'queued');
    t.mock.timers.tick(11);
    port.reply(4, { queue_depth: 0 });
    t.mock.timers.tick(11);
    assert.equal(port.closed, true);
    const next = client.request('/health');
    assert.equal(ports.length, 2);
    port.onDisconnect.emit(); // late notification from an earlier session
    ports[1].reply(0, { media_archive: true });
    assert.equal((await next).body.media_archive, true);
    t.mock.timers.tick(11);
});

test('a timeout or a disconnected host settles every waiting caller', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let port;
    const client = createNativeClient({ connect: () => (port = mockPort()), timeoutMs: 100 });
    const calls = [client.request('/health'), client.request('/jobs/id')];
    t.mock.timers.tick(100);
    assert.ok(port.closed);
    for (const call of calls) assert.equal((await call).unreachable, true);
    const failed = client.request('/media/prepare');
    port.onDisconnect.emit();
    assert.match((await failed).error, /install command/);
});

test('opt-in routes archive, standalone and combined cloud jobs through the same host, never HTTP', async t => {
    const port = mockPort();
    const stored = {
        'xray:transcriber:token': 'manual-token',
        'xray:transcriber:deepgram:key': 'cloud-key'
    };
    const old = globalThis.chrome;
    t.after(() => { port.onDisconnect.emit(); globalThis.chrome = old; });
    let connections = 0;
    globalThis.chrome = {
        permissions: { contains: async p => { assert.deepEqual(p, COMPANION_PERMISSION); return true; } },
        runtime: { connectNative(name) {
            assert.equal(name, 'com.xray.companion');
            connections++;
            return port;
        } },
        storage: { local: { get: (_keys, cb) => cb(stored) } }
    };
    let http = 0;
    const fetchFn = () => { http++; throw Error('No HTTP'); };
    const health = { local_available: false, media_archive: true, media_archive_v2: true, request_provider: true };
    port.postMessage = msg => {
        const index = port.sent.push(msg) - 1;
        if (msg.path === '/health') port.reply(index, health);
        else port.reply(index, { job_id: 'example' }, 1);
    };
    const url = 'https://www.youtube.com/watch?v=abc123DEF45';
    assert.equal((await pingTranscriber({ probeAuth: true, fetchFn })).authOk, true);
    assert.equal((await prepareMediaArchive(url, { quality: 'max', fetchFn })).ok, true);
    assert.equal((await startTranscription(url, { provider: 'deepgram', fetchFn })).ok, true);
    assert.equal((await prepareMediaArchive(url, { alsoTranscribe: true, provider: 'deepgram', fetchFn })).ok, true);
    assert.match((await startTranscription(url, { provider: 'local', fetchFn })).error, /--local/);
    assert.equal(connections, 1);
    assert.ok(!JSON.stringify(port.sent).includes('manual-token'));
    assert.deepEqual(port.sent.filter(r => r.path !== '/health').map(r => r.body), [
        { url, quality: 'max' },
        { url, provider: 'deepgram', api_key: 'cloud-key' },
        { url, quality: '720', also_transcribe: true, provider: 'deepgram', api_key: 'cloud-key' }
    ]);
    port.postMessage = () => port.onDisconnect.emit();
    const down = await prepareMediaArchive(url, { fetchFn });
    assert.equal(down.unreachable, true);
    assert.equal(http, 0);
    assert.equal(deriveCompanionState({ resp: down }).state, 'On-demand startup failed');
});

test('base install marks only local transcription unavailable, with the correct setup hint', () => {
    const health = { local_available: false, hf_token: false, request_provider: true };
    assert.equal(localBlockedByHealth(health), true);
    const resp = { ok: true, health, native: true };
    const local = deriveCompanionState({ resp, enginePref: 'local' });
    assert.match(local.steps.join(' '), /--local/);
    assert.doesNotMatch(JSON.stringify(local), /HF_TOKEN/);
    assert.equal(deriveCompanionState({ resp, enginePref: 'deepgram' }).level, 'ok');
});
