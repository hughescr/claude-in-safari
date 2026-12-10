/**
 * Golden fragment fixtures — the TS half of the cross-language drift gate for
 * the fragment layer (`src/shared/fragment.ts` ↔ `app/Shared/Fragment.swift`).
 *
 * Each file under `tests/contract/fragments/` may carry:
 *   - `split`: a message, id, mcpUuid and slice size, plus the exact fragments
 *     the splitter must produce for them;
 *   - `steps`: fragments fed in order to one reassembler (built with the
 *     file's `options`), each with the expected outcome (`pending`,
 *     `duplicate`, `complete` + `messageBase64`, or `rejected:<reason>`).
 *
 * The Swift half (`app/scripts/validate-fragment-fixtures/main.swift`, run by
 * `bun run validate:swift-fixtures`) checks the same files against the
 * production Swift code.
 */

import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FragmentReassembler, type FragmentOutcome, splitMessage } from '@/shared';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(HERE, 'fragments');

interface FragmentFixture {
    description: string
    options?: {
        channel?:           'local' | 'routed'
        maxDataBytes?:      number
        ceiling?:           number
        maxIncompleteSets?: number
        maxPendingBytes?:   number
        completedMemoryMs?: number
        maxCompleted?:      number
    }
    split?: {
        message:     { text?: string, base64?: string }
        id:          string
        mcpUuid:     string
        sliceBytes?: number
        fragments:   unknown[]
    }
    steps?: {
        /** Reassembler clock (ms) for this step; stays at the last value when absent. Starts at 0. */
        atMs?:          number
        fragment:       unknown
        expect:         string
        messageBase64?: string
    }[]
}

function fromBase64(text: string): Uint8Array {
    return Uint8Array.from(atob(text), c => c.codePointAt(0) ?? 0);
}

function describeOutcome(outcome: FragmentOutcome): string {
    return outcome.status === 'rejected' ? `rejected:${outcome.reason}` : outcome.status;
}

const FILES = readdirSync(DIR).filter(f => f.endsWith('.json')).toSorted((a, b) => a.localeCompare(b));

describe('fragment fixtures', () => {
    it('the corpus is present', () => {
        expect(FILES.length).toBeGreaterThanOrEqual(8);
    });

    for(const file of FILES) {
        // boundary cast: fixture JSON is hand-checked test data
        const fixture = JSON.parse(readFileSync(path.join(DIR, file), 'utf8')) as FragmentFixture;

        if(fixture.split !== undefined) {
            const { split } = fixture;
            it(`${file}: splitter reproduces the golden fragments`, () => {
                const bytes = split.message.text === undefined
                    ? fromBase64(split.message.base64 ?? '')
                    : new TextEncoder().encode(split.message.text);
                const fragments = splitMessage(bytes, {
                    id:      split.id,
                    mcpUuid: split.mcpUuid,
                    ...(split.sliceBytes === undefined ? {} : { sliceBytes: split.sliceBytes }),
                });
                expect(fragments).toEqual(split.fragments as typeof fragments);
            });
        }

        if(fixture.steps !== undefined) {
            const { steps } = fixture;
            it(`${file}: reassembler produces the golden outcomes`, () => {
                let clockMs = 0;
                const reassembler = new FragmentReassembler({ now: () => clockMs, ...fixture.options });
                for(const [index, step] of steps.entries()) {
                    clockMs = step.atMs ?? clockMs;
                    const outcome = reassembler.accept(step.fragment);
                    expect(`${index.toString()}:${describeOutcome(outcome)}`).toBe(`${index.toString()}:${step.expect}`);
                    if(outcome.status === 'complete') {
                        expect(outcome.bytes).toEqual(fromBase64(step.messageBase64 ?? ''));
                    }
                }
            });
        }
    }
});
