/**
 * Foundation smoke test.
 *
 * This is NOT one of the 20 per-tool suites — it exists so the harness has a
 * discoverable test for `bun test ./e2e`, and so the TTY-gate skip path and
 * the preflight failure path can be verified end-to-end.
 *
 * It also demonstrates the registration pattern the per-tool files use:
 *   - `gatedDescribe(...)` — becomes `describe.skip` when the TTY gate skipped
 *     the run at preload top-level (agents / CI / piped stdin / declined).
 *   - `gatedIt(...)`       — runs the body when preflight installed a live
 *     context; after a confirmed run's preflight failed, it FAILS with the
 *     preflight's reason.
 *
 * Downstream per-tool files should import these two and `expectOk` / `withTab`
 * from the harness, and never touch `describe` / `it` / the client directly.
 */

import { expect } from 'bun:test';
import { gatedDescribe, gatedIt, getBaseUrl, getClient, isReady } from '../harness/context';

gatedDescribe('foundation smoke', () => {
    gatedIt('has a live client + base URL', () => {
        expect(isReady()).toBe(true);
        expect(getBaseUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(getClient().serverName()).toBe('claude-in-safari');
    });
});
