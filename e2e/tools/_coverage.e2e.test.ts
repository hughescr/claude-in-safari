/**
 * E2E tier: STATIC all-tools coverage scan (UNGATED).
 *
 * This file proves that every one of the closed 15-name tool set has a
 * dedicated `callTool('<name>')` callsite somewhere in the per-tool e2e suite.
 *
 * Why STATIC (source scan) rather than RUNTIME (exercised-name union):
 *   The earlier guard read `getExercisedToolNames()` — the process-wide set of
 *   names actually called during the run. That set is ORDER-DEPENDENT: under the
 *   suite's seeded shuffle the guard could run before the files that exercise
 *   `form_input` / `computer` / `gif_creator` / etc., so the accumulated union
 *   was incomplete mid-run and the assertion flaked. It also could only pass on
 *   a full real-Safari run (it needed the tools to have actually fired).
 *
 *   The scan here is independent of execution order AND of Safari: it reads the
 *   sibling `*.e2e.test.ts` SOURCE files off disk and extracts the tool-name
 *   string literals. So it protects coverage even when the whole suite is
 *   TTY-skipped (CI / agents / pipes) — hence it is a PLAIN `describe`/`it`, not
 *   `gatedDescribe`/`gatedIt`. It drives no Safari and must always run.
 *
 * The scan is deliberately conservative: it matches the exact `callTool('name')`
 * / `callTool("name")` form the suite uses (verified: every callsite passes a
 * bare string literal as the first arg). If a future file passes the tool name
 * via a variable, this scan would miss it — that is an acceptable trade for a
 * zero-false-positive static check, and would surface as a missing name here.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';
import { EXPECTED_TOOL_NAMES } from '../harness/config';

/** Directory holding the per-tool e2e suites (this file's own directory). */
const TOOLS_DIR = import.meta.dir;

/**
 * Matches a `callTool('<name>')` / `callTool("<name>")` callsite and captures
 * the bare tool name. Tolerates whitespace between `callTool`, `(`, and the
 * quote (covers the multi-line `callTool(\n  'name', …)` form some files use).
 */
const CALL_TOOL_RE = /callTool\(\s*['"]([a-z_]+)['"]/g;

/**
 * Scan every `*.e2e.test.ts` source file in {@link TOOLS_DIR} and return the set
 * of distinct tool names that appear as a `callTool('<name>')` first argument.
 */
function collectExercisedToolNames(): Set<string> {
    const names = new Set<string>();
    const files = readdirSync(TOOLS_DIR).filter(name => name.endsWith('.e2e.test.ts'));
    for(const file of files) {
        const source = readFileSync(path.join(TOOLS_DIR, file), 'utf8');
        for(const match of source.matchAll(CALL_TOOL_RE)) {
            const name = match[1];
            if(name !== undefined) {
                names.add(name);
            }
        }
    }
    return names;
}

describe('static coverage scan: every tool has a dedicated callsite', () => {
    it('the e2e tool suite calls every tool in the closed 15-name set', () => {
        const exercised = collectExercisedToolNames();
        // Each expected name must have at least one `callTool('<name>')` callsite
        // somewhere in the suite. Listing the SHORTFALL (not just a boolean) so a
        // regression names the exact missing tool(s).
        const missing = EXPECTED_TOOL_NAMES.filter(name => !exercised.has(name));
        expect(missing).toEqual([]);
        // The scanned set must cover at least the whole closed set.
        expect(exercised.size).toBeGreaterThanOrEqual(EXPECTED_TOOL_NAMES.length);
    });
});
