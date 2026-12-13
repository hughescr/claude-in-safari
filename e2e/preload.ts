/**
 * E2E global preload — runs once before any tool-test file.
 *
 * Responsibilities, in order:
 *   1. **TTY safety gate (the sole guard).** This suite drives the REAL mouse
 *      and keyboard, foregrounds Safari, and opens/closes tabs. If stdin is NOT
 *      an interactive TTY (agents, CI, pipes) we AUTO-SKIP — nothing connects.
 *      If it IS a TTY, we print a prominent warning and require the user to type
 *      `yes` on `/dev/tty` before proceeding. There is NO env-var override.
 *   2. Start the loopback fixture server once.
 *   3. Connect ONE MCP client over the SHIM path and run preflight. The human
 *      has confirmed a real run by now, so a preflight failure FAILS the run:
 *      `beforeAll` throws, and every `gatedIt` fails with the reason and its
 *      remediation.
 *   4. Install SIGINT/SIGTERM + exit handlers that tear down the spawned binary.
 *   5. `afterAll`: close client + transport + fixture server, remove handlers,
 *      and print the run's timing summary (`harness/timing.ts`).
 *
 * The TTY gate is the only skip path: it sets a module-global skip reason
 * (read by the tool-test files through `context.topLevelSkipReason()`), and
 * no Safari is touched.
 */

import { openSync, readSync, closeSync } from 'node:fs';
import { afterAll, beforeAll } from 'bun:test';
import { resolveBinaryPath } from './harness/config';
import {
    captureFrontmostApp,
    clearContext,
    installContext,
    restoreFrontmostApp,
    setPreflightFailure,
    setSkipReason,
    ts
} from './harness/context';
import { FixtureServer } from './harness/fixture-server';
import type { E2EClient } from './harness/mcp-client';
import { PreflightError, runPreflight } from './harness/preflight';
import { printTimingSummary } from './harness/timing';

let fixture: FixtureServer | undefined;
let client: E2EClient | undefined;
let signalHandlersInstalled = false;
/**
 * The process that was frontmost when the run started. The dual-path mouse
 * tests bring Safari to the front and hide it during the run (see
 * `ensureForeground` in `harness/context.ts`); `afterAll` makes Safari visible
 * again if the harness hid it and best-effort restores this process, so the
 * run leaves the desktop as it found it.
 */
let originalFrontmost: string | undefined;

/** Print a multi-line block to stderr (test stdout is reserved for the runner). */
function warn(lines: string[]): void {
    process.stderr.write(`${lines.join('\n')}\n`);
}

/**
 * The prominent pre-run warning shown on an interactive TTY before we ask for
 * confirmation. Spells out exactly what the run will physically do.
 */
function printRunWarning(): void {
    // resolveBinaryPath() only reads an env var + returns a string, so it cannot
    // realistically throw; guard anyway so a bad override never swallows the
    // safety warning itself.
    let binaryPath: string;
    try {
        binaryPath = resolveBinaryPath();
    } catch{
        binaryPath = '(could not resolve binary path)';
    }
    warn([
        '',
        '════════════════════════════════════════════════════════════════════',
        '  ⚠  CLAUDE-SAFARI-CONNECTOR E2E SUITE — REAL INPUT WARNING',
        '════════════════════════════════════════════════════════════════════',
        '  This suite will drive the REAL mouse and keyboard, and open / close',
        '  browser tabs on THIS machine. To regression-guard BOTH delivery paths',
        '  (trusted-native vs synthetic), it will also repeatedly bring SAFARI to the',
        '  FOREGROUND and HIDE it during the run — focus will visibly switch and',
        '  Safari will disappear and reappear. At the end it makes Safari visible',
        '  again if it hid it, and best-effort restores your frontmost app.',
        '',
        '  Do NOT touch the mouse or keyboard while it runs. Close anything',
        '  you do not want clicked or typed into.',
        '',
        '  It drives the installed app over the shim path (the binary it spawns):',
        `    ${binaryPath}`,
        '  Default: /Applications/MCP Connector.app  (override: CSC_E2E_BINARY)',
        '  Install / refresh it with the canonical script:',
        '    app/scripts/build-and-install.sh',
        '  (builds · signs · notarizes · installs to /Applications). Then re-run.',
        '════════════════════════════════════════════════════════════════════',
        '',
    ]);
}

/**
 * Read a single confirmation line from `/dev/tty` (robust against stdin
 * redirection). Returns the trimmed, lowercased line, or '' if /dev/tty cannot
 * be opened/read.
 */
function readConfirmationLine(): string {
    let fd: number;
    try {
        fd = openSync('/dev/tty', 'r');
    } catch{
        return '';
    }
    try {
        const buf = Buffer.alloc(256);
        const n = readSync(fd, buf, 0, buf.length, null);
        return buf.toString('utf8', 0, n).trim().toLowerCase();
    } catch{
        return '';
    } finally {
        closeQuietly(fd);
    }
}

/** Close a file descriptor, swallowing any error (best-effort cleanup). */
function closeQuietly(fd: number): void {
    try {
        closeSync(fd);
    } catch{
        // best-effort
    }
}

/**
 * The TTY safety gate. Returns true when the run is confirmed and may proceed;
 * false (with a skip reason already set) otherwise.
 */
function passesTtyGate(): boolean {
    if(!process.stdin.isTTY) {
        const reason
            = 'E2E suite auto-skipped: stdin is not an interactive TTY. This suite '
              + 'drives the real mouse/keyboard and only runs from an interactive '
              + 'terminal where you can confirm. (Agents, CI, and piped input skip.)';
        warn(['', reason, '']);
        // This runs synchronously at preload top-level, so test files can
        // `describe.skip` on it (see context.gatedDescribe).
        setSkipReason(reason);
        return false;
    }

    printRunWarning();
    warn(['  Type "yes" to drive real input, anything else to skip: ']);
    const answer = readConfirmationLine();
    if(answer !== 'yes') {
        const reason = `E2E suite skipped: confirmation was "${answer}" (not "yes").`;
        warn(['', reason, '']);
        setSkipReason(reason);
        return false;
    }
    return true;
}

/** Tear down the spawned binary + fixture server. Safe to call repeatedly. */
function teardownSync(): void {
    // Close is async; we fire-and-forget on signal/exit paths where awaiting is
    // not possible. The afterAll hook awaits properly.
    if(client !== undefined) {
        client.close().catch(() => { /* best-effort teardown on signal/exit */ });
        client = undefined;
    }
    if(fixture !== undefined) {
        fixture.stop();
        fixture = undefined;
    }
}

/** Install SIGINT/SIGTERM + exit handlers so an interrupt reaps the binary. */
function installSignalHandlers(): void {
    if(signalHandlersInstalled) {
        return;
    }
    signalHandlersInstalled = true;
    const onSignal = (): void => {
        // An interrupt mid-run must not leave Safari hidden (afterAll does not run).
        restoreFrontmostApp(originalFrontmost);
        teardownSync();
        // Re-raise default behavior by exiting non-zero so the runner stops.
        process.exit(130);
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    process.on('exit', () => {
        teardownSync();
    });
}

// ── TTY safety gate runs SYNCHRONOUSLY at preload top-level ────────────────
// Bun evaluation order is: preload top-level → test-file top-level → beforeAll
// → test body. The gate must set its skip reason BEFORE the test files'
// top-level code runs, so a non-TTY / declined run is visible the instant the
// suite loads and nothing async (connect/spawn) is even attempted. The async
// preflight, which cannot run synchronously, stays in `beforeAll` below; its
// failure is recorded for the per-test guard (`gatedIt`), which then fails.
const ttyGatePassed = passesTtyGate();

beforeAll(async () => {
    // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
    console.error(`[${ts()}] ── beforeAll start`);
    // The synchronous gate already ran at module top-level; if it failed, a
    // skip reason is set and we never connect or spawn anything.
    if(!ttyGatePassed) {
        // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
        console.error(`[${ts()}] ── beforeAll done (skipped — TTY gate)`);
        return;
    }

    // Remember what was frontmost before the dual-path tests start bringing
    // Safari to the front and hiding it, so afterAll can put it back.
    originalFrontmost = captureFrontmostApp();

    // 2. Spawn-reaping handlers, installed before we spawn anything.
    installSignalHandlers();

    // 3. Fixture server (cheap, no Safari).
    fixture = new FixtureServer();
    fixture.start();

    // 4. Connect + preflight. The run was confirmed, so a failure here FAILS
    //    it: record the reason for every gatedIt, then throw.
    try {
        const result = await runPreflight();
        client = result.client;
        installContext(client, fixture.baseUrl);
    } catch (err) {
        const reason = preflightFailureReason(err);
        warn(['', reason, '']);
        setPreflightFailure(reason);
        // Tear down the fixture server; nothing else holds the binary.
        fixture.stop();
        fixture = undefined;
        // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
        console.error(`[${ts()}] ── beforeAll FAILED (preflight)`);
        throw new Error(reason, { cause: err });
    }
    // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
    console.error(`[${ts()}] ── beforeAll done (context ready)`);
});

/**
 * The failure message for a preflight error: its category, message and
 * remediation for a {@link PreflightError}, the raw message otherwise.
 */
function preflightFailureReason(err: unknown): string {
    if(err instanceof PreflightError) {
        return `E2E run FAILED (preflight ${err.status}): ${err.message}\n  → ${err.remediation}`;
    }
    return `E2E run FAILED (unexpected preflight error): ${errMessage(err)}`;
}

/** Stringify an unknown caught value without risking `[object Object]`. */
function errMessage(err: unknown): string {
    if(err instanceof Error) {
        return err.message;
    }
    return typeof err === 'string' ? err : JSON.stringify(err);
}

afterAll(async () => {
    // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
    console.error(`[${ts()}] ── afterAll start`);
    if(client !== undefined) {
        await client.close().catch(() => { /* best-effort teardown */ });
        client = undefined;
    }
    if(fixture !== undefined) {
        fixture.stop();
        fixture = undefined;
    }
    // Make Safari visible again if the harness hid it, then best-effort restore
    // the app that was frontmost before the dual-path tests. Swallows all failures.
    restoreFrontmostApp(originalFrontmost);
    originalFrontmost = undefined;
    clearContext();
    // Where the run's time went (nothing when no test ran).
    printTimingSummary();
    // eslint-disable-next-line no-console -- e2e hang-diagnosis breadcrumb
    console.error(`[${ts()}] ── afterAll done`);
});
