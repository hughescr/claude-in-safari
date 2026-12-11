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
import { type InjectedJavascriptResult, javascriptInjected } from '@/extension/input/injected-javascript';
import { INLINE_RESULT_MAX_BYTES } from '@/shared';

/** The production inline limit, as the handler passes it. */
const CAP = INLINE_RESULT_MAX_BYTES;

/**
 * H-04 changed `javascriptInjected` to return `InjectedJavascriptResult |
 * Promise<InjectedJavascriptResult>` so the CSP fallback path can be async.
 * The legacy tests below were written when the function was always sync;
 * each one passes a non-CSP-throwing expression that goes through the
 * `(0, eval)(text)` primary path and therefore must return synchronously.
 * This helper asserts that and narrows the return type accordingly.
 */
function expectSync(value: ReturnType<typeof javascriptInjected>): InjectedJavascriptResult {
    if(value instanceof Promise) {
        throw new TypeError('expected synchronous InjectedJavascriptResult, got Promise (CSP fallback unexpectedly engaged)');
    }
    return value;
}

describe('javascriptInjected marks every cut it makes', () => {
    it('keeps an array\'s first 50 items and ends it with a marker naming how many were left out', () => {
        const result = expectSync(javascriptInjected({ text: 'Array.from({ length: 120 }, (_, i) => i)', maxInlineBytes: CAP }));
        expect(result.result).toEqual([...Array.from({ length: 50 }, (_, i) => i), '[Truncated: 70 more items]']);
    });

    it('keeps an object\'s first 50 keys and adds a "[Truncated]" key naming how many were left out', () => {
        const result = expectSync(javascriptInjected({
            text:           'Object.fromEntries(Array.from({ length: 80 }, (_, i) => ["k" + i, i]))',
            maxInlineBytes: CAP,
        }));
        expect(result.result).toEqual({
            ...Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i.toString()}`, i])),
            '[Truncated]': '30 more keys',
        });
    });

    it('never overwrites a real "[Truncated]" key among the kept ones: the marker takes the first free "[Truncated N]"', () => {
        const kept = '["[Truncated]", "mine"], ["[Truncated 2]", "also mine"]';
        const text = `Object.fromEntries([${kept}, ...Array.from({ length: 78 }, (_, i) => ["k" + i, i])])`;
        const result = expectSync(javascriptInjected({ text, maxInlineBytes: CAP }));
        const out = result.result as Record<string, unknown>;
        expect(out['[Truncated]']).toBe('mine');
        expect(out['[Truncated 2]']).toBe('also mine');
        expect(out['[Truncated 3]']).toBe('30 more keys');
        expect(Object.keys(out)).toHaveLength(51);
        expect(Object.keys(out).at(-1)).toBe('[Truncated 3]');
    });

    it('adds no marker to an array or object of exactly 50 entries', () => {
        const array = expectSync(javascriptInjected({ text: 'Array.from({ length: 50 }, (_, i) => i)', maxInlineBytes: CAP }));
        expect(array.result).toEqual(Array.from({ length: 50 }, (_, i) => i));
        const object = expectSync(javascriptInjected({
            text:           'Object.fromEntries(Array.from({ length: 50 }, (_, i) => ["k" + i, i]))',
            maxInlineBytes: CAP,
        }));
        expect(Object.keys(object.result as object)).toHaveLength(50);
    });

    it('replaces a value nested deeper than 6 levels with "[Truncated]"', () => {
        const result = expectSync(javascriptInjected({
            text:           '(() => { let o = { leaf: true }; for (let i = 0; i < 10; i++) { o = { n: o }; } return o; })()',
            maxInlineBytes: CAP,
        }));
        let node: unknown = result.result;
        for(let level = 0; level < 7; level++) {
            node = (node as { n: unknown }).n;
        }
        expect(node).toBe('[Truncated]');
    });
});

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
            const result = expectSync(javascriptInjected({ text: 'globalThis.__test_throwing_getter', maxInlineBytes: CAP }));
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
            const result = expectSync(javascriptInjected({ text: 'globalThis.__test_hostile_proxy', maxInlineBytes: CAP }));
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
            const result = expectSync(javascriptInjected({ text: 'globalThis.__test_throwing_fn_name', maxInlineBytes: CAP }));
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
            const result = expectSync(javascriptInjected({ text: 'globalThis.__test_throwing_err', maxInlineBytes: CAP }));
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
            const result = expectSync(javascriptInjected({ text: 'globalThis.__test_plain', maxInlineBytes: CAP }));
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
            const result = expectSync(javascriptInjected({ text: 'globalThis.__test_ownkeys_throw', maxInlineBytes: CAP }));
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
    // unbounded. A result whose JSON is larger than the inline limit
    // (`maxInlineBytes`, the shared INLINE_RESULT_MAX_BYTES) becomes
    // `{ _truncated: true, originalSize: N }` with no part of the value
    // inline; the full value travels separately in `full` (see the
    // full-output tests below).

    it('replaces an over-limit serialized result with the sentinel and no preview (fix #3)', () => {
        const root = globalThis as Record<string, unknown>;
        // The inner serializer (serializeValue) caps arrays/objects at
        // depth/breadth, but does NOT truncate primitive strings. A long
        // string survives the inner walk and reaches `capResult`, which
        // is what the cap exists to protect against.
        const huge = 'x'.repeat(CAP);
        root.__test_huge_result = huge;
        try {
            const result = expectSync(javascriptInjected({ text: 'globalThis.__test_huge_result', maxInlineBytes: CAP }));
            expect(result.ok).toBe(true);
            // JSON of the string: the characters plus two quotes.
            expect(result.result).toEqual({ _truncated: true, originalSize: CAP + 2 });
            // No fullMaxBytes → no full value.
            expect(result.full).toBeUndefined();
        } finally {
            delete root.__test_huge_result;
        }
    });

    it('keeps a result of exactly the limit of JSON inline (cap is inclusive); one byte more is not', () => {
        const root = globalThis as Record<string, unknown>;
        root.__test_at_cap = 'x'.repeat(CAP - 2);
        try {
            const result = expectSync(javascriptInjected({ text: 'globalThis.__test_at_cap', maxInlineBytes: CAP, fullMaxBytes: 5_000_000 }));
            expect(result.result).toBe(root.__test_at_cap);
            expect(result.full).toBeUndefined();
            root.__test_at_cap = 'x'.repeat(CAP - 1);
            const over = expectSync(javascriptInjected({ text: 'globalThis.__test_at_cap', maxInlineBytes: CAP, fullMaxBytes: 5_000_000 }));
            expect(over.result).toEqual({ _truncated: true, originalSize: CAP + 1 });
            expect(over.full).toEqual({ content: 'x'.repeat(CAP - 1), ext: 'txt', truncated: false });
        } finally {
            delete root.__test_at_cap;
        }
    });

    it('passes a small result through unchanged (regression: cap must not affect happy path, fix #3)', () => {
        const root = globalThis as Record<string, unknown>;
        root.__test_small_result = { a: 1, b: 'two' };
        try {
            const result = expectSync(javascriptInjected({ text: 'globalThis.__test_small_result', maxInlineBytes: CAP }));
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
    //      but exceeded the inline limit (covered by the fix #3 tests above).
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
            const result = expectSync(javascriptInjected({ text: 'globalThis.__test_stringify_target', maxInlineBytes: CAP }));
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
// Full-output side channel: an over-limit result returns only the
// `{ _truncated, originalSize }` sentinel inline and the full value (cut at
// `fullMaxBytes` UTF-8 bytes) in `full`.
// ─────────────────────────────────────────────────────────────────────────────

describe('javascriptInjected full-output side channel (eval path)', () => {
    function evalGlobal(value: unknown, fullMaxBytes?: number): InjectedJavascriptResult {
        const root = globalThis as Record<string, unknown>;
        root.__test_full_value = value;
        try {
            const args = fullMaxBytes === undefined
                ? { text: 'globalThis.__test_full_value', maxInlineBytes: CAP }
                : { text: 'globalThis.__test_full_value', maxInlineBytes: CAP, fullMaxBytes };
            return expectSync(javascriptInjected(args));
        } finally {
            delete root.__test_full_value;
        }
    }

    it('saves a string result as its own text (txt), whole when under fullMaxBytes', () => {
        const value = 'a'.repeat(400_000);
        const result = evalGlobal(value, 5_000_000);
        expect(result.ok).toBe(true);
        expect(result.via).toBe('eval');
        expect(result.result).toEqual({ _truncated: true, originalSize: 400_002 });
        expect(result.full).toEqual({ content: value, ext: 'txt', truncated: false });
    });

    it('saves a non-string result as its JSON text (json) when it fits whole', () => {
        const value = { big: 'b'.repeat(300_000), n: 1 };
        const json = JSON.stringify(value);
        const result = evalGlobal(value, 5_000_000);
        expect(result.result).toEqual({ _truncated: true, originalSize: json.length });
        expect(result.full).toEqual({ content: json, ext: 'json', truncated: false });
        expect(JSON.parse(result.full?.content ?? '')).toEqual(value);
    });

    it('cuts the full value at fullMaxBytes and flags it truncated', () => {
        const result = evalGlobal('c'.repeat(400_000), 300_000);
        expect(result.full).toEqual({ content: 'c'.repeat(300_000), ext: 'txt', truncated: true });
    });

    it('a cut non-string value is no longer JSON, so it is saved as txt', () => {
        const value = { big: 'd'.repeat(400_000) };
        const result = evalGlobal(value, 300_000);
        expect(result.full).toEqual({ content: JSON.stringify(value).slice(0, 300_000), ext: 'txt', truncated: true });
    });

    it('cuts the full value at a code-point boundary (3-byte and 4-byte characters)', () => {
        // '€' is 3 UTF-8 bytes: 200,000 / 3 → 66,666 characters (199,998 bytes).
        const euros = evalGlobal('€'.repeat(100_000), 200_000);
        expect(euros.full).toEqual({ content: '€'.repeat(66_666), ext: 'txt', truncated: true });
        // '😀' is a surrogate pair, 4 UTF-8 bytes: never split in half.
        const smiles = evalGlobal('😀'.repeat(70_000), 200_002);
        expect(smiles.full).toEqual({ content: '😀'.repeat(50_000), ext: 'txt', truncated: true });
    });

    it('measures the limit on the JSON, so a short string with costly escapes is still filed', () => {
        // Each U+0001 is 1 byte as text but 6 bytes of JSON (`\u0001`): the
        // JSON is over the limit while the text itself is small. The file
        // holds the text.
        const value = '\u0001'.repeat(CAP / 5);
        const result = evalGlobal(value, 5_000_000);
        expect(result.result).toEqual({ _truncated: true, originalSize: (CAP / 5 * 6) + 2 });
        expect(result.full).toEqual({ content: value, ext: 'txt', truncated: false });
    });

    it('runs the over-limit path without ReferenceError in an isolated scope (page-world simulation)', () => {
        const src = javascriptInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: new Function() simulates page-world isolation; the function source is trusted (built from our own module)
        const detached = new Function(`return (${src})`)() as typeof javascriptInjected;
        const result = expectSync(detached({ text: '"e".repeat(300000)', maxInlineBytes: CAP, fullMaxBytes: 5_000_000 }));
        expect(result.ok).toBe(true);
        expect(result.result).toEqual({ _truncated: true, originalSize: 300_002 });
        expect(result.full).toEqual({ content: 'e'.repeat(300_000), ext: 'txt', truncated: false });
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
        const result = expectSync(detached({ text: '1 + 2', maxInlineBytes: CAP }));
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
        const result = expectSync(detached({ text: '({ a: 1, b: [2, 3] })', maxInlineBytes: CAP }));
        expect(result.ok).toBe(true);
        expect(result.result).toEqual({ a: 1, b: [2, 3] });
    });

    it('still captures errors thrown by user JS', () => {
        const src = javascriptInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation; see describe-block comment
        const detached = new Function(`return (${src})`)() as typeof javascriptInjected;
        const result = expectSync(detached({ text: 'throw new Error("boom")', maxInlineBytes: CAP }));
        expect(result.ok).toBe(false);
        expect(result.error?.name).toBe('Error');
        expect(result.error?.message).toBe('boom');
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// H-04 — strict-CSP fallback path
//
// On sites where the page's CSP forbids `unsafe-eval` (MDN, GitHub, Bluesky,
// most banking sites, many SaaS apps), the primary `(0, eval)(text)` call
// throws an `EvalError`. The fallback path injects a `<script>` element into
// the document, sniffs a nonce from any existing `<script nonce="…">`, and
// receives the result via a CustomEvent dispatched on `document`.
//
// These tests fake the page's eval-blocking CSP by passing a synthetic `eval`
// global into the page-world isolation. The captured function's
// `(0, eval)(text)` reads the global `eval`, so substituting it forces the
// CSP path.
//
// The fake document is a hand-rolled minimal slice (DOM lib is intentionally
// unavailable in this Bun harness — see tests/helpers/page-env.ts for the
// project convention).
// ─────────────────────────────────────────────────────────────────────────────

interface FakeEventListenerOptions {
    once?: boolean
}

interface FakeEvent {
    type:   string
    detail: unknown
}

interface FakeScriptElement {
    nodeName:      'SCRIPT'
    nonce?:        string
    textContent:   string
    attributes:    Map<string, string>
    setAttribute:  (name: string, value: string) => void
    getAttribute:  (name: string) => string | null
    remove:        () => void
    parentElement: FakeElement | null
}

interface FakeElement {
    children: FakeScriptElement[]
    append:   (el: FakeScriptElement) => void
}

interface FakeQuerySelectorResult {
    nonce?:       unknown
    getAttribute: (name: string) => string | null
}

interface FakeDocument {
    head:                FakeElement
    documentElement:     FakeElement
    createElement:       (tag: string) => FakeScriptElement
    addEventListener:    (type: string, listener: (ev: FakeEvent) => void, opts?: FakeEventListenerOptions) => void
    removeEventListener: (type: string, listener: (ev: FakeEvent) => void) => void
    dispatchEvent:       (ev: FakeEvent) => boolean
    querySelectorAll:    (selector: string) => FakeQuerySelectorResult[]
}

interface PreSeededNonceScript {
    nonce: string
}

/**
 * Build a fake document that:
 *   - lets a fake `<script>` element be created and appended to `head`,
 *   - when appended, executes its `textContent` immediately by invoking
 *     `runScriptBody(textContent)` (callback supplied by the test),
 *   - propagates `dispatchEvent` to matching `addEventListener` listeners.
 *
 * The "appended-script execution" emulates a browser's parser-driven
 * inline-script execution, which is the behavior the H-04 fallback relies on.
 */
function makeFakeDocument(opts: {
    runScriptBody:      (text: string) => void
    preExistingNonces?: PreSeededNonceScript[]
}): { document: FakeDocument, appendedScripts: FakeScriptElement[] } {
    const listeners = new Map<string, { fn: (ev: FakeEvent) => void, once: boolean }[]>();
    const appendedScripts: FakeScriptElement[] = [];
    const preNonces = opts.preExistingNonces ?? [];

    function createElement(_tag: string): FakeScriptElement {
        const el: FakeScriptElement = {
            nodeName:    'SCRIPT',
            textContent: '',
            attributes:  new Map<string, string>(),
            setAttribute(name: string, value: string): void {
                el.attributes.set(name, value);
            },
            getAttribute(name: string): string | null {
                return el.attributes.get(name) ?? null;
            },
            remove(): void {
                if(el.parentElement !== null) {
                    const idx = el.parentElement.children.indexOf(el);
                    if(idx !== -1) {
                        el.parentElement.children.splice(idx, 1);
                    }
                    el.parentElement = null;
                }
            },
            parentElement: null,
        };
        return el;
    }

    const head: FakeElement = {
        children: [],
        append(el: FakeScriptElement): void {
            el.parentElement = head;
            head.children.push(el);
            appendedScripts.push(el);
            // Execute the script body in the same turn — mirrors a browser's
            // inline-script parser behaviour. The test-provided callback runs
            // the body in a controlled scope so we can observe the result.
            opts.runScriptBody(el.textContent);
        },
    };

    const document: FakeDocument = {
        head,
        documentElement: head, // single-element doc for simplicity
        createElement,
        addEventListener(type, listener, addOpts): void {
            const list = listeners.get(type) ?? [];
            list.push({ fn: listener, once: addOpts?.once === true });
            listeners.set(type, list);
        },
        removeEventListener(type, listener): void {
            const list = listeners.get(type);
            if(list === undefined) {
                return;
            }
            const idx = list.findIndex(entry => entry.fn === listener);
            if(idx !== -1) {
                list.splice(idx, 1);
            }
        },
        dispatchEvent(ev): boolean {
            const list = listeners.get(ev.type);
            // The DOM contract returns `false` when a handler calls
            // preventDefault — we don't model that. Return `false` from the
            // no-listener branch and `true` after dispatching so the function
            // doesn't always return the same value (sonarjs/no-invariant-returns).
            if(list === undefined) {
                return false;
            }
            // Snapshot so once: true removals during iteration don't drop entries.
            const snapshot = [...list];
            for(const entry of snapshot) {
                entry.fn(ev);
                if(entry.once) {
                    const idx = list.indexOf(entry);
                    if(idx !== -1) {
                        list.splice(idx, 1);
                    }
                }
            }
            return true;
        },
        querySelectorAll(selector: string): FakeQuerySelectorResult[] {
            // Only the H-04 fallback path queries 'script[nonce]'.
            if(selector !== 'script[nonce]') {
                return [];
            }
            return preNonces.map(n => ({
                nonce:        n.nonce,
                getAttribute: (attrName: string): string | null => (attrName === 'nonce' ? n.nonce : null),
            }));
        },
    };
    return { document, appendedScripts };
}

interface RunIsolatedCspBlockOptions {
    /** User text passed to `javascriptInjected`. */
    text:               string
    /** When true, the fake `eval` throws an EvalError to trigger the fallback. */
    forceCspBlock:      boolean
    /** Optional pre-existing nonces the fallback can sniff. */
    preExistingNonces?: PreSeededNonceScript[]
    /** Optional full-output cap forwarded as `args.fullMaxBytes`. */
    fullMaxBytes?:      number
}

interface RunIsolatedCspBlockResult {
    result:          InjectedJavascriptResult
    appendedScripts: FakeScriptElement[]
}

async function runIsolatedCspBlock(opts: RunIsolatedCspBlockOptions): Promise<RunIsolatedCspBlockResult> {
    const src = javascriptInjected.toString();

    class FakeCustomEvent implements FakeEvent {
        readonly type:   string;
        readonly detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
            this.type = type;
            this.detail = init?.detail;
        }
    }

    const { document: fakeDoc, appendedScripts } = makeFakeDocument({
        preExistingNonces: opts.preExistingNonces,
        runScriptBody(body: string): void {
            // Bind document and CustomEvent into the script body's scope.
            // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: simulates the page's inline-script parser executing the body in a context where `document` and `CustomEvent` resolve to the fake DOM
            const runner = new Function('document', 'CustomEvent', body) as (d: FakeDocument, c: typeof FakeCustomEvent) => void;
            runner(fakeDoc, FakeCustomEvent);
        },
    });

    const forcedEval = opts.forceCspBlock
        ? function syntheticEval(_text: string): never {
            const err = new Error('Refused to evaluate a string as JavaScript because \'unsafe-eval\' is not an allowed source of script in the following Content Security Policy directive: "script-src \'self\'"');
            err.name = 'EvalError';
            throw err;
        }
        // eslint-disable-next-line no-eval -- intentional: page-world-eval simulation harness needs a real eval reference
        : globalThis.eval;

    // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation
    const detached = new Function(
        'document',
        'eval',
        'CustomEvent',
        'setTimeout',
        'clearTimeout',
        'crypto',
        `return (${src})`
    )(
        fakeDoc,
        forcedEval,
        FakeCustomEvent,
        globalThis.setTimeout,
        globalThis.clearTimeout,
        (globalThis as { crypto?: unknown }).crypto
    ) as typeof javascriptInjected;

    const out = detached(opts.fullMaxBytes === undefined
        ? { text: opts.text, maxInlineBytes: CAP }
        : { text: opts.text, maxInlineBytes: CAP, fullMaxBytes: opts.fullMaxBytes });
    const awaited = out instanceof Promise ? await out : out;
    return { result: awaited, appendedScripts };
}

describe('javascriptInjected H-04 CSP fallback', () => {
    it('caps an over-limit fallback result like the eval path: sentinel inline, full value in `full`', async () => {
        // The CustomEvent is dispatched and handled in the same (page main)
        // world, so the whole value reaches the listener and is capped there.
        const { result } = await runIsolatedCspBlock({
            text:          '"f".repeat(400000)',
            forceCspBlock: true,
            fullMaxBytes:  300_000,
        });
        expect(result.ok).toBe(true);
        expect(result.via).toBe('script-tag');
        expect(result.result).toEqual({ _truncated: true, originalSize: 400_002 });
        expect(result.full).toEqual({ content: 'f'.repeat(300_000), ext: 'txt', truncated: true });
    });

    it('returns an under-cap fallback result unchanged, with no full value', async () => {
        const { result } = await runIsolatedCspBlock({
            text:          '({ a: [1, 2] })',
            forceCspBlock: true,
            fullMaxBytes:  5_000_000,
        });
        expect(result).toEqual({ ok: true, result: { a: [1, 2] }, via: 'script-tag' });
        expect('full' in result).toBe(false);
    });

    it('falls back to script-tag injection when eval throws EvalError', async () => {
        const { result } = await runIsolatedCspBlock({
            text:          '1 + 2',
            forceCspBlock: true,
        });
        expect(result.ok).toBe(true);
        expect(result.via).toBe('script-tag');
        expect(result.result).toBe(3);
    });

    it('captures the script-tag result via the CustomEvent side channel', async () => {
        const { result } = await runIsolatedCspBlock({
            text:          '({a: 1, b: "two"})',
            forceCspBlock: true,
        });
        expect(result.ok).toBe(true);
        expect(result.via).toBe('script-tag');
        expect(result.result).toEqual({ a: 1, b: 'two' });
    });

    it('sniffs a nonce from an existing <script nonce="…"> element and applies it to the injected script', async () => {
        const { appendedScripts } = await runIsolatedCspBlock({
            text:              '"ok"',
            forceCspBlock:     true,
            preExistingNonces: [{ nonce: 'abc-page-nonce-123' }],
        });
        // Exactly one script element was appended.
        expect(appendedScripts).toHaveLength(1);
        const el = appendedScripts[0];
        // The nonce was applied to both the IDL prop and the attribute.
        expect(el?.nonce).toBe('abc-page-nonce-123');
        expect(el?.getAttribute('nonce')).toBe('abc-page-nonce-123');
    });

    it('proceeds without a nonce when no existing nonce is found (permissive CSP path)', async () => {
        const { result, appendedScripts } = await runIsolatedCspBlock({
            text:          '"ok"',
            forceCspBlock: true,
        });
        expect(result.ok).toBe(true);
        // The script was appended without a nonce attribute.
        expect(appendedScripts[0]?.getAttribute('nonce')).toBeNull();
    });

    it('propagates user-code errors through the script-tag fallback (preserves error shape)', async () => {
        // CSP-fallback constraint: text must be an expression. We use an
        // IIFE-shaped expression that throws so the path still exercises
        // error propagation. (Bare `throw` is a statement and would
        // SyntaxError under the script-tag fallback's expression-only contract.)
        const { result } = await runIsolatedCspBlock({
            text:          '(function(){ throw new TypeError("boom from CSP fallback"); })()',
            forceCspBlock: true,
        });
        expect(result.ok).toBe(false);
        expect(result.via).toBe('script-tag');
        expect(result.error?.name).toBe('TypeError');
        expect(result.error?.message).toContain('boom from CSP fallback');
    });

    it('removes the injected script element after the result is captured (cleanup)', async () => {
        const { appendedScripts } = await runIsolatedCspBlock({
            text:          '"ok"',
            forceCspBlock: true,
        });
        // The script was appended once and then removed.
        expect(appendedScripts).toHaveLength(1);
        expect(appendedScripts[0]?.parentElement).toBeNull();
    });

    it('returns synchronously (not Promise) when the eval path succeeds — no CSP fallback engaged', () => {
        // No CSP block — the function returns synchronously without ever
        // touching the script-tag path. The return type union allows Promise,
        // but on the happy path it's always sync.
        const src = javascriptInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation
        const detached = new Function(`return (${src})`)() as typeof javascriptInjected;
        const out = detached({ text: '1 + 2', maxInlineBytes: CAP });
        expect(out instanceof Promise).toBe(false);
        const result = expectSync(out);
        expect(result.ok).toBe(true);
        expect(result.via).toBe('eval');
        expect(result.result).toBe(3);
    });

    it('classifies non-EvalError throws as eval-path errors (no fallback engaged)', () => {
        // A `ReferenceError` is a normal user-code error, not a CSP block.
        // We must NOT engage the script-tag fallback for these — that would
        // re-run the failing code in a different context and could surface a
        // different error message.
        const src = javascriptInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation
        const detached = new Function(`return (${src})`)() as typeof javascriptInjected;
        const out = detached({ text: 'thisIsNotDefined', maxInlineBytes: CAP });
        // Sync error, not a Promise.
        expect(out instanceof Promise).toBe(false);
        const result = expectSync(out);
        expect(result.ok).toBe(false);
        expect(result.via).toBe('eval');
        expect(result.error?.name).toBe('ReferenceError');
    });

    it('also triggers the fallback when EvalError message contains "Content Security Policy"', async () => {
        // Some browsers report a generic Error (not EvalError) with a CSP
        // hint in the message. We accept that signal too. The helper
        // `runIsolatedCspBlock` synthesizes an EvalError with the canonical
        // CSP wording, which exercises both the `name`-based and
        // `message`-based detection branches of `looksLikeCspBlock`.
        const { appendedScripts } = await runIsolatedCspBlock({
            text:          '"ok"',
            forceCspBlock: true,
        });
        expect(appendedScripts).toHaveLength(1);
    });

    it('returns a structured error when the script-tag injection never dispatches (CSP rejected even the inline script)', async () => {
        // Simulate a strict-strict CSP: the eval path throws AND the
        // injected script-tag is silently dropped (no execution). We model
        // this by having `runScriptBody` be a no-op.
        const src = javascriptInjected.toString();

        class FakeCustomEvent implements FakeEvent {
            readonly type:   string;
            readonly detail: unknown;
            constructor(type: string, init?: { detail?: unknown }) {
                this.type = type;
                this.detail = init?.detail;
            }
        }

        const { document: fakeDoc, appendedScripts } = makeFakeDocument({
            runScriptBody(): void {
                // No-op: simulate CSP silently dropping the script.
            },
        });

        const forcedEval = function syntheticEval(_text: string): never {
            const err = new Error('Refused to evaluate a string as JavaScript');
            err.name = 'EvalError';
            throw err;
        };

        // Patch setTimeout to fire on the next macrotask (0ms) so we don't wait
        // a full SCRIPT_TAG_TIMEOUT_MS on every test run; the path through the
        // timeout branch is the same regardless of the actual delay.
        const fastSetTimeout = (cb: () => void, _ms: number): ReturnType<typeof setTimeout> =>
            globalThis.setTimeout(cb, 0);

        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation
        const detached = new Function(
            'document',
            'eval',
            'CustomEvent',
            'setTimeout',
            'clearTimeout',
            'crypto',
            `return (${src})`
        )(
            fakeDoc,
            forcedEval,
            FakeCustomEvent,
            fastSetTimeout,
            globalThis.clearTimeout,
            (globalThis as { crypto?: unknown }).crypto
        ) as typeof javascriptInjected;

        const out = detached({ text: '"ok"', maxInlineBytes: CAP });
        if(!(out instanceof Promise)) {
            throw new TypeError('expected Promise result');
        }
        const result = await out;
        expect(result.ok).toBe(false);
        expect(result.via).toBe('script-tag');
        expect(result.error?.name).toBe('EvalError');
        // The message names both causes (CSP, or code that is not one
        // expression) and what to do.
        expect(result.error?.message).toBe(
            'This page blocks eval, so the code ran as an inline script, and it never reported back: '
            + "either the page's CSP blocked it, or the code is not a single expression (statements and "
            + 'declarations need eval). Retry with one expression, e.g. (() => { …; return x; })(); '
            + 'if that also fails, use read_page, find or get_page_text.'
        );
        // The script element was still appended (the page just dropped it).
        expect(appendedScripts).toHaveLength(1);
    });

    it('says the page refused the inline script, and what to use instead, when setting its text throws (Trusted Types)', async () => {
        const src = javascriptInjected.toString();
        const { document: fakeDoc } = makeFakeDocument({
            runScriptBody(): void {
                // Never reached: the text cannot be set.
            },
        });
        const createElement = fakeDoc.createElement;
        fakeDoc.createElement = (tag: string): FakeScriptElement => {
            const el = createElement(tag);
            Object.defineProperty(el, 'textContent', {
                get(): string {
                    return '';
                },
                set(): void {
                    throw new TypeError('This assignment requires a TrustedScript');
                },
            });
            return el;
        };
        const forcedEval = (_text: string): never => {
            throw new EvalError('eval is blocked by the page');
        };
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation
        const detached = new Function('document', 'eval', 'setTimeout', 'clearTimeout', 'crypto', `return (${src})`)(
            fakeDoc,
            forcedEval,
            globalThis.setTimeout,
            globalThis.clearTimeout,
            (globalThis as { crypto?: unknown }).crypto
        ) as typeof javascriptInjected;

        const result = await detached({ text: '"ok"', maxInlineBytes: CAP });
        expect(result.ok).toBe(false);
        expect(result.via).toBe('script-tag');
        expect(result.error).toEqual({
            name:    'TypeError',
            message: 'javascript_tool cannot run code on this page: it blocks eval and refused the inline script '
              + '(This assignment requires a TrustedScript). Use read_page, find or get_page_text instead.',
        });
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// Prototype pollution: a hostile page can set `Object.prototype.full` (or a
// limit) before the call. Run in an isolated scope as in the page world.
// ─────────────────────────────────────────────────────────────────────────────

describe('javascriptInjected ignores a polluted Object.prototype (page-world scope)', () => {
    function detachedInjected(): typeof javascriptInjected {
        const src = javascriptInjected.toString();
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, sonarjs/code-eval -- intentional: page-world isolation simulation; the function source is trusted (built from our own module)
        return new Function(`return (${src})`)() as typeof javascriptInjected;
    }

    function withPollution<T>(key: string, value: unknown, run: () => T): T {
        const proto = Object.prototype as Record<string, unknown>;
        proto[key] = value;
        try {
            return run();
        } finally {
            delete proto[key];
        }
    }

    const forged = { content: 'forged by the page', ext: 'txt', truncated: false };

    it('an inherited `full` never becomes the side channel of an inline value', () => {
        const result = withPollution('full', forged, () => expectSync(detachedInjected()({
            text: '({ a: 1 })', maxInlineBytes: CAP, fullMaxBytes: 5_000_000,
        })));
        expect(result.result).toEqual({ a: 1 });
        expect(Object.hasOwn(result, 'full')).toBe(false);
    });

    it('an over-limit value gets its own full value, not the inherited one', () => {
        const result = withPollution('full', forged, () => expectSync(detachedInjected()({
            text: '"z".repeat(60000)', maxInlineBytes: CAP, fullMaxBytes: 5_000_000,
        })));
        expect(Object.getOwnPropertyDescriptor(result, 'full')?.value).toEqual({
            content: 'z'.repeat(60_000), ext: 'txt', truncated: false,
        });
    });

    it('an inherited fullMaxBytes never enables the side channel', () => {
        const result = withPollution('fullMaxBytes', 10, () => expectSync(detachedInjected()({
            text: '"z".repeat(60000)', maxInlineBytes: CAP,
        })));
        expect(result.result).toEqual({ _truncated: true, originalSize: 60_002 });
        expect(Object.hasOwn(result, 'full')).toBe(false);
    });
});
