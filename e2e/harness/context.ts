/**
 * Shared per-suite context — the client, fixture base URL, tab helpers and
 * the skip/fail-aware test registration the tool-test files use.
 *
 * The preload (`e2e/preload.ts`) records the TTY-gate skip reason
 * ({@link setSkipReason}) at its top level, then installs the live client and
 * base URL ({@link installContext}) — or records why it could not
 * ({@link setPreflightFailure}) — in its global `beforeAll`. Tool-test files
 * then read them through the accessors.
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
let preflightFailure: string | undefined;

/**
 * Install the live context. Called once by the preload after preflight PASS.
 * The tool-test files never call this.
 */
export function installContext(client: E2EClient, baseUrl: string): void {
    context = { client, baseUrl };
}

/**
 * Record why the run is SKIPPED: no interactive TTY, or the human did not
 * confirm. Called synchronously at the preload's TOP LEVEL (the TTY gate).
 *
 * Bun evaluates code as: preload top-level → test-file top-level → `beforeAll`
 * → test body, so the reason is visible to the test files' top-level code,
 * which registers every suite with `describe.skip` (see {@link gatedDescribe}).
 * This is the ONLY skip path: once the human has confirmed, a setup failure
 * fails the run (see {@link setPreflightFailure}).
 */
export function setSkipReason(reason: string): void {
    skipReason = reason;
}

/**
 * The TTY-gate skip reason, if the run is skipped; `undefined` once the human
 * confirmed. Visible to test-file top-level code.
 */
export function topLevelSkipReason(): string | undefined {
    return skipReason;
}

/**
 * Record why the preflight failed AFTER the human confirmed the run. Every
 * {@link gatedIt} then FAILS with this reason: a confirmed run on a machine
 * that is not set up (app missing, worker or extension unreachable, Safari
 * erroring) is a red run, never a silent pass.
 */
export function setPreflightFailure(reason: string): void {
    preflightFailure = reason;
}

/** True once the preflight passed and the live client is installed. */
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
            preflightFailure
            ?? 'E2E context not installed — getClient()/getBaseUrl() called before the '
            + 'preload\'s beforeAll connected (or after its afterAll tore down).'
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

/** Return the current time as a compact ISO-8601 string (millisecond precision), for breadcrumbs. */
export function ts(): string {
    return new Date().toISOString();
}

/**
 * Open a fresh tab via `tabs_create` and return its numeric `tabId`.
 *
 * `url` is optional. When provided, the new tab is navigated to it via the
 * `navigate` tool AFTER creation — `tabs_create` takes NO params and the
 * handler hard-codes `browser.tabs.create({})`
 * (`src/extension/tabs/tabs.ts` `buildTabsCreateHandler`), so a `url` passed to
 * `tabs_create` would be silently dropped. `navigate` returns once the page has
 * loaded, or after its 10 s load wait (`waitedForLoad: false`); callers still
 * poll a readback (`waitForTitle` / `waitForPageText`) for that slow case.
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
 * For a test that needs a tab of its own (it navigates, opens other tabs, or
 * depends on a buffer or state that only a new load gives). Tests that can
 * share one loaded fixture page use `harness/shared-page.ts` instead, which
 * puts the page back as it loaded between them.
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

// ─── Skip/fail-aware test registration ───────────────────────────────────────
// The per-tool files register their suites through these so the run's state
// is honored without each file re-implementing the ordering dance:
//
//   * TTY-gate skip (no TTY, or not confirmed; known at preload top-level) →
//     the whole `describe` block is replaced with `describe.skip`, so the
//     suite shows as skipped, not run. Nothing connects.
//   * Confirmed run whose preflight failed (discovered async in `beforeAll`) →
//     the block registers normally and each `gatedIt` FAILS with the
//     preflight's reason and remediation: the human asked for a real run, so
//     a machine that cannot do one is a red result, not a green no-op.

/** True once the top-level skip banner has been printed (print only once). */
let bannerPrinted = false;

/** Print the TTY-gate skip reason once per process. */
function printSkipBannerOnce(): void {
    if(bannerPrinted) {
        return;
    }
    bannerPrinted = true;
    if(skipReason !== undefined) {
        // eslint-disable-next-line no-console -- surfacing the skip remediation once is the intended behavior
        console.error(`\n[e2e] suite skipped:\n${skipReason}\n`);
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
 * `it` for a confirmed run. When the live context is not installed (the
 * preflight failed after the human confirmed), the test FAILS with the
 * preflight's reason — never a silent pass. (A TTY-gate skip never reaches
 * here: {@link gatedDescribe} registered the block with `describe.skip`.)
 *
 * Emits timestamped STDERR breadcrumbs so a hung run shows the last test that
 * started (and whether it was still running):
 *   [<ISO-8601>] ▶ <name>
 *   [<ISO-8601>] ✓ <name> (<elapsed>ms)   — on success
 *   [<ISO-8601>] ✗ <name> (<elapsed>ms) — <error message>   — on failure (then re-throws)
 */
export function gatedIt(name: string, body: () => Promise<void> | void): void {
    it(name, async () => {
        // Throws with the preflight failure (or a missing-context error).
        requireContext();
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

/**
 * {@link gatedIt}, or — when `unmetPrecondition` is a string — the same test
 * registered as SKIPPED with that reason in its name. For a test whose
 * precondition lies outside this machine (e.g. the public internet), checked
 * by the test file at its top level; the body, when it runs, asserts
 * unconditionally.
 */
export function gatedItUnless(
    unmetPrecondition: string | undefined,
    name: string,
    body: () => Promise<void> | void
): void {
    if(unmetPrecondition === undefined) {
        gatedIt(name, body);
        return;
    }
    it.skip(`${name} [skipped: ${unmetPrecondition}]`, () => { /* precondition unmet */ });
}

// ─── Foreground control (the dual-path regression seam) ──────────────────────
// The mouse fast-path tools (left_click, right_click, double_click,
// triple_click, hover, scroll, left_click_drag) deliver via TWO code paths:
//
//   * NATIVE  (trusted CGEvent HID-tap) when Safari is the key/frontmost
//     window AND the front Safari window's current-tab URL matches the target
//     tab — result carries `method: "native"`.
//   * SYNTHETIC (JS `isTrusted:false` DOM events) on ANY predicate miss —
//     e.g. when Safari is NOT frontmost. The synthetic path sets NO `method`
//     field at all (only the `type` action's JS fallback sets a `method`).
//
// To regression-guard BOTH paths (and the just-fixed focus-dependent
// result-shape bug, where the two paths must now return IDENTICAL success
// fields), the tests must DETERMINISTICALLY control which app is frontmost
// rather than testing whichever path happens to match the run-time
// foreground. This block is that control.
//
// IMPORTANT: the production DISPATCHER must NEVER raise/activate Safari (a hard
// architectural rule — passive gating only). The TEST HARNESS legitimately may,
// because it is not on the tool's hot path; it is setting up the environment a
// real user's foreground would otherwise determine. Nothing here runs inside
// the connector — it is pure local AppleScript via `osascript`.

/** The two foreground states the dual-path tests exercise. */
export type ForegroundApp = 'safari' | 'finder';

/**
 * macOS process names (as `System Events` reports them via
 * `name of first process whose frontmost is true`). These are the literal
 * strings the poll compares against — they are NOT the bundle display names.
 */
const APP_PROCESS_NAME: Readonly<Record<ForegroundApp, string>> = {
    safari: 'Safari',
    finder: 'Finder',
};

/**
 * Budget for bringing an app frontmost. Generous enough to ride out a Space
 * switch or a momentarily-busy WindowServer, but bounded so a wedged/denied
 * Automation grant FAILS FAST with a clear remediation rather than hanging.
 * (The suite has a history of harness hangs; never block unboundedly here.)
 */
const FOREGROUND_TIMEOUT_MS = 7000;

/** Delay between frontmost-state polls. */
const FOREGROUND_POLL_INTERVAL_MS = 150;

/**
 * Run `script` through `/usr/bin/osascript -e <script>` synchronously with a
 * hard wall-clock kill timeout, returning the trimmed stdout.
 *
 * Synchronous on purpose: the foreground transition is a serialization point
 * for the test (we must be frontmost BEFORE issuing the tool call), and the
 * harness already runs `osascript`-free sequential polls elsewhere. `Bun.spawnSync`
 * with a `timeout` guarantees the call cannot wedge the run even if the
 * Apple-Events round-trip stalls.
 *
 * Throws with `osascript` stderr (or a timeout note) on any non-zero exit so
 * the caller can attach remediation context.
 */
function runOsascript(script: string, timeoutMs: number, language: 'AppleScript' | 'JavaScript' = 'AppleScript'): string {
    const proc = Bun.spawnSync({
        cmd:     ['/usr/bin/osascript', '-l', language, '-e', script],
        stdout:  'pipe',
        stderr:  'pipe',
        timeout: timeoutMs,
    });
    const stdout = proc.stdout.toString().trim();
    if(proc.success) {
        return stdout;
    }
    const stderr = proc.stderr.toString().trim();
    const why = failureReason(proc, timeoutMs);
    throw new Error(`osascript failed (${why}): ${stderr || stdout || '(no output)'}`);
}

/**
 * A short human reason a `Bun.spawnSync` invocation failed: timeout, signal, or
 * a non-zero exit. Pulled out so {@link runOsascript} / {@link activateAppFront}
 * stay flat (no nested ternaries).
 */
function failureReason(
    proc: { exitedDueToTimeout?: boolean, signalCode?: string, exitCode: number },
    timeoutMs: number
): string {
    if(proc.exitedDueToTimeout === true) {
        return `timed out after ${timeoutMs.toString()}ms`;
    }
    if(proc.signalCode !== undefined) {
        return `killed by ${proc.signalCode}`;
    }
    return `exit ${proc.exitCode.toString()}`;
}

/**
 * The process name macOS currently reports as frontmost, or `undefined` if the
 * `System Events` probe failed (treated as "unknown, keep polling").
 *
 * Reading this needs the SAME Automation grant the suite already relies on to
 * drive Safari, so on a machine where the e2e suite can run at all, this probe
 * is already permitted.
 */
function currentFrontmostApp(): string | undefined {
    try {
        return runOsascript(
            'tell application "System Events" to get name of first process whose frontmost is true',
            2000
        );
    } catch{
        return undefined;
    }
}

/**
 * JXA: the owner name of the topmost on-screen layer-0 window, desktop
 * elements excluded (`kCGWindowListOptionOnScreenOnly |
 * kCGWindowListExcludeDesktopElements` = 17). This is exactly the window the
 * product's mouse predicate inspects (`SafariUIQueries.isSafariFrontmost`:
 * "Safari owns the topmost layer-0 window"), which is NOT the same as the
 * frontmost process: an app that is frontmost but has no window on screen
 * (or whose window is not ordered in yet) leaves Safari's window on top.
 * Plain CoreGraphics, no Apple Events.
 */
const TOP_WINDOW_OWNER_JXA = [
    'ObjC.import("CoreGraphics"); (function () {',
    'var list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0));',
    'for (var i = 0; i < list.count; i++) {',
    'var w = ObjC.deepUnwrap(list.objectAtIndex(i));',
    'if (w.kCGWindowLayer === 0) { return String(w.kCGWindowOwnerName); }',
    '}',
    'return ""; })()',
].join(' ');

/**
 * The owner process name of the topmost on-screen layer-0 window (see
 * {@link TOP_WINDOW_OWNER_JXA}), `''` when there is none, or `undefined` if the
 * probe failed.
 */
function topWindowOwner(): string | undefined {
    try {
        return runOsascript(TOP_WINDOW_OWNER_JXA, 2000, 'JavaScript');
    } catch{
        return undefined;
    }
}

/**
 * What the harness saw of the foreground: the frontmost process (System
 * Events) and the owner of the topmost on-screen window (the product's
 * mouse-path input). `undefined` means that probe failed.
 */
export interface ForegroundState {
    frontmost:      string | undefined
    topWindowOwner: string | undefined
}

/** Read the current {@link ForegroundState}. */
export function foregroundState(): ForegroundState {
    return { frontmost: currentFrontmostApp(), topWindowOwner: topWindowOwner() };
}

/** One-line rendering of a {@link ForegroundState} for failure messages. */
export function describeForeground(state: ForegroundState): string {
    return `frontmost process "${state.frontmost ?? '(probe failed)'}", topmost window owned by "${state.topWindowOwner ?? '(probe failed)'}"`;
}

/**
 * True when `state` is the foreground `app` means for the product:
 *   - `safari`: Safari is the frontmost process AND owns the topmost window
 *     (the native mouse predicate's precondition);
 *   - `finder`: Finder is the frontmost process AND Safari does NOT own the
 *     topmost window (so the native mouse predicate must miss). Finder being
 *     frontmost is not enough on its own: until a Finder window is ordered in
 *     above Safari's, Safari's window is still on top.
 */
function foregroundMatches(app: ForegroundApp, state: ForegroundState): boolean {
    if(state.frontmost !== APP_PROCESS_NAME[app] || state.topWindowOwner === undefined) {
        return false;
    }
    const safariOnTop = state.topWindowOwner === APP_PROCESS_NAME.safari;
    return app === 'safari' ? safariOnTop : !safariOnTop;
}

/** The error for a foreground `app` that could not be established; `seen` is the last read. */
function foregroundSwitchError(app: ForegroundApp, seen: ForegroundState): Error {
    const need = app === 'safari'
        ? 'Safari frontmost with its window on top'
        : 'Finder frontmost with a non-Safari window above Safari\'s';
    const finderNote = app === 'finder' && seen.frontmost === APP_PROCESS_NAME.finder
        ? 'Finder is frontmost but shows no window above Safari\'s; open a Finder window and re-run. '
        : '';
    return new Error(
        `foreground switch failed: could not establish ${need} within `
        + `${String(FOREGROUND_TIMEOUT_MS)}ms — last seen ${describeForeground(seen)}. ${finderNote}`
        + 'If a probe failed: is Automation permission granted to the terminal? '
        + '(System Settings → Privacy & Security → Automation → '
        + 'your terminal → System Events.)'
    );
}

/**
 * Bring `app` frontmost and POLL until the foreground is what `app` means for
 * the product ({@link foregroundMatches}) on two consecutive reads, then
 * return what was seen. FAIL-FAST with a clear, actionable error if that does
 * not happen within {@link FOREGROUND_TIMEOUT_MS} — NEVER hang, and never let
 * a failed switch surface later as a wrong-path assertion.
 *
 * Activation uses `open -a` (a Launch-Services request, which does NOT itself
 * trigger an Apple-Events Automation prompt the way `tell <app> to activate`
 * can); frontmost detection uses `System Events` (the already-granted channel)
 * and the window order uses CoreGraphics (no permission needed).
 *
 * @throws if the foreground cannot be established in time.
 */
export function activateAppFront(app: ForegroundApp): ForegroundState {
    const want = APP_PROCESS_NAME[app];
    // Activate via Launch Services (no extra Automation prompt).
    const open = Bun.spawnSync({
        cmd:     ['/usr/bin/open', '-a', want],
        stdout:  'pipe',
        stderr:  'pipe',
        timeout: 4000,
    });
    if(!open.success) {
        const stderr = open.stderr.toString().trim() || '(no output)';
        const why = failureReason(open, 4000);
        throw new Error(`could not launch/activate ${want} via 'open -a' (${why}): ${stderr}`);
    }

    const deadline = Date.now() + FOREGROUND_TIMEOUT_MS;
    // Two consecutive matching reads: a single read can catch the transition
    // (process switched, window not yet ordered in) and pass by chance.
    let consecutive = 0;
    while(true) {
        const seen = foregroundState();
        consecutive = foregroundMatches(app, seen) ? consecutive + 1 : 0;
        if(consecutive >= 2) {
            return seen;
        }
        if(Date.now() >= deadline) {
            throw foregroundSwitchError(app, seen);
        }
        // Blocking sleep is acceptable here: the foreground transition MUST
        // complete before the test issues its tool call, and the whole loop is
        // hard-bounded by `deadline`. `osascript` busy-spin spacing only.
        Bun.sleepSync(FOREGROUND_POLL_INTERVAL_MS);
    }
}

/**
 * Bring `app` frontmost (fail-fast), then run `fn` while it is frontmost.
 *
 * `'safari'` puts Safari in key-window position so the trusted native
 * fast-path predicate can be satisfied; `'finder'` (always present, reliable,
 * harmless to focus) takes key-window status AWAY from Safari so the same tool
 * call falls through to the synthetic DOM path. Running each affected tool
 * under BOTH is what regression-guards the dual-path result-shape identity.
 *
 * The activation happens up front and is NOT reverted by this wrapper — the
 * caller drives several cases under the same foreground and the suite's
 * `afterAll` best-effort-restores the originally-frontmost app.
 */
export async function withForeground<T>(
    app: ForegroundApp,
    fn: () => Promise<T>
): Promise<T> {
    activateAppFront(app);
    return fn();
}

/**
 * Capture the currently-frontmost process name so `afterAll` can best-effort
 * restore it. Returns `undefined` if the probe fails (restore is then skipped).
 */
export function captureFrontmostApp(): string | undefined {
    return currentFrontmostApp();
}

/**
 * Best-effort restore of a previously-{@link captureFrontmostApp}'d process to
 * the foreground. Swallows ALL failures — restoring focus is courtesy cleanup
 * and must never fail a run. No-op when `name` is `undefined`/empty or is one
 * of our own driven apps' transient states.
 */
export function restoreFrontmostApp(name: string | undefined): void {
    if(name === undefined || name.length === 0) {
        return;
    }
    try {
        Bun.spawnSync({
            cmd:     ['/usr/bin/open', '-a', name],
            stdout:  'ignore',
            stderr:  'ignore',
            timeout: 4000,
        });
    } catch{
        // best-effort — never fail teardown on a restore hiccup.
    }
}
