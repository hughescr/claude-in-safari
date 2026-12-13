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
import {
    breadcrumb,
    elapsedMs,
    recordActivation,
    recordForegroundAlreadyRight,
    recordPageLoad,
    recordTest,
    ts
} from './timing';

export { ts } from './timing';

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

/**
 * Navigate `tabId` to `url` with the `navigate` tool; throws if it errors.
 * `navigate` returns once the page has loaded, or after its 10 s load wait
 * (`waitedForLoad: false`).
 */
export async function navigateTab(tabId: number, url: string): Promise<void> {
    const navRes = await getClient().callTool('navigate', { url, tabId });
    if(navRes.isError) {
        throw new Error(
            `navigate after tabs_create failed: [${navRes.errorCode ?? 'unknown'}] ${navRes.text}`
        );
    }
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
 * poll a readback (`waitForTitle` / `waitForPageText`) for that slow case. The
 * `navigate` call's time is logged and counted as a page load.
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
    breadcrumb(`tab ${tabId.toString()} opened`);
    if(url !== undefined) {
        const started = performance.now();
        await navigateTab(tabId, url);
        recordPageLoad(tabId, url, elapsedMs(started));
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
        breadcrumb(`tab ${tabId.toString()} closed`);
    } catch (err) {
        // Transport fault during teardown — best-effort, swallow.
        breadcrumb(`tab ${tabId.toString()} close error: ${err instanceof Error ? err.message : String(err)}`);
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
 * and records the test's duration for the end-of-run timing summary
 * (`harness/timing.ts`).
 */
export function gatedIt(name: string, body: () => Promise<void> | void): void {
    it(name, async () => {
        // Throws with the preflight failure (or a missing-context error).
        requireContext();
        const start = performance.now();
        // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
        console.error(`[${ts()}] ▶ ${name}`);
        try {
            await body();
            const elapsed = elapsedMs(start);
            recordTest(name, elapsed, true);
            // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
            console.error(`[${ts()}] ✓ ${name} (${elapsed}ms)`);
        } catch (err) {
            const elapsed = elapsedMs(start);
            recordTest(name, elapsed, false);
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
//   * NATIVE  (trusted CGEvent HID-tap) when Safari owns the topmost on-screen
//     window AND the front Safari window's current-tab URL matches the target
//     tab — result carries `method: "native"`.
//   * SYNTHETIC (JS `isTrusted:false` DOM events) on ANY predicate miss —
//     e.g. when Safari owns no on-screen window. The synthetic path sets NO
//     `method` field at all (only the `type` action's JS fallback sets a
//     `method`).
//
// To regression-guard BOTH paths (and the focus-dependent result-shape bug,
// where the two paths must return IDENTICAL success fields), the tests must
// DETERMINISTICALLY control where Safari is rather than testing whichever path
// happens to match the run-time foreground. This block is that control: Safari
// either in front (activated) or hidden (System Events hides its process, so
// whatever was behind it becomes frontmost and Safari owns no on-screen
// window; AppleScript still sees its windows and tabs, so tabs stay
// addressable).
//
// IMPORTANT: the production DISPATCHER must NEVER raise/activate Safari (a hard
// architectural rule — passive gating only). The TEST HARNESS legitimately may,
// because it is not on the tool's hot path; it is setting up the environment a
// real user's foreground would otherwise determine. Nothing here runs inside
// the connector — it is pure local `osascript` (AppleScript `activate`,
// System Events `visible`, JXA).

/** The two states of Safari the dual-path tests exercise: `front` (frontmost, its window on top) and `hidden` (the harness hid it). */
export type SafariPlacement = 'front' | 'hidden';

/**
 * Safari's process name, as `System Events` reports it for the frontmost
 * process and as CoreGraphics reports the owner of its windows. This is the
 * literal string the poll compares against — it is NOT a bundle display name.
 */
const SAFARI_PROCESS_NAME = 'Safari';

/**
 * Budget for establishing a {@link SafariPlacement}. Generous enough to ride
 * out a Space switch or a momentarily-busy WindowServer, but bounded so a
 * wedged/denied Automation grant FAILS FAST with a clear remediation rather
 * than hanging. (The suite has a history of harness hangs; never block
 * unboundedly here.)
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
 * a non-zero exit. Pulled out so {@link runOsascript} / {@link establishPlacement}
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
 * JXA: both foreground facts in ONE `osascript` process, as JSON
 * `{ frontmost, topWindowOwner }` (each `null` when its half failed):
 *
 *   - `frontmost`: the name of the frontmost process, from `System Events`
 *     (`processes whose frontmost is true`). Reading it needs the SAME
 *     Automation grant (terminal → System Events) the suite already relies on,
 *     so on a machine where the e2e suite can run at all, it is permitted.
 *   - `topWindowOwner`: the owner name of the topmost on-screen layer-0
 *     window, desktop elements excluded (`kCGWindowListOptionOnScreenOnly |
 *     kCGWindowListExcludeDesktopElements` = 17), `""` when there is none. This
 *     is exactly the window the product's mouse predicate inspects
 *     (`SafariUIQueries.isSafariFrontmost`: "Safari owns the topmost layer-0
 *     window"), which is NOT the same as the frontmost process: an app that is
 *     frontmost but has no window on screen (or whose window is not ordered in
 *     yet) leaves Safari's window on top. Plain CoreGraphics, no Apple Events.
 */
const FOREGROUND_PROBE_JXA = [
    'ObjC.import("CoreGraphics"); (function () {',
    'var out = { frontmost: null, topWindowOwner: null };',
    'try {',
    'var names = Application("System Events").processes.whose({ frontmost: true }).name();',
    'if (names.length > 0) { out.frontmost = String(names[0]); }',
    '} catch (e) {}',
    'try {',
    'var list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0));',
    'var owner = "";',
    'for (var i = 0; i < list.count; i++) {',
    'var w = ObjC.deepUnwrap(list.objectAtIndex(i));',
    'if (w.kCGWindowLayer === 0) { owner = String(w.kCGWindowOwnerName); break; }',
    '}',
    'out.topWindowOwner = owner;',
    '} catch (e) {}',
    'return JSON.stringify(out); })()',
].join(' ');

/** Kill timeout for one {@link FOREGROUND_PROBE_JXA} run, which makes both probes: the frontmost process and the topmost window. */
const FOREGROUND_PROBE_TIMEOUT_MS = 4000;

/**
 * What the harness saw of the foreground: the frontmost process (System
 * Events) and the owner of the topmost on-screen window (the product's
 * mouse-path input). `undefined` means that probe failed.
 */
export interface ForegroundState {
    frontmost:      string | undefined
    topWindowOwner: string | undefined
}

/** A probe field: the string, or `undefined` for a failed half (`null`) or anything else. */
function probeField(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
}

/**
 * Read the current {@link ForegroundState} with ONE `osascript` process
 * ({@link FOREGROUND_PROBE_JXA}). A failed run (timeout, non-zero exit,
 * unparsable output) reads as both probes failed.
 */
export function foregroundState(): ForegroundState {
    try {
        const seen = JSON.parse(runOsascript(FOREGROUND_PROBE_JXA, FOREGROUND_PROBE_TIMEOUT_MS, 'JavaScript')) as Record<string, unknown>;
        return { frontmost: probeField(seen.frontmost), topWindowOwner: probeField(seen.topWindowOwner) };
    } catch{
        return { frontmost: undefined, topWindowOwner: undefined };
    }
}

/** One-line rendering of a {@link ForegroundState} for failure messages. */
export function describeForeground(state: ForegroundState): string {
    return `frontmost process "${state.frontmost ?? '(probe failed)'}", topmost window owned by "${state.topWindowOwner ?? '(probe failed)'}"`;
}

/**
 * True when `state` is the `placement` means for the product. A probe that
 * failed (`undefined`) never matches.
 *   - `front`: Safari is the frontmost process AND owns the topmost window
 *     (the native mouse predicate's precondition);
 *   - `hidden`: Safari is NOT the frontmost process and does NOT own the
 *     topmost window (so the native mouse predicate must miss). The topmost
 *     window may belong to any other app, or to none (`""`: an empty desktop).
 */
function foregroundMatches(placement: SafariPlacement, state: ForegroundState): boolean {
    if(state.frontmost === undefined || state.topWindowOwner === undefined) {
        return false;
    }
    const safariFront = state.frontmost === SAFARI_PROCESS_NAME;
    const safariOnTop = state.topWindowOwner === SAFARI_PROCESS_NAME;
    return placement === 'front' ? safariFront && safariOnTop : !safariFront && !safariOnTop;
}

/**
 * The error for a `placement` that could not be established; `seen` is the
 * last read, `scriptError` the failure of the `osascript` that was to switch
 * it, when that is what failed.
 */
function foregroundSwitchError(placement: SafariPlacement, seen: ForegroundState, scriptError?: Error): Error {
    const need = placement === 'front'
        ? 'Safari frontmost with its window on top'
        : 'Safari hidden (not frontmost, owning no topmost window)';
    const scriptNote = scriptError === undefined ? '' : ` The switch script failed: ${scriptError.message}.`;
    return new Error(
        `foreground switch failed: could not establish ${need} within `
        + `${String(FOREGROUND_TIMEOUT_MS)}ms — last seen ${describeForeground(seen)}.${scriptNote} `
        + 'Automation permission is needed for the terminal running the suite: for System Events '
        + '(it reads the frontmost process and hides Safari) and for Safari (activate). '
        + '(System Settings → Privacy & Security → Automation → your terminal.)',
        scriptError === undefined ? undefined : { cause: scriptError }
    );
}

/** Kill timeout for one `osascript` run that activates, hides or un-hides an app. */
const ACTIVATE_TIMEOUT_MS = 4000;

/**
 * Bring the app `name` frontmost with `tell application "<name>" to activate`.
 *
 * This is the one way the harness activates an app, and it un-hides a hidden
 * app. `open -a <app>` is not used: Launch Services sends the app a "reopen"
 * event, and Safari answers it with a new blank window when it has none (the
 * suite often leaves it with none), while an Apple Event `activate` creates
 * no window. It is an Apple
 * Event to that app, so the terminal running the suite needs Automation
 * permission for it (System Settings → Privacy & Security → Automation): macOS
 * asks once, the first time, per terminal and app. Safari is the app the suite
 * brings to the front; the app restored at teardown ({@link restoreFrontmostApp})
 * is whichever was frontmost, usually the terminal itself. An app that is not
 * running is launched by the same call.
 *
 * @throws on a failed `osascript` (timeout, denied Automation, unknown app).
 */
function activateApp(name: string): void {
    // A JSON string literal is a valid AppleScript string literal (\" and \\).
    runOsascript(`tell application ${JSON.stringify(name)} to activate`, ACTIVATE_TIMEOUT_MS);
}

/**
 * AppleScript: hide Safari's process. Whatever app was behind it becomes
 * frontmost and Safari owns no on-screen window; AppleScript still counts
 * Safari's windows and tabs, so tabs stay addressable. An Apple Event to
 * System Events, which the foreground probe already needs the Automation
 * permission for.
 */
const HIDE_SAFARI_SCRIPT = `tell application "System Events" to set visible of process ${JSON.stringify(SAFARI_PROCESS_NAME)} to false`;

/** AppleScript: un-hide Safari's process without activating it. */
const UNHIDE_SAFARI_SCRIPT = `tell application "System Events" to set visible of process ${JSON.stringify(SAFARI_PROCESS_NAME)} to true`;

/**
 * True while the harness has hidden Safari ({@link hideSafari}) and has not
 * yet made it visible again. Set BEFORE the hide runs, so a hide that failed
 * part-way is still undone at teardown; cleared only once Safari is known
 * visible: after a successful activation ({@link activateSafariFront}) or
 * un-hide ({@link showSafariIfHidden}).
 */
let harnessHidSafari = false;

/**
 * Hide Safari ({@link HIDE_SAFARI_SCRIPT}) and remember that the harness did,
 * so every path that leaves a hidden scenario can make it visible again.
 *
 * @throws on a failed `osascript` (timeout, denied Automation).
 */
function hideSafari(): void {
    harnessHidSafari = true;
    runOsascript(HIDE_SAFARI_SCRIPT, ACTIVATE_TIMEOUT_MS);
}

/**
 * Bring Safari frontmost ({@link activateApp}), which also un-hides it, and
 * forget that the harness hid it.
 *
 * @throws on a failed `osascript`; Safari then still counts as hidden by the harness.
 */
function activateSafariFront(): void {
    activateApp(SAFARI_PROCESS_NAME);
    harnessHidSafari = false;
}

/**
 * If the harness hid Safari, make it visible without bringing it frontmost
 * ({@link UNHIDE_SAFARI_SCRIPT}), so the app restored to the front after it
 * (usually the terminal) keeps the front. When that script fails, Safari is
 * activated instead, which also un-hides it. Best-effort: swallows all
 * failures, and a Safari the harness did not hide is never touched. Cheap
 * (no `osascript`) when the harness has not hidden it.
 *
 * The end of every hidden scenario (`perForeground` in the input tests) and
 * the suite teardown ({@link restoreFrontmostApp}) call this, so the tests
 * that need no particular placement never run against a hidden Safari.
 */
export function showSafariIfHidden(): void {
    if(!harnessHidSafari) {
        return;
    }
    try {
        runOsascript(UNHIDE_SAFARI_SCRIPT, ACTIVATE_TIMEOUT_MS);
        harnessHidSafari = false;
        return;
    } catch{
        // fall through to the activation below.
    }
    try {
        activateSafariFront();
    } catch{
        // best-effort — never fail teardown on an un-hide hiccup.
    }
}

/**
 * Put Safari in `placement` and POLL until the foreground is what it means
 * for the product ({@link foregroundMatches}) on two consecutive reads, then
 * return what was seen. FAIL-FAST with a clear, actionable error if that does
 * not happen within {@link FOREGROUND_TIMEOUT_MS} — NEVER hang, and never let
 * a failed switch surface later as a wrong-path assertion.
 *
 * `front` is {@link activateSafariFront} (no window is created); `hidden` is
 * {@link hideSafari}. Frontmost detection uses `System Events` and the window
 * order uses CoreGraphics (no permission needed), both read by one `osascript`
 * per poll ({@link foregroundState}).
 *
 * @throws if the foreground cannot be established in time.
 */
function establishPlacement(placement: SafariPlacement): ForegroundState {
    try {
        if(placement === 'front') {
            activateSafariFront();
        } else {
            hideSafari();
        }
    } catch (err) {
        throw foregroundSwitchError(placement, foregroundState(), err instanceof Error ? err : new Error(JSON.stringify(err)));
    }

    const deadline = Date.now() + FOREGROUND_TIMEOUT_MS;
    // Two consecutive matching reads: a single read can catch the transition
    // (process switched, window not yet ordered in or out) and pass by chance.
    let consecutive = 0;
    while(true) {
        const seen = foregroundState();
        consecutive = foregroundMatches(placement, seen) ? consecutive + 1 : 0;
        if(consecutive >= 2) {
            return seen;
        }
        if(Date.now() >= deadline) {
            throw foregroundSwitchError(placement, seen);
        }
        // Blocking sleep is acceptable here: the foreground transition MUST
        // complete before the test issues its tool call, and the whole loop is
        // hard-bounded by `deadline`. `osascript` busy-spin spacing only.
        Bun.sleepSync(FOREGROUND_POLL_INTERVAL_MS);
    }
}

/**
 * PROVE the foreground is what `placement` means for the product
 * ({@link foregroundMatches}) before a test acts, and return what was seen.
 *
 * One probe first ({@link foregroundState}: one `osascript`). When it already
 * shows that state, nothing is switched: the state was established by an
 * earlier switch (two consecutive matching reads) and this read shows it
 * still holds. Otherwise {@link establishPlacement} activates or hides Safari
 * and polls until two consecutive reads match, or FAILS the test as a
 * "foreground switch failed". Every real switch is logged with its time;
 * the probes that needed none are counted for the end-of-run summary
 * (`harness/timing.ts`).
 *
 * Tests that need the same placement are grouped in one `describe` per
 * placement, so most calls find the state already there.
 *
 * @throws if the foreground cannot be established in time.
 */
export function ensureForeground(placement: SafariPlacement): ForegroundState {
    const seen = foregroundState();
    if(foregroundMatches(placement, seen)) {
        recordForegroundAlreadyRight();
        return seen;
    }
    const started = performance.now();
    const established = establishPlacement(placement);
    recordActivation(placement === 'front' ? 'Safari brought to the front' : 'Safari hidden', elapsedMs(started));
    return established;
}

/**
 * Establish `placement` as the foreground ({@link ensureForeground}: probe,
 * switch only if needed, fail-fast), then run `fn`.
 *
 * `'front'` puts Safari in key-window position so the trusted native
 * fast-path predicate can be satisfied; `'hidden'` takes every on-screen
 * window AWAY from Safari so the same tool call falls through to the
 * synthetic DOM path. Running each affected tool under BOTH is what
 * regression-guards the dual-path result-shape identity.
 *
 * The foreground is NOT reverted by this wrapper — the caller drives several
 * cases under the same foreground and the suite's `afterAll` makes Safari
 * visible again if the harness hid it and best-effort restores the
 * originally-frontmost app.
 */
export async function withForeground<T>(
    placement: SafariPlacement,
    fn: () => Promise<T>
): Promise<T> {
    ensureForeground(placement);
    return fn();
}

/**
 * Capture the currently-frontmost process name so `afterAll` can best-effort
 * restore it. Returns `undefined` if the probe fails (restore is then skipped).
 */
export function captureFrontmostApp(): string | undefined {
    return foregroundState().frontmost;
}

/**
 * Teardown: make Safari visible again if the harness hid it
 * ({@link showSafariIfHidden}; without activating it), then best-effort restore a
 * previously-{@link captureFrontmostApp}'d process to the foreground. Swallows
 * ALL failures — restoring focus is courtesy cleanup and must never fail a
 * run. The restore is a no-op when `name` is `undefined`/empty; the un-hide
 * happens regardless.
 */
export function restoreFrontmostApp(name: string | undefined): void {
    showSafariIfHidden();
    if(name === undefined || name.length === 0) {
        return;
    }
    try {
        activateApp(name);
    } catch{
        // best-effort — never fail teardown on a restore hiccup.
    }
}
