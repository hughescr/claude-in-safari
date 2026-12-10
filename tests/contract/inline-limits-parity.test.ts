/**
 * Cross-language guard: the inline result limit and the full-output cap are
 * defined once per language and must stay equal.
 *
 *   - `INLINE_RESULT_MAX_BYTES` (src/shared/full-output.ts) ↔
 *     `ToolDispatcher.maxInlineTextBytes` (Swift): the extension decides when
 *     to attach the `_fullOutput` side channel on the same limit the app
 *     applies to the reply.
 *   - `FULL_OUTPUT_MAX` ↔ `ToolDispatcher.fullOutputMax`: the app re-applies
 *     the extension's cap to every `_fullOutput` it saves.
 *   - `ToolDispatcher.readPageCutNote` stays within the note bytes that
 *     `FILE_FIELDS_RESERVE_BYTES` (src/extension/dom/inline-fit.ts) keeps
 *     beside a fitted `read_page` tree.
 *
 * The Swift constants are read from the source, so a change on either side
 * that the other does not match fails here.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { FILE_FIELDS_RESERVE_BYTES, utf8ByteLength } from '@/extension/dom/inline-fit';
import { FULL_OUTPUT_MAX, INLINE_RESULT_MAX_BYTES } from '@/shared';

/**
 * Bytes of `fullOutputNote` content the 1,000-byte `FILE_FIELDS_RESERVE_BYTES`
 * budget in src/extension/dom/inline-fit.ts is computed for. A longer note
 * needs that reserve (and its worked sum) raised to match.
 */
const READ_PAGE_CUT_NOTE_RESERVED_BYTES = 231;

const DISPATCHER = path.join(import.meta.dir, '..', '..', 'app', 'ClaudeSafariConnector', 'ToolDispatcher.swift');

function swiftIntConstant(source: string, name: string): number {
    const match = new RegExp(String.raw`static let ${name} = ([0-9_]+)\n`).exec(source);
    if(match?.[1] === undefined) {
        throw new Error(`ToolDispatcher.swift: no integer literal for static let ${name}`);
    }
    return Number(match[1].replaceAll('_', ''));
}

/** A `static let` built from plain string literals joined with `+` (no interpolation). */
function swiftStringConstant(source: string, name: string): string {
    const literal = String.raw`"(?:[^"\\\n]|\\.)*"`;
    const match = new RegExp(String.raw`static let ${name} = (${literal}(?:\s*\+\s*${literal})*)\n`).exec(source);
    if(match?.[1] === undefined) {
        throw new Error(`ToolDispatcher.swift: no string literal for static let ${name}`);
    }
    const parts = match[1].match(new RegExp(literal, 'g')) ?? [];
    if(parts.some(part => part.includes(String.raw`\(`))) {
        throw new Error(`ToolDispatcher.swift: static let ${name} interpolates; the guard cannot read it`);
    }
    return parts.map(part => JSON.parse(part) as string).join('');
}

describe('inline limits agree between the extension and the app', () => {
    const source = readFileSync(DISPATCHER, 'utf8');

    it('INLINE_RESULT_MAX_BYTES equals ToolDispatcher.maxInlineTextBytes', () => {
        expect(swiftIntConstant(source, 'maxInlineTextBytes')).toBe(INLINE_RESULT_MAX_BYTES);
    });

    it('FULL_OUTPUT_MAX equals ToolDispatcher.fullOutputMax', () => {
        expect(swiftIntConstant(source, 'fullOutputMax')).toBe(FULL_OUTPUT_MAX);
    });

    it('ToolDispatcher.readPageCutNote fits the room FILE_FIELDS_RESERVE_BYTES keeps for it', () => {
        const note = swiftStringConstant(source, 'readPageCutNote');
        // JSON string content (escapes included, quotes excluded), as it sits in the reply.
        expect(utf8ByteLength(JSON.stringify(note)) - 2).toBeLessThanOrEqual(READ_PAGE_CUT_NOTE_RESERVED_BYTES);
        expect(FILE_FIELDS_RESERVE_BYTES).toBe(1000);
    });
});
