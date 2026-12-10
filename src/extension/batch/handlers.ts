/**
 * `browser_batch` tool handler.
 *
 * Sequentially dispatches a list of `{name, input}` action items. Each call
 * routes through the same {@link BatchHandlerLookup} adapter the production
 * registry composes, which lets `browser_batch` share **all** other tool
 * handlers without taking a hard dependency on `ext-bg`'s registry type.
 *
 * Behavior:
 *   - Stops at the first error (the upstream Chrome connector documents
 *     this in the schema description).
 *   - `browser_batch` cannot nest — calling it from inside the loop throws
 *     `InvalidParamsError`. This avoids accidental fan-out and matches the
 *     upstream constraint.
 *   - An *unknown* sub-tool throws `UnknownToolError`, failing the whole batch
 *     at the TOP level (a top-level error envelope, NOT a per-item `results`
 *     entry). The thrown error carries `{ tool, actionIndex }` in its data bag.
 *   - Returns `{ results: Array<{ ok: true, result } | { ok: false, error }> }`
 *     containing every entry executed so far (including the failed one).
 *
 * The error payload uses the same shape as `ToolResponseErr.error` so callers
 * see a consistent envelope whether the failure came from inside the batch or
 * from a top-level dispatch.
 *
 * Frame budget: the whole batch response travels as ONE extension → app
 * frame (16 MiB). `read_page` / `get_page_text` steps may attach their full
 * output (`_fullOutput`, up to ~5 MB each), so the batch shares the frame
 * between them: each such step gets `ctx.fullOutputFrameShare` = the frame
 * room still free ÷ the number of those steps not yet run (this one
 * included); room a step leaves unused rolls forward to later ones. Before
 * returning, {@link fitFullOutputsToFrame} drops `_fullOutput` fields, last
 * attached first, if later steps (e.g. screenshots) pushed the response over.
 */

import { ErrorCode, InvalidParamsError, SafariConnectorError, UnknownToolError } from '../../errors';
import {
    FRAME_HEADROOM_BYTES,
    FRAME_MAX_BYTES,
    FULL_OUTPUT_FIELD,
    type ToolHandlerContext,
    jsonWireWeight,
    wireWeight
} from '../../shared';
import { isObject } from '../../utils';

/**
 * Injectable wait-for-navigation function. The batch handler calls this after
 * every `navigate` step so subsequent steps see the loaded page.
 *
 * The type is intentionally narrow — it accepts only `(tabId, options?)` so
 * the batch module has no dependency on `ext-tabs` types beyond what it needs.
 * The composition root (`ext-bg/dispatch.ts`) passes the real
 * {@link waitForTabComplete} from `ext-tabs`.
 */
/**
 * Shape returned by the injected post-navigate waiter. The optional `code`
 * field carries the `invalid_url` discriminator when `wait-for-complete`
 * detected a "no event of any kind" timeout (Safari accepted the URL but
 * never started loading it — the H-03 failure mode). The batch handler
 * uses `code === 'invalid_url'` to abort the rest of the batch so a single
 * bad URL doesn't waste the per-step navigation budget for every subsequent
 * step.
 */
export type NavWaitFn = (tabId: number, options?: { timeoutMs?: number }) => Promise<{ ok: boolean, reason?: string, code?: string }>;

/**
 * Adapter the composition root passes in. Returns the handler for a tool name
 * (or `undefined` if unknown). Decoupled from `ext-bg`'s `ToolRegistry` shape
 * so this module stays at a low level in the dependency graph.
 *
 * The handler signature carries the per-request context so that nested calls
 * inside a batch propagate `mcpUuid` correctly.
 */
export type BatchHandlerLookup = (toolName: string) => ((params: unknown, ctx: ToolHandlerContext) => Promise<unknown>) | undefined;

/** Steps that may attach a full output and so get a frame share. */
const FULL_OUTPUT_TOOLS: ReadonlySet<string> = new Set(['read_page', 'get_page_text']);

/** Worst-case bytes the batch response may use (frame minus headroom). */
const FRAME_BUDGET = FRAME_MAX_BYTES - FRAME_HEADROOM_BYTES;

/**
 * Taken off each read step's share for what its handler does not measure:
 * the step wrapper (`{"ok":true,"name":…,"result":…}`), the `_fullOutput`
 * wrapper keys, the separating comma, and the batch wrapper. Without it the
 * last read would overshoot by those few bytes and lose its file in
 * {@link fitFullOutputsToFrame}.
 */
const STEP_WRAPPER_SLACK = 256;

interface BatchAction {
    name:  string
    input: unknown
}

interface BatchParams {
    actions: readonly BatchAction[]
}

interface BatchOk {
    ok:             true
    name:           string
    result:         unknown
    /**
     * Present and `false` on a `navigate` step when the post-navigation
     * load wait timed out or the tab was removed before completion. Absent
     * (i.e. implicitly `true`) on all other steps and on successful waits.
     */
    waitedForLoad?: false
}

interface BatchErr {
    ok:    false
    name:  string
    error: {
        code:    string
        message: string
        data?:   unknown
    }
}

interface BatchResult {
    results:    (BatchOk | BatchErr)[]
    /**
     * M-02: 0-indexed position of the action where execution halted, when the
     * batch did NOT run all actions to completion. Absent when every action
     * in `actions` was attempted (i.e. `results.length === actions.length`
     * AND the final entry is `ok: true`). The action at this index is the
     * one whose result is the last entry in `results` and whose `ok: false`
     * is the reason the batch stopped.
     *
     * Note: an *unknown* sub-tool does NOT produce a stop entry — it throws
     * `UnknownToolError`, which fails the whole batch at the top level (so
     * the response is a top-level error envelope, not a `BatchResult` at all).
     *
     * Backward compatible: pre-M-02 callers reading only `results` see the
     * same array they always did; the new field is additive.
     *
     * Example: `actions: [navigate, click, screenshot]` — if `click` errors,
     * `results` has 2 entries and `stoppedAt: 1` (the `click` index).
     */
    stoppedAt?: number
}

function parseParams(raw: unknown): BatchParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('browser_batch: params must be an object');
    }
    const { actions } = raw;
    if(!Array.isArray(actions) || actions.length === 0) {
        throw new InvalidParamsError('browser_batch: actions must be a non-empty array', { received: actions });
    }
    const parsed: BatchAction[] = [];
    for(const [idx, rawItem] of (actions as readonly unknown[]).entries()) {
        if(!isObject(rawItem)) {
            throw new InvalidParamsError(
                `browser_batch: actions[${idx.toString()}] must be an object`,
                { received: rawItem }
            );
        }
        const { name, input } = rawItem;
        if(typeof name !== 'string' || name === '') {
            throw new InvalidParamsError(
                `browser_batch: actions[${idx.toString()}].name must be a non-empty string`,
                { received: name }
            );
        }
        if(name === 'browser_batch') {
            throw new InvalidParamsError(
                `browser_batch: actions[${idx.toString()}].name cannot be "browser_batch" (no nesting)`,
                { received: name }
            );
        }
        if(input !== undefined && !isObject(input)) {
            throw new InvalidParamsError(
                `browser_batch: actions[${idx.toString()}].input must be an object`,
                { received: input }
            );
        }
        parsed.push({ name, input: input ?? {} });
    }
    return { actions: parsed };
}

/**
 * Outcome of {@link maybeWaitForLoad}. The `code` discriminator is the
 * canonical envelope error code (currently only set to `'invalid_url'`
 * by the H-03 short-no-event path) and is what {@link buildBrowserBatchHandler}
 * checks to decide whether to abort the rest of the batch.
 */
interface WaitOutcome {
    ok:      boolean
    code?:   string
    reason?: string
}

/**
 * After a successful `navigate` step, wait for the tab to finish loading.
 * Returns `ok: false` when the wait did not complete (timeout, tab gone, or
 * invalid_url no-event). The caller uses `ok` to annotate the step result
 * with `waitedForLoad: false`, and uses `code === 'invalid_url'` to abort
 * the rest of the batch.
 */
async function maybeWaitForLoad(action: BatchAction, navWait: NavWaitFn): Promise<WaitOutcome> {
    if(!isObject(action.input)) {
        return { ok: true }; // defensive: no input object, skip the wait
    }
    const { tabId } = action.input;
    if(typeof tabId !== 'number') {
        return { ok: true }; // tabId absent or malformed, skip the wait
    }
    const waitResult = await navWait(tabId);
    return { ok: waitResult.ok, code: waitResult.code, reason: waitResult.reason };
}

/**
 * After a `navigate` step that succeeded, check whether the wait reported
 * `invalid_url` and, if so, return the error entry to push and a flag to stop.
 * Returns `undefined` when the navigate completed normally (push `entry` as-is
 * and continue).
 */
async function checkNavigateWait(
    action: BatchAction,
    entry:  BatchOk,
    navWait: NavWaitFn
): Promise<{ stopEntry: BatchErr } | undefined> {
    const waitOutcome = await maybeWaitForLoad(action, navWait);
    if(!waitOutcome.ok) {
        entry.waitedForLoad = false;
    }
    if(waitOutcome.code === ErrorCode.InvalidUrl) {
        return {
            stopEntry: {
                ok:    false,
                name:  action.name,
                error: {
                    code:    ErrorCode.InvalidUrl,
                    message: 'navigate: tab did not begin loading within the short pre-check window; URL is likely invalid',
                    data:    { reason: 'no_load_event' },
                },
            },
        };
    }
    return undefined;
}

function shapeError(name: string, err: unknown): BatchErr {
    if(err instanceof SafariConnectorError) {
        return {
            ok:    false,
            name,
            error: err.toJSON(),
        };
    }
    if(err instanceof Error) {
        return {
            ok:    false,
            name,
            error: { code: 'internal_error', message: err.message },
        };
    }
    return {
        ok:    false,
        name,
        error: { code: 'internal_error', message: String(err) },
    };
}

/**
 * The context for one step: unchanged, plus `fullOutputFrameShare` for a step
 * that may attach a full output. `usedWeight` is the worst-case weight of the
 * results collected so far; `readersLeft` counts full-output steps not yet
 * run, this one included.
 */
function stepContext(ctx: ToolHandlerContext, name: string, usedWeight: number, readersLeft: number): ToolHandlerContext {
    if(!FULL_OUTPUT_TOOLS.has(name)) {
        return ctx;
    }
    const share = Math.floor((FRAME_BUDGET - usedWeight) / Math.max(1, readersLeft)) - STEP_WRAPPER_SLACK;
    return { ...ctx, fullOutputFrameShare: share };
}

/**
 * Final frame guarantee: while the assembled response's worst-case weight is
 * over the frame budget, remove `_fullOutput` from steps, last attached first.
 * A step that loses it simply has no file fields. Mutates `out`.
 */
function fitFullOutputsToFrame(out: BatchResult): void {
    let total = jsonWireWeight(out);
    for(let i = out.results.length - 1; i >= 0 && total > FRAME_BUDGET; i--) {
        const entry = out.results[i];
        if(entry?.ok !== true || !isObject(entry.result) || !(FULL_OUTPUT_FIELD in entry.result)) {
            continue;
        }
        const { [FULL_OUTPUT_FIELD]: dropped, ...rest } = entry.result;
        // `"_fullOutput":` + value; the comma is not subtracted, so `total`
        // never drops below the true weight.
        total -= wireWeight(FULL_OUTPUT_FIELD) + 3 + jsonWireWeight(dropped);
        entry.result = rest;
    }
}

export function buildBrowserBatchHandler(lookup: BatchHandlerLookup, navWait?: NavWaitFn): (params: unknown, ctx: ToolHandlerContext) => Promise<BatchResult> {
    return async (rawParams: unknown, ctx: ToolHandlerContext): Promise<BatchResult> => {
        const { actions } = parseParams(rawParams);
        const results: (BatchOk | BatchErr)[] = [];
        // M-02: track the 0-indexed position where execution halted (set when
        // any code path below breaks the loop early). Left `undefined` when
        // every action completes successfully.
        let stoppedAt: number | undefined;
        // Frame sharing between full-output steps (see the file comment).
        let usedWeight = 0;
        let readersLeft = actions.filter(a => FULL_OUTPUT_TOOLS.has(a.name)).length;
        for(const [index, action] of actions.entries()) {
            const handler = lookup(action.name);
            if(handler === undefined) {
                // An unknown sub-tool fails the WHOLE batch at the top level
                // (NOT a per-item `results` entry). Throwing `UnknownToolError`
                // here propagates out of the handler so the dispatcher emits a
                // top-level `unknown_tool` error envelope. The `data` bag carries
                // the offending tool name and its 0-indexed position so callers
                // can pinpoint which sub-action was bad without scanning
                // `results`. See `tests/contract/fixtures/browser_batch.json`
                // ("unknown-tool" example) for the exact wire shape.
                throw new UnknownToolError(
                    `browser_batch: sub-action references unknown tool "${action.name}"`,
                    { tool: action.name, actionIndex: index }
                );
            }
            const actionCtx = stepContext(ctx, action.name, usedWeight, readersLeft);
            if(FULL_OUTPUT_TOOLS.has(action.name)) {
                readersLeft -= 1;
            }
            try {
                // eslint-disable-next-line no-await-in-loop -- intentional: actions execute sequentially per the schema description; parallelizing would violate the documented contract.
                const result = await handler(action.input, actionCtx);
                const entry: BatchOk = { ok: true, name: action.name, result };

                // After a navigate step, wait for the tab to finish loading so
                // subsequent batch steps see the new page's DOM.
                // H-03: `checkNavigateWait` converts an `invalid_url` no-event
                // outcome into a typed stop — Safari accepted the URL but never
                // started loading (e.g. `chrome://bogus`); abort the rest of
                // the batch rather than burning 10 s on every subsequent step.
                if(action.name === 'navigate' && navWait !== undefined) {
                    // eslint-disable-next-line no-await-in-loop -- sequential by design; must await before next step.
                    const stopResult = await checkNavigateWait(action, entry, navWait);
                    if(stopResult !== undefined) {
                        results.push(stopResult.stopEntry);
                        stoppedAt = index;
                        break;
                    }
                }

                results.push(entry);
                // Weight plus its separating comma.
                usedWeight += jsonWireWeight(entry) + 1;
            } catch (err) {
                results.push(shapeError(action.name, err));
                stoppedAt = index;
                break;
            }
        }
        const out: BatchResult = { results };
        if(stoppedAt !== undefined) {
            out.stoppedAt = stoppedAt;
        }
        fitFullOutputsToFrame(out);
        return out;
    };
}
