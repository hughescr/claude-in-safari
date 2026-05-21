import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { type PageEnv, setupPageEnv } from '../../helpers/page-env';
import {
    type CapturedPayload,
    installShims,
    POSTMESSAGE_MARKER
} from '@/extension/shims';

/** Stable fake bundle string used across inline-injection tests. */
const FAKE_BUNDLE = '/* page-world-bundle */';

/**
 * Set `globalThis.__PAGE_WORLD_BUNDLE__` to a value so `readInjectedBundle()`
 * treats it as the build-time-substituted inline source. Returns a cleanup
 * function that restores the original value (or deletes the key).
 */
function withInlineBundle(value: string): () => void {
    const root = globalThis as Record<string, unknown>;
    const had = Object.hasOwn(root, '__PAGE_WORLD_BUNDLE__');
    const prior = root.__PAGE_WORLD_BUNDLE__;
    root.__PAGE_WORLD_BUNDLE__ = value;
    return () => {
        if(had) {
            root.__PAGE_WORLD_BUNDLE__ = prior;
        } else {
            delete root.__PAGE_WORLD_BUNDLE__;
        }
    };
}

describe('installShims', () => {
    let env: PageEnv;

    beforeEach(() => {
        env = setupPageEnv({ withRuntime: true });
    });

    afterEach(() => {
        env.restore();
    });

    it('injects a script element loaded from runtime.getURL when no inline bundle is present', () => {
        void installShims();
        expect(env.document._scripts).toHaveLength(1);
        expect(env.document._scripts[0]?.src).toBe('chrome-extension://test/page-world.js');
    });

    it('installs the postMessage trampoline so page-world payloads reach runtime.sendMessage', () => {
        void installShims();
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
            const p = s as Record<string, unknown>;
            return p.kind === 'captured' && p.channel === 'console';
        });
        expect(consoleSends.length).toBeGreaterThanOrEqual(1);
    });

    it('does not emit any synthetic install-ping payloads (avoids ring-buffer pollution)', () => {
        void installShims();
        const sent = env.runtime?._sent ?? [];
        // Before any page-world traffic, install must not have synthesised
        // captured payloads on its own — those would consume buffer slots that
        // legitimate logs need.
        const installPing = sent.find((s) => {
            if(typeof s !== 'object' || s === null) {
                return false;
            }
            const p = s as Record<string, unknown>;
            return p.kind === 'captured';
        });
        expect(installPing).toBeUndefined();
    });

    it('is a no-op when no document is available (worker context)', () => {
        env.restore();
        env = setupPageEnv({ withoutDocument: true });
        // Should not throw.
        expect(() => {
            void installShims();
        }).not.toThrow();
    });
});

// ─── Inline bundle injection: happy path ─────────────────────────────────────

describe('installShims — inline bundle injection (happy path)', () => {
    let env: PageEnv;
    let restoreBundle: () => void;

    beforeEach(() => {
        env = setupPageEnv({ withRuntime: true });
        restoreBundle = withInlineBundle(FAKE_BUNDLE);
    });

    afterEach(() => {
        restoreBundle();
        env.restore();
    });

    it('uses the inline bundle when __PAGE_WORLD_BUNDLE__ is set (no TT, no CSP)', async () => {
        await installShims();
        // The script element was appended (and then removed) with inline content.
        // FakeDocument keeps track via _scripts even after remove() is called.
        // However, since remove() is a no-op in FakeDocument, the script stays.
        expect(env.document._scripts).toHaveLength(1);
        // Index 0 is safe: toHaveLength(1) check above guarantees it.
        expect(env.document._scripts[0]?.src).toBeNull();
        expect(env.document._scripts[0]?.textContent).toBe(FAKE_BUNDLE);
    });

    it('does NOT also inject the src= script when inline succeeds', async () => {
        await installShims();
        // Only one script element total — no duplicate src= fallback.
        expect(env.document._scripts).toHaveLength(1);
    });

    it('cleans up the securitypolicyviolation listener after successful inline injection', async () => {
        await installShims();
        expect(env.document._cspListenerCount()).toBe(0);
    });
});

// ─── Inline bundle injection: Trusted Types paths ────────────────────────────

describe('installShims — Trusted Types policy creation', () => {
    let env: PageEnv;
    let restoreBundle: () => void;

    beforeEach(() => {
        env = setupPageEnv({ withRuntime: true });
        restoreBundle = withInlineBundle(FAKE_BUNDLE);
    });

    afterEach(() => {
        restoreBundle();
        env.restore();
        // Clean up trustedTypes stub.
        delete (globalThis as Record<string, unknown>).trustedTypes;
    });

    it('wraps source in a TrustedScript when trustedTypes.createPolicy is available', async () => {
        const root = globalThis as Record<string, unknown>;
        const createdPolicies: string[] = [];
        root.trustedTypes = {
            createPolicy(name: string, _rules: { createScript: (s: string) => string }) {
                createdPolicies.push(name);
                return {
                    createScript: (s: string) => ({ _trustedScript: true as const, _value: s, toString: () => s }),
                };
            },
        };

        await installShims();

        expect(createdPolicies).toContain('claude-safari-connector');
        expect(env.document._scripts).toHaveLength(1);
        // textContent should be the TrustedScript-like object, not the raw string.
        const textContent = env.document._scripts[0]?.textContent;
        expect(typeof textContent).toBe('object');
        expect((textContent as unknown as Record<string, unknown>)._trustedScript).toBe(true);
        expect((textContent as unknown as Record<string, unknown>)._value).toBe(FAKE_BUNDLE);
    });

    it('falls back to src= when createPolicy throws (policy name on blocked allowlist)', async () => {
        const root = globalThis as Record<string, unknown>;
        root.trustedTypes = {
            createPolicy(_name: string) {
                throw new TypeError("Policy 'claude-safari-connector' disallowed.");
            },
        };

        // With TT active and createPolicy throwing, getTrustedScript returns the
        // raw string. The FakeDocument's textContent setter accepts any value, so
        // no TypeError is thrown during the test. To simulate the actual browser
        // behaviour (textContent throws on TT-strict doc), we override the
        // textContent setter on the created script element to throw.
        const origCreate = env.document.createElement.bind(env.document);
        env.document.createElement = (tag: string) => {
            const el = origCreate(tag);
            let tc: string | { toString(): string } | null = null;
            Object.defineProperty(el, 'textContent', {
                get: () => tc,
                set: (v: unknown) => {
                    // Simulate TT-strict browser: reject plain strings.
                    if(typeof v === 'string') {
                        throw new TypeError('This document requires TrustedScript.');
                    }
                    tc = v as { toString(): string };
                },
                configurable: true,
            });
            return el;
        };

        await installShims();

        // Should have fallen back to the src= path.
        expect(env.document._scripts).toHaveLength(1);
        expect(env.document._scripts[0]?.src).toBe('chrome-extension://test/page-world.js');
    });

    it('removes the CSP listener even when a TT TypeError is caught', async () => {
        const root = globalThis as Record<string, unknown>;
        root.trustedTypes = {
            createPolicy(_name: string) {
                throw new TypeError('Blocked.');
            },
        };

        // Strict textContent setter — throws on plain strings.
        const origCreate = env.document.createElement.bind(env.document);
        env.document.createElement = (tag: string) => {
            const el = origCreate(tag);
            Object.defineProperty(el, 'textContent', {
                get: () => null,
                set: (v: unknown) => {
                    if(typeof v === 'string') {
                        throw new TypeError('TT required.');
                    }
                },
                configurable: true,
            });
            return el;
        };

        await installShims();
        expect(env.document._cspListenerCount()).toBe(0);
    });
});

// ─── Inline bundle injection: CSP violation path ─────────────────────────────

describe('installShims — CSP violation fallback', () => {
    let env: PageEnv;
    let restoreBundle: () => void;

    beforeEach(() => {
        env = setupPageEnv({ withRuntime: true });
        restoreBundle = withInlineBundle(FAKE_BUNDLE);
    });

    afterEach(() => {
        restoreBundle();
        env.restore();
    });

    it('falls back to src= when a script-src CSP violation fires during inline injection', async () => {
        // Emit the CSP violation synchronously during append (simulates browser
        // firing the violation synchronously on the blocked element).
        const origAppend = env.document.documentElement.append.bind(env.document.documentElement);
        env.document.documentElement.append = (el) => {
            origAppend(el);
            // Fire violation as the browser would — synchronously after the element
            // is processed.
            env.document._emitCspViolation({ violatedDirective: 'script-src' });
        };

        await installShims();

        // Should have two script elements: the inert inline one (removed but
        // still in _scripts in fake) and the src= fallback.
        // FakeDocument's remove() is a no-op so the inline is still in _scripts.
        // The src= script is added second.
        const scripts = env.document._scripts;
        expect(scripts.length).toBe(2);
        // Last script has src= (the fallback).
        expect(scripts[scripts.length - 1]?.src).toBe('chrome-extension://test/page-world.js');
        // First script (the blocked inline) has textContent, no src.
        expect(scripts[0]?.src).toBeNull();
        expect(scripts[0]?.textContent).toBe(FAKE_BUNDLE);
    });

    it('does NOT fall back on unrelated CSP violations (e.g. img-src)', async () => {
        // Emit an img-src violation — should not trigger the fallback.
        const origAppend = env.document.documentElement.append.bind(env.document.documentElement);
        env.document.documentElement.append = (el) => {
            origAppend(el);
            env.document._emitCspViolation({ violatedDirective: 'img-src' });
        };

        await installShims();

        // Only the inline script; no src= fallback.
        expect(env.document._scripts).toHaveLength(1);
        expect(env.document._scripts[0]?.src).toBeNull();
    });

    it('removes the securitypolicyviolation listener whether or not CSP was triggered', async () => {
        await installShims();
        expect(env.document._cspListenerCount()).toBe(0);
    });

    it('handles the "script" violatedDirective alias (not just "script-src")', async () => {
        // Some browsers emit `violatedDirective: 'script'` (the shorthand).
        const origAppend = env.document.documentElement.append.bind(env.document.documentElement);
        env.document.documentElement.append = (el) => {
            origAppend(el);
            env.document._emitCspViolation({ violatedDirective: 'script' });
        };

        await installShims();

        const scripts = env.document._scripts;
        // CSP fallback guarantees at least 2 scripts (inline + src=).
        expect(scripts[scripts.length - 1]?.src).toBe('chrome-extension://test/page-world.js');
    });
});
