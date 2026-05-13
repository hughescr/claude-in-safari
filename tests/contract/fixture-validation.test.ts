/**
 * Fixture-validation tests (P13).
 *
 * Loads every JSON file under `tests/contract/fixtures/`, parses the request
 * and response envelopes via `parseEnvelope`, and asserts:
 *   - The fixture has a single tool name that is in the snapshot.
 *   - Each example carries a `request` envelope of `kind: tool_request`.
 *   - Each example has either `responseOk` (`ok: true`) or `responseErr`
 *     (`ok: false`).
 *   - Request and response IDs match.
 *
 * If a tool is missing a fixture, the test fails — the exhaustiveness check
 * keeps the corpus complete as `TOOL_NAMES` grows.
 *
 * Lifecycle fixtures (tool names prefixed with `_`) contain non-tool-request
 * envelopes (e.g. hello, heartbeat). They are validated by the Swift fixture
 * validator (`bun run validate:swift-fixtures`) but skipped by the TS
 * exhaustiveness check and per-example assertions below.
 */

import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnvelope, type ToolName, TOOL_NAMES } from '@/shared';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(HERE, 'fixtures');

interface FixtureExample {
    name:         string
    request:      unknown
    responseOk?:  unknown
    responseErr?: unknown
}

interface FixtureFile {
    tool:     string
    examples: FixtureExample[]
}

function loadFixture(filename: string): FixtureFile {
    // eslint-disable-next-line n/no-sync -- test-time fixture loading
    const txt = readFileSync(path.join(FIXTURES_DIR, filename), 'utf8');
    // boundary cast: JSON parse returns unknown; the schema check below validates the shape
    return JSON.parse(txt) as FixtureFile;
}

// eslint-disable-next-line n/no-sync -- test-time fixture loading
const ALL_FIXTURE_FILES = readdirSync(FIXTURES_DIR)
    .filter(f => f.endsWith('.json'))
    .toSorted((a, b) => a.localeCompare(b));

/**
 * Lifecycle fixtures (tool name prefixed `_`) contain non-tool-request
 * envelopes. They are validated by the Swift fixture validator only.
 */
const FIXTURE_FILES = ALL_FIXTURE_FILES.filter(f => !f.startsWith('_'));

describe('fixture corpus', () => {
    it('includes a fixture file for every tool', () => {
        const expected = new Set<ToolName>(TOOL_NAMES);
        const got = new Set<string>();
        for(const f of FIXTURE_FILES) {
            got.add(f.replace(/\.json$/, ''));
        }
        const missing = [...expected].filter(t => !got.has(t));
        expect(missing).toEqual([]);
    });

    it('has no orphan fixtures', () => {
        const expected = new Set<string>(TOOL_NAMES as readonly string[]);
        const orphans: string[] = [];
        for(const f of FIXTURE_FILES) {
            const name = f.replace(/\.json$/, '');
            if(!expected.has(name)) {
                orphans.push(name);
            }
        }
        expect(orphans).toEqual([]);
    });

    for(const filename of FIXTURE_FILES) {
        describe(filename, () => {
            const fixture = loadFixture(filename);

            it('has a tool name that matches the filename', () => {
                expect(fixture.tool).toBe(filename.replace(/\.json$/, ''));
                expect(TOOL_NAMES as readonly string[]).toContain(fixture.tool);
            });

            it('has at least one example', () => {
                expect(fixture.examples.length).toBeGreaterThanOrEqual(1);
            });

            for(const ex of fixture.examples) {
                describe(`example: ${ex.name}`, () => {
                    it('request parses as a tool_request envelope', () => {
                        const env = parseEnvelope(ex.request);
                        expect(env.kind).toBe('tool_request');
                        if(env.kind !== 'tool_request') {
                            return;
                        }
                        expect(env.tool).toBe(fixture.tool);
                    });

                    it('has exactly one of responseOk / responseErr', () => {
                        const hasOk = ex.responseOk !== undefined;
                        const hasErr = ex.responseErr !== undefined;
                        expect(hasOk !== hasErr).toBe(true);
                    });

                    if(ex.responseOk !== undefined) {
                        it('responseOk parses as tool_response with ok=true and matching id', () => {
                            const env = parseEnvelope(ex.responseOk);
                            expect(env.kind).toBe('tool_response');
                            if(env.kind !== 'tool_response') {
                                return;
                            }
                            expect(env.ok).toBe(true);
                            const reqEnv = parseEnvelope(ex.request);
                            if(reqEnv.kind !== 'tool_request') {
                                throw new Error('precondition: request envelope kind');
                            }
                            expect(env.id).toBe(reqEnv.id);
                        });
                    }
                    if(ex.responseErr !== undefined) {
                        it('responseErr parses as tool_response with ok=false and matching id', () => {
                            const env = parseEnvelope(ex.responseErr);
                            expect(env.kind).toBe('tool_response');
                            if(env.kind !== 'tool_response') {
                                return;
                            }
                            expect(env.ok).toBe(false);
                            const reqEnv = parseEnvelope(ex.request);
                            if(reqEnv.kind !== 'tool_request') {
                                throw new Error('precondition: request envelope kind');
                            }
                            expect(env.id).toBe(reqEnv.id);
                        });
                    }
                });
            }
        });
    }
});
