import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { ackFor, dispatchMessagesFor, isFragment } from '../../helpers/fragments';
import { createMockBrowser, type MockBrowser } from '../../helpers/mock-browser';
import { EnvelopeParseError } from '@/errors';
import { FragmentDeliveryError, NativePort } from '@/extension/bridge';
import {
    type Envelope,
    FRAGMENT_SLICE_BYTES,
    PROTOCOL_VERSION,
    type ToolRequest
} from '@/shared';

const baseId = '00000000-0000-4000-8000-000000000000';

const sampleRequest: ToolRequest = {
    v:       PROTOCOL_VERSION,
    id:      baseId,
    kind:    'tool_request',
    mcpUuid: 'A1B2C3D4E5F6',
    tool:    'navigate',
    params:  { url: 'https://example.com', tabId: 1 },
};

describe('NativePort', () => {
    let browser: MockBrowser;

    beforeEach(() => {
        browser = createMockBrowser();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('starts in idle state and only opens the port on connect()', () => {
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
        });
        expect(port.getState()).toBe('idle');
        expect(browser.ports).toHaveLength(0);

        port.connect();
        expect(port.getState()).toBe('connected');
        expect(browser.ports).toHaveLength(1);
        expect(browser.latestPort().applicationName).toBe('com.example.host');
    });

    it('connect() is idempotent', () => {
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
        });
        port.connect();
        port.connect();
        expect(browser.ports).toHaveLength(1);
    });

    it('postMessage sends the envelope as fragments that reassemble to it', async () => {
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
        });
        port.connect();
        await port.postMessage(sampleRequest);
        const sent = browser.latestPort().sentMessages;
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ kind: 'fragment', mcpUuid: 'A1B2C3D4E5F6', seq: 0, total: 1 });
        expect(browser.latestPort().sentEnvelopes()).toEqual([sampleRequest]);
    });

    it('sends the next fragment only after the previous one is acked', async () => {
        const manual = createMockBrowser({ autoAck: false });
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: manual.connectNative,
        });
        port.connect();
        const big = { ...sampleRequest, params: { text: 'z'.repeat(FRAGMENT_SLICE_BYTES * 2) } };
        const sending = port.postMessage(big);
        const underlying = manual.latestPort();
        expect(underlying.sentMessages).toHaveLength(1);
        for(let i = 0; i < 3; i++) {
            const last = underlying.sentMessages.at(-1);
            if(!isFragment(last)) {
                throw new RangeError('expected a fragment');
            }
            underlying._emitMessage(ackFor(last));
            await Promise.resolve();
        }
        await sending;
        expect(underlying.sentMessages).toHaveLength(3);
        expect(underlying.sentEnvelopes()).toEqual([big]);
    });

    it('rejects promptly on an error ack, sending nothing further', async () => {
        const manual = createMockBrowser({ autoAck: false });
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: manual.connectNative,
        });
        port.connect();
        const big = { ...sampleRequest, params: { text: 'z'.repeat(FRAGMENT_SLICE_BYTES * 2) } };
        const sending = port.postMessage(big);
        const underlying = manual.latestPort();
        const first = underlying.sentMessages[0];
        if(!isFragment(first)) {
            throw new RangeError('expected a fragment');
        }
        underlying._emitMessage(ackFor(first, { code: 'browser_unavailable', message: 'gone' }));
        let caught: unknown;
        try {
            await sending;
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(FragmentDeliveryError);
        expect(underlying.sentMessages).toHaveLength(1);
    });

    it('postMessage is a no-op before connect', () => {
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
        });
        void port.postMessage(sampleRequest);
        expect(browser.ports).toHaveLength(0);
    });

    it('parses inbound messages and dispatches to onMessage handlers', () => {
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
        });
        port.connect();
        const seen: Envelope[] = [];
        port.onMessage(env => seen.push(env));

        browser.latestPort()._deliverEnvelope(sampleRequest);

        expect(seen).toEqual([sampleRequest]);
    });

    it('reassembles a multi-fragment message delivered out of order', () => {
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
        });
        port.connect();
        const seen: Envelope[] = [];
        port.onMessage(env => seen.push(env));
        const request = { ...sampleRequest, params: { text: 'ünïcødé ✓ '.repeat(20) } };
        for(const message of dispatchMessagesFor(request, 7).toReversed()) {
            browser.latestPort()._emitMessage(message);
        }
        expect(seen).toEqual([request]);
    });

    it('routes a rejected fragment to onParseError', () => {
        const errors: EnvelopeParseError[] = [];
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
            onParseError:  e => errors.push(e),
        });
        port.connect();
        const [fragment] = dispatchMessagesFor(sampleRequest);
        if(fragment === undefined) {
            throw new RangeError('no fragment');
        }
        browser.latestPort()._emitMessage({ ...fragment, userInfo: { ...fragment.userInfo, seq: 5 } });
        expect(errors).toHaveLength(1);
        expect(errors[0]?.message).toContain('seq_out_of_range');
    });

    it('routes invalid envelopes to onParseError without throwing through onMessage', () => {
        const errors: EnvelopeParseError[] = [];
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
            onParseError:  e => errors.push(e),
        });
        port.connect();
        const seen: Envelope[] = [];
        port.onMessage(env => seen.push(env));

        browser.latestPort()._emitMessage({ kind: 'totally_bogus' });

        expect(seen).toHaveLength(0);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toBeInstanceOf(EnvelopeParseError);
    });

    it('swallows parse errors silently when no onParseError handler is set', () => {
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
        });
        port.connect();
        let dispatched = 0;
        port.onMessage(() => dispatched++);

        expect(() => {
            browser.latestPort()._emitMessage({ nope: true });
        }).not.toThrow();
        expect(dispatched).toBe(0);
    });

    it('propagates onDisconnect to subscribers and updates state', () => {
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
        });
        port.connect();
        let calls = 0;
        port.onDisconnect(() => calls++);

        browser.latestPort()._emitDisconnect();

        expect(calls).toBe(1);
        expect(port.getState()).toBe('disconnected');
    });

    it('explicit disconnect() removes listeners and notifies subscribers', () => {
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
        });
        port.connect();
        let calls = 0;
        port.onDisconnect(() => calls++);

        const underlying = browser.latestPort();
        port.disconnect();

        expect(underlying.disconnected).toBe(true);
        expect(calls).toBe(1);
        expect(port.getState()).toBe('disconnected');
    });

    it('returns an unsubscribe function from onMessage', () => {
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
        });
        port.connect();
        const seen: Envelope[] = [];
        const off = port.onMessage(env => seen.push(env));

        browser.latestPort()._deliverEnvelope(sampleRequest);
        off();
        browser.latestPort()._deliverEnvelope(sampleRequest);

        expect(seen).toHaveLength(1);
    });

    describe('dispatchMessage unwrapping', () => {
        it('unwraps { name, userInfo } shape — a fragment in userInfo', () => {
            const port = new NativePort({
                hostName:      'com.example.host',
                connectNative: browser.connectNative,
            });
            port.connect();
            const seen: Envelope[] = [];
            port.onMessage(env => seen.push(env));

            // Simulate SFSafariApplication.dispatchMessage wrapping:
            // { name: <withName>, userInfo: <fragment> }
            const [message] = dispatchMessagesFor(sampleRequest);
            browser.latestPort()._emitMessage(message);

            expect(seen).toEqual([sampleRequest]);
        });

        it('a whole envelope in userInfo (no fragment) is rejected', () => {
            const errors: EnvelopeParseError[] = [];
            const port = new NativePort({
                hostName:      'com.example.host',
                connectNative: browser.connectNative,
                onParseError:  e => errors.push(e),
            });
            port.connect();
            const seen: Envelope[] = [];
            port.onMessage(env => seen.push(env));
            browser.latestPort()._emitMessage({ name: 'tool_request', userInfo: sampleRequest });
            expect(seen).toHaveLength(0);
            expect(errors).toHaveLength(1);
        });

        it('unwraps { name, userInfo } and routes invalid userInfo to onParseError', () => {
            const errors: EnvelopeParseError[] = [];
            const port = new NativePort({
                hostName:      'com.example.host',
                connectNative: browser.connectNative,
                onParseError:  e => errors.push(e),
            });
            port.connect();
            const seen: Envelope[] = [];
            port.onMessage(env => seen.push(env));

            // Wrapped shape but the userInfo payload is not a valid envelope.
            browser.latestPort()._emitMessage({ name: 'tool_request', userInfo: { bad: true } });

            expect(seen).toHaveLength(0);
            expect(errors).toHaveLength(1);
            expect(errors[0]).toBeInstanceOf(EnvelopeParseError);
        });

        it('does NOT unwrap an ack that happens to have name and userInfo fields', () => {
            // An appex ack has top-level `v` and `kind`; it must NOT be
            // mistaken for a dispatchMessage wrapper.
            const errors: EnvelopeParseError[] = [];
            const port = new NativePort({
                hostName:      'com.example.host',
                connectNative: browser.connectNative,
                onParseError:  e => errors.push(e),
            });
            port.connect();
            const seen: Envelope[] = [];
            port.onMessage(env => seen.push(env));

            browser.latestPort()._emitMessage({
                v: PROTOCOL_VERSION, id: 'x', kind: 'tool_response', mcpUuid: 'A1B2C3D4E5F6', seq: 0, ok: true, result: null, name: 'n', userInfo: {},
            });

            // Treated as an ack (for no pending send): nothing delivered, no error.
            expect(seen).toHaveLength(0);
            expect(errors).toHaveLength(0);
        });

        it('reports an ack without a fragment seq as a parse error and resolves nothing', () => {
            const errors: EnvelopeParseError[] = [];
            const port = new NativePort({
                hostName:      'com.example.host',
                connectNative: browser.connectNative,
                onParseError:  e => errors.push(e),
            });
            port.connect();
            browser.latestPort()._emitMessage({
                v: PROTOCOL_VERSION, id: 'x', kind: 'tool_response', mcpUuid: 'A1B2C3D4E5F6', ok: true, result: null,
            });
            expect(errors).toHaveLength(1);
            expect(errors[0]?.message).toContain('seq');
        });

        it('does NOT unwrap an object with name but no userInfo property', () => {
            const errors: EnvelopeParseError[] = [];
            const port = new NativePort({
                hostName:      'com.example.host',
                connectNative: browser.connectNative,
                onParseError:  e => errors.push(e),
            });
            port.connect();

            // Has `name` but no `userInfo` — not a dispatchMessage wrapper.
            browser.latestPort()._emitMessage({ name: 'something', other: 42 });

            expect(errors).toHaveLength(1);
            expect(errors[0]).toBeInstanceOf(EnvelopeParseError);
        });
    });
});
