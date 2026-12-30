import WebSocket from 'ws';
import { Crypto } from './dist/protocol.js';
import { checkBundle } from './publisher.mjs';

export async function review(bundle, destination) {
    const relay = new URL(destination);
    if (relay.username || relay.password || relay.hash || relay.search
        || !(relay.protocol === 'wss:' || (relay.protocol === 'ws:' && ['127.0.0.1', '[::1]'].includes(relay.hostname)))) {
        throw new Error('Expected wss relay or loopback ws without credentials');
    }
    const events = await checkBundle(bundle);
    const release = { relay: relay.href, events };
    return { ...release, digest: await Crypto.sha256(JSON.stringify(release)) };
}

// Only send the verified, reviewed fields. One outstanding event at a time.
// A refusal or disconnect can leave a partial release. Replaying identical
// signed events is safe, whereas rebuilding would create new event IDs.
export async function publish(bundle, destination, digest) {
    const plan = await review(bundle, destination);
    if (digest !== plan.digest) throw new Error('Review this exact bundle and relay before publishing');
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(plan.relay, { maxPayload: 65536, handshakeTimeout: 10000 });
        let index = 0, timer, done = false;
        function finish(error) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            socket.terminate();
            if (error) reject(new Error(error + ' after ' + index + ' acknowledgements'));
            else resolve(index);
        }
        function send() {
            timer = setTimeout(() => finish('Relay timeout'), 10000);
            socket.send(JSON.stringify(['EVENT', plan.events[index]]));
        }
        socket.on('error', () => finish('Relay error'));
        socket.on('close', () => finish('Relay closed'));
        socket.on('open', send);
        socket.on('message', bytes => {
            if (done) return;
            let msg;
            try { msg = JSON.parse(bytes.toString()); } catch { return; }
            if (!Array.isArray(msg) || msg[0] !== 'OK' || msg[1] !== plan.events[index].id) return;
            if (msg[2] !== true) return finish('Relay refused event');
            clearTimeout(timer);
            if (++index === plan.events.length) finish();
            else send();
        });
    });
}
