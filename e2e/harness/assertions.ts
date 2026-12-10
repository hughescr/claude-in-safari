/**
 * Assertion + polling helpers for the e2e tool-test files.
 *
 * These wrap the raw {@link ToolResult} in the small vocabulary the tests use:
 *   - `expectOk(res)`          — assert success, return the parsed `data`.
 *   - `expectToolError(res, c)` — assert a tool-level error with code `c`,
 *                                 return the `errorData`.
 *   - `parseToolResult(res)`    — re-parse `res.text` (escape hatch).
 *   - `pollUntil(fn, opts)`     — retry an async predicate until truthy/timeout
 *                                 (rides out a load that outlasted `navigate`'s wait and a
 *                                 transient `tab_activation_lost`).
 *   - `readBackString/Number`   — `javascript_tool` round-trip that evaluates a
 *                                 JS expression in the tab and parses the value.
 *
 * `readBack*` reads a PAGE side-effect, which is how click/type tests prove
 * delivery (the tool return value cannot distinguish native vs synthetic).
 */

import { expect } from 'bun:test';
import { getClient } from './context';
import type { ToolResult } from './mcp-client';

/**
 * Assert the result is a success (not a tool-level error) and return its parsed
 * `data`. Fails the test with the error code/text when `isError` is true.
 */
export function expectOk(res: ToolResult): unknown {
    if(res.isError) {
        throw new Error(
            `Expected ok, got tool error [${res.errorCode ?? 'unknown'}]: ${res.text}`
        );
    }
    expect(res.isError).toBe(false);
    return res.data;
}

/**
 * Assert the result is a tool-level error with exactly `code` and return its
 * `errorData`. Fails when the call succeeded or the code differs.
 */
export function expectToolError(res: ToolResult, code: string): unknown {
    if(!res.isError) {
        throw new Error(`Expected tool error [${code}], got ok: ${res.text}`);
    }
    expect(res.isError).toBe(true);
    expect(res.errorCode).toBe(code);
    return res.errorData;
}

/**
 * Re-parse the result's first text block as JSON. Escape hatch for tests that
 * want the structured payload directly off a {@link ToolResult} without
 * asserting success (e.g. inspecting an error payload's shape). Returns
 * `undefined` on non-JSON text.
 */
export function parseToolResult(res: ToolResult): unknown {
    if(res.text.length === 0) {
        return undefined;
    }
    try {
        return JSON.parse(res.text);
    } catch{
        return undefined;
    }
}

/** Options for {@link pollUntil}. */
export interface PollOptions {
    /** Total budget before giving up (ms). */
    timeoutMs:  number
    /** Delay between attempts (ms). */
    intervalMs: number
}

/**
 * Poll `fn` until it resolves truthy or the budget elapses.
 *
 * Returns the first truthy value `fn` produced. Throws on timeout with the last
 * seen value/error in the message. `fn` rejecting is treated like a falsy
 * attempt (retried) — this is what lets a transient `tab_activation_lost` or a
 * not-yet-loaded page (one that outlasted navigate's load wait) ride through instead of
 * failing the test.
 */
export async function pollUntil<T>(
    fn: () => Promise<T>,
    opts: PollOptions
): Promise<T> {
    const deadline = Date.now() + opts.timeoutMs;
    let lastErr: unknown;
    let lastVal: unknown;

    while(true) {
        try {
            const val = await fn();
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- generic T is statically "always truthy" but callers return falsy sentinels (false/0/'') to signal "keep polling"
            if(val) {
                return val;
            }
            lastVal = val;
        } catch (err) {
            lastErr = err;
        }
        if(Date.now() >= deadline) {
            const detail = lastErr === undefined
                ? `last value: ${JSON.stringify(lastVal)}`
                : `last error: ${errToString(lastErr)}`;
            throw new Error(`pollUntil timed out after ${opts.timeoutMs}ms (${detail})`);
        }
        await sleep(opts.intervalMs);
    }
}

/** Stringify an unknown caught value without risking `[object Object]`. */
function errToString(err: unknown): string {
    if(err instanceof Error) {
        return err.message;
    }
    return typeof err === 'string' ? err : JSON.stringify(err);
}

/** Promise-based delay. Real timer is intentional here (e2e, not unit). */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

/**
 * Evaluate `jsExpr` in `tabId` via `javascript_tool` and return the raw
 * {@link ToolResult}. The page must be CSP-free for `javascript_tool` to
 * evaluate — the fixtures are served with no CSP header for exactly this.
 *
 * The wire shape is `{ action: 'javascript_exec', text, tabId }` (all three
 * required) — there is NO `code` param. `parseJavascriptParams`
 * (`src/extension/input/handlers.ts`) hard-rejects a missing/wrong `action` or
 * a non-string `text`, so the param names here are load-bearing.
 */
async function evalInTab(tabId: number, jsExpr: string): Promise<ToolResult> {
    return getClient().callTool('javascript_tool', {
        action: 'javascript_exec',
        text:   jsExpr,
        tabId,
    });
}

/**
 * Read a STRING value back from the page by evaluating `jsExpr` via
 * `javascript_tool`. The expression should evaluate to a string (e.g.
 * `document.getElementById('count').textContent`).
 *
 * The handler result's `result` field carries the evaluated value; we coerce to
 * string. Throws if the call errored.
 */
export async function readBackString(tabId: number, jsExpr: string): Promise<string> {
    const res = await evalInTab(tabId, jsExpr);
    if(res.isError) {
        throw new Error(
            `readBackString eval failed [${res.errorCode ?? 'unknown'}]: ${res.text}`
        );
    }
    return String(extractEvalResult(res.data));
}

/**
 * Read a NUMBER value back from the page (e.g. `window.__e2eClicks`). Parses the
 * evaluated value with `Number(...)`. Throws if the call errored or the value is
 * not a finite number.
 */
export async function readBackNumber(tabId: number, jsExpr: string): Promise<number> {
    const res = await evalInTab(tabId, jsExpr);
    if(res.isError) {
        throw new Error(
            `readBackNumber eval failed [${res.errorCode ?? 'unknown'}]: ${res.text}`
        );
    }
    const n = Number(extractEvalResult(res.data));
    if(!Number.isFinite(n)) {
        throw new TypeError(`readBackNumber: non-numeric value from ${jsExpr}: ${res.text}`);
    }
    return n;
}

/**
 * Read a JSON-serialisable value back from the page: evaluates
 * `JSON.stringify(<jsExpr>)` and parses it. Use for the fixtures' event logs
 * (`window.__e2eMouse`, `window.__e2eKeys`, …), whose records the tests then
 * assert field by field. The `T` is the caller's claim about the shape.
 */
export async function readBackJson<T>(tabId: number, jsExpr: string): Promise<T> {
    const json = await readBackString(tabId, `JSON.stringify(${jsExpr})`);
    return JSON.parse(json) as T;
}

/**
 * Pull the evaluated value out of a `javascript_tool` success payload.
 *
 * The handler returns an object; the evaluated value lives under `result`.
 * When the expression threw, the payload is `{ error: { name, message } }`
 * instead (still a tool success): that throws here with the page's error, as
 * does any other shape, so a read-back never coerces an error object into a
 * value a test could mistake for page state.
 */
function extractEvalResult(data: unknown): unknown {
    if(data !== null && typeof data === 'object' && 'result' in data) {
        return (data).result;
    }
    throw new Error(`javascript_tool read-back returned no result: ${JSON.stringify(data)}`);
}
