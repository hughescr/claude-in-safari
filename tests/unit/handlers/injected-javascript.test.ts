/**
 * Direct unit tests for the page-world injected function in
 * `src/extension/input/injected-javascript.ts`.
 *
 * The handler-level tests in `javascript-tool.test.ts` stub `executeScript`
 * and never exercise the injected function body itself. These tests run
 * `javascriptInjected` against hostile-page constructs (throwing getters,
 * proxies with throwing traps) to verify the defensive serialization
 * matches what `safe-serialize.ts` does for the shim path — without those
 * guards a single malicious property would convert the legitimate eval
 * result into an error and discard the response.
 */
import { describe, expect, it } from 'bun:test';
import { javascriptInjected } from '@/extension/input/injected-javascript';

describe('javascriptInjected serializeValue defensive guards', () => {
    it('serializes a value with a throwing getter using the [Throwing getter] placeholder', () => {
        // Simulate a return value with a throwing getter. The `text`
        // argument is `eval`d in the function — we round-trip the construct
        // via `globalThis` so the test doesn't depend on `eval` semantics
        // for property definition.
        const obj = { ok: 1 } as Record<string, unknown>;
        Object.defineProperty(obj, 'bad', {
            get() {
                throw new Error('getter exploded');
            },
            enumerable: true,
        });
        // Stash on globalThis so the eval'd text can reach it without
        // `serializeValue` being called outside the injected fn.
        const root = globalThis as Record<string, unknown>;
        root.__test_throwing_getter = obj;
        try {
            const result = javascriptInjected({ text: 'globalThis.__test_throwing_getter' });
            expect(result.ok).toBe(true);
            const serialized = result.result as Record<string, unknown>;
            expect(serialized.ok).toBe(1);
            expect(serialized.bad).toBe('[Throwing getter]');
        } finally {
            delete root.__test_throwing_getter;
        }
    });

    it('falls back to [Serialization failed] when a Proxy getPrototypeOf trap throws (top-level catch)', () => {
        // Proxy with a throwing getPrototypeOf trap. `instanceof` and
        // `Object.getPrototypeOf` both invoke this trap. The serializer
        // wraps both — but if all defenses fail (e.g. the trap escapes a
        // wrapper) the top-level catch yields the marker.
        //
        // Here we install a trap that throws on EVERY operation including
        // `ownKeys` AND `get` AND `getPrototypeOf` — combined with a
        // throwing `Symbol.toPrimitive` so even error propagation can't
        // turn the value into a primitive.
        const root = globalThis as Record<string, unknown>;
        const target = {};
        const hostile = new Proxy(target, {
            get() {
                throw new Error('get trap');
            },
            ownKeys() {
                throw new Error('ownKeys trap');
            },
            getPrototypeOf() {
                throw new Error('getPrototypeOf trap');
            },
            has() {
                throw new Error('has trap');
            },
            getOwnPropertyDescriptor() {
                throw new Error('descriptor trap');
            },
        });
        root.__test_hostile_proxy = hostile;
        try {
            const result = javascriptInjected({ text: 'globalThis.__test_hostile_proxy' });
            expect(result.ok).toBe(true);
            // Either the [Throwing getter] placeholder (Object.keys threw)
            // or the [Serialization failed] top-level marker — both are
            // acceptable hardening outcomes; the load-bearing assertion is
            // that the eval result didn't propagate as an error.
            expect(result.result === '[Throwing getter]' || result.result === '[Serialization failed]')
                .toBe(true);
        } finally {
            delete root.__test_hostile_proxy;
        }
    });

    it('serializes a function with a throwing .name getter without losing the entry', () => {
        const root = globalThis as Record<string, unknown>;
        // Define a fresh function and override its `.name` getter to throw.
        const fn = function badName(): number {
            return 42;
        };
        Object.defineProperty(fn, 'name', {
            get() {
                throw new Error('name explode');
            },
            configurable: true,
        });
        root.__test_throwing_fn_name = fn;
        try {
            const result = javascriptInjected({ text: 'globalThis.__test_throwing_fn_name' });
            expect(result.ok).toBe(true);
            // Fall back to the anonymous tag; the entry survived.
            expect(result.result).toBe('[Function: anonymous]');
        } finally {
            delete root.__test_throwing_fn_name;
        }
    });

    it('serializes an Error whose .message getter throws as [Throwing getter] placeholder', () => {
        const root = globalThis as Record<string, unknown>;
        const e = new Error('baseline');
        Object.defineProperty(e, 'message', {
            get() {
                throw new Error('message explode');
            },
            configurable: true,
        });
        root.__test_throwing_err = e;
        try {
            const result = javascriptInjected({ text: 'globalThis.__test_throwing_err' });
            expect(result.ok).toBe(true);
            const serialized = result.result as { name: string, message: string };
            expect(serialized.name).toBe('Error');
            expect(serialized.message).toBe('[Throwing getter]');
        } finally {
            delete root.__test_throwing_err;
        }
    });

    it('serializes plain values unchanged (regression: defensive guards must not break the happy path)', () => {
        const root = globalThis as Record<string, unknown>;
        root.__test_plain = { a: 1, b: 'two', c: [1, 2, 3], d: { nested: true } };
        try {
            const result = javascriptInjected({ text: 'globalThis.__test_plain' });
            expect(result.ok).toBe(true);
            expect(result.result).toEqual({ a: 1, b: 'two', c: [1, 2, 3], d: { nested: true } });
        } finally {
            delete root.__test_plain;
        }
    });

    it('handles an object with a Proxy ownKeys trap that throws (degrades to [Throwing getter])', () => {
        const root = globalThis as Record<string, unknown>;
        const target = { existing: 'safe' };
        const hostile = new Proxy(target, {
            ownKeys() {
                throw new Error('ownKeys trap');
            },
        });
        root.__test_ownkeys_throw = hostile;
        try {
            const result = javascriptInjected({ text: 'globalThis.__test_ownkeys_throw' });
            expect(result.ok).toBe(true);
            expect(result.result).toBe('[Throwing getter]');
        } finally {
            delete root.__test_ownkeys_throw;
        }
    });

    // ─── result size cap (review pass #12 fix #3) ───────────────────────
    //
    // Without this cap a buggy or hostile-page eval can return a multi-MB
    // structure that flows through `executeScript` → IPC → JSON-RPC
    // unbounded. We replace results larger than 256 KB with a sentinel
    // `{ _truncated: true, originalSize: N }` so the model gets a clear
    // signal to refine its query.

    it('replaces a >256 KB serialized result with a truncation sentinel (fix #3)', () => {
        const root = globalThis as Record<string, unknown>;
        // The inner serializer (serializeValue) caps arrays/objects at
        // depth/breadth, but does NOT truncate primitive strings. A 300 KB
        // string survives the inner walk and reaches `capResult`, which
        // is what the cap exists to protect against.
        const huge = 'x'.repeat(300 * 1024);
        root.__test_huge_result = huge;
        try {
            const result = javascriptInjected({ text: 'globalThis.__test_huge_result' });
            expect(result.ok).toBe(true);
            const r = result.result as { _truncated?: boolean, originalSize?: number };
            expect(r._truncated).toBe(true);
            expect(typeof r.originalSize).toBe('number');
            expect((r.originalSize ?? 0) > 256 * 1024).toBe(true);
        } finally {
            delete root.__test_huge_result;
        }
    });

    it('passes a small result through unchanged (regression: cap must not affect happy path, fix #3)', () => {
        const root = globalThis as Record<string, unknown>;
        root.__test_small_result = { a: 1, b: 'two' };
        try {
            const result = javascriptInjected({ text: 'globalThis.__test_small_result' });
            expect(result.ok).toBe(true);
            // Verbatim — no truncation sentinel.
            expect(result.result).toEqual({ a: 1, b: 'two' });
        } finally {
            delete root.__test_small_result;
        }
    });

    // ─── stringify-failed sentinel (review pass #14 fix #5) ──────────────
    //
    // `capResult` returns two distinct sentinels:
    //   1. `{ _truncated: true, originalSize: N }` — value serialized fine
    //      but exceeded the 256 KB cap (covered by the fix #3 tests above).
    //   2. `{ _truncated: true, reason: 'stringify-failed' }` — `JSON.stringify`
    //      itself threw. This branch exists as a defense-in-depth: even
    //      though `serializeValue` flattens primitives and converts
    //      BigInt/Symbol/function to strings, a future regression (or a
    //      hostile-page construct that bypasses `serializeValue`'s walk)
    //      could leave an unstringifiable value in place. The sentinel
    //      keeps the eval result `ok: true` rather than discarding the
    //      whole response as an error.
    //
    // We exercise this branch by overriding `JSON.stringify` to throw
    // unconditionally for the duration of the test. The cap function uses
    // the global `JSON.stringify`, so this reaches `capResult`'s catch
    // block deterministically without needing to construct an
    // unstringifiable value (which `serializeValue` would otherwise
    // collapse before reaching `capResult`).

    it('returns the stringify-failed sentinel when JSON.stringify itself throws (fix-up #14 fix #5)', () => {
        const root = globalThis as Record<string, unknown>;
        // Plain non-trivial value so `serializeValue`'s output isn't trivially
        // a primitive — we want to reach `capResult` with a real object.
        root.__test_stringify_target = { a: 1, nested: { b: 2 } };
        const originalStringify = JSON.stringify;
        // Override stringify to throw unconditionally. The serializer's
        // top-level try/catch wraps `walk` only, not `capResult`'s
        // stringify call, so this exception flows directly into the
        // `try { JSON.stringify(...) } catch{ ... }` in `capResult`.
        JSON.stringify = ((): never => {
            throw new TypeError('Converting circular structure to JSON');
        }) as typeof JSON.stringify;
        try {
            const result = javascriptInjected({ text: 'globalThis.__test_stringify_target' });
            expect(result.ok).toBe(true);
            // The other sentinel shape would carry `originalSize`; this one
            // carries `reason: 'stringify-failed'`.
            expect(result.result).toEqual({ _truncated: true, reason: 'stringify-failed' });
        } finally {
            JSON.stringify = originalStringify;
            delete root.__test_stringify_target;
        }
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Page-world self-containment regression tests
//
// `executeScript({ world: 'MAIN' })` serializes the function via `.toString()`
// and evaluates the source text in the page's main world, which has NO access
// to the extension's module scope. Any helper that lives outside the function
// body is a `ReferenceError` at runtime in the page world.
//
// These tests faithfully reproduce that isolation via `new Function(src)()`:
// the function is evaluated in a fresh top-level scope where module-private
// identifiers (capResult, serializeValue, NOT_PRIMITIVE, etc.) are genuinely
// unreachable — exactly as Safari's page-world sandbox behaves.
// ─────────────────────────────────────────────────────────────────────────────

describe('javascriptInjected page-world self-containment', () => {
    it('runs without ReferenceError when evaluated in isolated scope (page-world simulation)', () => {
        // Reproduce executeScript({ world: 'MAIN' }) semantics: serialize to
        // string, evaluate in a context that has no access to the module's
        // private helpers.
        const src = javascriptInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates page-world isolation; the function source is trusted (built from our own module)
        const detached = new Function(`return (${src})`)() as typeof javascriptInjected;
        const result = detached({ text: '1 + 2' });
        expect(result.ok).toBe(true);
        expect(result.result).toBe(3);
    });

    it('captures the user JS return value (regression: capResult ReferenceError)', () => {
        // This specific test catches the original bug: capResult (and other
        // helpers) were defined at module scope and became ReferenceErrors
        // when the function ran in the page world.
        const src = javascriptInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation; see describe-block comment
        const detached = new Function(`return (${src})`)() as typeof javascriptInjected;
        const result = detached({ text: '({ a: 1, b: [2, 3] })' });
        expect(result.ok).toBe(true);
        expect(result.result).toEqual({ a: 1, b: [2, 3] });
    });

    it('still captures errors thrown by user JS', () => {
        const src = javascriptInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation; see describe-block comment
        const detached = new Function(`return (${src})`)() as typeof javascriptInjected;
        const result = detached({ text: 'throw new Error("boom")' });
        expect(result.ok).toBe(false);
        expect(result.error?.name).toBe('Error');
        expect(result.error?.message).toBe('boom');
    });
});
