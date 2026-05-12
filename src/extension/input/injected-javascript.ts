/**
 * Page-world injected function for `javascript_tool`.
 *
 * Wraps `eval(text)` with a try/catch and returns a structured-clone-safe
 * payload. The function is passed to `chrome.scripting.executeScript({ func,
 * world: 'MAIN' })`, which serializes it via `.toString()` and evaluates the
 * source text in the page's main world.
 *
 * CRITICAL: Page-world execution has NO access to the extension's module
 * scope — only what is literally in the function body at `.toString()` time.
 * Therefore ALL helpers and constants used by `javascriptInjected` must be
 * defined INSIDE the function body. Module-level helpers are unreachable from
 * the page world and would produce `ReferenceError` at runtime.
 *
 * IMPORTANT: This runs in the page's main world (`world: "MAIN"` is passed at
 * `executeScript` time). The user's code therefore has access to page globals
 * but **not** to the extension's `chrome.runtime`.
 */

export interface InjectedJavascriptArgs {
    text: string
}

export interface InjectedJavascriptResult {
    ok:      boolean
    result?: unknown
    error?:  { name: string, message: string }
}

export function javascriptInjected(args: InjectedJavascriptArgs): InjectedJavascriptResult {
    // ─── Constants ──────────────────────────────────────────────────────────
    // All helpers and constants must live inside this function body so they
    // are included verbatim when `executeScript` serializes the function via
    // `.toString()` for evaluation in the page's main world.

    /**
     * Maximum serialized-result size, in UTF-8 bytes (review pass #12 fix #3).
     *
     * Without this cap, a buggy or hostile-page eval can return a multi-MB
     * structure that flows through `executeScript` → IPC → JSON-RPC unbounded.
     * 256 KB is generous for any reasonable inspection use (DOM nodes, query
     * results, JSON state) yet small enough to bound peak SW memory and IPC
     * payload size when the model executes a query like
     * `JSON.stringify(window)` or accidentally returns a huge graph.
     *
     * When the serialized payload exceeds the cap we replace the result with a
     * sentinel `{ _truncated: true, originalSize: N }`. The model gets a clear
     * signal that its query was too broad and can refine.
     */
    const MAX_RESULT_BYTES = 256 * 1024;

    const SERIALIZE_MAX_DEPTH = 6;
    const SERIALIZE_MAX_KEYS = 50;

    /**
     * Sentinel returned by {@link convertPrimitive} when the value is not a
     * primitive (object reference). Using a unique symbol-shaped object means
     * the conversion result `null` / `undefined` / `0` / `''` are still
     * distinguishable from "fall through to object handling".
     */
    const NOT_PRIMITIVE = Symbol('not-primitive');

    // ─── Type ────────────────────────────────────────────────────────────────

    interface ClassifyResult {
        isArray:  boolean
        isDate:   boolean
        isRegExp: boolean
        isError:  boolean
    }

    // ─── Helpers ─────────────────────────────────────────────────────────────

    /**
     * Hostile-page brand check. `instanceof` invokes `Symbol.hasInstance`
     * (and on Proxies, `getPrototypeOf`), both of which can throw on a
     * malicious page. Wrap the suite once and fall back to "treat as plain
     * object" so a single bad target doesn't drop the entire walk.
     */
    function classifyValue(v: unknown): ClassifyResult {
        try {
            return {
                isArray:  Array.isArray(v),
                isDate:   v instanceof Date,
                isRegExp: v instanceof RegExp,
                isError:  v instanceof Error,
            };
        } catch{
            return { isArray: false, isDate: false, isRegExp: false, isError: false };
        }
    }

    /**
     * Tag-shape conversions for branded types. Each branch wraps the
     * conversion in its own try/catch so a hostile getter on a Date / RegExp /
     * Error doesn't propagate.
     */
    function convertBranded(v: unknown, c: ClassifyResult): unknown {
        if(c.isDate) {
            try {
                return (v as Date).toISOString();
            } catch{
                return '[Throwing getter]';
            }
        }
        if(c.isRegExp) {
            try {
                return (v as RegExp).toString();
            } catch{
                return '[Throwing getter]';
            }
        }
        // isError — name and message are independently guarded so a single bad
        // property doesn't discard the other.
        const e = v as Error;
        let name: string;
        let message: string;
        try {
            name = e.name;
        } catch{
            name = 'Error';
        }
        try {
            message = e.message;
        } catch{
            message = '[Throwing getter]';
        }
        return { name, message };
    }

    /**
     * Convert a function value to a `[Function: name]` placeholder. `.name`
     * is itself read through a try/catch because a hostile function can
     * install a throwing `name` getter via `Object.defineProperty`.
     *
     * Kept inside `javascriptInjected` (not at module scope) so the helper
     * is included verbatim when `executeScript` serializes the function for
     * page-world evaluation — module-scope helpers are unreachable there.
     */
    // eslint-disable-next-line unicorn/consistent-function-scoping -- must remain inside for page-world .toString() serialization; moving to module scope makes it unreachable in the page world
    function convertFunction(v: unknown): string {
        let name: string | undefined;
        try {
            const raw = (v as { name?: unknown }).name;
            name = typeof raw === 'string' ? raw : undefined;
        } catch{
            name = undefined;
        }
        return `[Function: ${name !== undefined && name !== '' ? name : 'anonymous'}]`;
    }

    /**
     * Convert a primitive value to its serialized form. Returns the unique
     * {@link NOT_PRIMITIVE} sentinel for object/function values so the caller
     * can dispatch on it without a second `typeof` check. Functions are also
     * primitive-shaped here because they collapse to a `[Function: name]`
     * placeholder rather than walked recursively.
     */
    function convertPrimitive(v: unknown): unknown {
        if(v === null || v === undefined) {
            return v;
        }
        const t = typeof v;
        if(t === 'string' || t === 'number' || t === 'boolean') {
            return v;
        }
        if(t === 'bigint') {
            return `${(v as bigint).toString()}n`;
        }
        if(t === 'symbol') {
            return (v as symbol).toString();
        }
        if(t === 'function') {
            return convertFunction(v);
        }
        return NOT_PRIMITIVE;
    }

    /**
     * Inline structured-clone-safe serializer mirroring `safe-serialize.ts` but
     * tiny enough to inline into the page-world bundle. Caps depth/breadth so a
     * cyclic page object can't blow the wire payload.
     *
     * Hostile-page hardening: a page can install throwing getters, throwing
     * `getPrototypeOf` Proxy traps, throwing `ownKeys` traps, throwing
     * `Symbol.hasInstance` overrides, or hostile `@@iterator` patches. Any of
     * those would otherwise propagate out of `walk`, surface to the caller as an
     * eval *error*, and discard the legitimate return value. We mirror
     * `safe-serialize.ts`'s defenses (Round 4 expansion):
     *
     *   - Top-level `try/catch` returns `'[Serialization failed]'` so the
     *     enclosing `javascriptInjected` still reports `ok: true`.
     *   - `Object.keys` wrapped against `ownKeys` Proxy traps.
     *   - `instanceof` suite wrapped against `getPrototypeOf` /
     *     `Symbol.hasInstance` traps.
     *   - Property reads wrapped against throwing getters; the missing value is
     *     replaced with the `'[Throwing getter]'` placeholder.
     *
     * We deliberately don't refactor to share code with `safe-serialize.ts` — the
     * two serializers have different output shapes (safe-serialize emits a
     * structured wire shape with `__type` envelopes; this one returns whatever
     * JSON-shape matches the value) and the duplication is cheap.
     */
    function serializeValue(value: unknown): unknown {
        const seen = new WeakMap<object, true>();

        function walkObject(v: object, depth: number): unknown {
            let keys: string[];
            try {
                keys = Object.keys(v).slice(0, SERIALIZE_MAX_KEYS);
            } catch{
                return '[Throwing getter]';
            }
            const out: Record<string, unknown> = {};
            for(const key of keys) {
                let propValue: unknown;
                try {
                    propValue = (v as Record<string, unknown>)[key];
                } catch{
                    out[key] = '[Throwing getter]';
                    continue;
                }
                out[key] = walk(propValue, depth + 1);
            }
            return out;
        }

        function walk(v: unknown, depth: number): unknown {
            try {
                return walkInner(v, depth);
            } catch{
                // Top-level catch-all: any uncaught throw from a hostile page
                // (Proxy trap, throwing prototype, etc.) collapses to a typed
                // marker rather than propagating up and turning the legitimate
                // eval result into an error.
                return '[Serialization failed]';
            }
        }

        function walkInner(v: unknown, depth: number): unknown {
            const primitive = convertPrimitive(v);
            if(primitive !== NOT_PRIMITIVE) {
                return primitive;
            }
            if(depth > SERIALIZE_MAX_DEPTH) {
                return '[Truncated]';
            }
            // Narrowed: v is an object reference after the primitive guard.
            const obj = v as object;
            if(seen.has(obj)) {
                return '[Circular]';
            }
            seen.set(obj, true);
            const c = classifyValue(v);
            if(c.isArray) {
                // Iterating `v` directly would invoke `@@iterator` (patchable);
                // `slice` is safer but still goes through the proxy. Wrap.
                try {
                    return (v as unknown[]).slice(0, SERIALIZE_MAX_KEYS).map(item => walk(item, depth + 1));
                } catch{
                    return '[Throwing iterator]';
                }
            }
            if(c.isDate || c.isRegExp || c.isError) {
                return convertBranded(v, c);
            }
            return walkObject(obj, depth);
        }

        return walk(value, 0);
    }

    /**
     * Cap a serialized JS eval result at MAX_RESULT_BYTES UTF-8 bytes. Returns
     * the original value when under the cap; otherwise a truncation sentinel
     * with the would-have-been size for debugging.
     *
     * Hostile-page note: `JSON.stringify` itself can throw on values
     * `serializeValue` doesn't already collapse (e.g. a hostile `toJSON`
     * thrower we missed). Wrap in try/catch so a stringify failure surfaces as
     * a typed sentinel rather than discarding the legitimate eval result.
     */
    function capResult(value: unknown): unknown {
        // `JSON.stringify` is typed as `string` but at runtime returns `undefined`
        // for top-level `undefined` / functions / symbols. Use `typeof` so the
        // guard is honest about that runtime possibility without tripping
        // sonarjs/different-types-comparison (a `=== undefined` check on a
        // declared `string` looks always-false to the rule).
        let serialized: string;
        try {
            serialized = JSON.stringify(value);
        } catch{
            return { _truncated: true, reason: 'stringify-failed' };
        }

        if(typeof serialized !== 'string') {
            // Top-level `undefined` / function / symbol — already
            // structured-clone safe via `serializeValue`, byte-cost zero.
            return value;
        }
        const bytes = new TextEncoder().encode(serialized).length;
        if(bytes <= MAX_RESULT_BYTES) {
            return value;
        }
        return { _truncated: true, originalSize: bytes };
    }

    // ─── Main body ──────────────────────────────────────────────────────────

    try {
        // The MCP contract: "result of the last expression". `eval` already
        // returns the last completion value, which matches.
        // eslint-disable-next-line no-eval -- the entire purpose of javascript_tool is to evaluate user code in the page
        const value: unknown = (0, eval)(args.text);
        return { ok: true, result: capResult(serializeValue(value)) };
    } catch (err) {
        if(err instanceof Error) {
            return { ok: false, error: { name: err.name, message: err.message } };
        }
        return { ok: false, error: { name: 'UnknownError', message: String(err) } };
    }
}
