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
 */

import { InvalidParamsError, SafariConnectorError, UnknownToolError } from '../../errors';
import { isObject } from '../../utils';

/**
 * Adapter the composition root passes in. Returns the handler for a tool name
 * (or `undefined` if unknown). Decoupled from `ext-bg`'s `ToolRegistry` shape
 * so this module stays at a low level in the dependency graph.
 */
export type BatchHandlerLookup = (toolName: string) => ((params: unknown) => Promise<unknown>) | undefined;

interface BatchAction {
    name:  string
    input: unknown
}

interface BatchParams {
    actions: readonly BatchAction[]
}

interface BatchOk {
    ok:     true
    name:   string
    result: unknown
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

export function buildBrowserBatchHandler(lookup: BatchHandlerLookup): (params: unknown) => Promise<BatchResult> {
    return async (rawParams: unknown): Promise<BatchResult> => {
        const { actions } = parseParams(rawParams);
        const results: (BatchOk | BatchErr)[] = [];
        // M-02: track the 0-indexed position where execution halted (set when
        // any code path below breaks the loop early). Left `undefined` when
        // every action completes successfully.
        let stoppedAt: number | undefined;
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
            try {
                // A `navigate` step resolves once its new page has loaded (or
                // throws `invalid_url` when no load started), so the next step
                // runs in the new page and a bad URL stops the batch here.
                // eslint-disable-next-line no-await-in-loop -- intentional: actions execute sequentially per the schema description; parallelizing would violate the documented contract.
                const result = await handler(action.input);
                results.push({ ok: true, name: action.name, result });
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
        return out;
    };
}
