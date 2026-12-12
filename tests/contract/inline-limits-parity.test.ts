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
 *   - `GIF_EXPORT_MAX_BYTES` (src/extension/capture/gif-creator.ts) ↔
 *     `ToolDispatcher.gifExportMaxBytes` (GifExport.swift): the app re-applies
 *     the extension's cap to every `_gifData` it saves.
 *   - `SNAPSHOT_TURN_BUDGET_MS` (src/extension/dom/handlers.ts) ↔
 *     `ToolDispatcher.snapshotTimeout` (PageDiffDispatch.swift): a page-diff
 *     snapshot's ref-allocation turn never starts after the app stopped
 *     waiting for it.
 *   - `GIF_START_MAX_MS` (src/extension/capture/gif-creator.ts) +
 *     the background page's 5 s restore wait + 10 s for the hops =
 *     `ToolDispatcher.gifStartTimeout` (Swift): a `gif_creator`
 *     `start_recording` answers before the app stops waiting for it.
 *
 * The Swift constants are read from the source, so a change on either side
 * that the other does not match fails here.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { GIF_EXPORT_MAX_BYTES, GIF_START_MAX_MS } from '@/extension/capture';
import { SNAPSHOT_TURN_BUDGET_MS } from '@/extension/dom/handlers';
import { FULL_OUTPUT_MAX, INLINE_RESULT_MAX_BYTES } from '@/shared';

const APP_SOURCES = path.join(import.meta.dir, '..', '..', 'app', 'ClaudeSafariConnector');
const DISPATCHER = path.join(APP_SOURCES, 'ToolDispatcher.swift');
const GIF_EXPORT = path.join(APP_SOURCES, 'GifExport.swift');
const PAGE_DIFF = path.join(APP_SOURCES, 'PageDiffDispatch.swift');

function swiftIntConstant(source: string, name: string): number {
    const match = new RegExp(String.raw`static let ${name} = ([0-9_]+)\n`).exec(source);
    if(match?.[1] === undefined) {
        throw new Error(`no integer literal for static let ${name}`);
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

    it('GIF_EXPORT_MAX_BYTES equals ToolDispatcher.gifExportMaxBytes', () => {
        expect(swiftIntConstant(readFileSync(GIF_EXPORT, 'utf8'), 'gifExportMaxBytes')).toBe(GIF_EXPORT_MAX_BYTES);
    });

    it('SNAPSHOT_TURN_BUDGET_MS equals ToolDispatcher.snapshotTimeout (seconds)', () => {
        const match = /static let snapshotTimeout: TimeInterval = (\d+)\n/.exec(readFileSync(PAGE_DIFF, 'utf8'));
        expect(Number(match?.[1]) * 1000).toBe(SNAPSHOT_TURN_BUDGET_MS);
    });

    it('ToolDispatcher.gifStartTimeout covers GIF_START_MAX_MS, the background page\'s 5 s restore wait and 10 s for the hops', () => {
        expect(GIF_START_MAX_MS).toBe(35_000);
        const match = /static let gifStartTimeout: TimeInterval = (\d+)\n/.exec(source);
        expect(Number(match?.[1]) * 1000).toBe(GIF_START_MAX_MS + 5000 + 10_000);
    });
});
