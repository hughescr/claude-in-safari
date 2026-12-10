/**
 * Tool handlers for the `ext-input` module: `javascript_tool`, `form_input`.
 *
 * `javascript_tool` evaluates user-provided code in the page's main world via
 * `executeScript({ world: "MAIN" })`. The injected wrapper (see
 * `./injected-javascript.ts`) catches both sync and async-rejection errors
 * and returns a structured payload.
 *
 * `form_input` resolves the user-supplied `ref_id` through the per-tab
 * ref-map, then injects `formInputInjected` to set the value and dispatch
 * `input`/`change` events.
 */

import {
    InvalidParamsError,
    InvariantViolationError,
    RefStaleError,
    RefUnknownError,
    TabNotFoundError
} from '../../errors';
import {
    FULL_OUTPUT_MAX,
    type FullOutput,
    INLINE_RESULT_MAX_BYTES,
    type RefMap,
    exceedsInlineLimit,
    validateRefId
} from '../../shared';
import { isObject } from '../../utils';
import {
    type InjectedFormInputArgs,
    type InjectedFormInputResult,
    formInputInjected
} from './injected-form-input';
import {
    type InjectedJavascriptArgs,
    type InjectedJavascriptResult,
    javascriptInjected
} from './injected-javascript';

interface ExecuteScriptFrameResult<T> { result?: T, error?: unknown }

export interface InputBrowserApi {
    scripting: {
        executeScript: <T, A extends unknown[]>(
            details: {
                target: { tabId: number, allFrames?: boolean }
                func:   (...args: A) => T
                args:   A
                world?: 'MAIN' | 'ISOLATED'
            }
        ) => Promise<ExecuteScriptFrameResult<T>[]>
    }
}

interface InputHandlerDeps {
    browser: InputBrowserApi
    refMap:  RefMap
}

/**
 * Attempt to rehydrate a plain-object or primitive error value into a real
 * `Error` instance so that the existing `instanceof Error` branch checks in
 * `unwrapFrame` can catch it.
 *
 * When an injected page-world function throws, the error crosses the
 * extension/page structured-clone boundary. The structured-clone algorithm
 * preserves `Error` objects on Chrome, but Safari (and some Chrome edge
 * cases) may strip the prototype, delivering the value as a plain object
 * `{ message, name, stack }`. That object fails `instanceof Error`, falls
 * through all typed checks, and surfaces to the caller as the meaningless
 * "executeScript reported a non-Error error" invariant-violation — hiding
 * the actual error message.
 *
 * Rehydration rules:
 *   - Already an Error → return as-is.
 *   - String → `new Error(str)`.
 *   - Plain object with a `message: string` field → `new Error(message)`,
 *     with `name` copied when present and a string.
 *   - Anything else → `undefined` (fall through to invariant-violation with
 *     the raw value included so it's debuggable).
 */
function rehydrateError(raw: unknown): Error | undefined {
    if(raw instanceof Error) {
        return raw;
    }
    if(typeof raw === 'string') {
        return new Error(raw);
    }
    if(typeof raw === 'object' && raw !== null) {
        const obj = raw as { message?: unknown, name?: unknown };
        if(typeof obj.message === 'string') {
            const e = new Error(obj.message);
            if(typeof obj.name === 'string') {
                e.name = obj.name;
            }
            return e;
        }
    }
    return undefined;
}

function unwrapFrame<T>(frames: ExecuteScriptFrameResult<T>[], tool: string, tabId: number): T {
    if(frames.length === 0) {
        throw new InvariantViolationError(tool, 'executeScript returned no frame results', { tabId });
    }
    const first = frames[0];
    if(first === undefined) {
        throw new InvariantViolationError(tool, 'first frame result undefined', { tabId });
    }
    if(first.error !== undefined) {
        const err = rehydrateError(first.error);
        if(err !== undefined) {
            if(/no tab with id/i.test(err.message)) {
                throw new TabNotFoundError(`${tool}: tab ${tabId.toString()} not found`, { tabId });
            }
            throw err;
        }
        throw new InvariantViolationError(tool, 'executeScript reported a non-Error error', { error: first.error });
    }
    if(first.result === undefined) {
        throw new InvariantViolationError(tool, 'executeScript returned no result', { tabId });
    }
    return first.result;
}

/**
 * `world` is selectable: `javascript_tool` runs user-supplied code in MAIN
 * (the page's globals are the whole point), while `form_input` runs in
 * ISOLATED (it looks up `inj_<N>` registry keys allocated by
 * `find`/`read_page`, which live in the extension's content-script
 * `globalThis` — not the page's `window`). See commits a9a3cf4 + b1929ec
 * for the security rationale behind the ISOLATED registry placement.
 */
function callExecuteScript<T, A extends unknown[]>(
    deps: InputHandlerDeps,
    tabId: number,
    func: (...args: A) => T,
    args: A,
    world: 'MAIN' | 'ISOLATED' = 'MAIN'
): Promise<ExecuteScriptFrameResult<T>[]> {
    return deps.browser.scripting.executeScript<T, A>({
        target: { tabId },
        func,
        args,
        world,
    });
}

// ─────────────────── javascript_tool ───────────────────

interface JavascriptToolParams {
    action: string
    text:   string
    tabId:  number
}

interface JavascriptToolResult {
    result?:      unknown
    error?:       { name: string, message: string }
    /**
     * Which page-world path produced this result, surfaced to the wire so the
     * model can distinguish them. The Safari-effective `javascript_tool`
     * description (the `safariSchemaOverlays` entry in
     * `app/ClaudeSafariConnector/ToolRegistry.swift`) promises this field:
     * `"eval"` for the primary `(0, eval)(text)` path, `"csp_fallback"` for
     * the strict-CSP `<script>`-tag injection path. That published contract
     * MUST be honored, so the handler maps the injected function's internal
     * `via` discriminator (`'eval'` / `'script-tag'`) onto these wire values
     * instead of consuming it silently.
     */
    method:       'eval' | 'csp_fallback'
    /**
     * Reserved side channel (see `src/shared/full-output.ts`): the value
     * (as serialised for the reply) when `result` is the over-limit sentinel
     * `{ _truncated: true, originalSize }`, and only then. Never reaches the
     * MCP client — the app saves it and adds `fullOutputPath` & co.
     */
    _fullOutput?: FullOutput
}

/**
 * Map the injected function's internal path discriminator (`via`) onto the
 * wire-facing `method` value the Safari overlay description advertises:
 *   - `'eval'`       → `'eval'`        (primary `(0, eval)(text)` path)
 *   - `'script-tag'` → `'csp_fallback'` (strict-CSP `<script>`-tag fallback)
 *
 * `via` is optional on `InjectedJavascriptResult` for forward-compatibility;
 * a missing/unknown value defaults to `'eval'` because that is the only path
 * an old injected bundle without the discriminator could have taken (the
 * `<script>`-tag fallback always stamps `via: 'script-tag'`).
 */
function viaToMethod(via: 'eval' | 'script-tag' | undefined): 'eval' | 'csp_fallback' {
    return via === 'script-tag' ? 'csp_fallback' : 'eval';
}

/**
 * Maximum size of the user-supplied script text, in UTF-16 code units
 * (review pass #12 fix #4). Without this cap a buggy or hostile-page
 * loop that hands us a 100 MB string forces `executeScript` to ferry the
 * whole payload across the message boundary, then the page world to
 * eval-allocate it. 1 MB is far larger than any reasonable script — the
 * upstream connector's eval form fits in a few hundred bytes typically —
 * and small enough to bound peak memory.
 *
 * Measured in JS string `.length` (UTF-16 code units). UTF-8 byte count is
 * within 3× of that; we don't bother encoding to measure, the loose
 * cap is sufficient.
 */
const MAX_JS_TEXT_LENGTH = 1_000_000;

function parseJavascriptParams(raw: unknown): JavascriptToolParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('javascript_tool: params must be an object');
    }
    const { action, text, tabId } = raw;
    if(typeof action !== 'string') {
        throw new InvalidParamsError('javascript_tool: action must be a string', { received: action });
    }
    if(action !== 'javascript_exec') {
        throw new InvalidParamsError(`javascript_tool: unsupported action "${action}"`, { received: action });
    }
    if(typeof text !== 'string') {
        throw new InvalidParamsError('javascript_tool: text must be a string', { received: text });
    }
    if(text.length > MAX_JS_TEXT_LENGTH) {
        throw new InvalidParamsError(
            `javascript_tool: text exceeds ${MAX_JS_TEXT_LENGTH.toString()} chars (got ${text.length.toString()})`,
            { length: text.length, limit: MAX_JS_TEXT_LENGTH }
        );
    }
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('javascript_tool: tabId must be an integer', { received: tabId });
    }
    return { action, text, tabId };
}

export function buildJavascriptHandler(deps: InputHandlerDeps): (params: unknown, ctx: { mcpUuid: string }) => Promise<JavascriptToolResult> {
    return async (rawParams: unknown, _ctx: { mcpUuid: string }): Promise<JavascriptToolResult> => {
        const { text, tabId } = parseJavascriptParams(rawParams);
        const args: InjectedJavascriptArgs = { text, maxInlineBytes: INLINE_RESULT_MAX_BYTES, fullMaxBytes: FULL_OUTPUT_MAX };
        // H-04: `javascriptInjected` returns `InjectedJavascriptResult` synchronously
        // on the primary `(0, eval)(text)` path and `Promise<InjectedJavascriptResult>`
        // on the CSP-fallback path. `chrome.scripting.executeScript` awaits Promise
        // returns automatically, so by the time `frames` resolves the frame
        // `result` is always the awaited `InjectedJavascriptResult`. Annotate
        // explicitly so downstream `result.ok` / `result.result` narrow correctly.
        let frames: ExecuteScriptFrameResult<InjectedJavascriptResult>[];
        try {
            // boundary cast: javascriptInjected returns InjectedJavascriptResult | Promise<…>; executeScript awaits the Promise variant before returning, so the awaited frame result is always InjectedJavascriptResult. The TS-inferred Awaited<…> of the union widens to the union itself, losing the narrowing — re-narrow at the boundary.
            const inferred = await callExecuteScript(deps, tabId, javascriptInjected, [args]);
            frames = inferred as ExecuteScriptFrameResult<InjectedJavascriptResult>[];
        } catch (err) {
            if(err instanceof Error && /no tab with id/i.test(err.message)) {
                throw new TabNotFoundError(`javascript_tool: tab ${tabId.toString()} not found`, { tabId });
            }
            throw err;
        }
        const result = unwrapFrame(frames, 'javascript_tool', tabId);
        const method = viaToMethod(result.via);
        if(!result.ok) {
            return { error: result.error, method };
        }
        const out: JavascriptToolResult = { result: result.result, method };
        if(isOverLimitSentinel(result.result)) {
            // The page-world function already cut `full.content` at
            // FULL_OUTPUT_MAX UTF-8 bytes on a code-point boundary. `full`
            // is forwarded ONLY beside the sentinel: anywhere else it is not
            // ours (a hostile page can forge it) and is dropped.
            if(result.full !== undefined) {
                out._fullOutput = result.full;
            }
            return out;
        }
        // The page world measured the value alone; what is sent is the
        // wrapped result, a few bytes larger. Decide on that, so a value in
        // the gap goes to a file like any other over-limit value.
        return exceedsInlineLimit(out) ? overLimitResult(result.result, method) : out;
    };
}

/** True when `value` is the page world's over-limit sentinel `{ _truncated: true, … }`. */
function isOverLimitSentinel(value: unknown): boolean {
    return isObject(value) && value._truncated === true;
}

/**
 * The over-limit result for a value the page world returned inline (its JSON
 * fits the inline limit on its own, so it is never cut): the sentinel and the
 * value as the `_fullOutput` side channel, in the page world's format — a
 * string as itself (`txt`), anything else as its JSON (`json`).
 */
function overLimitResult(value: unknown, method: JavascriptToolResult['method']): JavascriptToolResult {
    const json = JSON.stringify(value);
    const isText = typeof value === 'string';
    return {
        result:      { _truncated: true, originalSize: new TextEncoder().encode(json).length },
        method,
        _fullOutput: { content: isText ? value : json, ext: isText ? 'txt' : 'json', truncated: false },
    };
}

// ─────────────────── form_input ───────────────────

interface FormInputParams {
    ref:   string
    value: string | number | boolean | string[]
    tabId: number
}

interface FormInputResult {
    ref:     string
    value:   string | number | boolean
    applied: boolean
    reason?: string
}

/**
 * Type guard for the `string[]` form of `form_input.value`.
 *
 * **Safari-specific schema extension (review pass #14 fix #3).** Upstream
 * `claude-in-chrome` accepts `string|number|boolean` only; the Safari
 * connector additionally accepts `string[]` so the `<select multiple>`
 * REPLACE-semantics path in `injected-form-input.ts` is reachable from
 * the wire. Without this extension the page-world array branch is
 * unreachable dead code: a model that passes `value: ["a", "b"]` would
 * be rejected here at the boundary before ever reaching the page world.
 *
 * The schema-shape divergence is applied at `tools/list` time by the
 * `safariSchemaOverlays` map in `app/ClaudeSafariConnector/ToolRegistry.swift`
 * — the snapshot file (`tests/fixtures/tool-schemas.snapshot.json`)
 * stays character-for-character verbatim from upstream, and the upstream
 * pin test (`tests/schemas/upstream-pin.test.ts`) verifies that
 * invariant. The runtime accept set here is the upstream set ∪ Safari
 * extension; that asymmetry is intentional (the runtime is on the Safari
 * side, so it MUST accept everything it advertises plus everything
 * upstream advertises).
 *
 * Each array element is required to be a string. Mixed-type arrays
 * (`["a", 1, true]`) are rejected — the page-world helper compares each
 * element to option `value`/textContent which are strings, so a
 * heterogeneous array would be ambiguous (does `1` mean the string
 * `"1"`?). The strict shape avoids that ambiguity.
 *
 * Drift accepted because:
 *   1. Safari has no equivalent of Chrome's multi-call protocol idioms;
 *      a model that needs to select multiple options on a `<select
 *      multiple>` realistically must send them in one call.
 *   2. The upstream-pin test only checks tool count + name set + shape,
 *      not specific schema content, so the runtime overlay doesn't break
 *      the pin.
 *   3. Documented in `docs/PROTOCOL.md` "Safari-specific schema differences".
 */
function isStringArray(v: unknown): v is string[] {
    return Array.isArray(v) && v.every(item => typeof item === 'string');
}

/**
 * Hard ceiling on `form_input.value: string[]` length (review pass #14
 * Security review). The page-world helper builds `new Set(requested)`
 * and walks every `<option>` against it; without a cap, a hostile or
 * buggy producer that hands us `value: [...10_000_000 strings]` would
 * blow service-worker memory before the request ever reached the page.
 *
 * 64 is comfortably above any realistic `<select multiple>` (the
 * largest real-world cases — country / time-zone pickers — top out at
 * ~250 options, and selecting more than a few of them at once is rare).
 * Pinning the cap below the realistic upper bound on legitimate use is
 * deliberate: above this size the array form is almost certainly a
 * mistake or an attack, and the InvalidParamsError lets the caller
 * notice and fall back to per-option calls.
 */
const MAX_FORM_INPUT_ARRAY_LENGTH = 64;

function parseFormInputParams(raw: unknown): FormInputParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('form_input: params must be an object');
    }
    const { ref, value, tabId } = raw;
    // Allowlist enforcement at the boundary: every ref-accepting tool must
    // reject anything outside `ref_<digits>` before the value is forwarded
    // to the per-tab ref-map (and from there into a CSS attribute selector
    // the page-world injected helpers build). See `validateRefId` docstring.
    validateRefId(ref, 'form_input');
    if(
        typeof value !== 'string'
        && typeof value !== 'number'
        && typeof value !== 'boolean'
        && !isStringArray(value)
    ) {
        throw new InvalidParamsError(
            'form_input: value must be string|number|boolean|string[]',
            { received: value }
        );
    }
    if(isStringArray(value) && value.length > MAX_FORM_INPUT_ARRAY_LENGTH) {
        throw new InvalidParamsError(
            `form_input: value array length ${value.length.toString()} exceeds maximum ${MAX_FORM_INPUT_ARRAY_LENGTH.toString()}`,
            { length: value.length, limit: MAX_FORM_INPUT_ARRAY_LENGTH }
        );
    }
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('form_input: tabId must be an integer', { received: tabId });
    }
    return { ref, value, tabId };
}

export function buildFormInputHandler(deps: InputHandlerDeps): (params: unknown, ctx: { mcpUuid: string }) => Promise<FormInputResult> {
    return async (rawParams: unknown, ctx: { mcpUuid: string }): Promise<FormInputResult> => {
        const { ref, value, tabId } = parseFormInputParams(rawParams);
        const entry = deps.refMap.resolve(tabId, ctx.mcpUuid, ref);
        if(entry === undefined) {
            // The background `RefMap` has no record of this ref. The model
            // either invented the id, copied it from a different tab/MCP
            // scope, or the scope was evicted (FIFO / TTL / `find`-reset /
            // tab-close). Surface as `ref_unknown` so the caller can
            // distinguish "I made this id up" from "I had it but the DOM
            // moved" (which is `ref_stale`, raised by the injected helper).
            throw new RefUnknownError(`form_input: ref "${ref}" not found for tab ${tabId.toString()}`, { ref, tabId });
        }
        // `entry.selector` here is the ISOLATED-world registry key
        // (`inj_<N>`) recorded at allocation time by `findInjected` /
        // `readPageInjected`. The field name is legacy from before the
        // registry moved into ISOLATED (commits a9a3cf4 / b1929ec) — we
        // keep it for snapshot/storage backwards-compatibility but the
        // injected function strictly treats it as a registry key, never
        // a CSS selector.
        const args: InjectedFormInputArgs = { refKey: entry.selector, value };
        let frames: ExecuteScriptFrameResult<InjectedFormInputResult>[];
        try {
            // ISOLATED world: the `__csc_ref_registry__v1` WeakMap that
            // resolves `inj_<N>` keys lives on the extension content-script
            // world's `globalThis`. MAIN world has no visibility into it.
            frames = await callExecuteScript(deps, tabId, formInputInjected, [args], 'ISOLATED');
        } catch (err) {
            if(err instanceof Error && /no tab with id/i.test(err.message)) {
                throw new TabNotFoundError(`form_input: tab ${tabId.toString()} not found`, { tabId });
            }
            throw err;
        }
        const result = unwrapFrame(frames, 'form_input', tabId);
        // Two staleness signals from the page world, both mapped to the wire
        // `ref_stale` code (N-05 / H-BC):
        //   - `'ref-stale'`        — ref was in the RefMap but the ISOLATED
        //     registry no longer has a live element for it (the page
        //     rerendered, the element was GC'd, or top-frame navigation
        //     cleared the ISOLATED-world `globalThis`).
        //   - `'stale_generation'` — the element is still attached but a
        //     newer `read_page` / `find` walker pass superseded the ref (the
        //     page survived a pushState transition without a nav event).
        // The `data.reason` field carries the discriminator through to the
        // caller; the top-level `code` stays `ref_stale` for compatibility.
        if(!result.applied && (result.reason === 'ref-stale' || result.reason === 'stale_generation')) {
            throw new RefStaleError(
                `form_input: ref "${ref}" is stale — re-issue read_page/find to get a fresh ref`,
                { ref, tabId, reason: result.reason }
            );
        }
        const out: FormInputResult = {
            ref,
            value:   result.value,
            applied: result.applied,
        };
        if(result.reason !== undefined) {
            out.reason = result.reason;
        }
        return out;
    };
}
