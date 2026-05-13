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
 *   - Returns `{ results: Array<{ ok: true, result } | { ok: false, error }> }`
 *     containing every entry executed so far (including the failed one).
 *
 * The error payload uses the same shape as `ToolResponseErr.error` so callers
 * see a consistent envelope whether the failure came from inside the batch or
 * from a top-level dispatch.
 */

import { InvalidParamsError, SafariConnectorError } from '../../errors';
import { isObject } from '../../utils';

/**
 * Adapter the composition root passes in. Returns the handler for a tool name
 * (or `undefined` if unknown). Decoupled from `ext-bg`'s `ToolRegistry` shape
 * so this module stays at a low level in the dependency graph.
 *
 * The handler signature carries the per-request context so that nested calls
 * inside a batch propagate `mcpUuid` correctly.
 */
export type BatchHandlerLookup = (toolName: string) => ((params: unknown, ctx: { mcpUuid?: string }) => Promise<unknown>) | undefined;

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
    results: (BatchOk | BatchErr)[]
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

export function buildBrowserBatchHandler(lookup: BatchHandlerLookup): (params: unknown, ctx: { mcpUuid?: string }) => Promise<BatchResult> {
    return async (rawParams: unknown, ctx: { mcpUuid?: string }): Promise<BatchResult> => {
        const { actions } = parseParams(rawParams);
        const results: (BatchOk | BatchErr)[] = [];
        for(const action of actions) {
            const handler = lookup(action.name);
            if(handler === undefined) {
                results.push({
                    ok:    false,
                    name:  action.name,
                    error: { code: 'unknown_tool', message: `Unknown tool: ${action.name}` },
                });
                break;
            }
            try {
                // eslint-disable-next-line no-await-in-loop -- intentional: actions execute sequentially per the schema description; parallelizing would violate the documented contract.
                const result = await handler(action.input, ctx);
                results.push({ ok: true, name: action.name, result });
            } catch (err) {
                results.push(shapeError(action.name, err));
                break;
            }
        }
        return { results };
    };
}
