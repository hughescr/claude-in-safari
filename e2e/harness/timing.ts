/**
 * Where an e2e run spends its time: the breadcrumb lines the harness prints
 * while it runs, and the summary the preload prints at the end.
 *
 * The harness records, in this one module:
 *   - every real foreground switch ({@link recordActivation}) and every
 *     foreground probe that found the wanted state already there, so needed
 *     none ({@link recordForegroundAlreadyRight});
 *   - every page load: from the `navigate` call until the page is ready
 *     ({@link recordPageLoad});
 *   - every test's duration ({@link recordTest}, from `gatedIt`).
 *
 * {@link printTimingSummary} (the preload's `afterAll`) prints the totals and
 * the slowest tests. Nothing here talks to Safari; it only measures.
 */

/** How many of the slowest tests the summary lists. */
const SLOWEST_LISTED = 10;

/** One finished test. */
interface TestTime {
    name:   string
    ms:     number
    passed: boolean
}

const activationMs: number[] = [];
let probesAlreadyRight = 0;
const pageLoadMs: number[] = [];
const testTimes: TestTime[] = [];

/** The current time as an ISO-8601 string (millisecond precision), for breadcrumbs. */
export function ts(): string {
    return new Date().toISOString();
}

/** Print one timestamped `↳` breadcrumb line under the running test's `▶` line. */
export function breadcrumb(line: string): void {
    // eslint-disable-next-line no-console -- e2e hang-diagnosis / timing breadcrumb
    console.error(`[${ts()}]   ↳ ${line}`);
}

/** Whole milliseconds since `startedAt` (a `performance.now()` reading). */
export function elapsedMs(startedAt: number): number {
    return Math.round(performance.now() - startedAt);
}

/** A real foreground switch, described by `what` (the probe did not already show the wanted state), took `ms`. */
export function recordActivation(what: string, ms: number): void {
    activationMs.push(ms);
    breadcrumb(`foreground: ${what} in ${ms.toString()} ms`);
}

/** A foreground probe showed the wanted state already, so no activation was made. */
export function recordForegroundAlreadyRight(): void {
    probesAlreadyRight += 1;
}

/** Tab `tabId` loaded `url`, from the `navigate` call until it was ready, in `ms`. */
export function recordPageLoad(tabId: number, url: string, ms: number): void {
    pageLoadMs.push(ms);
    breadcrumb(`tab ${tabId.toString()} loaded ${url} in ${ms.toString()} ms`);
}

/** Test `name` finished (passed or not) after `ms`. */
export function recordTest(name: string, ms: number, passed: boolean): void {
    testTimes.push({ name, ms, passed });
}

/** Sum of `values`. */
function total(values: readonly number[]): number {
    return values.reduce((sum, value) => sum + value, 0);
}

/** `ms` as seconds with one decimal. */
function seconds(ms: number): string {
    return `${(ms / 1000).toFixed(1)} s`;
}

/**
 * Print the run's timing summary: the time in tests, in foreground switches
 * (and how many probes needed none), in page loads, and the slowest tests.
 * Prints nothing when no test ran (a skipped run).
 */
export function printTimingSummary(): void {
    if(testTimes.length === 0) {
        return;
    }
    const slowest = testTimes.toSorted((a, b) => b.ms - a.ms).slice(0, SLOWEST_LISTED);
    const lines = [
        `[${ts()}] ── timing summary`,
        `  tests:                  ${testTimes.length.toString()}, ${seconds(total(testTimes.map(test => test.ms)))}`,
        `  foreground switches:    ${activationMs.length.toString()}, ${seconds(total(activationMs))}`
        + ` (${probesAlreadyRight.toString()} probes found the foreground already right)`,
        `  page loads:             ${pageLoadMs.length.toString()}, ${seconds(total(pageLoadMs))}`,
        `  slowest ${slowest.length.toString()} tests:`,
        ...slowest.map(test => `    ${test.ms.toString().padStart(7)} ms  ${test.passed ? '✓' : '✗'} ${test.name}`),
    ];
    // eslint-disable-next-line no-console -- e2e timing summary, printed once at the end of a run
    console.error(lines.join('\n'));
}
