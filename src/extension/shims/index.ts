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
 * `tools/build-extension.ts` substitutes the magic string
 * `__PAGE_WORLD_BUNDLE__` with the bundled page-world IIFE source (this inlining
 * is the live path). If the define is missing (the sentinel survives), we fall
 * back to loading the bundle via `runtime.getURL('page-world.js')` and a
 * `<script src=...>` tag, which works once the file exists on disk. If neither
 * path is available, `installShims()` is a no-op rather than throwing — the page
 * must keep loading even if capture is unavailable.
 *
 * ## CSP and Trusted Types hardening
 *
 * Strict-CSP sites (github.com, banks, Google admin) block inline `<script>`
 * tags silently — the page emits a `securitypolicyviolation` event but no JS
 * exception is thrown. Sites enforcing `require-trusted-types-for 'script'`
 * throw a `TypeError` on `script.textContent = <string>` because an untyped
 * string is not a `TrustedScript`. Both failure modes previously caused the
 * shim to silently stop working with no user-visible signal.
 *
 * The fix: wrap `appendInlineScript` in detection logic (Trusted Types
 * policy creation + `securitypolicyviolation` listener) and fall through to
 * the `src=` fallback (`page-world.js` is already in `web_accessible_resources`)
 * when either failure is detected.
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
    FETCH_REWRAP_POLL_MS,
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
    installPageWorldPortReceiver,
    installPostMessageTrampoline,
    isCapturedPayload,
    isPageHiddenNotice,
    PORT_SETUP_MARKER,
    POSTMESSAGE_MARKER
} from './dispatch';

/**
 * Sentinel that the build pipeline replaces with the bundled page-world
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
 *
 * Returns a Promise that resolves once injection is complete (or has fallen
 * back). Callers at `document_start` fire-and-forget this; the console/network
 * shims and the postMessage trampoline are installed synchronously before the
 * promise is returned, so capture begins immediately regardless of whether the
 * injection promise has settled.
 */
export function installShims(): Promise<void> {
    installConsoleShim();
    installPostMessageTrampoline();
    return injectPageWorld();
}

async function injectPageWorld(): Promise<void> {
    // boundary cast: globalThis.document is the real DOM Document; DocumentLike is the narrow slice we use to avoid @types/dom; going through unknown is the only way to land on the narrower script-element shape we then call .append() with.
    const doc = (globalThis as unknown as { document?: DocumentLike }).document;
    if(doc === undefined) {
        return;
    }

    // Build-time substitution path: P7 inlines the bundle source.
    const bundle = readInjectedBundle();
    if(bundle !== undefined) {
        // Try inline first; falls back to src= on CSP violation or TT error.
        const blocked = await appendInlineScript(doc, bundle);
        if(!blocked) {
            return;
        }
        // Inline was blocked — fall through to the src= path.
    }

    // Fallback path: load the file from web_accessible_resources.
    const url = readPageWorldUrl();
    if(url !== undefined) {
        appendSrcScript(doc, url);
    }
    // Otherwise: no page-world capture in this build. Content-script-world
    // capture continues to work; the read_console_messages tool just won't see
    // page-script logs. The build inlines the bundle via __PAGE_WORLD_BUNDLE__;
    // this fallback exists for the `src=` path and for tests.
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
        // Call `getURL` as a method of `runtime`, never detached: Safari's
        // WebExtension API methods lose their `this` and return a wrong URL.
        const runtime = (root[key] as { runtime?: { getURL?: (path: string) => string } } | undefined)?.runtime;
        if(typeof runtime?.getURL === 'function') {
            try {
                return runtime.getURL('page-world.js');
            } catch{
                continue;
            }
        }
    }
    return undefined;
}

/** Narrow slice of a Trusted Types `TrustedScript` object. */
interface TrustedScriptLike {
    toString(): string
}

interface ScriptElementLike {
    /**
     * Accepts a plain string or a `TrustedScript` object (represented here as
     * `TrustedScriptLike`). Browsers with Trusted Types enforce that only a
     * `TrustedScript` may be assigned on TT-strict documents; we use the wider
     * type here and let `getTrustedScript` produce the right shape.
     */
    textContent:  string | TrustedScriptLike | null
    setAttribute: (name: string, value: string) => void
    remove:       () => void
}

/** Minimal shape of a CSP violation event we observe. */
interface CspViolationEventLike {
    violatedDirective: string
}

interface DocumentLike {
    createElement:       (tag: string) => ScriptElementLike
    documentElement:     { append: (el: ScriptElementLike) => void } | null
    head?:               { append: (el: ScriptElementLike) => void } | null
    addEventListener:    (type: string, handler: (ev: CspViolationEventLike) => void, options?: { capture?: boolean }) => void
    removeEventListener: (type: string, handler: (ev: CspViolationEventLike) => void, options?: { capture?: boolean }) => void
}

/** Narrow interface for a Trusted Types policy that creates TrustedScript values. */
interface TrustedTypesPolicy {
    createScript: (s: string) => TrustedScriptLike
}

/** Narrow interface for the `window.trustedTypes` API. */
interface TrustedTypesAPI {
    createPolicy?: (
        name:  string,
        rules: { createScript: (s: string) => string }
    ) => TrustedTypesPolicy
}

/**
 * Wrap `source` in a Trusted Types policy so it can be assigned to
 * `script.textContent` on sites enforcing `require-trusted-types-for 'script'`.
 *
 * Behaviour by case:
 *   - No `trustedTypes` API (most browsers/pages): returns `source` unchanged.
 *   - `trustedTypes` present, policy creation succeeds: returns a `TrustedScript`.
 *   - `createPolicy` throws (site has an explicit allowlist that excludes our
 *     policy name, or we've already created the policy in this document):
 *     returns `source` unchanged. The subsequent `script.textContent = source`
 *     assignment will throw on TT-strict documents, which is caught by the
 *     caller and treated as a signal to fall back to the `src=` path.
 *
 * Returns `TrustedScriptLike` in all cases: plain `string` satisfies the
 * interface (it has `toString()`), so callers can use the result uniformly.
 */
function getTrustedScript(source: string): TrustedScriptLike {
    const ttRaw = (globalThis as Record<string, unknown>).trustedTypes;
    if(ttRaw === null || ttRaw === undefined || typeof ttRaw !== 'object') {
        return source;
    }
    const tt = ttRaw as TrustedTypesAPI;
    if(tt.createPolicy === undefined) {
        return source;
    }
    try {
        const policy = tt.createPolicy('claude-safari-connector', {
            createScript: (s: string) => s,
        });
        return policy.createScript(source);
    } catch{
        // Policy name may already exist (content script re-ran) or may be
        // rejected by the site's explicit trusted-types allowlist (e.g.
        // Google's `trusted-types google#all 'allow-duplicates'` CSP).
        // Return raw source; the textContent assignment will throw on TT-strict
        // documents, and the caller's catch will trigger the src= fallback.
        return source;
    }
}

/** Shared mutable cell used by `appendInlineScript` and its violation handler. */
interface CspState {
    blocked: boolean
}

/**
 * Attempt to inject `source` as an inline `<script>` element.
 *
 * Returns `false` (success — inline ran) or `true` (blocked — the caller
 * should fall back to the `src=` path). Two failure modes are detected:
 *
 *   1. **Trusted Types** — `script.textContent = <string>` throws `TypeError`
 *      on documents enforcing `require-trusted-types-for 'script'`. Caught
 *      immediately; returns `true`.
 *
 *   2. **CSP inline-script block** — the browser executes the append but
 *      silently prevents the script from running, emitting a
 *      `securitypolicyviolation` event instead of throwing. We listen for
 *      that event with `{ capture: true }` and yield a microtask
 *      (`await Promise.resolve()`) so the synchronous violation dispatch has
 *      a chance to fire before we check the flag.
 *
 * The listener is always removed before this function returns.
 */

async function appendInlineScript(doc: DocumentLike, source: string): Promise<boolean> {
    const root = doc.documentElement ?? doc.head;
    if(root === null || root === undefined) {
        // No element to append to; treat as blocked so caller tries src= path.
        return true;
    }

    // `cspState` is an object reference so the closure captures the same cell
    // that the outer function reads. This avoids TSC's false "always false"
    // analysis of `let cspBlocked = false` (TSC can't track closure mutations
    // on primitives but does track property mutations on shared object refs).
    const cspState: CspState = { blocked: false };
    const violationHandler = (e: CspViolationEventLike): void => {
        // React only to script-src violations — unrelated page violations
        // (e.g. img-src) must not trigger our fallback.
        if(e.violatedDirective.startsWith('script-src') || e.violatedDirective === 'script') {
            cspState.blocked = true;
        }
    };
    // Capture phase so we see it before any page listener can stop propagation.
    doc.addEventListener('securitypolicyviolation', violationHandler, { capture: true });

    const script = doc.createElement('script');
    try {
        script.textContent = getTrustedScript(source);
        root.append(script);
    } catch{
        // Trusted Types TypeError (or any other synchronous error during
        // injection). Remove listener and signal blocked immediately.
        doc.removeEventListener('securitypolicyviolation', violationHandler, { capture: true });
        try {
            script.remove();
        } catch{
            // Ignore: detached / fragment cases.
        }
        return true;
    }

    // Yield a microtask: the `securitypolicyviolation` event fires synchronously
    // after the browser processes the appended element, but only in the next
    // task/microtask relative to the append call in some implementations.
    // `Promise.resolve()` is sufficient to let it fire.
    await Promise.resolve();

    doc.removeEventListener('securitypolicyviolation', violationHandler, { capture: true });

    if(cspState.blocked) {
        // The inline script was blocked. Remove the inert element.
        try {
            script.remove();
        } catch{
            // Ignore: detached / fragment cases.
        }
        return true;
    }

    // Inline script ran successfully. Remove the now-empty element.
    try {
        script.remove();
    } catch{
        // Ignore: detached / fragment cases.
    }
    return false;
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
