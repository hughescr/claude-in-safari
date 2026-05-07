import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { createMockBrowser, type MockBrowser } from '../../helpers/mock-browser';
import { EnvelopeParseError } from '@/errors';
import { NativePort } from '@/extension/bridge';
import {
    type Envelope,
    PROTOCOL_VERSION,
    type ToolRequest
} from '@/shared';

const baseId = '00000000-0000-4000-8000-000000000000';

const sampleRequest: ToolRequest = {
    v:      PROTOCOL_VERSION,
    id:     baseId,
    kind:   'tool_request',
    tool:   'navigate',
    params: { url: 'https://example.com', tabId: 1 },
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

    it('postMessage forwards verbatim to the underlying port', () => {
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
        });
        port.connect();
        port.postMessage(sampleRequest);
        expect(browser.latestPort().sentMessages).toEqual([sampleRequest]);
    });

    it('postMessage is a no-op before connect', () => {
        const port = new NativePort({
            hostName:      'com.example.host',
            connectNative: browser.connectNative,
        });
        port.postMessage(sampleRequest);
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

        browser.latestPort()._emitMessage(sampleRequest);

        expect(seen).toEqual([sampleRequest]);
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

        browser.latestPort()._emitMessage(sampleRequest);
        off();
        browser.latestPort()._emitMessage(sampleRequest);

        expect(seen).toHaveLength(1);
    });
});
