import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    jest
} from 'bun:test';
import { ackFor, dispatchMessagesFor, envelopesFrom, isFragment } from '../../helpers/fragments';
import { createMockBrowser, type MockBrowser } from '../../helpers/mock-browser';
import { ACK_TIMEOUT_MS, MAX_QUEUED_REPLACEMENTS, ReconnectingBridge } from '@/extension/bridge';
import {
    type Envelope,
    FRAGMENT_REASSEMBLY_TIMEOUT_MS,
    FRAGMENT_SLICE_BYTES,
    type Heartbeat,
    type Hello,
    PROTOCOL_VERSION,
    type ToolRequest,
    type ToolResponse
} from '@/shared';

const BACKOFF = [100, 250, 500] as const;

/** Let queued promise continuations run (no timers involved). */
async function flushMicrotasks(): Promise<void> {
    for(let i = 0; i < 10; i++) {
        await Promise.resolve();
    }
}

function buildBridge(
    browser: MockBrowser,
    now: () => number,
    onLongBackoffNeeded?: () => void
): ReconnectingBridge {
    return new ReconnectingBridge({
        hostName:           'com.example.host',
        connectNative:      browser.connectNative,
        reconnectBackoffMs: [...BACKOFF],
        extensionVersion:   '1.2.3',
        userAgent:          'TestAgent/1.0',
        now,
        onLongBackoffNeeded,
    });
}

describe('ReconnectingBridge', () => {
    let browser: MockBrowser;
    let now = 0;

    beforeEach(() => {
        jest.useFakeTimers();
        browser = createMockBrowser();
        now = 0;
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    it('connects, transitions to connected, and sends Hello immediately', () => {
        const bridge = buildBridge(browser, () => now);
        const statuses: string[] = [];
        bridge.onStatus(s => statuses.push(s));
        bridge.connect();

        expect(bridge.getStatus()).toBe('connected');
        expect(statuses).toEqual(['connecting', 'connected']);

        const sent = browser.latestPort().sentEnvelopes();
        expect(sent).toHaveLength(1);
        const hello = sent[0] as Hello;
        expect(hello.kind).toBe('hello');
        expect(hello.v).toBe(PROTOCOL_VERSION);
        expect(hello.extensionVersion).toBe('1.2.3');
        expect(hello.userAgent).toBe('TestAgent/1.0');

        bridge.stop();
    });

    it('sendHeartbeatTick emits a Heartbeat when connected', () => {
        const bridge = buildBridge(browser, () => now);
        bridge.connect();
        // Drop the Hello sent on connect.
        browser.latestPort().sentMessages.length = 0;

        // Advance the logical clock so uptimeMs is non-zero, then
        // simulate an alarm tick by calling sendHeartbeatTick directly.
        const elapsed = 60_000;
        now += elapsed;
        bridge.sendHeartbeatTick();

        const sent = browser.latestPort().sentEnvelopes();
        expect(sent).toHaveLength(1);
        const heartbeat = sent[0] as Heartbeat;
        expect(heartbeat.kind).toBe('heartbeat');
        expect(heartbeat.uptimeMs).toBe(elapsed);

        bridge.stop();
    });

    it('reconnects using setTimeout for the first three backoff indices', () => {
        const bridge = buildBridge(browser, () => now);
        const statuses: string[] = [];
        bridge.onStatus(s => statuses.push(s));
        bridge.connect();

        // Trigger transport drop.
        browser.latestPort()._emitDisconnect();
        expect(bridge.getStatus()).toBe('disconnected');
        expect(browser.ports).toHaveLength(1);

        // First backoff (attempt index 0): 100ms via setTimeout.
        jest.advanceTimersByTime(BACKOFF[0]);
        expect(browser.ports).toHaveLength(2);
        expect(bridge.getStatus()).toBe('connected');

        // Second drop (attempt index 1): 250ms via setTimeout.
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[1]);
        expect(browser.ports).toHaveLength(3);

        // Third drop (attempt index 2): 500ms via setTimeout.
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[2]);
        expect(browser.ports).toHaveLength(4);

        // Each new connection re-emits Hello.
        for(const port of browser.ports) {
            const firstSent = port.sentEnvelopes()[0] as Hello | undefined;
            expect(firstSent?.kind).toBe('hello');
        }

        bridge.stop();
    });

    it('invokes onLongBackoffNeeded at attempt index 3+ instead of scheduling a setTimeout', () => {
        const longBackoffCalls: number[] = [];
        let longBackoffCount = 0;
        const bridge = buildBridge(browser, () => now, () => {
            longBackoffCalls.push(longBackoffCount);
            longBackoffCount += 1;
        });
        bridge.connect();

        // Walk through the three short-backoff indices.
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[0]); // index 0 → port 2

        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[1]); // index 1 → port 3

        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[2]); // index 2 → port 4

        expect(browser.ports).toHaveLength(4);
        expect(longBackoffCalls).toHaveLength(0);

        // Fourth disconnect — attempt index 3 ≥ LONG_BACKOFF_THRESHOLD.
        // Should NOT schedule a new setTimeout; should invoke the callback.
        browser.latestPort()._emitDisconnect();
        expect(bridge.getStatus()).toBe('disconnected');

        // Drain all pending timers — no 5th port should appear via setTimeout.
        jest.advanceTimersByTime(10_000);
        expect(browser.ports).toHaveLength(4);
        expect(longBackoffCalls).toHaveLength(1);

        // Simulate the alarm firing: bridge.connect() picks up from alarm.
        bridge.connect();
        expect(browser.ports).toHaveLength(5);
        expect(bridge.getStatus()).toBe('connected');

        bridge.stop();
    });

    it('forwards inbound envelopes to onMessage subscribers', () => {
        const bridge = buildBridge(browser, () => now);
        const seen: Envelope[] = [];
        bridge.onMessage(env => seen.push(env));
        bridge.connect();

        const req: ToolRequest = {
            v:       PROTOCOL_VERSION,
            id:      '00000000-0000-4000-8000-000000000000',
            kind:    'tool_request',
            mcpUuid: 'A1B2C3D4E5F6',
            tool:    'navigate',
            params:  { url: 'https://example.com', tabId: 1 },
        };
        browser.latestPort()._deliverEnvelope(req);

        expect(seen).toEqual([req]);
        bridge.stop();
    });

    it('reassembles a message whose fragments span a reconnect', () => {
        const bridge = buildBridge(browser, () => now);
        const seen: Envelope[] = [];
        bridge.onMessage(env => seen.push(env));
        bridge.connect();
        const req: ToolRequest = {
            v:       PROTOCOL_VERSION,
            id:      'span',
            kind:    'tool_request',
            mcpUuid: 'A1B2C3D4E5F6',
            tool:    'navigate',
            params:  { url: 'https://example.com/€', tabId: 1 },
        };
        const messages = dispatchMessagesFor(req, 16);
        const half = Math.floor(messages.length / 2);
        for(const m of messages.slice(0, half)) {
            browser.latestPort()._emitMessage(m);
        }
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[0]);
        for(const m of messages.slice(half)) {
            browser.latestPort()._emitMessage(m);
        }
        expect(seen).toEqual([req]);
        bridge.stop();
    });

    it('drops an incomplete inbound message after the reassembly timeout', () => {
        const bridge = buildBridge(browser, () => now);
        const seen: Envelope[] = [];
        bridge.onMessage(env => seen.push(env));
        bridge.connect();
        const req: ToolRequest = {
            v:       PROTOCOL_VERSION,
            id:      'late',
            kind:    'tool_request',
            mcpUuid: 'A1B2C3D4E5F6',
            tool:    'navigate',
            params:  { url: 'https://example.com/', tabId: 1 },
        };
        const messages = dispatchMessagesFor(req, 16);
        const [first, ...rest] = messages;
        browser.latestPort()._emitMessage(first);
        now += FRAGMENT_REASSEMBLY_TIMEOUT_MS;
        jest.advanceTimersByTime(FRAGMENT_REASSEMBLY_TIMEOUT_MS);
        for(const m of rest) {
            browser.latestPort()._emitMessage(m);
        }
        expect(seen).toEqual([]);
        bridge.stop();
    });

    it('sends a large tool_response as acked fragments that reassemble intact', async () => {
        const bridge = buildBridge(browser, () => now);
        bridge.connect();
        const shots = Array.from({ length: 4 }, (_, i) => ({ dataUrl: `data:image/png;base64,${'A'.repeat(5 * 1024 * 1024 + i)}` }));
        const response: ToolResponse = {
            v:       PROTOCOL_VERSION,
            id:      'big',
            kind:    'tool_response',
            mcpUuid: 'A1B2C3D4E5F6',
            ok:      true,
            result:  { results: shots },
        };
        const port = browser.latestPort();
        port.sentMessages.length = 0;
        await bridge.postMessage(response);
        const fragments = port.sentMessages.filter(isFragment);
        expect(fragments.length).toBeGreaterThan(32);
        expect(fragments.every(f => f.mcpUuid === 'A1B2C3D4E5F6' && atob(f.data).length <= FRAGMENT_SLICE_BYTES)).toBe(true);
        expect(port.sentEnvelopes().at(-1)).toEqual(response);
        bridge.stop();
    });

    it('a refused fragment stops the send and sends an error tool_response for the request', async () => {
        const manual = createMockBrowser({ autoAck: false });
        const bridge = buildBridge(manual, () => now);
        bridge.connect();
        const port = manual.latestPort();
        const response: ToolResponse = {
            v:       PROTOCOL_VERSION,
            id:      'req-9',
            kind:    'tool_response',
            mcpUuid: 'A1B2C3D4E5F6',
            ok:      true,
            result:  { text: 'x'.repeat(FRAGMENT_SLICE_BYTES * 2) },
        };
        port.sentMessages.length = 0;
        const sending = bridge.postMessage(response);
        const first = port.sentMessages.find(isFragment);
        if(first === undefined) {
            throw new RangeError('nothing sent');
        }
        port._emitMessage(ackFor(first, { code: 'browser_unavailable', message: 'mailbox gone' }));
        await flushMicrotasks();
        // The replacement error response goes out right away (one fragment).
        const replacement = port.sentMessages.at(-1);
        if(!isFragment(replacement)) {
            throw new RangeError('no replacement fragment');
        }
        port._emitMessage(ackFor(replacement));
        await sending;
        const fragmentsOfFirst = port.sentMessages.filter(m => isFragment(m) && m.id === first.id);
        expect(fragmentsOfFirst).toHaveLength(1);
        const envelopes = envelopesFrom([replacement]);
        expect(envelopes).toHaveLength(1);
        expect(envelopes[0]).toMatchObject({ id: 'req-9', kind: 'tool_response', ok: false, error: { code: 'internal_error' } });
        bridge.stop();
    });

    it('a response over the ceiling is not sent; an error tool_response goes instead', async () => {
        const bridge = new ReconnectingBridge({
            hostName:           'com.example.host',
            connectNative:      browser.connectNative,
            reconnectBackoffMs: [...BACKOFF],
            extensionVersion:   '1.2.3',
            userAgent:          'TestAgent/1.0',
            now:                () => now,
            messageCeiling:     1000,
        });
        bridge.connect();
        const port = browser.latestPort();
        port.sentMessages.length = 0;
        await bridge.postMessage({
            v:       PROTOCOL_VERSION,
            id:      'huge',
            kind:    'tool_response',
            mcpUuid: 'A1B2C3D4E5F6',
            ok:      true,
            result:  'y'.repeat(2000),
        });
        const sent = port.sentEnvelopes();
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ id: 'huge', ok: false, error: { code: 'internal_error' } });
        expect(JSON.stringify(sent[0])).toContain('safety ceiling');
        bridge.stop();
    });

    it('a disconnect mid-send fails the pending ack at once and sends the replacement after the next connect\'s hello', async () => {
        const manual = createMockBrowser({ autoAck: false });
        const bridge = buildBridge(manual, () => now);
        bridge.connect();
        const port = manual.latestPort();
        const settled = jest.fn();
        const response: ToolResponse = {
            v:       PROTOCOL_VERSION,
            id:      'req-10',
            kind:    'tool_response',
            mcpUuid: 'A1B2C3D4E5F6',
            ok:      true,
            result:  null,
        };
        const sending = bridge.postMessage(response).then(settled);
        port._emitDisconnect();
        await sending;
        expect(settled).toHaveBeenCalledTimes(1);
        // Nothing more on the dead port: only the hello and the original.
        expect(port.sentMessages.filter(isFragment)).toHaveLength(2);

        // Reconnect: the hello goes first; once it is acked the replacement follows.
        jest.advanceTimersByTime(BACKOFF[0]);
        const next = manual.latestPort();
        expect(next).not.toBe(port);
        const [hello, ...rest] = next.sentMessages.filter(isFragment);
        if(hello === undefined) {
            throw new RangeError('no hello on the new port');
        }
        expect(rest).toHaveLength(0);
        expect(envelopesFrom([hello])[0]?.kind).toBe('hello');
        next._emitMessage(ackFor(hello));
        await flushMicrotasks();
        const replacement = next.sentMessages.filter(isFragment).at(1);
        if(replacement === undefined) {
            throw new RangeError('no replacement after the hello');
        }
        expect(envelopesFrom([replacement])[0]).toMatchObject({ id: 'req-10', kind: 'tool_response', ok: false, error: { code: 'internal_error' } });
        next._emitMessage(ackFor(replacement));
        await flushMicrotasks();
        bridge.stop();
    });

    it('a stale port\'s hello settling after a newer port opened does not flush onto the newer port before its hello', async () => {
        const manual = createMockBrowser({ autoAck: false });
        const bridge = buildBridge(manual, () => now);
        bridge.connect();
        const stale = manual.latestPort();
        // The stale port drops with its hello unacked; a replacement is
        // queued and a newer port opens, all before the stale hello's
        // settlement (a microtask) has run.
        stale._emitDisconnect();
        void bridge.postMessage({
            v:       PROTOCOL_VERSION,
            id:      'req-stale',
            kind:    'tool_response',
            mcpUuid: 'A1B2C3D4E5F6',
            ok:      true,
            result:  null,
        });
        bridge.connect();
        const next = manual.latestPort();
        expect(next).not.toBe(stale);
        await flushMicrotasks();

        // Only the newer port's hello is out: the stale hello's settlement
        // flushed nothing.
        const [hello, ...early] = next.sentMessages.filter(isFragment);
        if(hello === undefined) {
            throw new RangeError('no hello on the new port');
        }
        expect(envelopesFrom([hello])[0]?.kind).toBe('hello');
        expect(early).toHaveLength(0);

        // Once that hello is acked, the replacement follows.
        next._emitMessage(ackFor(hello));
        await flushMicrotasks();
        const after = next.sentMessages.filter(isFragment);
        expect(after).toHaveLength(2);
        const replacement = after[1];
        if(replacement === undefined) {
            throw new RangeError('no replacement after the hello');
        }
        expect(envelopesFrom([replacement])[0]).toMatchObject({ id: 'req-stale', kind: 'tool_response', ok: false });
        next._emitMessage(ackFor(replacement));
        await flushMicrotasks();
        bridge.stop();
    });

    it('a response posted while disconnected is replaced after the next connect, and the queue is bounded', async () => {
        const bridge = buildBridge(browser, () => now);
        bridge.connect();
        browser.latestPort()._emitDisconnect();
        for(let i = 0; i < MAX_QUEUED_REPLACEMENTS + 3; i++) {
            await bridge.postMessage({
                v:       PROTOCOL_VERSION,
                id:      `lost-${i.toString()}`,
                kind:    'tool_response',
                mcpUuid: 'A1B2C3D4E5F6',
                ok:      true,
                result:  null,
            });
        }
        jest.advanceTimersByTime(BACKOFF[0]);
        await flushMicrotasks();
        const envelopes = browser.latestPort().sentEnvelopes();
        expect(envelopes[0]?.kind).toBe('hello');
        const ids = envelopes.slice(1).map(e => e.id);
        expect(ids).toHaveLength(MAX_QUEUED_REPLACEMENTS);
        expect(ids[0]).toBe('lost-3');
        expect(envelopes.slice(1).every(e => e.kind === 'tool_response' && !e.ok)).toBe(true);
        bridge.stop();
    });

    it('an ack is matched by fragment id AND seq, so a duplicate ack cannot release the next fragment', async () => {
        const manual = createMockBrowser({ autoAck: false });
        const bridge = buildBridge(manual, () => now);
        bridge.connect();
        const port = manual.latestPort();
        port.sentMessages.length = 0;
        const response: ToolResponse = {
            v:       PROTOCOL_VERSION,
            id:      'req-12',
            kind:    'tool_response',
            mcpUuid: 'A1B2C3D4E5F6',
            ok:      true,
            result:  { text: 'z'.repeat(FRAGMENT_SLICE_BYTES * 2) },
        };
        const sending = bridge.postMessage(response);
        const first = port.sentMessages.find(isFragment);
        if(first === undefined) {
            throw new RangeError('nothing sent');
        }
        port._emitMessage(ackFor(first));
        await flushMicrotasks();
        const second = port.sentMessages.filter(isFragment).at(1);
        if(second === undefined) {
            throw new RangeError('second fragment not sent');
        }
        expect(second.seq).toBe(1);
        // A late duplicate of seq 0's ack must not resolve seq 1's wait.
        port._emitMessage(ackFor(first));
        await flushMicrotasks();
        expect(port.sentMessages.filter(isFragment)).toHaveLength(2);
        port._emitMessage(ackFor(second));
        await flushMicrotasks();
        for(const fragment of port.sentMessages.filter(isFragment).slice(2)) {
            port._emitMessage(ackFor(fragment));
            await flushMicrotasks();
        }
        await sending;
        expect(port.sentEnvelopes().at(-1)).toEqual(response);
        bridge.stop();
    });

    it('an unacked fragment times out and the response is replaced', async () => {
        const manual = createMockBrowser({ autoAck: false });
        const bridge = buildBridge(manual, () => now);
        bridge.connect();
        const port = manual.latestPort();
        port.sentMessages.length = 0;
        const response: ToolResponse = {
            v:       PROTOCOL_VERSION,
            id:      'req-11',
            kind:    'tool_response',
            mcpUuid: 'A1B2C3D4E5F6',
            ok:      true,
            result:  null,
        };
        const sending = bridge.postMessage(response);
        jest.advanceTimersByTime(ACK_TIMEOUT_MS);
        await flushMicrotasks();
        const replacement = port.sentMessages.at(-1);
        if(!isFragment(replacement)) {
            throw new RangeError('no replacement fragment');
        }
        port._emitMessage(ackFor(replacement));
        await sending;
        expect(envelopesFrom([replacement])[0]).toMatchObject({ id: 'req-11', ok: false, error: { code: 'internal_error' } });
        bridge.stop();
    });

    it('stop() is idempotent and cancels pending reconnect timers', () => {
        const bridge = buildBridge(browser, () => now);
        bridge.connect();
        browser.latestPort()._emitDisconnect();

        // Pending reconnect scheduled. stop() should clear it.
        bridge.stop();
        bridge.stop();

        jest.advanceTimersByTime(10_000);
        expect(browser.ports).toHaveLength(1);
        expect(bridge.getStatus()).toBe('disconnected');
    });

    it('connect() before stop() is a no-op while already connected', () => {
        const bridge = buildBridge(browser, () => now);
        bridge.connect();
        bridge.connect();
        expect(browser.ports).toHaveLength(1);
        bridge.stop();
    });

    it('sendHeartbeatTick is a no-op when the bridge is disconnected', () => {
        const bridge = buildBridge(browser, () => now);
        bridge.connect();
        browser.latestPort().sentMessages.length = 0;

        browser.latestPort()._emitDisconnect();
        expect(bridge.getStatus()).toBe('disconnected');

        // Simulate an alarm firing while the bridge is disconnected.
        // sendHeartbeatTick must be a no-op — the dead port must receive
        // no heartbeat, and no reconnect is triggered.
        bridge.sendHeartbeatTick();

        const deadPort = browser.ports[0]!; // bridge.connect() guarantees ports[0] exists
        expect(deadPort.sentMessages).toHaveLength(0);
        // No reconnect happened from the heartbeat tick alone.
        expect(browser.ports).toHaveLength(1);

        bridge.stop();
    });

    /// Review pass #9: a reconnect timer scheduled by an earlier disconnect
    /// must NOT fire and stomp the live port if `connect()` was called
    /// explicitly in the interim. The naive implementation left the
    /// reconnect timer running — it would fire later and call
    /// `attemptConnect()` again, replacing `this.port` with a redundant
    /// (and possibly broken) connection.
    it('connect() clears any pending reconnect timer', () => {
        const bridge = buildBridge(browser, () => now);
        bridge.connect();
        // Force a disconnect to schedule a reconnect timer.
        browser.latestPort()._emitDisconnect();
        expect(bridge.getStatus()).toBe('disconnected');
        expect(browser.ports).toHaveLength(1);

        // Caller drives connect() explicitly before the backoff elapses.
        bridge.connect();
        expect(bridge.getStatus()).toBe('connected');
        expect(browser.ports).toHaveLength(2);

        // Now drain pending timers. The stale reconnect from the earlier
        // _emitDisconnect must NOT have fired (which would have created a
        // third port).
        jest.advanceTimersByTime(BACKOFF.at(-1)! + 100); // BACKOFF is a non-empty const tuple
        expect(browser.ports).toHaveLength(2);
        expect(bridge.getStatus()).toBe('connected');

        bridge.stop();
    });

    /// Pass #10 review (Code Reviewer N3): explicit `connect()` after several
    /// failed reconnect cycles must reset the backoff schedule. Without the
    /// reset, the next `attemptConnect()` failure would call
    /// `scheduleReconnect()` with `this.attempt` still pointing at the tail
    /// of the schedule — penalizing the user-driven retry with the slowest
    /// backoff (500ms here) rather than the fastest (100ms).
    it('connect() resets the attempt counter so backoff starts from index 0', () => {
        const bridge = buildBridge(browser, () => now);
        bridge.connect();
        // Drive several failed reconnect cycles to walk `attempt` to the
        // tail of the schedule.
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[0]); // attempt -> 1, port 2 created
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[1]); // attempt -> 2, port 3 created
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[2]); // attempt -> 3, port 4 created
        browser.latestPort()._emitDisconnect();
        // At this point a reconnect timer is queued; the schedule has
        // saturated at BACKOFF[2] = 500ms because attempt > schedule.length.
        expect(browser.ports).toHaveLength(4);
        expect(bridge.getStatus()).toBe('disconnected');

        // Explicit user-driven `connect()` — clears the pending reconnect
        // timer AND must reset `attempt` to 0 so the NEXT scheduleReconnect
        // pulls BACKOFF[0] = 100ms again.
        bridge.connect();
        expect(browser.ports).toHaveLength(5);
        expect(bridge.getStatus()).toBe('connected');

        // Force a disconnect on the new port to schedule a reconnect.
        // Because `connect()` reset `attempt = 0`, the freshly scheduled
        // reconnect should fire at BACKOFF[0] = 100ms — verify by
        // advancing 99ms (no port created yet) and then to 100ms (sixth
        // port is created).
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[0] - 1);
        expect(browser.ports).toHaveLength(5);
        jest.advanceTimersByTime(1);
        expect(browser.ports).toHaveLength(6);

        bridge.stop();
    });

    /// Two synchronous `connect()` calls back-to-back should produce only
    /// one port and never queue a reconnect (the bridge wasn't disconnected
    /// to begin with).
    it('two synchronous connect() calls produce exactly one port', () => {
        const bridge = buildBridge(browser, () => now);
        bridge.connect();
        bridge.connect();
        expect(browser.ports).toHaveLength(1);

        // Drain everything; nothing extra should fire.
        jest.advanceTimersByTime(BACKOFF.at(-1)! + 100); // BACKOFF is a non-empty const tuple
        expect(browser.ports).toHaveLength(1);
        expect(bridge.getStatus()).toBe('connected');

        bridge.stop();
    });

    /// Pass #11 review: a host that flaps (disconnects within ms of every
    /// `port.connect()` returning) used to reset `attempt = 0` on every
    /// transient connect, so the backoff schedule would loop at
    /// `schedule[0] = 100ms` forever. The fix defers the `attempt` reset
    /// until the first heartbeat fires (i.e. the connection has survived
    /// for at least `heartbeatIntervalMs`). For rapid drops where no
    /// heartbeat ever lands, the schedule must walk up to its tail.
    it('rapid disconnects without a heartbeat walk the backoff schedule up', () => {
        const bridge = buildBridge(browser, () => now);
        bridge.connect();
        // Drop the Hello sent on connect.
        browser.latestPort().sentMessages.length = 0;

        // First disconnect: backoff[0] = 100ms.
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[0] - 1);
        expect(browser.ports).toHaveLength(1); // not yet
        jest.advanceTimersByTime(1);
        expect(browser.ports).toHaveLength(2); // now connected

        // Drop again BEFORE heartbeatIntervalMs elapses (rapid flap).
        // Pre-fix behaviour: backoff[0] = 100ms again. Post-fix: backoff[1].
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[0]);
        // 100ms has passed; if backoff regressed to schedule[0] we'd already
        // have a third port. With the fix, we still don't.
        expect(browser.ports).toHaveLength(2);
        jest.advanceTimersByTime(BACKOFF[1] - BACKOFF[0]);
        expect(browser.ports).toHaveLength(3);

        // Drop again, still no heartbeat fired. Should now use backoff[2].
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[1]);
        expect(browser.ports).toHaveLength(3);
        jest.advanceTimersByTime(BACKOFF[2] - BACKOFF[1]);
        expect(browser.ports).toHaveLength(4);

        bridge.stop();
    });

    /// Pass #11 review (continued): once a heartbeat HAS fired (the
    /// connection survived long enough for an alarm tick), the bridge is
    /// considered "stable" and the `attempt` counter resets — a future
    /// disconnect should restart the schedule from index 0.
    it('a heartbeat-confirmed stable connection resets the backoff schedule', () => {
        const bridge = buildBridge(browser, () => now);
        bridge.connect();

        // Walk the schedule up to the tail without any heartbeat firing
        // (rapid flapping). After three disconnects the next schedule
        // value would be backoff[2] = 500ms, saturating the schedule.
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[0]);
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[1]);
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[2]);
        expect(browser.ports).toHaveLength(4);
        expect(bridge.getStatus()).toBe('connected');

        // Simulate an alarm-delivered heartbeat tick — this signals
        // "stable" and must reset `attempt = 0` for the next disconnect.
        bridge.sendHeartbeatTick();

        // Drop once more. The next reconnect MUST come from backoff[0]
        // (100ms), not the saturated tail (500ms).
        browser.latestPort()._emitDisconnect();
        jest.advanceTimersByTime(BACKOFF[0] - 1);
        expect(browser.ports).toHaveLength(4); // not yet
        jest.advanceTimersByTime(1);
        expect(browser.ports).toHaveLength(5); // exactly at backoff[0]

        bridge.stop();
    });

    /// A disconnect for a port that's no longer authoritative (replaced by
    /// a fresh `connect()`) must be ignored. Without the port-identity
    /// guard the stale disconnect would tear down our currently-live port,
    /// putting the bridge into a needless reconnect cycle.
    ///
    /// Review pass #10 strengthens this test: the previous version only
    /// observed steady state and never actually fired a second disconnect
    /// on the stale port — it would have passed even without the
    /// `this.port !== disconnectedPort` guard in `handleDisconnect`. We
    /// now drive the late-arriving callback explicitly by re-emitting on
    /// the first port's `onDisconnect` listener set (the test mock's
    /// `_emit` bypasses the `disconnected` short-circuit, modeling a
    /// callback queued before we replaced the port that hasn't fired yet
    /// at the moment `connect()` runs).
    it('ignores disconnects from a stale (replaced) port', () => {
        const bridge = buildBridge(browser, () => now);
        bridge.connect();
        const firstPort = browser.latestPort();

        // Force a transport drop; this schedules a reconnect.
        firstPort._emitDisconnect();
        expect(bridge.getStatus()).toBe('disconnected');

        // Caller drives connect() explicitly. We're now on a fresh port.
        bridge.connect();
        const secondPort = browser.latestPort();
        expect(secondPort).not.toBe(firstPort);
        expect(bridge.getStatus()).toBe('connected');
        expect(browser.ports).toHaveLength(2);

        // Capture the second port's sentMessages baseline so we can
        // detect any spurious Hello if the bridge mistakenly tears down
        // and reopens.
        const secondPortSentBefore = secondPort.sentMessages.length;

        // Now simulate a late-arriving disconnect callback for the FIRST
        // (stale) port. The mock's `_emitDisconnect` short-circuits once
        // a port has been disconnected (modeling that the underlying
        // transport only fires once), so to drive the bridge's
        // `handleDisconnect(port)` callback path with the stale port we
        // re-emit on the underlying listener set directly. This is the
        // racy timing we're guarding against in production: a transport
        // disconnect callback queued before the explicit reconnect, but
        // which fires after `connect()` has installed a fresh
        // authoritative port.
        firstPort.onDisconnect._emit(firstPort);

        // The port-identity gate must have suppressed the stale callback:
        //   - status stays 'connected' (no spurious 'disconnected')
        //   - no third port created (no reconnect scheduled)
        //   - no Hello re-sent on the second port (no teardown/rebuild)
        expect(bridge.getStatus()).toBe('connected');
        expect(browser.ports).toHaveLength(2);
        expect(secondPort.sentMessages.length).toBe(secondPortSentBefore);

        // Drain timers; nothing else should fire — in particular the stale
        // reconnect from the first disconnect was already cleared by the
        // explicit connect(), so even after the longest backoff elapses we
        // must still be at 2 ports, not 3.
        jest.advanceTimersByTime(BACKOFF.at(-1)! + 100); // BACKOFF is a non-empty const tuple
        expect(browser.ports).toHaveLength(2);
        expect(bridge.getStatus()).toBe('connected');

        // Heartbeats on the live (second) port must still be deliverable
        // via sendHeartbeatTick: the stale disconnect must NOT have
        // corrupted the bridge's connected state.
        const heartbeatsBefore = secondPort.sentMessages.length;
        bridge.sendHeartbeatTick();
        expect(secondPort.sentMessages.length).toBeGreaterThan(heartbeatsBefore);

        bridge.stop();
    });
});
