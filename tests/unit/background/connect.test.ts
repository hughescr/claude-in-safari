/**
 * Tests for `defaultConnectNative` — the factory that returns a fresh
 * native port at bridge bootstrap.
 *
 * The single load-bearing invariant tested here is that the call into
 * `chrome.runtime.connectNative` preserves its `this` binding (i.e. is
 * NOT a detached function call). Safari 26 empirically disconnects the
 * resulting port within 500 ms when `connectNative` is invoked with the
 * wrong `this`. A future refactor that reverts to
 * `const fn = chrome.runtime.connectNative; fn(...)` would silently
 * regress the Safari 26 bootstrap path; this test fails loudly in that
 * scenario.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { envelopesFrom } from '../../helpers/fragments';
import { ownerChecked } from '../../helpers/owner-checked';
import { defaultConnectNative, setupBridge } from '@/extension/background/connect';
import type { PortLike } from '@/extension/bridge';

interface GlobalWithBrowser {
    chrome?:  unknown
    browser?: unknown
}

const globalsTyped = globalThis as GlobalWithBrowser;

function makeStubPort(): PortLike {
    return {
        postMessage:  () => { /* no-op */ },
        disconnect:   () => { /* no-op */ },
        onMessage:    { addListener: () => { /* no-op */ }, removeListener: () => { /* no-op */ } },
        onDisconnect: { addListener: () => { /* no-op */ }, removeListener: () => { /* no-op */ } },
    };
}

afterEach(() => {
    delete globalsTyped.chrome;
    delete globalsTyped.browser;
});

describe('defaultConnectNative', () => {
    it('invokes chrome.runtime.connectNative with chrome.runtime as `this`', () => {
        const observedThis: unknown[] = [];
        const observedArgs: string[] = [];
        const runtime = {
            connectNative(this: unknown, applicationName: string): PortLike {
                observedThis.push(this);
                observedArgs.push(applicationName);
                return makeStubPort();
            },
        };
        globalsTyped.chrome = { runtime };

        defaultConnectNative('com.example.host');

        expect(observedArgs).toEqual(['com.example.host']);
        // The receiver must be chrome.runtime — NOT undefined (strict mode
        // detached call) and NOT the global object. A refactor that did
        // `const fn = chrome.runtime.connectNative; fn(name)` would set
        // `this` to undefined (strict) or the global; either way this
        // assertion fails.
        expect(observedThis).toHaveLength(1);
        expect(observedThis[0]).toBe(runtime);
    });

    it('falls back to browser.runtime.connectNative when chrome is absent', () => {
        const observedArgs: string[] = [];
        // Throws if called detached from `browser.runtime` (as Safari misbehaves).
        const runtime = ownerChecked({}, {
            connectNative(applicationName: string): PortLike {
                observedArgs.push(applicationName);
                return makeStubPort();
            },
        });
        globalsTyped.browser = { runtime };

        defaultConnectNative('com.example.host');

        expect(observedArgs).toEqual(['com.example.host']);
    });

    it('throws TypeError when no connectNative implementation is present', () => {
        expect(() => defaultConnectNative('com.example.host')).toThrow(TypeError);
    });
});

describe('setupBridge', () => {
    it('reports the live manifest version in the Hello envelope', () => {
        // Stub chrome.runtime.getManifest so the production fallback
        // (readExtensionVersion) picks up a known value. Without this
        // wiring the Hello envelope previously hard-coded '0.1.0',
        // which made the field useless for operators tailing the wire.
        const manifestVersion = '1.2.3-test';
        globalsTyped.chrome = {
            runtime: {
                getManifest: () => ({ version: manifestVersion }),
            },
        };

        const postedMessages: unknown[] = [];
        const port: PortLike = {
            postMessage:  (msg) => { postedMessages.push(msg); },
            disconnect:   () => { /* no-op */ },
            onMessage:    { addListener: () => { /* no-op */ }, removeListener: () => { /* no-op */ } },
            onDisconnect: { addListener: () => { /* no-op */ }, removeListener: () => { /* no-op */ } },
        };

        const bridge = setupBridge({
            connectNative: () => port,
        });
        bridge.connect();

        // First message after connect() is always the Hello envelope.
        const hello = envelopesFrom(postedMessages).find(m => m.kind === 'hello');
        expect(hello).toBeDefined();
        expect(hello?.kind === 'hello' ? hello.extensionVersion : undefined).toBe(manifestVersion);

        bridge.stop();
    });

    it('falls back to "0.0.0" when no chrome.runtime is available', () => {
        const postedMessages: unknown[] = [];
        const port: PortLike = {
            postMessage:  (msg) => { postedMessages.push(msg); },
            disconnect:   () => { /* no-op */ },
            onMessage:    { addListener: () => { /* no-op */ }, removeListener: () => { /* no-op */ } },
            onDisconnect: { addListener: () => { /* no-op */ }, removeListener: () => { /* no-op */ } },
        };

        const bridge = setupBridge({
            connectNative: () => port,
        });
        bridge.connect();

        const hello = envelopesFrom(postedMessages).find(m => m.kind === 'hello');
        expect(hello?.kind === 'hello' ? hello.extensionVersion : undefined).toBe('0.0.0');

        bridge.stop();
    });
});
