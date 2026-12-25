// WebSocket relay client. Ported from the userscript. The sockets live
// in the SERVICE WORKER's pool (reached via the xray:relay:* messages)
// and in extension pages that import NostrClient directly (sidepanel
// entity-sync, network) — never the content script, whose page CSP can
// block relay connections. Connections are short-lived (open, publish/
// query, close); the SW pool re-opens on wake, so MV3 suspension costs
// a reconnect, not correctness. (Header corrected in 29.1 per
// EVENT_STORE_DESIGN §3.3's parenthetical.)

import { Utils } from './utils.js';
import { CONFIG } from './config.js';
import { firstValidEvent } from './nostr-events.js';

export const NostrClient = {
  IDLE_SOCKET_MS: 45000,
  connections: new Map(),
  connectingPromises: new Map(),
  idleTimers: new Map(),
  subscriptions: new Map(),
  messageQueue: [],
  pendingPublishes: new Map(),
  // NIP-42 authentication state: per-relay handshake tracking and an
  // injected signer callback `async (relayUrl, challenge) => signedEvent|null`.
  authSigner: null,
  authStates: new Map(),
  pendingAuths: new Map(),

  clearIdleTimer: (url) => {
    const t = NostrClient.idleTimers.get(url);
    if (t) {
      clearTimeout(t);
      NostrClient.idleTimers.delete(url);
    }
  },

  isRelayBusy: (url) => {
    const prefix = `${url}:`;
    for (const key of NostrClient.pendingPublishes.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    for (const key of NostrClient.pendingAuths.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    if (NostrClient.authStates.get(url)?.status === 'authenticating') return true;
    for (const sub of NostrClient.subscriptions.values()) {
      if (!sub || !sub.relays || sub.relays.has(url)) return true;
    }
    return false;
  },

  scheduleIdleClose: (url) => {
    NostrClient.clearIdleTimer(url);
    const ws = NostrClient.connections.get(url);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const delay = NostrClient.IDLE_SOCKET_MS;
    if (!Number.isFinite(delay) || delay <= 0) return;
    const t = setTimeout(() => {
      NostrClient.idleTimers.delete(url);
      const current = NostrClient.connections.get(url);
      if (!current || current !== ws || current.readyState !== WebSocket.OPEN) return;
      if (NostrClient.isRelayBusy(url)) {
        NostrClient.scheduleIdleClose(url);
        return;
      }
      Utils.log('Closing idle relay connection:', url);
      try { current.close(1000, 'idle'); } catch (_) { try { current.close(); } catch (__) {} }
      if (NostrClient.connections.get(url) === current) {
        NostrClient.connections.delete(url);
        NostrClient.authStates.delete(url);
      }
    }, delay);
    if (t && typeof t.unref === 'function') t.unref();
    NostrClient.idleTimers.set(url, t);
  },

  setAuthSigner: (fn) => {
    NostrClient.authSigner = typeof fn === 'function' ? fn : null;
  },

  getAuthStatus: (url) => {
    const st = NostrClient.authStates.get(url);
    return st ? { status: st.status, error: st.error || null } : { status: 'none', error: null };
  },

  authenticateRelay: (url, challenge, targetWs = null) => {
    if (!challenge || typeof challenge !== 'string') return Promise.resolve({ ok: false, error: 'missing challenge' });
    const existing = NostrClient.authStates.get(url);
    if (existing && existing.challenge === challenge && existing.promise) {
      return existing.promise;
    }
    const state = { challenge, status: 'authenticating', promise: null, eventId: null, error: null };
    NostrClient.authStates.set(url, state);

    const promise = (async () => {
      if (!NostrClient.authSigner) {
        state.status = 'failed';
        state.error = 'no auth signer configured';
        return { ok: false, error: state.error };
      }
      let signed;
      try {
        signed = await NostrClient.authSigner(url, challenge);
      } catch (err) {
        state.status = 'failed';
        state.error = (err && err.message) || String(err);
        return { ok: false, error: state.error };
      }
      if (!signed || !signed.id || !signed.sig || signed.kind !== 22242) {
        state.status = 'failed';
        state.error = 'auth signer did not return a signed kind-22242 event';
        return { ok: false, error: state.error };
      }
      const ws = targetWs || NostrClient.connections.get(url);
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        state.status = 'failed';
        state.error = 'relay socket closed before AUTH send';
        return { ok: false, error: state.error };
      }
      state.eventId = signed.id;
      const key = `${url}:${signed.id}`;
      return await new Promise((resolve) => {
        const timeout = setTimeout(() => {
          if (NostrClient.pendingAuths.has(key)) {
            NostrClient.pendingAuths.delete(key);
            state.status = 'failed';
            state.error = 'NIP-42 AUTH timed out';
            resolve({ ok: false, error: state.error });
          }
        }, 5000);
        NostrClient.pendingAuths.set(key, {
          resolve: (res) => {
            clearTimeout(timeout);
            state.status = res.ok ? 'authenticated' : 'failed';
            state.error = res.ok ? null : (res.error || 'AUTH rejected');
            resolve(res);
          }
        });
        try {
          ws.send(JSON.stringify(['AUTH', signed]));
        } catch (err) {
          clearTimeout(timeout);
          NostrClient.pendingAuths.delete(key);
          state.status = 'failed';
          state.error = (err && err.message) || String(err);
          resolve({ ok: false, error: state.error });
        }
      });
    })();

    state.promise = promise;
    return promise;
  },

  ensureAuthenticated: async (url, waitChallengeMs = 400) => {
    let st = NostrClient.authStates.get(url);
    if (st && st.status === 'authenticated') return { ok: true };
    if (st && st.promise) return await st.promise;
    // Some relays emit OK/CLOSED `auth-required:` immediately before
    // sending their `["AUTH", challenge]` frame; give a brief window for
    // the challenge frame to land before giving up.
    if (waitChallengeMs > 0) {
      const deadline = Date.now() + waitChallengeMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
        st = NostrClient.authStates.get(url);
        if (st && st.status === 'authenticated') return { ok: true };
        if (st && st.promise) return await st.promise;
      }
    }
    return { ok: false, error: 'no AUTH challenge received from relay' };
  },

  connectToRelay: (url) => {
    if (NostrClient.connections.has(url)) {
      const existing = NostrClient.connections.get(url);
      if (existing.readyState === WebSocket.OPEN) {
        Utils.log('Reusing existing connection to:', url);
        NostrClient.scheduleIdleClose(url);
        return Promise.resolve(existing);
      }
      Utils.log('Closing stale connection to:', url);
      NostrClient.clearIdleTimer(url);
      try { existing.close(); } catch (_) {}
      NostrClient.connections.delete(url);
    }

    // Deduplicate concurrent connection attempts to the same relay so
    // parallel workers share ONE WebSocket and ONE NIP-42 AUTH handshake
    // instead of opening competing sockets that clobber each other.
    const inFlight = NostrClient.connectingPromises.get(url);
    if (inFlight) return inFlight;

    const promise = new Promise((resolve, reject) => {
      Utils.log('Connecting to relay:', url);

      let ws;
      try { ws = new WebSocket(url); }
      catch (e) {
        NostrClient.connectingPromises.delete(url);
        Utils.error('Failed to create WebSocket:', url, e);
        reject(new Error('Failed to create WebSocket: ' + e.message));
        return;
      }

      let settled = false;
      const connectionTimeout = setTimeout(() => {
        if (!settled && ws.readyState !== WebSocket.OPEN) {
          settled = true;
          NostrClient.connectingPromises.delete(url);
          Utils.log('Connection timeout for:', url);
          try { ws.close(); } catch (_) {}
          reject(new Error('Connection timeout'));
        }
      }, 10000);

      ws.onopen = () => {
        clearTimeout(connectionTimeout);
        NostrClient.connectingPromises.delete(url);
        Utils.log('Connected to relay:', url);
        NostrClient.connections.set(url, ws);
        NostrClient.scheduleIdleClose(url);
        if (!settled) { settled = true; resolve(ws); }
      };

      ws.onerror = (error) => {
        clearTimeout(connectionTimeout);
        NostrClient.connectingPromises.delete(url);
        Utils.error('Relay connection error:', url, error);
        if (NostrClient.connections.get(url) === ws) {
          NostrClient.clearIdleTimer(url);
          NostrClient.connections.delete(url);
          NostrClient.authStates.delete(url);
        }
        if (!settled) { settled = true; reject(new Error('Connection error')); }
      };

      ws.onclose = (event) => {
        clearTimeout(connectionTimeout);
        NostrClient.connectingPromises.delete(url);
        Utils.log('Relay connection closed:', url, 'code:', event.code);
        if (NostrClient.connections.get(url) === ws) {
          NostrClient.clearIdleTimer(url);
          NostrClient.connections.delete(url);
          NostrClient.authStates.delete(url);
          // Reject any publishes and AUTH handshakes awaiting OK on this closed socket.
          const prefix = `${url}:`;
          for (const [key, pending] of [...NostrClient.pendingPublishes.entries()]) {
            if (!key.startsWith(prefix)) continue;
            clearTimeout(pending.timeout);
            NostrClient.pendingPublishes.delete(key);
            pending.reject(new Error(`Relay connection closed (code ${event.code || 1006})`));
          }
          for (const [key, pendingAuth] of [...NostrClient.pendingAuths.entries()]) {
            if (!key.startsWith(prefix)) continue;
            NostrClient.pendingAuths.delete(key);
            pendingAuth.resolve({ ok: false, error: `Relay connection closed (code ${event.code || 1006})` });
          }
        }
        if (!settled) { settled = true; reject(new Error(`Connection closed (code ${event.code || 1006})`)); }
      };

      ws.onmessage = (msg) => NostrClient.handleMessage(url, msg, ws);
    });

    NostrClient.connectingPromises.set(url, promise);
    return promise;
  },

  handleMessage: (url, msg, sourceWs = null) => {
    try {
      Utils.log('Received message from relay:', url, msg.data);
      const data = JSON.parse(msg.data);
      const [type, ...rest] = data;

      switch (type) {
        case 'OK': {
          const [eventId, success, message] = rest;
          Utils.log('Event publish result:', { url, eventId, success, message });
          const authKey = `${url}:${eventId}`;
          const pendingAuth = NostrClient.pendingAuths.get(authKey);
          if (pendingAuth) {
            NostrClient.pendingAuths.delete(authKey);
            pendingAuth.resolve({ ok: !!success, error: success ? null : (message || 'AUTH rejected') });
            break;
          }
          NostrClient.resolvePendingPublish(url, eventId, success, message);
          break;
        }
        case 'EVENT': {
          const [subId, event] = rest;
          Utils.log('Received event:', { url, subId, event });
          // Dispatch to any registered subscription handler.
          const sub = NostrClient.subscriptions.get(subId);
          if (sub && typeof sub.onEvent === 'function') sub.onEvent(event, url);
          break;
        }
        case 'EOSE': {
          Utils.log('End of stored events:', { url, subId: rest[0] });
          const sub = NostrClient.subscriptions.get(rest[0]);
          if (sub && typeof sub.onEose === 'function') sub.onEose(url);
          break;
        }
        case 'CLOSED': {
          const [subId, message] = rest;
          Utils.log('Subscription closed by relay:', { url, subId, message });
          const sub = NostrClient.subscriptions.get(subId);
          if (sub && typeof sub.onClosed === 'function') sub.onClosed(url, message || '');
          break;
        }
        case 'NOTICE':
          Utils.log('Relay notice:', { url, message: rest[0] });
          break;
        case 'AUTH': {
          const challenge = rest[0];
          Utils.log('Relay requires auth:', { url });
          if (typeof challenge === 'string' && challenge) {
            NostrClient.authenticateRelay(url, challenge, sourceWs).catch((err) => {
              Utils.log('NIP-42 auth failed for', url, err && err.message);
            });
          }
          break;
        }
        default:
          Utils.log('Unknown message type:', type, rest);
      }
      NostrClient.scheduleIdleClose(url);
    } catch (e) {
      Utils.error('Error parsing relay message:', e, 'raw:', msg.data);
    }
  },

  resolvePendingPublish: (url, eventId, success, message) => {
    const key = `${url}:${eventId}`;
    const pending = NostrClient.pendingPublishes.get(key);
    if (!pending) {
      Utils.log('No pending publish found for:', key);
      return;
    }
    Utils.log('Resolving pending publish:', key, 'success:', success);
    const msgStr = String(message || '');
    // NIP-01 `duplicate:` means the relay already holds this immutable event
    // id — treat as confirmed success (EVENT_STORE_DESIGN §3.3).
    if (success || /^duplicate:/i.test(msgStr)) {
      clearTimeout(pending.timeout);
      NostrClient.pendingPublishes.delete(key);
      pending.resolve({ success: true, eventId, url, duplicate: !success });
      NostrClient.scheduleIdleClose(url);
      return;
    }
    // NIP-42 `auth-required:` (or `restricted:` while AUTH is still in flight)
    // — complete the relay AUTH handshake once and re-send the signed event.
    const authInFlight = NostrClient.authStates.get(url)?.status === 'authenticating';
    const isAuthRejection = /^auth-required:/i.test(msgStr)
      || (/^restricted:/i.test(msgStr) && (/auth/i.test(msgStr) || authInFlight));
    if (isAuthRejection && !pending.retriedAfterAuth && pending.event && NostrClient.authSigner) {
      pending.retriedAfterAuth = true;
      clearTimeout(pending.timeout);
      NostrClient.ensureAuthenticated(url).then((authRes) => {
        if (!NostrClient.pendingPublishes.has(key)) return;
        const ws = NostrClient.connections.get(url);
        if (authRes && authRes.ok && ws && ws.readyState === WebSocket.OPEN) {
          pending.timeout = setTimeout(() => {
            if (NostrClient.pendingPublishes.has(key)) {
              NostrClient.pendingPublishes.delete(key);
              pending.resolve({ success: true, eventId, url, assumed: true });
              NostrClient.scheduleIdleClose(url);
            }
          }, 8000);
          try {
            ws.send(JSON.stringify(['EVENT', pending.event]));
            return;
          } catch (err) {
            clearTimeout(pending.timeout);
            NostrClient.pendingPublishes.delete(key);
            pending.reject(err);
            return;
          }
        }
        NostrClient.pendingPublishes.delete(key);
        pending.reject(new Error(msgStr || 'Relay rejected event (auth failed)'));
      }).catch((err) => {
        if (!NostrClient.pendingPublishes.has(key)) return;
        clearTimeout(pending.timeout);
        NostrClient.pendingPublishes.delete(key);
        pending.reject(err);
      });
      return;
    }
    clearTimeout(pending.timeout);
    NostrClient.pendingPublishes.delete(key);
    pending.reject(new Error(msgStr || 'Relay rejected event'));
    NostrClient.scheduleIdleClose(url);
  },

  publishToRelay: (url, event) => {
    return new Promise(async (resolve, reject) => {
      const key = `${url}:${event.id}`;
      Utils.log('Publishing to relay:', url, 'event id:', event.id);

      try {
        const ws = await NostrClient.connectToRelay(url);
        // If an AUTH handshake is already in progress on this socket, wait
        // for it to finish before sending EVENT to avoid a wasted round trip.
        const authSt = NostrClient.authStates.get(url);
        if (authSt && authSt.status === 'authenticating' && authSt.promise) {
          await authSt.promise;
        }
        if (ws.readyState !== WebSocket.OPEN) {
          reject(new Error('Relay connection closed before send (code 1006)'));
          return;
        }

        const timeout = setTimeout(() => {
          if (NostrClient.pendingPublishes.has(key)) {
            Utils.log('Publish timeout for:', key);
            NostrClient.pendingPublishes.delete(key);
            // On timeout, assume success (many relays don't send OK).
            resolve({ success: true, eventId: event.id, url, assumed: true });
            NostrClient.scheduleIdleClose(url);
          }
        }, 8000);

        NostrClient.pendingPublishes.set(key, {
          resolve, reject, timeout, event, retriedAfterAuth: false
        });

        const message = JSON.stringify(['EVENT', event]);
        Utils.log('Sending event to relay:', url);
        try {
          ws.send(message);
        } catch (sendErr) {
          clearTimeout(timeout);
          NostrClient.pendingPublishes.delete(key);
          reject(sendErr);
          return;
        }
        Utils.log('Event sent to relay:', url, event.id);
      } catch (e) {
        Utils.error('Failed to publish to relay:', url, e);
        reject(e);
      }
    });
  },

  publishToRelays: async (relayUrls, event) => {
    Utils.log('Publishing to relays:', relayUrls, 'event:', event.id);
    if (!event.id || !event.pubkey || !event.sig) {
      throw new Error('Event missing required fields (id, pubkey, or sig)');
    }

    const results = await Promise.allSettled(
      relayUrls.map(url => NostrClient.publishToRelay(url, event))
    );

    const successful = results.filter(r => r.status === 'fulfilled').length;
    const failed     = results.filter(r => r.status === 'rejected').length;
    // CONFIRMED = the relay answered OK true. An `assumed` success is a
    // timeout hope, not an acceptance — local publish ledgers must key
    // on this, never on `successful` (JOURNAL 2026-07-10).
    const confirmed  = results.filter(r => r.status === 'fulfilled' && !r.value?.assumed).length;

    Utils.log(`Published to ${successful}/${relayUrls.length} relays (${failed} failed)`);
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        Utils.log(`  ✓ ${relayUrls[i]}`, r.value.assumed ? '(assumed)' : '(confirmed)');
      } else {
        Utils.log(`  ✗ ${relayUrls[i]}:`, r.reason?.message);
      }
    });

    return {
      successful,
      confirmed,
      failed,
      total: relayUrls.length,
      results: results.map((r, i) => ({
        url: relayUrls[i],
        success: r.status === 'fulfilled',
        assumed: r.status === 'fulfilled' ? r.value?.assumed : false,
        duplicate: r.status === 'fulfilled' ? !!r.value?.duplicate : false,
        error: r.status === 'rejected' ? r.reason?.message : null
      }))
    };
  },

  /**
   * One-shot query across a list of relays. Opens a REQ on each,
   * accumulates EVENTs into a de-duplicated array (keyed by event
   * id — pubs to multiple relays produce the same event id), and
   * resolves either when EOSE has fired on every relay or the
   * timeout hits, whichever comes first. Either way the
   * subscription is CLOSEd and the array returned.
   *
   * Not a live subscription — the caller gets a point-in-time
   * snapshot. For live subscriptions we'd build a second method
   * that keeps the subscription open; Phase 5 C5 doesn't need it.
   *
   * @param {string[]} relayUrls
   * @param {object}   filter        a NIP-01 filter object
   * @param {number}   timeoutMs     default 5000
   * @returns {Promise<{events, byRelay, invalid}>}
   */
  queryRelays: async (relayUrls, filter, timeoutMs = 5000) => {
    const subId = 'xr_' + Math.random().toString(36).slice(2, 10);
    const events  = new Map();                            // id → [copies]
    const byRelay = new Map();                            // url → { received, eose }
    const retriedAuth = new Set();                        // urls that already retried REQ after NIP-42 AUTH
    for (const url of relayUrls) byRelay.set(url, { received: 0, eose: false });

    return await new Promise((resolve) => {
      let resolved = false;
      let queryTimeout = null;
      const finish = async () => {
        if (resolved) return;
        resolved = true;
        if (queryTimeout !== null) {
          clearTimeout(queryTimeout);
          queryTimeout = null;
        }
        // Send CLOSE to any relay whose socket is still open.
        for (const [url, ws] of NostrClient.connections) {
          if (ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify(['CLOSE', subId])); } catch (_) {}
          }
        }
        NostrClient.subscriptions.delete(subId);
        for (const url of relayUrls) NostrClient.scheduleIdleClose(url);
        // Verify-on-ingest (KS.1): relays are untrusted input — only
        // BIP-340-valid events reach the caller. Copies of one id are
        // verified in arrival order and the first VALID one wins, so
        // a forged frame that races in reusing a real event's id
        // cannot censor an honest relay's copy. `invalid` counts ids
        // with no valid copy; additive — existing consumers
        // destructure only `events`/`byRelay`.
        const valid = [];
        let dropped = 0;
        for (const copies of events.values()) {
          const ev = await firstValidEvent(copies);
          if (ev) valid.push(ev);
          else dropped++;
        }
        if (dropped > 0) {
          Utils.log('queryRelays: dropped', dropped, 'event id(s) with no signature-valid copy');
        }
        resolve({
          events: valid,
          byRelay: Object.fromEntries(byRelay.entries()),
          invalid: dropped
        });
      };

      const markDone = (url) => {
        const stat = byRelay.get(url);
        if (stat) stat.eose = true;
        if ([...byRelay.values()].every((s) => s.eose)) finish();
      };

      NostrClient.subscriptions.set(subId, {
        relays: new Set(relayUrls),
        onEvent: (event, url) => {
          if (!event || !event.id) return;
          const stat = byRelay.get(url);
          if (stat) stat.received++;
          // Keep a few copies per id (relays may disagree — one may
          // serve a forged frame under a real id). Verification at
          // finish picks the first valid copy; capping bounds memory.
          const copies = events.get(event.id);
          if (!copies) events.set(event.id, [event]);
          else if (copies.length < 3) copies.push(event);
        },
        onEose: (url) => {
          markDone(url);
        },
        onClosed: (url, message) => {
          const msgStr = String(message || '');
          if (/^auth-required:/i.test(msgStr) && !retriedAuth.has(url) && NostrClient.authSigner) {
            retriedAuth.add(url);
            NostrClient.ensureAuthenticated(url).then((authRes) => {
              if (resolved) return;
              const ws = NostrClient.connections.get(url);
              if (authRes && authRes.ok && ws && ws.readyState === WebSocket.OPEN) {
                try {
                  ws.send(JSON.stringify(['REQ', subId, filter]));
                  return;
                } catch (_) { /* fall through to fail */ }
              }
              const stat = byRelay.get(url);
              if (stat) {
                stat.failed = true;
                stat.error = msgStr || 'auth failed';
              }
              markDone(url);
            });
            return;
          }
          const stat = byRelay.get(url);
          if (stat && msgStr) {
            stat.failed = true;
            stat.error = msgStr;
          }
          markDone(url);
        }
      });

      // Kick off the REQ per relay. Relay connection failures shouldn't
      // block the whole query — just mark that relay as 'no data'.
      for (const url of relayUrls) {
        NostrClient.connectToRelay(url)
          .then(async (ws) => {
            const authSt = NostrClient.authStates.get(url);
            if (authSt && authSt.status === 'authenticating' && authSt.promise) {
              await authSt.promise;
            }
            if (resolved) return;
            try { ws.send(JSON.stringify(['REQ', subId, filter])); }
            catch (_) { /* relay closed mid-send */ }
          })
          .catch((err) => {
            Utils.log('queryRelays: connect failed', url, err && err.message);
            // Mark as EOSE so we don't wait on it — but record the
            // failure too (Phase 12.7): a dead relay is otherwise
            // indistinguishable from an empty one ({received:0,
            // eose:true}), and callers like the portal's sync cursor
            // must not treat "unreachable" as "answered with nothing".
            // Additive fields; existing byRelay consumers are unaffected.
            const stat = byRelay.get(url);
            if (stat) {
              stat.eose = true;
              stat.failed = true;
              stat.error = (err && err.message) || 'connect failed';
            }
            if ([...byRelay.values()].every((s) => s.eose)) finish();
          });
      }

      // Hard ceiling regardless of EOSE state.
      if (!resolved) {
        queryTimeout = setTimeout(finish, timeoutMs);
      }
    });
  },

  closeAll: () => {
    for (const t of NostrClient.idleTimers.values()) clearTimeout(t);
    NostrClient.idleTimers.clear();
    for (const pending of NostrClient.pendingPublishes.values()) {
      if (pending && pending.timeout) clearTimeout(pending.timeout);
    }
    for (const [url, ws] of NostrClient.connections) {
      try { ws.close(); } catch (e) { Utils.log('Error closing connection:', url, e); }
    }
    NostrClient.connections.clear();
    NostrClient.connectingPromises.clear();
    NostrClient.pendingPublishes.clear();
    NostrClient.authStates.clear();
    NostrClient.pendingAuths.clear();
  }
};
