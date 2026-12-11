/**
 * Guards on `tests/fixtures/tool-schemas.snapshot.json`, the one source of the
 * served tools (the app serves it as it is; `src/shared/protocol.ts` reads it).
 *
 *  - Structure: tool names, parameter names, types, enums, bounds, nesting and
 *    `required` lists must equal the frozen `tests/fixtures/tool-structure.json`.
 *    They match what callers trained on the Chrome connector send; only the
 *    description strings are this project's own.
 *  - Budget: every description is served to the model in every session, so
 *    their total size is capped.
 */

import { describe, expect, it } from 'bun:test';

/** Most characters (code points) all served descriptions may use together. */
const DESCRIPTION_BUDGET = 3500;

interface SnapshotTool {
    name:        string
    description: string
    inputSchema: unknown
}

// Read from disk, not imported: an imported JSON module is one object shared
// by every test file in the run, so another file could change what is checked.
const snapshot = await Bun.file(new URL('../fixtures/tool-schemas.snapshot.json', import.meta.url)).json() as { tools: SnapshotTool[] };
const structure = await Bun.file(new URL('../fixtures/tool-structure.json', import.meta.url)).json() as Record<string, unknown>;
const tools: readonly SnapshotTool[] = snapshot.tools;

/** A copy of `value` without any `description` string, at any depth. */
function withoutDescriptions(value: unknown): unknown {
    if(Array.isArray(value)) {
        return value.map(item => withoutDescriptions(item));
    }
    if(typeof value === 'object' && value !== null) {
        const out: Record<string, unknown> = {};
        for(const [key, inner] of Object.entries(value)) {
            if(key !== 'description' || typeof inner !== 'string') {
                out[key] = withoutDescriptions(inner);
            }
        }
        return out;
    }
    return value;
}

/** Every `description` string in `value`, at any depth. */
function descriptions(value: unknown): string[] {
    if(Array.isArray(value)) {
        return value.flatMap(item => descriptions(item));
    }
    if(typeof value === 'object' && value !== null) {
        return Object.entries(value).flatMap(([key, inner]) => (
            key === 'description' && typeof inner === 'string' ? [inner] : descriptions(inner)
        ));
    }
    return [];
}

describe('tool schemas: structure', () => {
    it('serves exactly the frozen tool names, in order', () => {
        expect(tools.map(t => t.name)).toEqual(Object.keys(structure));
    });

    it('keeps every parameter name, type, enum and required list frozen', () => {
        const actual = Object.fromEntries(tools.map(t => [t.name, withoutDescriptions(t.inputSchema)]));
        expect(actual).toEqual(structure);
    });

    it('gives every tool a non-empty description', () => {
        for(const tool of tools) {
            expect(tool.description.trim()).not.toBe('');
        }
    });
});

describe('tool schemas: description budget', () => {
    it(`keeps all descriptions within ${DESCRIPTION_BUDGET.toString()} characters`, () => {
        const total = tools
            .flatMap(t => [t.description, ...descriptions(t.inputSchema)])
            .reduce((sum, text) => sum + [...text].length, 0);
        if(total > DESCRIPTION_BUDGET) {
            throw new Error(
                `Tool descriptions total ${total.toString()} characters, over the ${DESCRIPTION_BUDGET.toString()} budget. `
                + 'Shorten them (say only what a model could not guess; let results and errors explain the rest) '
                + 'instead of raising the limit.'
            );
        }
        expect(total).toBeLessThanOrEqual(DESCRIPTION_BUDGET);
    });
});
