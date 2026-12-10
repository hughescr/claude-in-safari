/**
 * Every handler that touches the page ref registry obeys the same contract:
 * an allocating handler (`find`, `read_page`) passes the global high-water
 * mark into the page as `hwm`; a consumer (ref lookups only) passes no `hwm`;
 * and every one of them folds the page's returned `counter` into the mark.
 *
 * The table is checked against `buildProductionRegistry`: every tool whose
 * builder receives `refHwm` must have a row here.
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isolateRefState } from '../../helpers/ref-hwm';
import { buildComputerHandler, buildUploadImageHandler } from '@/extension/capture';
import { buildFindHandler, buildReadPageHandler, refHwm } from '@/extension/dom';
import { buildFormInputHandler } from '@/extension/input';

isolateRefState();

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const MARK = 10;
const COUNTER = 77;

interface Call { args: unknown[], world?: string }

/** One browser stub for every handler: tab lookups succeed, every injection returns `result`. */
function stubBrowser(result: unknown): { browser: unknown, calls: Call[] } {
    const calls: Call[] = [];
    const browser = {
        tabs: {
            get:               (tabId: number) => Promise.resolve({ id: tabId, windowId: 1, url: 'https://x.test/' }),
            captureVisibleTab: () => Promise.resolve(PNG),
        },
        scripting: {
            executeScript: (details: { args: unknown[], world?: string }) => {
                calls.push({ args: details.args, world: details.world });
                return Promise.resolve([{ result }]);
            },
        },
    };
    return { browser, calls };
}

type Handler = (params: unknown) => Promise<unknown>;
type Builder = (browser: never) => Handler;

interface Row {
    tool:       string
    label:      string
    allocating: boolean
    build:      Builder
    params:     Record<string, unknown>
    result:     (counter: number) => unknown
}

const computer: Builder = browser => buildComputerHandler({ browser, refHwm });

const clickRows: Row[] = (['left_click', 'right_click', 'double_click', 'triple_click'] as const).map(action => ({
    tool:       'computer',
    label:      `computer.${action}(ref)`,
    allocating: false,
    build:      computer,
    params:     { action, tabId: 1, ref: 'ref_3' },
    result:     counter => ({ clicked: true, coordinate: [1, 2], counter }),
}));

const ROWS: Row[] = [
    {
        tool:       'find',
        label:      'find',
        allocating: true,
        build:      browser => buildFindHandler({ browser, refHwm }),
        params:     { query: 'q', tabId: 1 },
        result:     counter => ({ matches: [], total: 0, counter }),
    },
    {
        tool:       'read_page',
        label:      'read_page',
        allocating: true,
        build:      browser => buildReadPageHandler({ browser, refHwm }),
        params:     { tabId: 1 },
        result:     counter => ({ root: null, truncated: false, url: '', title: '', counter }),
    },
    {
        tool:       'read_page',
        label:      'read_page(ref_id)',
        allocating: true,
        build:      browser => buildReadPageHandler({ browser, refHwm }),
        params:     { tabId: 1, ref_id: 'ref_3' },
        result:     counter => ({ root: null, truncated: false, url: '', title: '', counter }),
    },
    {
        tool:       'form_input',
        label:      'form_input',
        allocating: false,
        build:      browser => buildFormInputHandler({ browser, refHwm }),
        params:     { ref: 'ref_3', value: 'x', tabId: 1 },
        result:     counter => ({ applied: true, value: 'x', counter }),
    },
    {
        tool:       'upload_image',
        label:      'upload_image(ref)',
        allocating: false,
        build:      browser => buildUploadImageHandler({ browser, refHwm, resolveImageBytes: () => PNG }),
        params:     { imageId: 'img_1', ref: 'ref_3', tabId: 1 },
        result:     counter => ({ applied: true, counter }),
    },
    {
        tool:       'computer',
        label:      'computer.scroll_to',
        allocating: false,
        build:      computer,
        params:     { action: 'scroll_to', tabId: 1, ref: 'ref_3' },
        result:     counter => ({ scrolled: true, counter }),
    },
    {
        tool:       'computer',
        label:      'computer.hover(ref)',
        allocating: false,
        build:      computer,
        params:     { action: 'hover', tabId: 1, ref: 'ref_3' },
        result:     counter => ({ hovered: true, counter }),
    },
    ...clickRows,
    {
        tool:       'computer',
        label:      'computer._resolveOnly(ref)',
        allocating: false,
        build:      computer,
        params:     { action: 'left_click', tabId: 1, ref: 'ref_3', _resolveOnly: true },
        result:     counter => ({ found: true, x: 1, y: 2, visible: true, counter }),
    },
];

describe('ref handlers: hwm in, counter back', () => {
    for(const row of ROWS) {
        it(`${row.label}: ${row.allocating ? 'passes the mark as hwm' : 'passes no hwm'} and observes the counter`, async () => {
            refHwm.observe(MARK);
            const { browser, calls } = stubBrowser(row.result(COUNTER));
            await row.build(browser as never)(row.params);
            // The registry lives in the ISOLATED world; that is the ref call.
            const refCalls = calls.filter(c => c.world === 'ISOLATED');
            expect(refCalls).toHaveLength(1);
            const args = refCalls[0]?.args[0] as Record<string, unknown>;
            if(row.allocating) {
                expect(args.hwm).toBe(MARK);
            } else {
                expect('hwm' in args).toBe(false);
            }
            expect(refHwm.get()).toBe(COUNTER);
        });
    }

    it('covers every tool whose production builder receives the ref mark', () => {
        const dispatchSource = readFileSync(path.resolve(import.meta.dir, '../../../src/extension/background/dispatch.ts'), 'utf8');
        // One `tool: buildXHandler({ ... refHwm ... })` entry per line group; the
        // tool names are the keys whose builder call mentions `refHwm` before
        // its first closing brace.
        const wired = new Set<string>();
        for(const [i, line] of dispatchSource.split('\n').entries()) {
            const key = /^\s*([a-z_]+):\s*build[A-Za-z]+Handler\(\{/.exec(line)?.[1];
            if(key === undefined) {
                continue;
            }
            const call = dispatchSource.split('\n').slice(i).join('\n');
            const head = call.slice(0, call.indexOf('}'));
            if(head.includes('refHwm')) {
                wired.add(key);
            }
        }
        expect(wired.size).toBeGreaterThan(0);
        expect(new Set(ROWS.map(r => r.tool))).toEqual(wired);
    });
});
