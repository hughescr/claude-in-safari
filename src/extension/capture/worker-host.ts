/**
 * What the background page needs to start one of the extension's own Workers:
 * the URL of a packaged script, and the `Worker` constructor. The one place
 * that reads them from the page's globals, shared by the GIF encoder's worker
 * (`gif-encoder.ts`) and the capture tick worker (`tick-timer.ts`).
 *
 * `getURL` is called as a method of `runtime`, never read into a variable: a
 * detached WebExtension method loses its `this` on Safari and `getURL` then
 * returns a wrong URL (the Worker loads a 404 and fires `error`). Every script
 * resolved this way is listed in the manifest's `web_accessible_resources`
 * (Safari refuses an unlisted Worker script even from the background page).
 */

interface RuntimeLike {
    getURL: (path: string) => string
}

/** `runtime` of whichever extension global the page has. */
function extensionRuntime(): RuntimeLike | undefined {
    const root = globalThis as { browser?: { runtime?: RuntimeLike }, chrome?: { runtime?: RuntimeLike } };
    const runtime = root.browser?.runtime ?? root.chrome?.runtime;
    return typeof runtime?.getURL === 'function' ? runtime : undefined;
}

/** The extension URL of the packaged file `path`, or `undefined` when the page has no `runtime.getURL`. */
export function extensionUrl(path: string): string | undefined {
    return extensionRuntime()?.getURL(path);
}

/** The page's `Worker` constructor, or `undefined` when it has none. */
export function workerConstructor<T>(): (new (scriptUrl: string) => T) | undefined {
    const WorkerCtor = (globalThis as { Worker?: unknown }).Worker;
    // boundary cast: the page's Worker constructor is the browser's; callers say what the Worker they start looks like
    return typeof WorkerCtor === 'function' ? (WorkerCtor as new (scriptUrl: string) => T) : undefined;
}
