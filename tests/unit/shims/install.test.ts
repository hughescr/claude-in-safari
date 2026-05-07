import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { type PageEnv, setupPageEnv } from '../../helpers/page-env';
import {
    type CapturedPayload,
    installShims,
    POSTMESSAGE_MARKER
} from '@/extension/shims';

describe('installShims', () => {
    let env: PageEnv;

    beforeEach(() => {
        env = setupPageEnv({ withRuntime: true });
    });

    afterEach(() => {
        env.restore();
    });

    it('injects a script element loaded from runtime.getURL when no inline bundle is present', () => {
        installShims();
        expect(env.document._scripts).toHaveLength(1);
        expect(env.document._scripts[0]?.src).toBe('chrome-extension://test/page-world.js');
    });

    it('installs the postMessage trampoline so page-world payloads reach runtime.sendMessage', () => {
        installShims();
        const payload: CapturedPayload = {
            kind:    'captured',
            channel: 'console',
            entry:   { t: 1, level: 'log', args: ['hi'] },
        };
        env.window._emitMessage({
            [POSTMESSAGE_MARKER]: true,
            payload,
        });
        // The post-message trampoline forwards the payload via sendMessage.
        const sent = env.runtime?._sent ?? [];
        const consoleSends = sent.filter((s) => {
            if(typeof s !== 'object' || s === null) {
                return false;
            }
            const p = s as CapturedPayload;
            return p.kind === 'captured' && p.channel === 'console';
        });
        expect(consoleSends.length).toBeGreaterThanOrEqual(1);
    });

    it('does not emit any synthetic install-ping payloads (avoids ring-buffer pollution)', () => {
        installShims();
        const sent = env.runtime?._sent ?? [];
        // Before any page-world traffic, install must not have synthesised
        // captured payloads on its own — those would consume buffer slots that
        // legitimate logs need.
        const installPing = sent.find((s) => {
            if(typeof s !== 'object' || s === null) {
                return false;
            }
            const p = s as CapturedPayload;
            return p.kind === 'captured';
        });
        expect(installPing).toBeUndefined();
    });

    it('is a no-op when no document is available (worker context)', () => {
        env.restore();
        env = setupPageEnv({ withoutDocument: true });
        // Should not throw.
        expect(() => installShims()).not.toThrow();
    });
});
