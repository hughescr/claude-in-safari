import { describe, expect, it } from 'bun:test';
import { missingTabError } from '../../helpers/mock-browser';
import { pngDataUrlOfSize } from '../../helpers/png-data-url';
import { isolateRefState } from '../../helpers/ref-hwm';
import { ErrorCode, InternalError, InvalidParamsError, InvalidRefError, NotSupportedError, RefStaleError, RefUnknownError, TabNotFoundError } from '@/errors';
import { buildComputerHandler, bytesToBase64, normalizeCropRect } from '@/extension/capture';
import { pngDataUrlSize } from '@/extension/capture/screenshot-scale';
import { refHwm } from '@/extension/dom';

isolateRefState();

interface ExecuteScriptCall {
    tabId:  number
    args:   unknown[]
    fnName: string
    /**
     * Ref-bearing handlers must request the ISOLATED world so the page-world
     * helper can look the ref number up in `__csc_ref_registry__v3`.
     * Captured here so tests can assert the routing decision.
     */
    world?: 'MAIN' | 'ISOLATED'
}

interface FakeBrowserOpts {
    tabs?:              { id: number, windowId: number, url?: string, active?: boolean }[]
    executeScriptStub?: (call: ExecuteScriptCall) => unknown
    capturedDataUrl?:   string
}

interface ScriptingFrameResult<T> { result?: T, error?: unknown }

interface FakeBrowser {
    tabs: {
        get:               (tabId: number) => Promise<{ windowId?: number, url?: string, active?: boolean }>
        captureVisibleTab: (windowId: number | undefined, options: { format?: 'png' | 'jpeg' }) => Promise<string>
    }
    scripting: {
        executeScript: <T, A extends unknown[]>(details: {
            target: { tabId: number, allFrames?: boolean }
            func:   (...args: A) => T
            args:   A
            world?: 'MAIN' | 'ISOLATED'
        }) => Promise<ScriptingFrameResult<T>[]>
    }
    executeCalls: ExecuteScriptCall[]
}

function makeBrowser(opts: FakeBrowserOpts = {}): FakeBrowser {
    const tabs = opts.tabs ?? [{ id: 1, windowId: 100, url: 'https://stub.test/' }];
    const executeCalls: ExecuteScriptCall[] = [];
    return {
        tabs: {
            get(tabId) {
                const tab = tabs.find(t => t.id === tabId);
                if(tab === undefined) {
                    return Promise.reject(missingTabError(tabId));
                }
                return Promise.resolve({ windowId: tab.windowId, url: tab.url, active: tab.active });
            },
            captureVisibleTab(_windowId, _options) {
                return Promise.resolve(opts.capturedDataUrl ?? 'data:image/png;base64,XYZ');
            },
        },
        scripting: {
            executeScript<T, A extends unknown[]>(details: {
                target: { tabId: number, allFrames?: boolean }
                func:   (...args: A) => T
                args:   A
                world?: 'MAIN' | 'ISOLATED'
            }) {
                const call: ExecuteScriptCall = {
                    tabId:  details.target.tabId,
                    args:   details.args,
                    fnName: details.func.name,
                    world:  details.world,
                };
                executeCalls.push(call);
                const stub = opts.executeScriptStub;
                const result = stub === undefined ? { ok: true } : stub(call);
                return Promise.resolve([{ result } as ScriptingFrameResult<T>]);
            },
        },
        executeCalls,
    };
}

describe('computer', () => {
    it('screenshot returns an imageId + dataUrl', async () => {
        const browser = makeBrowser({ capturedDataUrl: 'data:image/png;base64,AAA' });
        const handler = buildComputerHandler({ browser, refHwm });
        const result = await handler({ action: 'screenshot', tabId: 1 });
        expect(result.action).toBe('screenshot');
        expect(result.format).toBe('png');
        expect(result.dataUrl).toBe('data:image/png;base64,AAA');
        expect(result.imageId).toMatch(/^img_/);
    });

    describe('screenshot size', () => {
        /**
         * Screenshot of a `viewport`-sized viewport captured at `capture`; the
         * resample seam is a stub that returns a PNG header of the size asked
         * for and records every request.
         */
        async function shotOf(
            capture: { width: number, height: number },
            viewport: { width: number, height: number } | undefined,
            extra: Record<string, unknown> = {}
        ): Promise<{ result: Awaited<ReturnType<ReturnType<typeof buildComputerHandler>>>, captured: string, resizes: { dataUrl: string, width: number, height: number }[] }> {
            const captured = pngDataUrlOfSize(capture.width, capture.height, 'AAAA');
            const resizes: { dataUrl: string, width: number, height: number }[] = [];
            const browser = makeBrowser({
                capturedDataUrl:   captured,
                executeScriptStub: call => (call.fnName === 'viewportSizeInjected' && viewport !== undefined ? { viewport } : { ok: true }),
            });
            const resizeImage = async (dataUrl: string, width: number, height: number): Promise<{ dataUrl: string }> => {
                resizes.push({ dataUrl, width, height });
                return { dataUrl: pngDataUrlOfSize(width, height, 'BBBB') };
            };
            const handler = buildComputerHandler({ browser, refHwm, resizeImage });
            return { result: await handler({ action: 'screenshot', tabId: 1, ...extra }), captured, resizes };
        }

        it('resamples a 2× capture to the viewport size', async () => {
            const { result, captured, resizes } = await shotOf({ width: 2000, height: 1600 }, { width: 1000, height: 800 });
            expect(resizes).toEqual([{ dataUrl: captured, width: 1000, height: 800 }]);
            expect(pngDataUrlSize(result.dataUrl ?? '')).toEqual({ width: 1000, height: 800 });
            expect(result.imageId).toMatch(/^img_/);
            expect(result.format).toBe('png');
        });

        it('resamples a 3× capture to the viewport size', async () => {
            const { result, resizes } = await shotOf({ width: 3000, height: 2400 }, { width: 1000, height: 800 });
            expect(resizes).toHaveLength(1);
            expect(pngDataUrlSize(result.dataUrl ?? '')).toEqual({ width: 1000, height: 800 });
        });

        it('resamples an odd-rounded capture (viewport 1023 wide, capture 2047) to the viewport size', async () => {
            const { result } = await shotOf({ width: 2047, height: 1400 }, { width: 1023, height: 700 });
            expect(pngDataUrlSize(result.dataUrl ?? '')).toEqual({ width: 1023, height: 700 });
        });

        it('passes a capture already at the viewport size through untouched, with no imageScale', async () => {
            const { result, captured, resizes } = await shotOf({ width: 1000, height: 800 }, { width: 1000, height: 800 });
            expect(resizes).toEqual([]);
            expect(result.dataUrl).toBe(captured);
            expect(result).not.toHaveProperty('imageScale');
        });

        it('passes a capture of a different aspect through untouched rather than distorting it, and says its scale', async () => {
            const { result, captured, resizes } = await shotOf({ width: 2000, height: 1400 }, { width: 1000, height: 800 });
            expect(resizes).toEqual([]);
            expect(result.dataUrl).toBe(captured);
            expect(result.imageScale).toBe(2);
        });

        it('passes the capture through untouched when the viewport size cannot be read, and says the scale is unknown', async () => {
            const { result, captured, resizes } = await shotOf({ width: 2000, height: 1600 }, undefined);
            expect(resizes).toEqual([]);
            expect(result.dataUrl).toBe(captured);
            expect(result.imageScale).toBeNull();
        });

        it('says the scale is unknown when the viewport read fails', async () => {
            const browser = makeBrowser({
                capturedDataUrl:   pngDataUrlOfSize(2000, 1600),
                executeScriptStub: (call) => {
                    if(call.fnName === 'viewportSizeInjected') {
                        throw new Error('injection failed');
                    }
                    return { ok: true };
                },
            });
            const result = await buildComputerHandler({ browser, refHwm })({ action: 'screenshot', tabId: 1 });
            expect(result.imageScale).toBeNull();
        });

        it('reads the viewport size in the ISOLATED world, where the page cannot overwrite innerWidth', async () => {
            const browser = makeBrowser({
                capturedDataUrl:   pngDataUrlOfSize(1000, 800),
                executeScriptStub: () => ({ viewport: { width: 1000, height: 800 } }),
            });
            await buildComputerHandler({ browser, refHwm })({ action: 'screenshot', tabId: 1 });
            expect(browser.executeCalls.map(c => [c.fnName, c.world])).toEqual([['viewportSizeInjected', 'ISOLATED']]);
        });

        it('adds no field of its own when the image is at the viewport size: it is the only statement of its size', async () => {
            const { result } = await shotOf({ width: 2000, height: 1600 }, { width: 1000, height: 800 });
            expect(new Set(Object.keys(result))).toEqual(new Set(['action', 'dataUrl', 'format', 'imageId', 'tabId']));
        });

        it('echoes save_to_disk next to the resampled image', async () => {
            const { result } = await shotOf({ width: 2000, height: 1600 }, { width: 1000, height: 800 }, { save_to_disk: true });
            expect(result.saveToDiskRequested).toBe(true);
            expect(pngDataUrlSize(result.dataUrl ?? '')).toEqual({ width: 1000, height: 800 });
        });
    });

    it('wait resolves after the requested duration (capped at 10s)', async () => {
        const browser = makeBrowser();
        let scheduledMs = -1;
        const setTimeoutStub = (cb: () => void, ms: number): unknown => {
            scheduledMs = ms;
            cb();
            return 0;
        };
        const handler = buildComputerHandler({ browser, refHwm, setTimeout: setTimeoutStub });
        const result = await handler({ action: 'wait', tabId: 1, duration: 0.5 });
        expect(scheduledMs).toBe(500);
        expect(result.waitedMs).toBe(500);
        const capped = await handler({ action: 'wait', tabId: 1, duration: 30 });
        expect(scheduledMs).toBe(10_000);
        expect(capped.waitedMs).toBe(10_000);
    });

    it('scroll injects scrollInjected with the resolved direction', async () => {
        const browser = makeBrowser({
            executeScriptStub: () => ({ scrolledX: 0, scrolledY: 300 }),
        });
        const handler = buildComputerHandler({ browser, refHwm });
        const result = await handler({
            action:           'scroll',
            tabId:            1,
            scroll_direction: 'down',
            scroll_amount:    3,
        });
        expect(result.scrolledY).toBe(300);
        expect(browser.executeCalls).toHaveLength(1);
    });

    it('scroll_to sends the ref number to the page, in ISOLATED, and nothing else', async () => {
        const browser = makeBrowser({
            executeScriptStub: () => ({ scrolled: true, counter: 12 }),
        });
        const handler = buildComputerHandler({ browser, refHwm });
        const result = await handler({ action: 'scroll_to', tabId: 1, ref: 'ref_12' });
        expect(result).toEqual({ action: 'scroll_to', tabId: 1, scrolled: true });
        expect(browser.executeCalls).toHaveLength(1);
        expect(browser.executeCalls[0]?.fnName).toBe('scrollToInjected');
        // ISOLATED: the registry lives on the extension world's globalThis.
        expect(browser.executeCalls[0]?.world).toBe('ISOLATED');
        expect(browser.executeCalls[0]?.args).toEqual([{ ref: 12 }]);
    });

    it('hover with coordinate dispatches synthetic events (MAIN world, no registry, no counter)', async () => {
        // Coordinate-only path uses `elementFromPoint` in the page world and
        // never creates the registry. The ISOLATED routing is reserved for
        // the ref-bearing path.
        refHwm.observe(5);
        const browser = makeBrowser({
            executeScriptStub: () => ({ hovered: true }),
        });
        const handler = buildComputerHandler({ browser, refHwm });
        const result = await handler({ action: 'hover', tabId: 1, coordinate: [10, 20] });
        expect(result.hovered).toBe(true);
        expect(browser.executeCalls[0]?.world).toBe('MAIN');
        expect(browser.executeCalls[0]?.args).toEqual([{ x: 10, y: 20 }]);
        // No counter came back, so the mark is untouched.
        expect(refHwm.get()).toBe(5);
    });

    it('hover with ref runs in ISOLATED and sends the ref number', async () => {
        const browser = makeBrowser({
            executeScriptStub: () => ({ hovered: true, counter: 3 }),
        });
        const handler = buildComputerHandler({ browser, refHwm });
        const result = await handler({ action: 'hover', tabId: 1, ref: 'ref_3' });
        expect(result.hovered).toBe(true);
        expect(browser.executeCalls[0]?.world).toBe('ISOLATED');
        expect(browser.executeCalls[0]?.args).toEqual([{ ref: 3 }]);
    });

    it('hover with coordinate keeps the soft {hovered:false} path on element-not-found', async () => {
        // Coordinate-based callers can legitimately hit empty viewport
        // areas; we shouldn't spam them with RefStaleError because there
        // is no ref to invalidate. Confirm the soft return is preserved.
        const browser = makeBrowser({
            executeScriptStub: () => ({ hovered: false, reason: 'element-not-found' }),
        });
        const handler = buildComputerHandler({ browser, refHwm });
        const result = await handler({ action: 'hover', tabId: 1, coordinate: [9999, 9999] });
        expect(result.hovered).toBe(false);
        expect(result.reason).toBe('element-not-found');
    });

    // ─── every ref consumer obeys the same contract ──────────────────────
    //
    // scroll_to, hover(ref), the four ref clicks and `_resolveOnly` with a
    // ref each: send `ref: <number>` to the page in ISOLATED, fold the
    // returned counter into the tab's high-water mark (max wins), and turn a
    // miss into ref_stale (N <= max(mark, counter)) or ref_unknown.
    describe('ref consumers: shared ref contract', () => {
        type Reason = 'element-not-found' | 'disconnected';

        interface Consumer {
            label:    string
            params:   (ref: string, tabId: number) => Record<string, unknown>
            fnName:   string
            location: string
            hit:      (counter: number) => unknown
            miss:     (reason: Reason, counter: number) => unknown
        }

        const clickConsumers: Consumer[] = (['left_click', 'right_click', 'double_click', 'triple_click'] as const).map(action => ({
            label:    action,
            params:   (ref, tabId) => ({ action, tabId, ref }),
            fnName:   'clickInjected',
            location: `computer.${action}`,
            hit:      counter => ({ clicked: true, coordinate: [1, 2], counter }),
            miss:     (reason, counter) => ({ clicked: false, reason, counter }),
        }));

        const consumers: Consumer[] = [
            {
                label:    'scroll_to',
                params:   (ref, tabId) => ({ action: 'scroll_to', tabId, ref }),
                fnName:   'scrollToInjected',
                location: 'computer.scroll_to',
                hit:      counter => ({ scrolled: true, counter }),
                miss:     (reason, counter) => ({ scrolled: false, reason, counter }),
            },
            {
                label:    'hover(ref)',
                params:   (ref, tabId) => ({ action: 'hover', tabId, ref }),
                fnName:   'hoverInjected',
                location: 'computer.hover',
                hit:      counter => ({ hovered: true, counter }),
                miss:     (reason, counter) => ({ hovered: false, reason, counter }),
            },
            ...clickConsumers,
            {
                label:    '_resolveOnly(left_click, ref)',
                params:   (ref, tabId) => ({ action: 'left_click', tabId, ref, _resolveOnly: true }),
                fnName:   'refCoordinateInjected',
                location: 'computer.left_click',
                hit:      counter => ({ found: true, x: 1, y: 2, visible: true, counter }),
                miss:     (reason, counter) => ({ found: false, reason, counter }),
            },
        ];

        /** A browser whose tab 7 exists (`_resolveOnly` looks the tab up) and whose injection returns `stub()`. */
        function consumerBrowser(stub: () => unknown): FakeBrowser {
            return makeBrowser({
                tabs:              [{ id: 1, windowId: 100 }, { id: 7, windowId: 100 }],
                executeScriptStub: stub,
            });
        }

        for(const c of consumers) {
            describe(c.label, () => {
                it('passes ref as a number in ISOLATED', async () => {
                    const browser = consumerBrowser(() => c.hit(40));
                    await buildComputerHandler({ browser, refHwm })(c.params('ref_40', 7));
                    const [call] = browser.executeCalls;
                    expect(call?.fnName).toBe(c.fnName);
                    expect(call?.world).toBe('ISOLATED');
                    expect(call?.tabId).toBe(7);
                    expect((call?.args[0] as { ref: unknown }).ref).toBe(40);
                });

                it('observes the returned counter into the global mark, max-wins', async () => {
                    const hits = [c.hit(25), c.hit(9)];
                    const browser = consumerBrowser(() => hits.shift());
                    const handler = buildComputerHandler({ browser, refHwm });
                    await handler(c.params('ref_3', 7));
                    expect(refHwm.get()).toBe(25);
                    // A lower counter later never lowers the mark.
                    await handler(c.params('ref_3', 1));
                    expect(refHwm.get()).toBe(25);
                });

                it('a miss at or below the mark is ref_stale and carries the reason', async () => {
                    refHwm.observe(30);
                    for(const reason of ['element-not-found', 'disconnected'] as const) {
                        const browser = consumerBrowser(() => c.miss(reason, 30));
                        const err = await buildComputerHandler({ browser, refHwm })(c.params('ref_30', 7)).catch((e: unknown) => e);
                        expect(err).toBeInstanceOf(RefStaleError);
                        expect((err as RefStaleError).code).toBe(ErrorCode.RefStale);
                        expect((err as RefStaleError).data).toEqual({ ref: 'ref_30', tabId: 7, reason });
                        expect((err as RefStaleError).message).toContain(c.location);
                    }
                });

                it('a miss above both the mark and the counter is ref_unknown', async () => {
                    refHwm.observe(30);
                    const browser = consumerBrowser(() => c.miss('element-not-found', 12));
                    const err = await buildComputerHandler({ browser, refHwm })(c.params('ref_31', 7)).catch((e: unknown) => e);
                    expect(err).toBeInstanceOf(RefUnknownError);
                    expect((err as RefUnknownError).code).toBe(ErrorCode.RefUnknown);
                    expect((err as RefUnknownError).data).toEqual({ ref: 'ref_31', tabId: 7 });
                    expect((err as RefUnknownError).message).toContain(c.location);
                });

                it('classifies against the returned counter when it is above the mark', async () => {
                    // Fresh background (mark 0), page already issued up to 20.
                    const browser = consumerBrowser(() => c.miss('element-not-found', 20));
                    const handler = buildComputerHandler({ browser, refHwm });
                    await expect(handler(c.params('ref_20', 7))).rejects.toBeInstanceOf(RefStaleError);
                    await expect(handler(c.params('ref_21', 7))).rejects.toBeInstanceOf(RefUnknownError);
                    expect(refHwm.get()).toBe(20);
                });

                it('rejects a malformed ref with invalid_ref before any executeScript', async () => {
                    const browser = consumerBrowser(() => c.hit(1));
                    const handler = buildComputerHandler({ browser, refHwm });
                    for(const ref of ['x"],*[id="', 'ref_abc', '', 'ref_', 'inj_3', 'ref_1 ']) {
                        await expect(handler(c.params(ref, 7))).rejects.toBeInstanceOf(InvalidRefError);
                    }
                    expect(browser.executeCalls).toHaveLength(0);
                });
            });
        }
    });

    it('type returns the method on success', async () => {
        const browser = makeBrowser({
            executeScriptStub: () => ({ typed: true, method: 'execCommand' }),
        });
        const handler = buildComputerHandler({ browser, refHwm });
        const result = await handler({ action: 'type', tabId: 1, text: 'hello' });
        expect(result.typed).toBe(true);
        expect(result.method).toBe('execCommand');
    });

    it('type rethrows as NotSupportedError when the page reports failure', async () => {
        const browser = makeBrowser({
            executeScriptStub: () => ({ typed: false, reason: 'unsupported-active-element' }),
        });
        const handler = buildComputerHandler({ browser, refHwm });
        await expect(handler({ action: 'type', tabId: 1, text: 'x' }))
            .rejects.toBeInstanceOf(NotSupportedError);
    });

    it('key throws NotSupportedError citing P11', async () => {
        const browser = makeBrowser();
        const handler = buildComputerHandler({ browser, refHwm });
        await expect(handler({ action: 'key', tabId: 1, text: 'a' }))
            .rejects.toBeInstanceOf(NotSupportedError);
    });

    it('left_click with coordinate dispatches coordinateClickInjected (no ref needed)', async () => {
        // Mouse actions are now handled entirely in JS via synthetic DOM events.
        // A coordinate-only left_click hits coordinateClickInjected which uses
        // document.elementFromPoint — no ref required.
        const browser = makeBrowser({
            executeScriptStub: () => ({ clicked: true, visible: true }),
        });
        const handler = buildComputerHandler({ browser, refHwm });
        const result = await handler({ action: 'left_click', tabId: 1, coordinate: [10, 20] });
        expect(result.clicked).toBe(true);
        expect(browser.executeCalls).toHaveLength(1);
        const [call] = browser.executeCalls as [ExecuteScriptCall];
        expect(call.fnName).toBe('coordinateClickInjected');
        const [injectedArgs] = call.args as [{ kind: string, x: number, y: number }];
        expect(injectedArgs.kind).toBe('left');
        expect(injectedArgs.x).toBe(10);
        expect(injectedArgs.y).toBe(20);
    });

    it('left_click without ref or coordinate throws InvalidParamsError', async () => {
        // Neither ref nor coordinate: no way to resolve a target.
        const browser = makeBrowser();
        const handler = buildComputerHandler({ browser, refHwm });
        await expect(handler({ action: 'left_click', tabId: 1 }))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    describe('a coordinate outside the viewport', () => {
        const SIZE = { width: 800, height: 600 };

        /** The handler's error when the page reports the point outside a viewport of SIZE. */
        async function outsideError(params: Record<string, unknown>, injected: Record<string, unknown>): Promise<InvalidParamsError> {
            const browser = makeBrowser({ executeScriptStub: () => ({ ...injected, outsideViewport: SIZE }) });
            const err = await buildComputerHandler({ browser, refHwm })({ tabId: 1, ...params }).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(InvalidParamsError);
            return err as InvalidParamsError;
        }

        it('is invalid_params naming the point and the viewport, on every synthetic pointer action', async () => {
            const cases: [Record<string, unknown>, Record<string, unknown>, string][] = [
                [{ action: 'left_click', coordinate: [10, -5] }, { clicked: false }, 'computer.left_click: coordinate (10, -5)'],
                [{ action: 'double_click', coordinate: [900, 5] }, { clicked: false }, 'computer.double_click: coordinate (900, 5)'],
                [{ action: 'hover', coordinate: [10, 600] }, { hovered: false }, 'computer.hover: coordinate (10, 600)'],
                [{ action: 'scroll', coordinate: [-1, 5], scroll_direction: 'down' }, { scrolledX: 0, scrolledY: 0 }, 'computer.scroll: coordinate (-1, 5)'],
                [{ action: 'left_click_drag', start_coordinate: [5, -40], coordinate: [5, 5] }, { dragged: false }, 'computer.left_click_drag: start_coordinate (5, -40)'],
                [{ action: 'left_click_drag', start_coordinate: [5, 5], coordinate: [5, 700] }, { dragged: false }, 'computer.left_click_drag: coordinate (5, 700)'],
            ];
            for(const [params, injected, head] of cases) {
                const err = await outsideError(params, injected);
                expect(err.message).toBe(`${head} is outside the viewport (800×600 CSS pixels); scroll the target into view or use its ref.`);
                expect(err.data).toMatchObject({ tool: 'computer', viewport: SIZE });
            }
        });

        it('is the same error on the native path\'s resolve hop, which then returns no screen point', async () => {
            const browser = makeBrowser({ executeScriptStub: () => ({ found: true, outsideViewport: SIZE }) });
            const handler = buildComputerHandler({ browser, refHwm });
            const err = await handler({ action: 'left_click', tabId: 1, coordinate: [10, -5], _resolveOnly: true })
                .catch((e: unknown) => e);
            expect(err).toBeInstanceOf(InvalidParamsError);
            expect((err as InvalidParamsError).message).toBe(
                'computer.left_click: coordinate (10, -5) is outside the viewport (800×600 CSS pixels); '
                + 'scroll the target into view or use its ref.'
            );
            // The resolve hop sends the points to check to the page.
            const call = browser.executeCalls.at(-1)!;
            expect(call.fnName).toBe('windowScreenOriginInjected');
            expect(call.args).toEqual([{ points: [[10, -5]] }]);
        });

        /** A browser with a `tabs.update` that records each activation, in order with the injections. */
        function recordingActivations(stub: () => unknown, tabs?: FakeBrowserOpts['tabs']): { browser: FakeBrowser, order: string[] } {
            const order: string[] = [];
            const browser = makeBrowser({
                tabs,
                executeScriptStub: (call) => {
                    order.push(call.fnName);
                    return stub();
                },
            });
            (browser.tabs as Record<string, unknown>).update = function(this: unknown, tabId: number, props: { active?: boolean }) {
                order.push(`update ${tabId.toString()} active=${String(props.active)}`);
                return Promise.resolve({});
            };
            return { browser, order };
        }

        it('is refused on the native path before the tab is activated: a refused call switches no tab', async () => {
            const { browser, order } = recordingActivations(() => ({ found: true, outsideViewport: SIZE }));
            const handler = buildComputerHandler({ browser, refHwm });
            for(const params of [
                { action: 'left_click', coordinate: [10, -5] },
                { action: 'left_click_drag', start_coordinate: [5, -40], coordinate: [5, 5] },
                { action: 'scroll', coordinate: [-1, 5], scroll_direction: 'down' },
            ]) {
                const err = await handler({ tabId: 1, ...params, _resolveOnly: true }).catch((e: unknown) => e);
                expect(err).toBeInstanceOf(InvalidParamsError);
            }
            expect(order).toEqual(['windowScreenOriginInjected', 'windowScreenOriginInjected', 'windowScreenOriginInjected']);
        });

        it('checks the points before activating, then reads the screen origin after', async () => {
            const { browser, order } = recordingActivations(() => ({ found: true, screenX: 100, screenY: 50 }));
            const result = await buildComputerHandler({ browser, refHwm })({
                action: 'left_click', tabId: 1, coordinate: [10, 20], _resolveOnly: true,
            });
            expect(order).toEqual(['windowScreenOriginInjected', 'update 1 active=true', 'windowScreenOriginInjected']);
            expect(result.screenCoordinate).toEqual([110, 70]);
        });

        it('injects once for a tab that is already the active tab of its window: that injection checks the points', async () => {
            const { browser, order } = recordingActivations(
                () => ({ found: true, screenX: 100, screenY: 50 }),
                [{ id: 1, windowId: 100, url: 'https://stub.test/', active: true }]
            );
            const result = await buildComputerHandler({ browser, refHwm })({
                action: 'left_click', tabId: 1, coordinate: [10, 20], _resolveOnly: true,
            });
            expect(order).toEqual(['update 1 active=true', 'windowScreenOriginInjected']);
            expect(browser.executeCalls[0]?.args).toEqual([{ points: [[10, 20]] }]);
            expect(result.screenCoordinate).toEqual([110, 70]);
        });

        it('still refuses a point outside the viewport, for an active tab, in that one injection', async () => {
            const { browser, order } = recordingActivations(
                () => ({ found: true, outsideViewport: SIZE }),
                [{ id: 1, windowId: 100, url: 'https://stub.test/', active: true }]
            );
            const err = await buildComputerHandler({ browser, refHwm })({
                action: 'left_click', tabId: 1, coordinate: [10, -5], _resolveOnly: true,
            }).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(InvalidParamsError);
            expect(order.filter(entry => entry === 'windowScreenOriginInjected')).toHaveLength(1);
        });

        it('checks the points before activating a background tab, then injects again after', async () => {
            const { browser, order } = recordingActivations(
                () => ({ found: true, screenX: 100, screenY: 50 }),
                [{ id: 1, windowId: 100, url: 'https://stub.test/', active: false }]
            );
            await buildComputerHandler({ browser, refHwm })({
                action: 'left_click', tabId: 1, coordinate: [10, 20], _resolveOnly: true,
            });
            expect(order).toEqual(['windowScreenOriginInjected', 'update 1 active=true', 'windowScreenOriginInjected']);
        });

        it('reads the screen origin and checks the points in the ISOLATED world', async () => {
            const browser = makeBrowser({ executeScriptStub: () => ({ found: true, screenX: 0, screenY: 0 }) });
            await buildComputerHandler({ browser, refHwm })({
                action: 'left_click', tabId: 1, coordinate: [1, 2], _resolveOnly: true,
            });
            expect(browser.executeCalls.map(c => [c.fnName, c.world])).toEqual([
                ['windowScreenOriginInjected', 'ISOLATED'],
                ['windowScreenOriginInjected', 'ISOLATED'],
            ]);
        });

        it('sends a drag\'s both ends to the resolve hop\'s check', async () => {
            const browser = makeBrowser({ executeScriptStub: () => ({ found: true, screenX: 0, screenY: 0 }) });
            await buildComputerHandler({ browser, refHwm })({
                action: 'left_click_drag', tabId: 1, start_coordinate: [1, 2], coordinate: [3, 4], _resolveOnly: true,
            });
            const call = browser.executeCalls.at(-1)!;
            expect(call.args).toEqual([{ points: [[1, 2], [3, 4]] }]);
        });
    });

    describe('ref-based clicks', () => {
        // Each click variant passes the ref's number to clickInjected in the
        // ISOLATED world and echoes the resolved viewport-center coordinate
        // back to the caller.
        const variants: {
            action: 'left_click' | 'right_click' | 'double_click' | 'triple_click'
            kind:   'left' | 'right' | 'double' | 'triple'
        }[] = [
            { action: 'left_click',   kind: 'left'   },
            { action: 'right_click',  kind: 'right'  },
            { action: 'double_click', kind: 'double' },
            { action: 'triple_click', kind: 'triple' },
        ];
        for(const { action, kind } of variants) {
            it(`${action} resolves the ref and echoes the bounding-rect center`, async () => {
                const browser = makeBrowser({
                    executeScriptStub: () => ({ clicked: true, coordinate: [42, 99], counter: 4 }),
                });
                const handler = buildComputerHandler({ browser, refHwm });
                const result = await handler({ action, tabId: 1, ref: 'ref_4' });
                expect(result.action).toBe(action);
                expect(result.clicked).toBe(true);
                expect(result.ref).toBe('ref_4');
                expect(result.coordinate).toEqual([42, 99]);
                expect(browser.executeCalls).toHaveLength(1);
                const [call] = browser.executeCalls as [ExecuteScriptCall];
                expect(call.fnName).toBe('clickInjected');
                // Args[0] is the InjectedClickArgs payload: the ref's number
                // and the kind discriminator matching the action.
                const [injectedArgs] = call.args as [{ kind: string, ref: number }];
                expect(injectedArgs.ref).toBe(4);
                expect(injectedArgs.kind).toBe(kind);
                // ISOLATED: the registry lookup must hit the extension's
                // content-script `__csc_ref_registry__v3`, not the page's
                // main world (which has no visibility).
                expect(call.world).toBe('ISOLATED');
            });
        }

        it('propagates the per-event defaults flags from clickInjected end-to-end', async () => {
            // Fix-up #5 captured per-step `preventDefault` flags inside
            // clickInjected; fix-up #6 surfaces them on the wire response so
            // the model can detect when a page handler suppressed (part of)
            // the synthetic click sequence — input throttling, anti-bot
            // protection, drag-start prevention, etc. The fake injected
            // result simulates a page that calls preventDefault on
            // pointerdown only; the handler must echo every flag verbatim.
            const fakeDefaults = {
                pointerdown: true,
                mousedown:   false,
                pointerup:   false,
                mouseup:     false,
                click:       false,
            };
            const browser = makeBrowser({
                executeScriptStub: () => ({
                    clicked:    true,
                    coordinate: [12, 24],
                    visible:    true,
                    defaults:   fakeDefaults,
                    counter:    2,
                }),
            });
            const handler = buildComputerHandler({ browser, refHwm });
            const result = await handler({ action: 'left_click', tabId: 1, ref: 'ref_2' });
            // The handler must propagate the entire defaults object — not
            // selectively pick keys, not stringify, not drop anything.
            expect(result.defaults).toEqual(fakeDefaults);
            expect(result.defaults?.pointerdown).toBe(true);
            expect(result.defaults?.mousedown).toBe(false);
            expect(result.defaults?.click).toBe(false);
        });

        it('omits defaults from the response when clickInjected does not return them', async () => {
            // Belt-and-suspenders: the schema makes defaults optional, so
            // the handler must not synthesize an empty `defaults` field when
            // the injected return doesn't include one (older injected code
            // path or a non-click variant added later).
            const browser = makeBrowser({
                executeScriptStub: () => ({ clicked: true, coordinate: [1, 2], counter: 3 }),
            });
            const handler = buildComputerHandler({ browser, refHwm });
            const result = await handler({ action: 'left_click', tabId: 1, ref: 'ref_3' });
            expect(result.defaults).toBeUndefined();
        });

        it('does not leak the page counter into the result', async () => {
            const browser = makeBrowser({
                executeScriptStub: () => ({ clicked: true, coordinate: [1, 2], counter: 3 }),
            });
            const result = await buildComputerHandler({ browser, refHwm })({ action: 'left_click', tabId: 1, ref: 'ref_3' });
            expect(result).toEqual({ action: 'left_click', tabId: 1, clicked: true, ref: 'ref_3', coordinate: [1, 2] });
        });

        describe('_resolveOnly (dispatcher-internal ref resolution)', () => {
            // When the Swift dispatcher needs to click a ref-based target
            // via CGEvent, it issues an internal `_resolveOnly: true` flag
            // so the JS handler returns the rect-center coordinate WITHOUT
            // dispatching synthetic events. Swift then converts the
            // viewport coordinate to a screen point and synthesizes a real
            // CGEvent click via `CGEvent.postToPid` — no double-fire.

            it('returns rect-center coordinate without dispatching synthetic events', async () => {
                let injectedName = '';
                const browser = makeBrowser({
                    executeScriptStub: (call) => {
                        injectedName = call.fnName;
                        // Resolve-only injection returns the geometry, not
                        // a synthetic-click outcome. Mirror what
                        // `refCoordinateInjected` produces in production.
                        return { found: true, x: 42, y: 99, visible: true, counter: 6 };
                    },
                });
                const handler = buildComputerHandler({ browser, refHwm });
                const result = await handler({
                    action:       'left_click',
                    tabId:        1,
                    ref:          'ref_6',
                    _resolveOnly: true,
                });
                expect(result.clicked).toBe(true);
                expect(result.coordinate).toEqual([42, 99]);
                expect(result.ref).toBe('ref_6');
                expect(browser.executeCalls[0]?.args).toEqual([{ ref: 6 }]);
                expect(browser.executeCalls[0]?.world).toBe('ISOLATED');
                expect(refHwm.get()).toBe(6);
                // Critical: the resolve-only path must call
                // refCoordinateInjected, NOT clickInjected — clickInjected
                // would dispatch synthetic events that we don't want to
                // overlap with the upcoming CGEvent click.
                expect(injectedName).toContain('refCoordinate');
            });

            it('ref resolve: computes screenCoordinate as viewportOrigin + refCenter', async () => {
                // Lead #1 fix regression test.
                //
                // `refCoordinateInjected` (page world) returns the VIEWPORT-
                // ORIGIN-adjusted screen position:
                //   screenX = window.screenX + (outerWidth  − innerWidth)
                //   screenY = window.screenY + (outerHeight − innerHeight)
                //
                // Empirical measurement (maximised Safari 26):
                //   screenY=39, outerHeight=1290, innerHeight=1238 → viewportOriginY=91
                //   screenX=0,  outerWidth=2056,  innerWidth=2056  → viewportOriginX=0
                //
                // So for a ref element at viewport (42, 99), the correct
                // screenCoordinate is (0+42, 91+99) = (42, 190).
                //
                // Prior to the fix, the stub would have returned raw
                // screenX=0, screenY=39 (outer window origin), which would
                // give screenCoordinate (42, 138) — off by 52 px (=outerHeight−innerHeight).
                const browser = makeBrowser({
                    executeScriptStub: () => ({
                        // Mimic what refCoordinateInjected returns AFTER the fix:
                        // viewport origin in screen space (already chrome-offset).
                        found:   true,
                        x:       42,
                        y:       99,
                        visible: true,
                        screenX: 0,   // window.screenX + (outerWidth - innerWidth) = 0 + 0 = 0
                        screenY: 91,  // window.screenY + (outerHeight - innerHeight) = 39 + 52 = 91
                        counter: 1,
                    }),
                });
                const handler = buildComputerHandler({ browser, refHwm });
                const result = await handler({
                    action:       'left_click',
                    tabId:        1,
                    ref:          'ref_1',
                    _resolveOnly: true,
                });
                // screenCoordinate = viewportOrigin + refCenter
                // = (0, 91) + (42, 99) = (42, 190)
                expect(result.screenCoordinate).toEqual([42, 190]);
            });

            it('coordinate resolve: computes screenCoordinate as viewportOrigin + suppliedViewportCoord', async () => {
                // Lead #1 fix regression test for the coordinate path.
                //
                // When Swift passes a pixel coordinate (no ref), the
                // `windowScreenOriginInjected` function returns the viewport
                // screen origin (chrome-offset). The result is:
                //   screenCoordinate = viewportOrigin + coordinate
                //
                // Empirical measurement replicated: viewport (996, 613) with
                // viewportOrigin (0, 91) → screenCoordinate (996, 704).
                // That is exactly event.screenY=704 that a real human click
                // at clientY=613 recorded in the test harness.
                const browser = makeBrowser({
                    executeScriptStub: () => ({
                        // windowScreenOriginInjected returns viewport origin
                        // (already chrome-offset: screenY + outerHeight - innerHeight).
                        found:   true,
                        screenX: 0,   // viewport left = outer left (no left chrome)
                        screenY: 91,  // viewport top  = 39 + (1290 - 1238) = 91
                    }),
                });
                const handler = buildComputerHandler({ browser, refHwm });
                const result = await handler({
                    action:       'left_click',
                    tabId:        1,
                    coordinate:   [996, 613],
                    _resolveOnly: true,
                });
                // screenCoordinate = (0 + 996, 91 + 613) = (996, 704)
                expect(result.screenCoordinate).toEqual([996, 704]);
            });

            it('coordinate resolve without chrome: screenCoordinate = viewportOrigin + coord (zero inset)', async () => {
                // Variant: window with no browser chrome inset (e.g. a test
                // browser or a future chromeless window mode). outerHeight ==
                // innerHeight, so the viewport Y-origin equals screenY exactly.
                const browser = makeBrowser({
                    executeScriptStub: () => ({
                        found:   true,
                        screenX: 100,
                        screenY: 50,  // no chrome: outerHeight == innerHeight
                    }),
                });
                const handler = buildComputerHandler({ browser, refHwm });
                const result = await handler({
                    action:       'left_click',
                    tabId:        1,
                    coordinate:   [200, 300],
                    _resolveOnly: true,
                });
                expect(result.screenCoordinate).toEqual([300, 350]);
            });

            it('drag resolve: screenCoordinate + screenEndCoordinate use viewportOrigin', async () => {
                // For left_click_drag, both endpoints use the same viewport
                // origin (same window). `coordinate` is passed as the
                // start point in the resolveOnly call; `start_coordinate`
                // is the end point. Both must have the chrome offset applied.
                const browser = makeBrowser({
                    executeScriptStub: () => ({
                        found:   true,
                        screenX: 0,
                        screenY: 91,
                    }),
                });
                const handler = buildComputerHandler({ browser, refHwm });
                const result = await handler({
                    action:           'left_click_drag',
                    tabId:            1,
                    coordinate:       [100, 200],
                    start_coordinate: [50, 100],
                    _resolveOnly:     true,
                });
                expect(result.screenCoordinate).toEqual([100, 291]);    // 0+100, 91+200
                expect(result.screenEndCoordinate).toEqual([50, 191]); // 0+50,  91+100
            });

            it('a resolve-only coordinate call (no ref) never touches the ref mark', async () => {
                refHwm.observe(5);
                const browser = makeBrowser({
                    executeScriptStub: () => ({ found: true, screenX: 0, screenY: 0 }),
                });
                await buildComputerHandler({ browser, refHwm })({
                    action:       'left_click',
                    tabId:        1,
                    coordinate:   [1, 2],
                    _resolveOnly: true,
                });
                expect(refHwm.get()).toBe(5);
            });
        });

        it('left_click_drag with a ref endpoint is rejected as InvalidParamsError (v1 narrowing)', async () => {
            const browser = makeBrowser();
            const handler = buildComputerHandler({ browser, refHwm });
            await expect(handler({ action: 'left_click_drag', tabId: 1, ref: 'ref_1' }))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('rejects ref that does not match the allowlist (selector-injection guard)', async () => {
            // The ref's number goes to the page as a registry key, so only
            // `ref_<digits>` may pass: validateRefId must reject at
            // parseParams before anything reaches executeScript.
            const browser = makeBrowser();
            const handler = buildComputerHandler({ browser, refHwm });
            for(const action of ['left_click', 'right_click', 'double_click', 'triple_click', 'scroll_to', 'hover'] as const) {
                await expect(handler({ action, tabId: 1, ref: 'x"],*[id="' }))
                    .rejects.toBeInstanceOf(InvalidRefError);
                await expect(handler({ action, tabId: 1, ref: 'ref_abc' }))
                    .rejects.toBeInstanceOf(InvalidRefError);
                await expect(handler({ action, tabId: 1, ref: '' }))
                    .rejects.toBeInstanceOf(InvalidRefError);
            }
            // Injection MUST NOT have happened on any of the rejected paths.
            expect(browser.executeCalls).toHaveLength(0);
        });
    });

    describe('zoom', () => {
        it('captures + crops to region and returns screenshot-shaped result', async () => {
            const browser = makeBrowser({ capturedDataUrl: 'data:image/png;base64,AAA' });
            let cropCalledWith: { dataUrl: string, region: readonly [number, number, number, number] } | undefined;
            const cropImage = async (dataUrl: string, region: readonly [number, number, number, number]): Promise<{ dataUrl: string }> => {
                cropCalledWith = { dataUrl, region };
                return { dataUrl: `cropped(${dataUrl}|${region.join(',')})` };
            };
            const handler = buildComputerHandler({ browser, refHwm, cropImage });
            const result = await handler({ action: 'zoom', tabId: 1, region: [10, 20, 110, 220] });
            expect(result.action).toBe('zoom');
            expect(result.format).toBe('png');
            expect(result.imageId).toMatch(/^img_/);
            // The crop seam must have received the captured dataUrl and the region.
            expect(cropCalledWith?.dataUrl).toBe('data:image/png;base64,AAA');
            expect(cropCalledWith?.region).toEqual([10, 20, 110, 220]);
            // Result dataUrl comes from the crop stub, not the raw capture.
            expect(result.dataUrl).toBe('cropped(data:image/png;base64,AAA|10,20,110,220)');
            // Region is echoed back.
            expect(result.region).toEqual([10, 20, 110, 220]);
            // saveToDiskRequested is not set unless requested.
            expect(result.saveToDiskRequested).toBeUndefined();
        });

        it('echoes saveToDiskRequested when save_to_disk is true', async () => {
            const browser = makeBrowser({ capturedDataUrl: 'data:image/png;base64,AAA' });
            const cropImage = async (_dataUrl: string, _region: readonly [number, number, number, number]): Promise<{ dataUrl: string }> =>
                ({ dataUrl: 'cropped' });
            const handler = buildComputerHandler({ browser, refHwm, cropImage });
            const result = await handler({ action: 'zoom', tabId: 1, region: [0, 0, 10, 10], save_to_disk: true });
            expect(result.saveToDiskRequested).toBe(true);
        });

        /** Zoom [10,20,110,220] of a `capture`-sized capture of a 1000×800 viewport; the region the crop seam got and the result. */
        async function zoomOf(capture: { width: number, height: number }): Promise<{ cropRegion?: readonly [number, number, number, number], region?: readonly [number, number, number, number] }> {
            let cropRegion: readonly [number, number, number, number] | undefined;
            const browser = makeBrowser({
                capturedDataUrl:   pngDataUrlOfSize(capture.width, capture.height),
                executeScriptStub: call => (call.fnName === 'viewportSizeInjected' ? { viewport: { width: 1000, height: 800 } } : { ok: true }),
            });
            const cropImage = async (_dataUrl: string, region: readonly [number, number, number, number]): Promise<{ dataUrl: string }> => {
                cropRegion = region;
                return { dataUrl: 'cropped' };
            };
            const handler = buildComputerHandler({ browser, refHwm, cropImage });
            const result = await handler({ action: 'zoom', tabId: 1, region: [10, 20, 110, 220] });
            return { cropRegion, region: result.region };
        }

        it('maps the region by the real 2× capture scale before cropping', async () => {
            // `region` is in CSS/viewport pixels; the 2× capture of the 1000×800
            // viewport is 2000×1600, so the crop seam gets each coordinate ×2…
            const { cropRegion, region } = await zoomOf({ width: 2000, height: 1600 });
            expect(cropRegion).toEqual([20, 40, 220, 440]);
            // …but the wire response echoes the ORIGINAL CSS region so callers
            // can correlate the crop back to the viewport coords they asked for.
            expect(region).toEqual([10, 20, 110, 220]);
        });

        it('maps the region unscaled for a 1× capture, whatever the display ratio', async () => {
            // Some Safari versions capture at 1× on a Retina display; the scale
            // is measured from the capture, never assumed from devicePixelRatio.
            const { cropRegion, region } = await zoomOf({ width: 1000, height: 800 });
            expect(cropRegion).toEqual([10, 20, 110, 220]);
            expect(region).toEqual([10, 20, 110, 220]);
        });

        it('maps the region by a 3× capture scale', async () => {
            const { cropRegion } = await zoomOf({ width: 3000, height: 2400 });
            expect(cropRegion).toEqual([30, 60, 330, 660]);
        });

        it('does not resample the zoom: the crop seam gets the capture as it is', async () => {
            const capture = pngDataUrlOfSize(2000, 1600, 'AAAA');
            let seen: string | undefined;
            const browser = makeBrowser({
                capturedDataUrl:   capture,
                executeScriptStub: () => ({ viewport: { width: 1000, height: 800 } }),
            });
            const cropImage = async (dataUrl: string, _region: readonly [number, number, number, number]): Promise<{ dataUrl: string }> => {
                seen = dataUrl;
                return { dataUrl: 'cropped' };
            };
            const resizeImage = async (_dataUrl: string, _width: number, _height: number): Promise<{ dataUrl: string }> => {
                throw new Error('zoom must not resample');
            };
            const handler = buildComputerHandler({ browser, refHwm, cropImage, resizeImage });
            await handler({ action: 'zoom', tabId: 1, region: [0, 0, 10, 10] });
            expect(seen).toBe(capture);
        });

        it('maps the region unscaled when the viewport size cannot be read', async () => {
            // Guard: a page world that hides its size (or a failed injection)
            // must NOT throw — the region is passed through unscaled. Here the
            // stub omits the viewport entirely.
            let cropRegion: readonly [number, number, number, number] | undefined;
            const browser = makeBrowser({
                capturedDataUrl:   pngDataUrlOfSize(2000, 1600),
                executeScriptStub: () => ({ ok: true }),
            });
            const cropImage = async (_dataUrl: string, region: readonly [number, number, number, number]): Promise<{ dataUrl: string }> => {
                cropRegion = region;
                return { dataUrl: 'cropped' };
            };
            const handler = buildComputerHandler({ browser, refHwm, cropImage });
            await handler({ action: 'zoom', tabId: 1, region: [5, 6, 105, 206] });
            expect(cropRegion).toEqual([5, 6, 105, 206]);
        });

        it('requires region', async () => {
            const browser = makeBrowser();
            const handler = buildComputerHandler({ browser, refHwm });
            await expect(handler({ action: 'zoom', tabId: 1 }))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('maps a missing tab to TabNotFoundError', async () => {
            const browser = makeBrowser({ tabs: [{ id: 5, windowId: 50 }] });
            const cropImage = async (_dataUrl: string, _region: readonly [number, number, number, number]): Promise<{ dataUrl: string }> =>
                ({ dataUrl: 'cropped' });
            const handler = buildComputerHandler({ browser, refHwm, cropImage });
            await expect(handler({ action: 'zoom', tabId: 99, region: [0, 0, 10, 10] }))
                .rejects.toBeInstanceOf(TabNotFoundError);
        });
    });

    describe('normalizeCropRect', () => {
        it('returns correct rect for a normal in-bounds region', () => {
            expect(normalizeCropRect([10, 20, 110, 220], 1000, 800))
                .toEqual({ x: 10, y: 20, w: 100, h: 200 });
        });

        it('normalizes an inverted region to the same rect', () => {
            // Inverted: x1 < x0, y1 < y0 — still valid, just swap min/max.
            expect(normalizeCropRect([110, 220, 10, 20], 1000, 800))
                .toEqual({ x: 10, y: 20, w: 100, h: 200 });
        });

        it('clamps a partially out-of-bounds region to the image', () => {
            expect(normalizeCropRect([900, 700, 1200, 1000], 1000, 800))
                .toEqual({ x: 900, y: 700, w: 100, h: 100 });
        });

        it('throws InvalidParamsError for a fully out-of-bounds region', () => {
            expect(() => normalizeCropRect([2000, 2000, 3000, 3000], 1000, 800))
                .toThrow(InvalidParamsError);
        });

        it('throws InvalidParamsError for a zero-area region', () => {
            expect(() => normalizeCropRect([50, 50, 50, 50], 1000, 800))
                .toThrow(InvalidParamsError);
        });
    });

    describe('bytesToBase64', () => {
        // Round-trip against Node/Bun's Buffer encoder (the known-good
        // reference) across byte lengths ≡ 0, 1, 2 mod 3 so the RFC 4648
        // padding branches (`=`, `==`, none) are all exercised. This is the
        // first direct coverage of bytesToBase64 — the handler tests inject a
        // cropImage stub, so the real encoder was previously unreached.
        function ref(bytes: Uint8Array): string {
            return Buffer.from(bytes).toString('base64');
        }

        it('encodes the empty array to the empty string', () => {
            const bytes = new Uint8Array([]);
            expect(bytesToBase64(bytes)).toBe('');
            expect(bytesToBase64(bytes)).toBe(ref(bytes));
        });

        it('matches Buffer for length ≡ 1 mod 3 (two pad chars)', () => {
            const bytes = new Uint8Array([0x4D]); // "M" → "TQ=="
            expect(bytesToBase64(bytes)).toBe(ref(bytes));
            expect(bytesToBase64(bytes).endsWith('==')).toBe(true);
        });

        it('matches Buffer for length ≡ 2 mod 3 (one pad char)', () => {
            const bytes = new Uint8Array([0x4D, 0x61]); // "Ma" → "TWE="
            expect(bytesToBase64(bytes)).toBe(ref(bytes));
            expect(bytesToBase64(bytes).endsWith('=')).toBe(true);
            expect(bytesToBase64(bytes).endsWith('==')).toBe(false);
        });

        it('matches Buffer for length ≡ 0 mod 3 (no padding)', () => {
            const bytes = new Uint8Array([0x4D, 0x61, 0x6E]); // "Man" → "TWFu"
            expect(bytesToBase64(bytes)).toBe(ref(bytes));
            expect(bytesToBase64(bytes).includes('=')).toBe(false);
        });

        it('matches Buffer across a longer mixed-byte buffer incl. high bytes', () => {
            // Exercises the high bit (0x80+) bytes that stress the masks/shifts.
            const bytes = new Uint8Array([0x00, 0x01, 0x7F, 0x80, 0xFE, 0xFF, 0xA5, 0x10, 0x3C, 0xC3, 0x99]);
            expect(bytesToBase64(bytes)).toBe(ref(bytes));
        });

        it('round-trips large input, across chunk boundaries and every padding residue', () => {
            // Several megabytes, as a screenshot is: a multiple of the chunk size,
            // one byte either side of it, and an odd size well past it.
            const chunk = 3 * 8192;
            for(const n of [chunk, chunk - 1, chunk + 1, chunk + 2, (3 * chunk) + 1, 5_000_003]) {
                const bytes = new Uint8Array(n);
                for(let i = 0; i < n; i += 1) {
                    bytes[i] = (i * 31 + Math.floor(i / 256)) % 256;
                }
                const encoded = bytesToBase64(bytes);
                expect(encoded.length).toBe(Math.ceil(n / 3) * 4);
                expect(encoded === ref(bytes)).toBe(true);
                expect(new Uint8Array(Buffer.from(encoded, 'base64')).every((b, i) => b === bytes[i])).toBe(true);
            }
        });

        it('matches Buffer for every length 0..32 of a deterministic ramp', () => {
            // Sweep all three padding residues many times over so a regression
            // in any branch (shift, mask, or pad selection) is caught.
            for(let n = 0; n <= 32; n += 1) {
                const bytes = new Uint8Array(n);
                for(let i = 0; i < n; i += 1) {
                    bytes[i] = (i * 37 + 11) % 256;
                }
                expect(bytesToBase64(bytes)).toBe(ref(bytes));
            }
        });
    });

    it('throws InvalidParamsError for unknown action', async () => {
        const browser = makeBrowser();
        const handler = buildComputerHandler({ browser, refHwm });
        await expect(handler({ action: 'bogus', tabId: 1 }))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws TabNotFoundError when the screenshot target is missing', async () => {
        const browser = makeBrowser({ tabs: [{ id: 5, windowId: 50 }] });
        const handler = buildComputerHandler({ browser, refHwm });
        await expect(handler({ action: 'screenshot', tabId: 99 }))
            .rejects.toBeInstanceOf(TabNotFoundError);
    });

    describe('resolveOnly + skipActivate: Safari-style tab-not-found detection', () => {
        // The old message-match (/no tab with id/i) was a Chrome-ism. On real
        // Safari, tabs.get(unknownId) rejects with a DIFFERENT message (e.g.
        // "Extension does not have access to this frame") or resolves to
        // undefined. These tests reproduce both failure forms and assert the
        // contract: unknown tabId must surface as TabNotFoundError (→ wire
        // `tab_not_found`), not a silent best-effort resize.

        it('rejects with TabNotFoundError when tabs.get rejects with a Safari-style message', async () => {
            // Case (a): tabs.get rejects but the error message does NOT match
            // the old Chrome-ism /no tab with id/i.  Before the fix this was
            // swallowed and Swift silently resized the front window.
            const safariStyleError = new Error('Extension does not have access to this frame');
            const browser = makeBrowser({
                tabs: [],  // no tabs; we override tabs.get below
            });
            // Override tabs.get to reject with the Safari message.
            (browser.tabs as Record<string, unknown>).get = (_tabId: number) =>
                Promise.reject(safariStyleError);

            const handler = buildComputerHandler({ browser, refHwm });
            await expect(handler({
                action:        'hover',
                tabId:         999_999,
                coordinate:    [0, 0],
                _resolveOnly:  true,
                _skipActivate: true,
            })).rejects.toBeInstanceOf(TabNotFoundError);
        });

        it('rejects with TabNotFoundError when tabs.get resolves to undefined (polyfill absent-tab form)', async () => {
            // Case (b): some polyfills resolve to undefined rather than reject
            // for an unknown tabId.  Must also surface as TabNotFoundError.
            const browser = makeBrowser({ tabs: [] });
            (browser.tabs as Record<string, unknown>).get = (_tabId: number) =>
                Promise.resolve(undefined);

            const handler = buildComputerHandler({ browser, refHwm });
            await expect(handler({
                action:        'hover',
                tabId:         999_999,
                coordinate:    [0, 0],
                _resolveOnly:  true,
                _skipActivate: true,
            })).rejects.toBeInstanceOf(TabNotFoundError);
        });

        it('resolves successfully when the tab exists but has no URL (about:blank best-effort path preserved)', async () => {
            // Preservation test: a real tab with url undefined or empty string
            // MUST NOT throw.  The dispatcher still gets a result and can
            // proceed (windowMatchURL will simply be absent).
            const browser = makeBrowser({
                tabs: [{ id: 42, windowId: 200 }],  // url intentionally absent
            });

            const handler = buildComputerHandler({ browser, refHwm });
            const result = await handler({
                action:        'hover',
                tabId:         42,
                coordinate:    [0, 0],
                _resolveOnly:  true,
                _skipActivate: true,
            });
            expect(result.action).toBe('hover');
            expect(result.clicked).toBe(true);
            // windowMatchURL must be absent — best-effort about:blank branch.
            expect(result.windowMatchURL).toBeUndefined();
        });

        it('reports the requested tab\'s window id (resize_window returns it as windowId)', async () => {
            const browser = makeBrowser({
                tabs: [{ id: 42, windowId: 200, url: 'https://example.test/page' }],
            });

            const handler = buildComputerHandler({ browser, refHwm });
            const result = await handler({
                action:        'hover',
                tabId:         42,
                _resolveOnly:  true,
                _skipActivate: true,
            });
            expect(result.windowId).toBe(200);
            expect(result.windowMatchURL).toBe('https://example.test/page');
        });
    });

    describe('findTabsUpdate binding (Safari WebExtension this-binding fix)', () => {
        // Safari WebExtension API methods lose their `this` binding when extracted
        // from their host object. `findTabsUpdate` must return `t.update.bind(t)`
        // so the call in `doResolveOnly` doesn't throw when invoked detached.
        // This test uses a fake `tabs` host whose `update` method throws when
        // called with a detached `this` (not the original `tabs` object).

        it('calls tabs.update with correct this binding via _resolveOnly path', async () => {
            // Track calls and validate `this`
            const tabsUpdateCalls: { tabId: number, thisIsCorrect: boolean }[] = [];

            // Build a browser that adds a `tabs.update` method which records
            // whether `this` is the `tabs` object (i.e., binding was preserved).
            const base = makeBrowser({
                executeScriptStub: () => ({ found: true, x: 5, y: 10, visible: true, counter: 1 }),
            });

            // Augment the base browser with a this-sensitive tabs.update.
            // We define it as a regular function (not arrow) so `this` reflects
            // the actual receiver at call time.
            // boundary cast: extend FakeBrowser tabs shape at runtime for the binding test
            const augmented = base as typeof base & {
                tabs: typeof base.tabs & {
                    update: (tabId: number, props: { active?: boolean }) => Promise<unknown>
                }
            };
            (augmented.tabs as Record<string, unknown>).update = function(this: unknown, tabId: number) {
                tabsUpdateCalls.push({ tabId, thisIsCorrect: this === augmented.tabs });
                return Promise.resolve({});
            };

            const handler = buildComputerHandler({ browser: augmented, refHwm });
            await handler({
                action:       'left_click',
                tabId:        1,
                ref:          'ref_1',
                _resolveOnly: true,
            });

            expect(tabsUpdateCalls).toHaveLength(1);
            expect(tabsUpdateCalls[0]?.tabId).toBe(1);
            // The binding fix: `this` inside `update` must be the `tabs` object.
            // Before the fix, `this` would be `undefined` (strict mode) or `global`.
            expect(tabsUpdateCalls[0]?.thisIsCorrect).toBe(true);
        });
    });

    describe('missing tab, Safari-worded rejections (the shared existence probe, never a message match)', () => {
        const openTab = (): { id: number, windowId: number, url: string }[] => [{ id: 42, windowId: 200, url: 'https://x.test/' }];

        it('an executeScript rejection for a missing tab is TabNotFoundError naming computer.<action>', async () => {
            const browser = makeBrowser({
                tabs:              [],
                executeScriptStub: (call) => {
                    throw missingTabError(call.tabId);
                },
            });
            const err = await buildComputerHandler({ browser, refHwm })({ action: 'hover', tabId: 7, coordinate: [1, 1] }).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(TabNotFoundError);
            expect((err as TabNotFoundError).message).toBe('computer.hover: tab 7 not found');
        });

        it('an executeScript rejection for a tab that still exists is internal_error, quoting it', async () => {
            const rejection = new Error('Extension context invalidated');
            const browser = makeBrowser({
                tabs:              openTab(),
                executeScriptStub: () => {
                    throw rejection;
                },
            });
            const err = await buildComputerHandler({ browser, refHwm })({ action: 'hover', tabId: 42, coordinate: [1, 1] }).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(InternalError);
            expect((err as InternalError).message).toContain('(Extension context invalidated)');
        });

        it('_resolveOnly: a tabs.update rejection for a vanished tab is TabNotFoundError', async () => {
            const tabs = openTab();
            const browser = makeBrowser({ tabs, executeScriptStub: () => ({ found: true, x: 5, y: 10, visible: true, counter: 1 }) });
            (browser.tabs as Record<string, unknown>).update = (tabId: number) => {
                tabs.length = 0;
                return Promise.reject(missingTabError(tabId));
            };
            const err = await buildComputerHandler({ browser, refHwm })({ action: 'left_click', tabId: 42, ref: 'ref_1', _resolveOnly: true }).catch((e: unknown) => e);
            expect(err).toBeInstanceOf(TabNotFoundError);
        });

        it('_resolveOnly: a tabs.update rejection for a tab that still exists is non-fatal', async () => {
            const browser = makeBrowser({ tabs: openTab(), executeScriptStub: () => ({ found: true, x: 5, y: 10, visible: true, counter: 1 }) });
            (browser.tabs as Record<string, unknown>).update = () => Promise.reject(new Error('Safari is not focused'));
            const result = await buildComputerHandler({ browser, refHwm })({ action: 'left_click', tabId: 42, ref: 'ref_1', _resolveOnly: true });
            expect(result.action).toBe('left_click');
        });
    });
});
