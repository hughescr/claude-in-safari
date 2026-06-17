/**
 * Shared per-suite context — the ONLY harness surface (besides
 * `assertions.ts`) the tool-test files import.
 *
 * The preload (`e2e/preload.ts`) installs the live client, base URL, and skip
 * reason here via {@link installContext} / {@link setSkipReason} during its
 * global `beforeAll`. Tool-test files then read them through the accessors.
 *
 * Keeping this state in one module (rather than passing it through every test)
 * lets the 8 tool-test files share a single Safari/worker/client without any of
 * them owning lifecycle.
 */

import { describe, it } from 'bun:test';
import type { E2EClient, ToolResult } from './mcp-client';

/** Live suite context, populated by the preload after a PASS preflight. */
interface SuiteContext {
    client:  E2EClient
    baseUrl: string
}

let context: SuiteContext | undefined;
let skipReason: string | undefined;
let topLevelSkip: string | undefined;

/**
 * Install the live context. Called once by the preload after preflight PASS.
 * The tool-test files never call this.
 */
export function installContext(client: E2EClient, baseUrl: string): void {
    context = { client, baseUrl };
}

/**
 * Record the reason the suite is skipping (no live context).
 *
 * Bun evaluates code as: preload top-level → test-file top-level → `beforeAll`
 * → test body. A reason set at the preload's TOP LEVEL (the synchronous TTY
 * gate) is visible to the test files' top-level code, so they can
 * `describe.skip` via {@link topLevelSkipReason}. A reason set inside
 * `beforeAll` (async preflight failure) is NOT visible at test-file top-level;
 * the per-test {@link gatedIt} guard consumes it at runtime instead.
 *
 * @param topLevel - true when called synchronously at preload top-level (TTY
 *   gate). Defaults to false (the async-preflight path).
 */
export function setSkipReason(reason: string, topLevel = false): void {
    skipReason = reason;
    if(topLevel) {
        topLevelSkip = reason;
    }
}

/** The skip reason, if the suite is skipping; `undefined` when ready to run. */
export function getSkipReason(): string | undefined {
    return skipReason;
}

/**
 * The skip reason known at preload TOP LEVEL (the TTY gate). Visible to
 * test-file top-level code, so it can pick `describe` vs `describe.skip`. Note
 * this does NOT include an async-preflight failure — that surfaces only at
 * runtime through {@link gatedIt}.
 */
export function topLevelSkipReason(): string | undefined {
    return topLevelSkip;
}

/** True when preflight passed and a live client is installed. */
export function isReady(): boolean {
    return context !== undefined;
}

/** Clear the installed context (preload `afterAll`). */
export function clearContext(): void {
    context = undefined;
}

/** Internal: get the live context or throw a clear error if not ready. */
function requireContext(): SuiteContext {
    if(context === undefined) {
        throw new Error(
            'E2E context not installed — getClient()/getBaseUrl() called while the '
            + 'suite is skipped. Guard tests with the harness skip wrapper.'
        );
    }
    return context;
}

/** The live MCP client. Throws if the suite is skipping. */
export function getClient(): E2EClient {
    return requireContext().client;
}

/** The fixture server base URL (`http://127.0.0.1:<port>`). Throws if skipping. */
export function getBaseUrl(): string {
    return requireContext().baseUrl;
}

/** The set of tool names exercised so far, for the all-20 coverage guard. */
export function getExercisedToolNames(): Set<string> {
    return requireContext().client.exercisedToolNames();
}

/** Return the current time as a compact ISO-8601 string (millisecond precision). */
function ts(): string {
    return new Date().toISOString();
}

/**
 * Open a fresh tab via `tabs_create` and return its numeric `tabId`.
 *
 * `url` is optional. When provided, the new tab is navigated to it via the
 * `navigate` tool AFTER creation — `tabs_create` takes NO params and the
 * handler hard-codes `browser.tabs.create({})`
 * (`src/extension/tabs/tabs.ts` `buildTabsCreateHandler`), so a `url` passed to
 * `tabs_create` would be silently dropped. Like `navigate` everywhere else in
 * this suite, the call does NOT await page load — callers poll a readback
 * (`waitForTitle` / `waitForPageText`) for the loaded page themselves.
 *
 * Throws if `tabs_create` errors or does not return a numeric tabId, or if the
 * follow-up `navigate` errors.
 */
export async function openTab(url?: string): Promise<number> {
    const res: ToolResult = await getClient().callTool('tabs_create', {});
    if(res.isError) {
        throw new Error(
            `tabs_create failed: [${res.errorCode ?? 'unknown'}] ${res.text}`
        );
    }
    const data = res.data as { tabId?: unknown } | undefined;
    const tabId = data?.tabId;
    if(typeof tabId !== 'number') {
        throw new TypeError(`tabs_create returned no numeric tabId: ${res.text}`);
    }
    // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
    console.error(`[${ts()}]   ↳ tab ${tabId} opened`);
    if(url !== undefined) {
        const navRes = await getClient().callTool('navigate', { url, tabId });
        if(navRes.isError) {
            throw new Error(
                `navigate after tabs_create failed: [${navRes.errorCode ?? 'unknown'}] ${navRes.text}`
            );
        }
    }
    return tabId;
}

/**
 * Close a tab via `tabs_close`, swallowing a `tab_not_found` (idempotent
 * double-close). Other tool-level errors are swallowed too — close is
 * best-effort cleanup and must never fail a test's `finally`.
 */
export async function closeTab(tabId: number): Promise<void> {
    try {
        await getClient().callTool('tabs_close', { tabId });
        // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
        console.error(`[${ts()}]   ↳ tab ${tabId} closed`);
    } catch (err) {
        // Transport fault during teardown — best-effort, swallow.
        // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
        console.error(`[${ts()}]   ↳ tab ${tabId} close error: ${err instanceof Error ? err.message : String(err)}`);
    }
}

/**
 * Open a fresh tab, run `body(tabId)`, and ALWAYS close the tab afterward
 * (swallowing `tab_not_found` on the close). The body's resolved value is
 * returned; the body's rejection propagates after the tab is closed.
 *
 * Each test should drive its own work inside `withTab` so cases never share a
 * tab (per-tab console/network/ref state bleeds between cases otherwise).
 */
export async function withTab<T>(
    body: (tabId: number) => Promise<T>,
    url?: string
): Promise<T> {
    const tabId = await openTab(url);
    try {
        return await body(tabId);
    } finally {
        await closeTab(tabId);
    }
}

// ─── Skip-aware test registration ────────────────────────────────────────────
// The per-tool files register their suites through these so the two skip paths
// are honored without each file re-implementing the ordering dance:
//
//   * TTY-gate skip (known at preload top-level) → the whole `describe` block is
//     replaced with `describe.skip`, so the suite shows as skipped, not run.
//   * Preflight skip (discovered async in `beforeAll`) → the block registers
//     normally, but each `gatedIt` body short-circuits at RUNTIME (logs once,
//     no-ops) because the live context was never installed.

/** True once the top-level skip banner has been printed (print only once). */
let bannerPrinted = false;

/** Print the active skip reason once per process. */
function printSkipBannerOnce(): void {
    if(bannerPrinted) {
        return;
    }
    bannerPrinted = true;
    const reason = getSkipReason();
    if(reason !== undefined) {
        // eslint-disable-next-line no-console -- surfacing the skip remediation once is the intended behavior
        console.error(`\n[e2e] suite skipped:\n${reason}\n`);
    }
}

/**
 * `describe` that becomes `describe.skip` when the TTY gate already skipped the
 * run at preload top-level. Use this for every per-tool suite block.
 */
export function gatedDescribe(name: string, body: () => void): void {
    if(topLevelSkipReason() !== undefined) {
        printSkipBannerOnce();
        describe.skip(name, body);
        return;
    }
    describe(name, body);
}

/**
 * `it` that runs `body` only when the live context is ready (preflight passed).
 * When a skip reason is present (preflight failed in `beforeAll`), it logs the
 * reason once and no-ops so the machine-not-set-up path stays green rather than
 * red — the printed banner makes the skip obvious to the human running it.
 *
 * Emits timestamped STDERR breadcrumbs so a hung run shows the last test that
 * started (and whether it was still running):
 *   [<ISO-8601>] ▶ <name>
 *   [<ISO-8601>] ✓ <name> (<elapsed>ms)   — on success
 *   [<ISO-8601>] ✗ <name> (<elapsed>ms) — <error message>   — on failure (then re-throws)
 */
export function gatedIt(name: string, body: () => Promise<void> | void): void {
    it(name, async () => {
        if(!isReady()) {
            printSkipBannerOnce();
            return;
        }
        const start = Date.now();
        // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
        console.error(`[${ts()}] ▶ ${name}`);
        try {
            await body();
            const elapsed = Date.now() - start;
            // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
            console.error(`[${ts()}] ✓ ${name} (${elapsed}ms)`);
        } catch (err) {
            const elapsed = Date.now() - start;
            const msg = err instanceof Error ? err.message : String(err);
            // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
            console.error(`[${ts()}] ✗ ${name} (${elapsed}ms) — ${msg}`);
            throw err;
        }
    });
}
