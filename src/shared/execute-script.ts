/**
 * The `browser.scripting.executeScript` surface the page-world tools share:
 * the slice of the API they depend on, the one-frame result shape, the
 * call wrapper, and the frame unwrapping (with error rehydration).
 *
 * `callExecuteScript` is the one place a `func` is handed to `executeScript`
 * on behalf of other modules. `tools/injected-call-sites.ts` recognises it by
 * module and name and checks the `func` argument of every call to it, so it
 * must stay an exported top-level function declaration, called only directly.
 */
import { InvariantViolationError, TabNotFoundError } from '../errors';

/** Single-frame `executeScript` result entry. */
export interface ExecuteScriptFrameResult<T> { result?: T, error?: unknown }

/** The `world` an injected function runs in. */
type ExecuteScriptWorld = 'MAIN' | 'ISOLATED';

/**
 * Slice of `browser.scripting` the page-world tools depend on. Generic over
 * the result type so callers don't have to widen.
 */
export interface ExecuteScriptBrowserApi {
    scripting: {
        executeScript: <T, A extends unknown[]>(
            details: {
                target: { tabId: number, allFrames?: boolean }
                func:   (...args: A) => T
                args:   A
                world?: ExecuteScriptWorld
            }
        ) => Promise<ExecuteScriptFrameResult<T>[]>
    }
}

/**
 * Attempt to rehydrate a plain-object or primitive error value into a real
 * `Error` instance so that the `instanceof Error` checks in
 * {@link unwrapFrame} can catch it.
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

/**
 * The first frame's result. An empty frame list, a missing result, or an error
 * that cannot be rehydrated is an `InvariantViolationError` for `tool`; a
 * "no tab with id" error is a `TabNotFoundError`; any other error is rethrown.
 */
export function unwrapFrame<T>(frames: ExecuteScriptFrameResult<T>[], tool: string, tabId: number): T {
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
 * Thin wrapper around `browser.scripting.executeScript`. `world` is chosen by
 * the caller: DOM walking and ref lookups run in `'ISOLATED'` (the extension
 * content-script world — full access to the shared DOM, invisible to page-world
 * JS, and where the ref registry lives), `javascript_tool` runs the user's code
 * in `'MAIN'` (the page's globals are the whole point).
 */
export function callExecuteScript<T, A extends unknown[]>(
    deps: { browser: ExecuteScriptBrowserApi },
    tabId: number,
    func: (...args: A) => T,
    args: A,
    world: ExecuteScriptWorld
): Promise<ExecuteScriptFrameResult<T>[]> {
    return deps.browser.scripting.executeScript<T, A>({
        target: { tabId },
        func,
        args,
        world,
    });
}
