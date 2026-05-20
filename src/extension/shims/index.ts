/**
 * Public barrel for the content-script shims module.
 *
 * Two-world capture (see `./page-world/index.ts` for the page-world half):
 *
 *   - **Page world** (`<script>` tag injected into `document.documentElement`)
 *     overrides `console.*`, `fetch`, and `XMLHttpRequest`. It cannot call
 *     `chrome.runtime.sendMessage`, so it dispatches captured payloads via
 *     `window.postMessage` with a marker.
 *   - **Content-script world** (this file, called by `extension/content/`)
 *     installs:
 *       1. The page-world overrides for content-script-world `console.*`
 *          (covers any code we ourselves inject before the page's first
 *          script).
 *       2. A `window.message` trampoline that forwards marker-tagged
 *          page-world payloads to `runtime.sendMessage`.
 *       3. The `<script>` tag injection that bootstraps the page-world entry.
 *
 * ## Why script-tag injection rather than `world: "MAIN"`?
 *
 * `chrome.scripting.executeScript({ world: "MAIN" })` is MV3 but its Safari
 * support is uneven across versions and frame contexts. The script-tag trick
 * is portable, synchronous-enough at `document_start`, and avoids extra
 * permission surface. Both paths are still possible — we prefer the script
 * tag and use the API only if a build-time switch demands it.
 *
 * ## Build-time substitution
 *
 * P7's `build-extension.ts` substitutes the magic string
 * `__PAGE_WORLD_BUNDLE__` with the bundled page-world IIFE source. Until P7
 * lands, the substitution returns a sentinel and we fall back to loading the
 * bundle via `runtime.getURL('page-world.js')` and a `<script src=...>` tag,
 * which works once the file exists on disk. If neither path is available,
 * `installShims()` is a no-op rather than throwing — the page must keep
 * loading even if capture is unavailable.
 */

import { installConsoleShim } from './console';
import { installPostMessageTrampoline } from './dispatch';

export type { CapturedConsoleMessage, ConsoleLevel } from './console';
export {
    CONSOLE_LEVELS,
    installConsoleShim,
    MAX_ARG_BYTES,
    MAX_ENTRY_BYTES
} from './console';
export type { CapturedNetworkRequest } from './network';
export {
    CAPTURE_TIMEOUT_MS,
    installNetworkShim,
    MAX_BODY_BYTES,
    redactFormEncodedBody,
    redactHeaders,
    redactUrl,
    REDACTED_PLACEHOLDER
} from './network';
export type { CapturedPayload, ShimChannel } from './dispatch';
export {
    dispatchCaptured,
    installPostMessageTrampoline,
    isCapturedPayload,
    POSTMESSAGE_MARKER
} from './dispatch';

/**
 * Sentinel that the build pipeline (P7) replaces with the bundled page-world
 * source. We compare against the literal value to detect "build did not run"
 * rather than relying on a falsy check, so an empty bundle (which would be a
 * build bug) doesn't silently slip through.
 */
const PAGE_WORLD_BUNDLE_SENTINEL = '__PAGE_WORLD_BUNDLE__';
declare const __PAGE_WORLD_BUNDLE__: string | undefined;

/**
 * Install the shim layer. Idempotent at the per-window level: the underlying
 * console / network installers each guard against double-install via
 * `Symbol.for` markers.
 *
 * Side effects in order:
 *   1. Install console-capture in the content-script world (covers any
 *      `console.*` calls our content code emits before the page's scripts
 *      run). Network capture in the content-script world is intentionally
 *      *not* installed: content scripts don't share `fetch` with the page,
 *      so capturing it would only see our own traffic — not useful.
 *   2. Install the postMessage trampoline so page-world payloads route to
 *      the background.
 *   3. Inject the page-world bundle as a `<script>` tag.
 */
export function installShims(): void {
    installConsoleShim();
    installPostMessageTrampoline();
    injectPageWorld();
}

function injectPageWorld(): void {
    // boundary cast: globalThis.document is the real DOM Document; DocumentLike is the narrow slice we use to avoid @types/dom; going through unknown is the only way to land on the narrower script-element shape we then call .append() with.
    const doc = (globalThis as unknown as { document?: DocumentLike }).document;
    if(doc === undefined) {
        return;
    }

    // Build-time substitution path: P7 inlines the bundle source.
    const bundle = readInjectedBundle();
    if(bundle !== undefined) {
        appendInlineScript(doc, bundle);
        return;
    }

    // Fallback path: load the file from web_accessible_resources.
    const url = readPageWorldUrl();
    if(url !== undefined) {
        appendSrcScript(doc, url);
    }
    // Otherwise: no page-world capture in this build. Content-script-world
    // capture continues to work; the read_console_messages tool just won't see
    // page-script logs. P7 wires up the bundle path; this fallback exists for
    // the interim and for tests.
}

function readInjectedBundle(): string | undefined {
    // The declared global is replaced by the build pipeline. If it isn't
    // declared at runtime (typeof check) we treat it as missing.
    const candidate = typeof __PAGE_WORLD_BUNDLE__ === 'string' ? __PAGE_WORLD_BUNDLE__ : undefined;
    if(candidate === undefined) {
        return undefined;
    }
    if(candidate === PAGE_WORLD_BUNDLE_SENTINEL) {
        return undefined;
    }
    return candidate;
}

function readPageWorldUrl(): string | undefined {
    const root = globalThis as Record<string, unknown>;
    for(const key of ['browser', 'chrome'] as const) {
        const host = root[key] as { runtime?: { getURL?: (path: string) => string } } | undefined;
        const getURL = host?.runtime?.getURL;
        if(typeof getURL === 'function') {
            try {
                return getURL('page-world.js');
            } catch{
                continue;
            }
        }
    }
    return undefined;
}

interface ScriptElementLike {
    textContent:  string | null
    setAttribute: (name: string, value: string) => void
    remove:       () => void
}

interface DocumentLike {
    createElement:   (tag: string) => ScriptElementLike
    documentElement: { append: (el: ScriptElementLike) => void } | null
    head?:           { append: (el: ScriptElementLike) => void } | null
}

function appendInlineScript(doc: DocumentLike, source: string): void {
    const root = doc.documentElement ?? doc.head;
    if(root === null || root === undefined) {
        return;
    }
    const script = doc.createElement('script');
    script.textContent = source;
    try {
        root.append(script);
    } finally {
        // The script has already executed by the time appendChild returns;
        // remove the now-empty element so we don't leave it in the DOM.
        try {
            script.remove();
        } catch{
            // Ignore: in detached / fragment cases remove() may throw.
        }
    }
}

function appendSrcScript(doc: DocumentLike, url: string): void {
    const root = doc.documentElement ?? doc.head;
    if(root === null || root === undefined) {
        return;
    }
    const script = doc.createElement('script');
    script.setAttribute('src', url);
    root.append(script);
    // We don't remove() the src-loaded script: removing it before the script
    // has fetched and executed would cancel it on some browsers.
}
