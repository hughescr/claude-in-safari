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
 *
 * The Swift constants are read from the source, so a change on either side
 * that the other does not match fails here.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { FULL_OUTPUT_MAX, INLINE_RESULT_MAX_BYTES } from '@/shared';

const DISPATCHER = path.join(import.meta.dir, '..', '..', 'app', 'ClaudeSafariConnector', 'ToolDispatcher.swift');

function swiftIntConstant(source: string, name: string): number {
    const match = new RegExp(String.raw`static let ${name} = ([0-9_]+)\n`).exec(source);
    if(match?.[1] === undefined) {
        throw new Error(`ToolDispatcher.swift: no integer literal for static let ${name}`);
    }
    return Number(match[1].replaceAll('_', ''));
}

describe('inline limits agree between the extension and the app', () => {
    const source = readFileSync(DISPATCHER, 'utf8');

    it('INLINE_RESULT_MAX_BYTES equals ToolDispatcher.maxInlineTextBytes', () => {
        expect(swiftIntConstant(source, 'maxInlineTextBytes')).toBe(INLINE_RESULT_MAX_BYTES);
    });

    it('FULL_OUTPUT_MAX equals ToolDispatcher.fullOutputMax', () => {
        expect(swiftIntConstant(source, 'fullOutputMax')).toBe(FULL_OUTPUT_MAX);
    });
});
