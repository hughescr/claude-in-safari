import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { type PageEnv, setupPageEnv } from '../../helpers/page-env';
import {
    type CapturedConsoleMessage,
    type CapturedPayload,
    dispatchCaptured,
    installPostMessageTrampoline,
    POSTMESSAGE_MARKER
} from '@/extension/shims';

const sampleConsole: CapturedConsoleMessage = {
    t:     1234,
    level: 'log',
    args:  ['hi'],
};

describe('dispatchCaptured', () => {
    let env: PageEnv;

    afterEach(() => {
        env?.restore();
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
});

describe('installPostMessageTrampoline', () => {
    let env: PageEnv;

    beforeEach(() => {
        env = setupPageEnv({ withRuntime: true });
    });

    afterEach(() => {
        env.restore();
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
