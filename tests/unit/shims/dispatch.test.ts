import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { type PageEnv, setupPageEnv } from '../../helpers/page-env';
import {
    type CapturedConsoleMessage,
    type CapturedPayload,
    dispatchCaptured,
    installPageWorldPortReceiver,
    installPostMessageTrampoline,
    PORT_SETUP_MARKER,
    POSTMESSAGE_MARKER
} from '@/extension/shims';
import { _resetPageWorldPortForTest } from '@/extension/shims/dispatch';

const sampleConsole: CapturedConsoleMessage = {
    t:     1234,
    level: 'log',
    args:  ['hi'],
};

describe('dispatchCaptured', () => {
    let env: PageEnv;

    afterEach(() => {
        env.restore();
        // Reset module-level pageWorldPort so M3 state doesn't bleed
        // across tests.
        _resetPageWorldPortForTest();
    });

    it('falls back to window.postMessage when no runtime is available', () => {
        env = setupPageEnv();
        dispatchCaptured('console', sampleConsole);
        expect(env.window._posted).toHaveLength(1);
        const posted = env.window._posted[0]?.data as Record<string, unknown>;
        expect(posted[POSTMESSAGE_MARKER]).toBe(true);
        const payload = posted.payload as CapturedPayload;
        expect(payload.kind).toBe('captured');
        expect(payload.channel).toBe('console');
        expect(payload.entry).toEqual(sampleConsole);
    });

    it('uses runtime.sendMessage when available', () => {
        env = setupPageEnv({ withRuntime: true });
        dispatchCaptured('console', sampleConsole);
        expect(env.runtime?._sent).toHaveLength(1);
        expect(env.window._posted).toHaveLength(0);
        const sent = env.runtime?._sent[0] as CapturedPayload;
        expect(sent.kind).toBe('captured');
        expect(sent.channel).toBe('console');
    });

    it('falls back to window.postMessage when browser.runtime is present but chrome is absent (Safari page-world leak)', () => {
        // Regression test for the Safari page-world bug: Safari leaks
        // `browser.runtime.sendMessage` into the page world but NOT `chrome`.
        // `findRuntime()` must treat `chrome`-absent as page world and force
        // the postMessage trampoline — even though `browser.runtime` looks like
        // a valid runtime. Without the chrome-discriminator fix, this test
        // would see `env.runtime._sent` grow instead of `env.window._posted`.
        env = setupPageEnv({ withBrowserOnly: true });
        dispatchCaptured('console', sampleConsole);
        // Must NOT have gone through browser.runtime.sendMessage.
        expect(env.runtime?._sent).toHaveLength(0);
        // Must have fallen back to the postMessage trampoline.
        expect(env.window._posted).toHaveLength(1);
        const posted = env.window._posted[0]?.data as Record<string, unknown>;
        expect(posted[POSTMESSAGE_MARKER]).toBe(true);
        const payload = posted.payload as CapturedPayload;
        expect(payload.kind).toBe('captured');
        expect(payload.channel).toBe('console');
        expect(payload.entry).toEqual(sampleConsole);
    });

    it('returns true when the payload is handed off via window.postMessage', () => {
        env = setupPageEnv();
        expect(dispatchCaptured('console', sampleConsole)).toBe(true);
        expect(env.window._posted).toHaveLength(1);
    });

    it('returns true when the payload is handed off via runtime.sendMessage', () => {
        env = setupPageEnv({ withRuntime: true });
        expect(dispatchCaptured('console', sampleConsole)).toBe(true);
        expect(env.runtime?._sent).toHaveLength(1);
    });

    it('returns false (and does not throw) when window.postMessage throws synchronously', () => {
        env = setupPageEnv();
        env.window.postMessage = () => {
            throw new Error('DataCloneError');
        };
        let result: boolean | undefined;
        expect(() => {
            result = dispatchCaptured('console', sampleConsole);
        }).not.toThrow();
        expect(result).toBe(false);
    });

    it('returns false when runtime.sendMessage throws synchronously', () => {
        env = setupPageEnv({ withRuntime: true });
        const runtime = env.runtime;
        if(runtime === undefined) {
            throw new Error('expected a fake runtime');
        }
        runtime.sendMessage = () => {
            throw new Error('Extension context invalidated');
        };
        expect(dispatchCaptured('console', sampleConsole)).toBe(false);
    });

    it('returns true for an asynchronous runtime.sendMessage rejection (cannot be reported)', async () => {
        env = setupPageEnv({ withRuntime: true });
        const runtime = env.runtime;
        if(runtime === undefined) {
            throw new Error('expected a fake runtime');
        }
        let settled = false;
        runtime.sendMessage = async () => {
            await Promise.resolve();
            settled = true;
            throw new Error('async reject');
        };
        expect(dispatchCaptured('console', sampleConsole)).toBe(true);
        // The rejection is swallowed inside dispatch (no unhandled rejection).
        await Promise.resolve();
        await Promise.resolve();
        expect(settled).toBe(true);
    });
});

describe('installPostMessageTrampoline', () => {
    let env: PageEnv;

    beforeEach(() => {
        env = setupPageEnv({ withRuntime: true });
    });

    afterEach(() => {
        env.restore();
        _resetPageWorldPortForTest();
    });

    it('forwards marker-tagged events to runtime.sendMessage', () => {
        const teardown = installPostMessageTrampoline();
        try {
            const payload: CapturedPayload = {
                kind:    'captured',
                channel: 'console',
                entry:   sampleConsole,
            };
            env.window._emitMessage({
                [POSTMESSAGE_MARKER]: true,
                payload,
            });
            expect(env.runtime?._sent).toHaveLength(1);
            expect(env.runtime?._sent[0]).toEqual(payload);
        } finally {
            teardown();
        }
    });

    it('ignores untagged messages', () => {
        const teardown = installPostMessageTrampoline();
        try {
            env.window._emitMessage({ random: 'site message' });
            expect(env.runtime?._sent).toHaveLength(0);
        } finally {
            teardown();
        }
    });

    it('ignores marker-tagged but malformed payloads', () => {
        const teardown = installPostMessageTrampoline();
        try {
            env.window._emitMessage({ [POSTMESSAGE_MARKER]: true, payload: 42 });
            env.window._emitMessage({ [POSTMESSAGE_MARKER]: true, payload: { kind: 'unrelated' } });
            expect(env.runtime?._sent).toHaveLength(0);
        } finally {
            teardown();
        }
    });

    it('returns a noop teardown when no runtime is present', () => {
        env.restore();
        env = setupPageEnv();
        const teardown = installPostMessageTrampoline();
        expect(typeof teardown).toBe('function');
        teardown();
    });

    it('rejects messages whose source is not the trampoline window', () => {
        // Threat model: a page calls
        // `someIframe.postMessage({[POSTMESSAGE_MARKER]: true, payload: …}, '*')`
        // hoping to forge captured-payload entries. The handler must check
        // `event.source === window` and drop anything else.
        const teardown = installPostMessageTrampoline();
        try {
            const payload: CapturedPayload = {
                kind:    'captured',
                channel: 'console',
                entry:   sampleConsole,
            };
            // Source is a fresh object reference — NOT the window the
            // trampoline was installed on.
            env.window._emitMessage(
                { [POSTMESSAGE_MARKER]: true, payload },
                { source: { not: 'our-window' } }
            );
            expect(env.runtime?._sent).toHaveLength(0);
        } finally {
            teardown();
        }
    });

    it('rejects messages from a different origin', () => {
        // Even when the source happens to be our window object (e.g. an iframe
        // shares the reference), reject if the origin string doesn't match.
        const teardown = installPostMessageTrampoline();
        try {
            const payload: CapturedPayload = {
                kind:    'captured',
                channel: 'console',
                entry:   sampleConsole,
            };
            env.window._emitMessage(
                { [POSTMESSAGE_MARKER]: true, payload },
                { origin: 'https://attacker.example' }
            );
            expect(env.runtime?._sent).toHaveLength(0);
        } finally {
            teardown();
        }
    });

    it('teardown actually detaches the listener (not just flips a flag)', () => {
        // Reinstalling the trampoline in a long-lived test would otherwise
        // accumulate listeners — `removeEventListener` is what keeps that
        // bounded. The handler-flag teardown alone leaves the listener
        // attached to the underlying event target.
        expect(env.window._messageListenerCount()).toBe(0);
        const teardown = installPostMessageTrampoline();
        expect(env.window._messageListenerCount()).toBe(1);
        teardown();
        expect(env.window._messageListenerCount()).toBe(0);

        // After teardown, marker-tagged messages must not reach the runtime.
        const payload: CapturedPayload = {
            kind:    'captured',
            channel: 'console',
            entry:   sampleConsole,
        };
        env.window._emitMessage({ [POSTMESSAGE_MARKER]: true, payload });
        expect(env.runtime?._sent).toHaveLength(0);
    });
});

describe('M3 MessageChannel handshake', () => {
    let env: PageEnv;

    beforeEach(() => {
        // MessageChannel env: content-script world with runtime + MessageChannel.
        env = setupPageEnv({ withRuntime: true, withMessageChannel: true });
    });

    afterEach(() => {
        env.restore();
        _resetPageWorldPortForTest();
    });

    it('installPostMessageTrampoline sends a PORT_SETUP_MARKER message with a port in the transfer list', () => {
        const teardown = installPostMessageTrampoline();
        try {
            // The trampoline should have posted a setup message to transfer port1.
            const setupPosts = env.window._posted.filter((p) => {
                const d = p.data as Record<string, unknown>;
                return d[PORT_SETUP_MARKER] === true;
            });
            expect(setupPosts).toHaveLength(1);
            const setupPost = setupPosts[0]!; // toHaveLength(1) asserted above
            expect(Array.isArray(setupPost.transfer)).toBe(true);
            expect(setupPost.transfer?.length).toBe(1);
        } finally {
            teardown();
        }
    });

    it('installPageWorldPortReceiver stores the port and uses it for dispatchCaptured (page-world env)', () => {
        // This test simulates the page-world side, which has NO chrome.runtime.
        // We need a page-world env (no runtime) for dispatchCaptured to use the port.
        env.restore();
        env = setupPageEnv(); // page world: no chrome, no runtime

        const receiverTeardown = installPageWorldPortReceiver();
        try {
            const dispatched: unknown[] = [];
            const fakePort = {
                postMessage: (msg: unknown): void => {
                    dispatched.push(msg);
                },
                addEventListener(_type: 'message', _handler: (ev: { data: unknown }) => void): void { /* no-op */ },
                close(): void { /* no-op */ },
                start(): void { /* no-op */ },
            };
            // Emit the setup message with the port in `ports`.
            env.window._emitMessage(
                { [PORT_SETUP_MARKER]: true },
                { ports: [fakePort] }
            );
            // After receiving the port, subsequent dispatchCaptured calls
            // should use port.postMessage (M3 path), not window.postMessage.
            dispatchCaptured('console', sampleConsole);
            expect(dispatched).toHaveLength(1);
            const sent = dispatched[0] as CapturedPayload;
            expect(sent.kind).toBe('captured');
            expect(sent.channel).toBe('console');
            // window.postMessage must NOT have been called with the POSTMESSAGE_MARKER.
            const broadcasts = env.window._posted.filter((p) => {
                const d = p.data as Record<string, unknown>;
                return d[POSTMESSAGE_MARKER] === true;
            });
            expect(broadcasts).toHaveLength(0);
        } finally {
            receiverTeardown();
        }
    });

    it('full handshake: port1 carries payloads to port2 listener which forwards to runtime', () => {
        // Simulate the mechanical wiring of the M3 full handshake:
        // 1. Content world installs the trampoline → creates MessageChannel, sends port1.
        // 2. Page world receiver captures port1 from the setup message.
        // 3. Page world sends a captured payload on port1.
        // 4. Content world's port2 listener receives it and calls runtime.sendMessage.
        //
        // Because both worlds share the same fake window in tests and FakeMessageChannel
        // wires port1 ↔ port2, we can drive the full path in a single env.

        const receiverTeardown = installPageWorldPortReceiver();
        const trampolineTeardown = installPostMessageTrampoline();
        try {
            // The trampoline posted the setup message with port1 in the transfer list.
            // FakeWindow routes postMessage-with-transfer to message listeners, so
            // installPageWorldPortReceiver should have captured port1.
            //
            // Verify by sending a payload on the port (simulating page-world dispatch).
            // FakeMessageChannel wires port1 → port2: posting on port1 delivers to
            // port2's addEventListener('message') listener, which is the trampoline.
            const setupPost = env.window._posted.find((p) => {
                const d = p.data as Record<string, unknown>;
                return d[PORT_SETUP_MARKER] === true;
            });
            expect(setupPost?.transfer?.length).toBe(1);

            // The port1 received by the page world receiver is a FakeMessagePort.
            // Send a captured payload directly on port1 (simulating page-world dispatchCaptured).
            const port1 = setupPost?.transfer?.[0] as { postMessage: (msg: unknown) => void } | undefined;
            expect(typeof port1?.postMessage).toBe('function');

            // Clear prior runtime sends.
            env.runtime!._sent.length = 0;

            const payload: CapturedPayload = {
                kind:    'captured',
                channel: 'console',
                entry:   sampleConsole,
            };
            // Posting on port1 → wires to port2 listener (trampoline) → runtime.sendMessage.
            port1!.postMessage(payload);

            expect(env.runtime!._sent).toHaveLength(1);
            expect(env.runtime!._sent[0]).toEqual(payload);
        } finally {
            trampolineTeardown();
            receiverTeardown();
        }
    });

    it('falls back to postMessage broadcast if no MessageChannel available (no port yet)', () => {
        // Before the handshake completes (or if browser lacks MessageChannel),
        // dispatchCaptured must still work via the window.postMessage fallback.
        env.restore();
        env = setupPageEnv(); // page world: no runtime, no MessageChannel

        dispatchCaptured('console', sampleConsole);
        expect(env.window._posted).toHaveLength(1);
        const posted = env.window._posted[0]?.data as Record<string, unknown>;
        expect(posted[POSTMESSAGE_MARKER]).toBe(true);
    });

    it('installPageWorldPortReceiver ignores setup message without a valid port', () => {
        env.restore();
        env = setupPageEnv();

        const teardown = installPageWorldPortReceiver();
        // Emit a setup-marker message but without any ports.
        env.window._emitMessage({ [PORT_SETUP_MARKER]: true });
        // Should still fall back to postMessage (port not captured).
        dispatchCaptured('console', sampleConsole);
        expect(env.window._posted).toHaveLength(1);
        teardown();
    });

    it('installPageWorldPortReceiver ignores non-setup messages', () => {
        env.restore();
        env = setupPageEnv();

        const teardown = installPageWorldPortReceiver();
        // Emit unrelated messages.
        env.window._emitMessage({ unrelated: true });
        env.window._emitMessage({ [POSTMESSAGE_MARKER]: true, payload: { kind: 'captured' } });
        // Port not captured, so dispatchCaptured still uses postMessage.
        dispatchCaptured('console', sampleConsole);
        expect(env.window._posted).toHaveLength(1);
        teardown();
    });
});
