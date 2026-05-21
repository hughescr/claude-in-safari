/**
 * Background-side page-world bundle bootstrap via
 * `chrome.scripting.executeScript({world: 'MAIN', func})`.
 *
 * ## Why this exists
 *
 * The content-script `<script>`-tag injection path (see
 * `src/extension/shims/index.ts`) is silently blocked by page CSP on strict
 * sites like github.com (`script-src github.githubassets.com`) and MDN. Safari
 * does NOT exempt `safari-web-extension://` URLs from page CSP, so even the
 * `src=` fallback fails. The symptom is silent: the page emits a
 * `securitypolicyviolation` event, no JS exception is thrown, the bundle
 * never runs, and capture for `read_console_messages` /
 * `read_network_requests` returns 0 entries.
 *
 * `chrome.scripting.executeScript` runs with extension authority — page CSP
 * does not apply. We listen for `tabs.onUpdated` with
 * `changeInfo.status === 'complete'` and request injection into the MAIN
 * world. The empirical finding from the `probe/executescript-bootstrap`
 * worktree: `'complete'` (not `'loading'`) is the trigger that consistently
 * lands in the post-commit document on Safari 26 — a `'loading'`-fire
 * injection sometimes hits the old document which then gets replaced.
 *
 * ## `func:` form, not `files:`
 *
 * `chrome.scripting.executeScript({files: [...]})` triggers a `<script src>`
 * load from `safari-web-extension://...`, which Safari treats as a normal
 * page-CSP-bound script fetch on strict sites — the very failure mode this
 * module exists to bypass. Live-probe verification on GitHub
 * (`script-src github.githubassets.com`) confirmed: `files:` is blocked,
 * `func:` is not.
 *
 * `func:` runs with extension authority: the runtime serialises the function
 * via `.toString()`, ships the source string to the renderer, and re-parses +
 * executes it in the target world. No file fetch, no `<script src>`, no
 * `web_accessible_resource` lookup against the page's CSP. The injected
 * function must be self-contained (no closure captures), which is satisfied
 * because the page-world bundle is a closure-free IIFE.
 *
 * The function passed in is produced by the build pipeline (see
 * `tools/build-extension.ts` and `./_generated/page-world-fn.ts`): the
 * bundled `page-world.js` IIFE source is pasted verbatim inside
 * `installPageWorldShim`'s body, so its `.toString()` includes everything.
 *
 * ## AUGMENT, not REPLACE
 *
 * The legacy content-script-tag path in `shims/index.ts` is kept. On
 * permissive-CSP sites it fires at `document_start`, slightly earlier than
 * `tabs.onUpdated`'s `'complete'` event, so we keep its earliest-possible-
 * capture benefit. Both paths converge on the same install entry-points in
 * the page-world bundle (`shims/console.ts`, `shims/network.ts`), each
 * guarded by a `Symbol.for(...)` install marker — whichever path runs second
 * sees the marker and short-circuits. Bundle re-execution is also safe: the
 * bundle is an IIFE, so re-running it does not pollute the global scope.
 *
 * ## Permission surface
 *
 * Uses the already-declared `scripting` permission and `<all_urls>`
 * host permission. No manifest changes.
 *
 * ## URL filtering
 *
 * `tabs.onUpdated` fires for internal navigations too (`about:blank`,
 * `safari-web-extension://...`, `data:` URLs, devtools, etc.).
 * `executeScript` against those rejects with a non-actionable error like
 * "Cannot access a chrome:// URL". We pre-filter to `http:` / `https:` to
 * avoid generating those rejections.
 */

/**
 * Narrow slice of `chrome.scripting.executeScript` used by this module.
 *
 * We use the `func:` form (not `files:`) because the `files:` form triggers
 * a page-CSP-bound `<script src>` load on Safari (blocked by strict sites).
 * The `func:` form serialises the function with `.toString()` and re-parses
 * it inside the target world with extension authority — page CSP does not
 * apply.
 */
export interface InjectScriptingApi {
    executeScript(details: {
        target: { tabId: number, allFrames?: boolean }
        func:   () => void
        world:  'MAIN' | 'ISOLATED'
    }): Promise<unknown>
}

/**
 * Narrow slice of `chrome.tabs.onUpdated` used by this module. The third
 * `tab` parameter (`{ url?: string }`) is consulted as a fallback when
 * `changeInfo.url` is absent — Safari sometimes omits `changeInfo.url` on
 * `'complete'` events for which the URL didn't change in that tick (back-
 * forward cache restore, same-URL refresh).
 */
export interface InjectTabsApi {
    onUpdated: {
        addListener(callback: (
            tabId:      number,
            changeInfo: { status?: string, url?: string },
            tab?:       { url?: string }
        ) => void): void
    }
}

/** Aggregate API shape consumed by {@link wirePageWorldInjection}. */
export interface InjectBrowserApi {
    scripting: InjectScriptingApi
    tabs:      InjectTabsApi
}

/**
 * Reasons {@link wirePageWorldInjection} rejects an `executeScript` attempt
 * (used by the optional `onError` reporter). Surfaced as a discriminant
 * union so test code can assert structurally rather than parse error
 * strings.
 */
export type InjectFailure
    = | { code: 'execute_script_rejected', tabId: number, message: string };

interface InjectDeps {
    /**
     * Browser API surface. The caller (`background/index.ts`) is responsible
     * for resolving `browser ?? chrome` and asserting the shape.
     */
    browser: InjectBrowserApi
    /**
     * Self-contained function whose `.toString()` body contains the entire
     * page-world bundle IIFE. Built by `tools/build-extension.ts` from
     * `page-world.js` and exported from
     * `./_generated/page-world-fn.ts`. Passed in as a dep so tests can
     * substitute a fake without importing the build-time-generated module.
     *
     * MUST NOT capture any free variables — the runtime serialises only the
     * function source, not its lexical environment. The page-world bundle is
     * IIFE-shaped (`(() => { ... })();`) and self-contained, so wrapping it in
     * a no-arg function preserves correctness.
     */
    func: () => void
    /**
     * Optional error reporter. Defaults to no-op. Production wiring leaves
     * this undefined — the legacy `<script>`-tag path may still succeed on
     * the affected tab, and bg-page noise is worse than a missed report.
     * Tests inject a spy.
     */
    onError?: (failure: InjectFailure) => void
}

/**
 * `true` when `url` is `http:` or `https:`. We accept those schemes only
 * because page CSP is the problem we're solving — internal Safari pages
 * (`about:`, `safari-web-extension://`, `data:`, `blob:`, `chrome:`,
 * `view-source:`) all reject `executeScript` with non-actionable errors,
 * and there's no capture benefit to running there anyway.
 *
 * Implemented as a string-prefix check (not `URL` parsing) to avoid
 * throwing on the malformed URLs Safari occasionally surfaces on
 * `tabs.onUpdated` (e.g. partial values during the very first paint of a
 * brand-new tab).
 */
function isHttpUrl(url: string | undefined): boolean {
    if(url === undefined) {
        return false;
    }
    return url.startsWith('http://') || url.startsWith('https://');
}

/**
 * Wire the executeScript-based page-world bootstrap.
 *
 * On every `tabs.onUpdated` with `status === 'complete'` and an `http:` /
 * `https:` URL, request
 * `executeScript({world: 'MAIN', func: <installPageWorldShim>})` against
 * the tab. Failures are caught and dispatched to `onError`; rejections do
 * NOT propagate (the legacy `<script>`-tag path in `shims/index.ts` may
 * still have succeeded, and a rejection trace on every navigation would
 * drown out useful bg-page logs).
 *
 * Idempotency: the page-world bundle's `Symbol.for(...)` install markers
 * (`shims/console.ts`, `shims/network.ts`) make repeat injection a no-op.
 * The bundle being IIFE means re-execution doesn't pollute globals either.
 */
export function wirePageWorldInjection(deps: InjectDeps): void {
    const { browser, func, onError } = deps;

    browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
        // Trigger on `'complete'` only. Empirical finding from the probe:
        // `'loading'` sometimes fires before the new document is committed
        // in the renderer, so an executeScript dispatched there can land in
        // the OLD document (whose shim install is then discarded when the
        // new doc replaces it). `'complete'` always lands in the new doc.
        if(changeInfo.status !== 'complete') {
            return;
        }

        // Resolve the URL for scheme filtering. `changeInfo.url` is set when
        // the URL changed in this tick; otherwise fall back to `tab.url`
        // (Safari omits `changeInfo.url` for same-URL refresh / bfcache).
        const url = changeInfo.url ?? tab?.url;
        if(!isHttpUrl(url)) {
            return;
        }

        browser.scripting.executeScript({
            target: { tabId },
            func,
            world:  'MAIN',
        }).catch((error: unknown) => {
            // Expected failure modes:
            //   - Tab closed mid-injection (`No tab with id` etc.)
            //   - Page navigated to an internal URL between the `complete`
            //     fire and the executeScript dispatch.
            //   - Permission rejected — would indicate a manifest bug; the
            //     `onError` hook surfaces it for tests, production is silent.
            const message = error instanceof Error ? error.message : String(error);
            onError?.({ code: 'execute_script_rejected', tabId, message });
        });
    });
}
