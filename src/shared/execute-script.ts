/**
 * The `browser.scripting.executeScript` surface the page-world tools share:
 * the slice of the API they depend on, the one-frame result shape, the
 * call wrapper, and the frame unwrapping (with error rehydration).
 *
 * `callExecuteScript` is the one place a `func` is handed to `executeScript`
 * on behalf of other modules, and the one place a rejected `executeScript` is
 * mapped to `TabNotFoundError`. `tools/injected-call-sites.ts` recognises it
 * by module and name and checks the `func` argument of every call to it, so
 * it must stay an exported top-level function declaration, called only
 * directly.
 */
import { InternalError, InvariantViolationError, SafariConnectorError } from '../errors';
import { type TabsGetApi, requireTab } from './tab-probe';

/** Single-frame `executeScript` result entry. */
export interface ExecuteScriptFrameResult<T> { result?: T, error?: unknown }

/** The `world` an injected function runs in. */
type ExecuteScriptWorld = 'MAIN' | 'ISOLATED';

/**
 * Slice of `browser.scripting` the page-world tools depend on (plus
 * `browser.tabs.get`, the existence probe a rejected call is mapped through).
 * Generic over the result type so callers don't have to widen.
 */
export interface ExecuteScriptBrowserApi {
    tabs:      TabsGetApi<object>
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
 * that cannot be rehydrated is an `InvariantViolationError` for `tool`; any
 * other error is rethrown. An error in a frame is the injected function's,
 * thrown in the page: never a missing tab (a rejected call is
 * {@link callExecuteScript}'s).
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
 * Wrapper around `browser.scripting.executeScript`. `world` is chosen by
 * the caller: DOM walking and ref lookups run in `'ISOLATED'` (the extension
 * content-script world — full access to the shared DOM, invisible to page-world
 * JS, and where the ref registry lives), `javascript_tool` runs the user's code
 * in `'MAIN'` (the page's globals are the whole point).
 *
 * A rejection is mapped here, once, for every caller: the shared existence
 * probe ({@link requireTab}) decides whether the tab is gone. Gone is a
 * `TabNotFoundError` naming `tool`. Otherwise Safari refused to run the
 * script in a tab that exists, almost always because of the page the tab
 * shows (a browser page, an error page, a redirect step on a bare host):
 * the rejection becomes an `InternalError` saying so and what to do, its own
 * text quoted. The rejection's message is only quoted, never decided on (it
 * is engine-specific). An error that is already a `SafariConnectorError` is
 * rethrown unchanged.
 */
export async function callExecuteScript<T, A extends unknown[]>(
    deps: { browser: ExecuteScriptBrowserApi },
    tabId: number,
    func: (...args: A) => T,
    args: A,
    world: ExecuteScriptWorld,
    tool: string
): Promise<ExecuteScriptFrameResult<T>[]> {
    try {
        return await deps.browser.scripting.executeScript<T, A>({
            target: { tabId },
            func,
            args,
            world,
        });
    } catch (err) {
        await requireTab(deps.browser.tabs, tool, tabId);
        throw scriptRefusedError(err, tool, tabId);
    }
}

/**
 * The error for an `executeScript` rejection in a tab that exists: what went
 * wrong (Safari's own words quoted) and what to do.
 */
function scriptRefusedError(err: unknown, tool: string, tabId: number): Error {
    if(err instanceof SafariConnectorError) {
        return err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    return new InternalError(
        `${tool}: Safari would not run the extension's script in tab ${tabId.toString()} (${detail}). `
        + 'The tab may show a page extensions cannot script (a browser page, an error page or a redirect step); '
        + 'navigate it to an ordinary page (for a bare host, a path under it, e.g. /login) and retry.',
        { tabId, name: err instanceof Error ? err.name : typeof err }
    );
}
