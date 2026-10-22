import { describe, expect, it } from 'bun:test';
import { isolateRefMap } from '../../helpers/ref-map';
import { InvalidParamsError, InvalidRefError, NotSupportedError, RefStaleError, RefUnknownError, TabNotFoundError } from '@/errors';
import { buildComputerHandler, bytesToBase64, normalizeCropRect, scaleRegionByDpr } from '@/extension/capture';
import { refMap, resetRefMapForTesting } from '@/extension/dom';

isolateRefMap();

// MCP UUID used by the test handler context — must match the scope used when
// pre-allocating refs in the ref-map so that resolve() finds them.
const MCP_A   = 'test-mcp-a';
const TEST_CTX = { mcpUuid: MCP_A };

interface ExecuteScriptCall {
    tabId:  number
    args:   unknown[]
    fnName: string
    /**
     * Cluster-1: ref-bearing handlers must request the ISOLATED world so
     * the page-world helper can look up `inj_<N>` keys in
     * `__csc_ref_registry__v1`. Captured here so tests can assert the
     * routing decision.
     */
    world?: 'MAIN' | 'ISOLATED'
}

interface FakeBrowserOpts {
    tabs?:              { id: number, windowId: number, url?: string }[]
    executeScriptStub?: (call: ExecuteScriptCall) => unknown
    capturedDataUrl?:   string
}

interface ScriptingFrameResult<T> { result?: T, error?: unknown }

interface FakeBrowser {
    tabs: {
        get:               (tabId: number) => Promise<{ windowId?: number, url?: string }>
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
                    return Promise.reject(new Error(`No tab with id: ${tabId.toString()}`));
                }
                return Promise.resolve({ windowId: tab.windowId, url: tab.url });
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
        const handler = buildComputerHandler({ browser, refMap });
        const result = await handler({ action: 'screenshot', tabId: 1 }, TEST_CTX);
        expect(result.action).toBe('screenshot');
        expect(result.format).toBe('png');
        expect(result.dataUrl).toBe('data:image/png;base64,AAA');
        expect(result.imageId).toMatch(/^img_/);
    });

    it('wait resolves after the requested duration (capped at 10s)', async () => {
        const browser = makeBrowser();
        let scheduledMs = -1;
        const setTimeoutStub = (cb: () => void, ms: number): unknown => {
            scheduledMs = ms;
            cb();
            return 0;
        };
        const handler = buildComputerHandler({ browser, refMap, setTimeout: setTimeoutStub });
        const result = await handler({ action: 'wait', tabId: 1, duration: 0.5 }, TEST_CTX);
        expect(scheduledMs).toBe(500);
        expect(result.waitedMs).toBe(500);
        const capped = await handler({ action: 'wait', tabId: 1, duration: 30 }, TEST_CTX);
        expect(scheduledMs).toBe(10_000);
        expect(capped.waitedMs).toBe(10_000);
    });

    it('scroll injects scrollInjected with the resolved direction', async () => {
        const browser = makeBrowser({
            executeScriptStub: () => ({ scrolledX: 0, scrolledY: 300 }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        const result = await handler({
            action:           'scroll',
            tabId:            1,
            scroll_direction: 'down',
            scroll_amount:    3,
        }, TEST_CTX);
        expect(result.scrolledY).toBe(300);
        expect(browser.executeCalls).toHaveLength(1);
    });

    it('scroll_to resolves the ref via the ref-map and runs in ISOLATED (cluster 1)', async () => {
        resetRefMapForTesting();
        // RefMap.selector stores the ISOLATED registry key (`inj_<N>`) —
        // field name predates the b1929ec move into ISOLATED.
        const entry = refMap.allocate(1, MCP_A, 'inj_0');
        const browser = makeBrowser({
            executeScriptStub: () => ({ scrolled: true }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        const result = await handler({ action: 'scroll_to', tabId: 1, ref: entry.refId }, TEST_CTX);
        expect(result.scrolled).toBe(true);
        // Cluster-1: ref-bearing path runs in ISOLATED so the registry
        // lookup hits `__csc_ref_registry__v1`.
        expect(browser.executeCalls[0]?.world).toBe('ISOLATED');
        // Args[0] is the InjectedScrollToArgs payload; the registry
        // key is forwarded as `refKey`, not the legacy `selector`.
        const [injectedArgs] = browser.executeCalls[0]?.args as [{ refKey: string }];
        expect(injectedArgs.refKey).toBe('inj_0');
    });

    it('scroll_to throws RefUnknownError when the ref is not in the ref-map (L-02)', async () => {
        // L-02: split the old single `InvalidRefError` umbrella into
        // `RefUnknownError` (well-formed id not in the RefMap) and
        // `RefStaleError` (entry existed but DOM moved). This case is the
        // former — well-formed (`ref_<digits>`), survives `validateRefId`,
        // but the per-(tab, mcp) scope has no record of it.
        resetRefMapForTesting();
        const browser = makeBrowser();
        const handler = buildComputerHandler({ browser, refMap });
        await expect(handler({ action: 'scroll_to', tabId: 1, ref: 'ref_999' }, TEST_CTX))
            .rejects.toBeInstanceOf(RefUnknownError);
        // Injection must NOT have fired when the ref didn't resolve.
        expect(browser.executeCalls).toHaveLength(0);
    });

    it('scroll_to throws RefStaleError when the page reports the ref no longer resolves (L-02)', async () => {
        // L-02: the RefMap had the entry but the ISOLATED registry
        // lookup returned nothing — the page rerendered between
        // `read_page`/`find` and this call.
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_5');
        const browser = makeBrowser({
            executeScriptStub: () => ({ scrolled: false, reason: 'ref-stale' }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        await expect(handler({ action: 'scroll_to', tabId: 1, ref: entry.refId }, TEST_CTX))
            .rejects.toBeInstanceOf(RefStaleError);
    });

    it('hover with coordinate dispatches synthetic events (MAIN world — no registry needed)', async () => {
        // Coordinate-only path uses `elementFromPoint` in the page world;
        // there's no `inj_<N>` to resolve, so the call stays in MAIN
        // where pre-cluster-1 it always ran. The ISOLATED routing is
        // reserved for the ref-bearing path.
        const browser = makeBrowser({
            executeScriptStub: () => ({ hovered: true }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        const result = await handler({ action: 'hover', tabId: 1, coordinate: [10, 20] }, TEST_CTX);
        expect(result.hovered).toBe(true);
        expect(browser.executeCalls[0]?.world).toBe('MAIN');
    });

    it('hover with ref runs in ISOLATED and forwards refKey (cluster 1)', async () => {
        // Counterpart of the coordinate-path test above: ref-based hover
        // MUST run in ISOLATED so `__csc_ref_registry__v1` is reachable.
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_hov');
        const browser = makeBrowser({
            executeScriptStub: () => ({ hovered: true }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        const result = await handler({ action: 'hover', tabId: 1, ref: entry.refId }, TEST_CTX);
        expect(result.hovered).toBe(true);
        expect(browser.executeCalls[0]?.world).toBe('ISOLATED');
        const [injectedArgs] = browser.executeCalls[0]?.args as [{ refKey?: string }];
        expect(injectedArgs.refKey).toBe('inj_hov');
    });

    it('hover throws RefUnknownError when the ref is not in the ref-map (L-02)', async () => {
        // L-02: well-formed but no RefMap entry → `RefUnknownError`. `ref_999`
        // matches the `/^ref_\d+$/` allowlist so validateRefId lets it
        // through; the per-tab map then has no record of it.
        resetRefMapForTesting();
        const browser = makeBrowser();
        const handler = buildComputerHandler({ browser, refMap });
        await expect(handler({ action: 'hover', tabId: 1, ref: 'ref_999' }, TEST_CTX))
            .rejects.toBeInstanceOf(RefUnknownError);
        expect(browser.executeCalls).toHaveLength(0);
    });

    it('hover throws RefStaleError when ref is in the map but the registry no longer has it (L-02)', async () => {
        // L-02: RefMap entry existed but ISOLATED registry came back
        // empty (page rerendered) → `RefStaleError`. Note the asymmetry
        // — coordinate-based hover keeps the soft {hovered:false} path
        // because hovering on whitespace is a legitimate query, but a
        // ref earned via read_page should never silently no-op.
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, 'inj_8');
        const browser = makeBrowser({
            executeScriptStub: () => ({ hovered: false, reason: 'ref-stale' }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        await expect(handler({ action: 'hover', tabId: 1, ref: entry.refId }, TEST_CTX))
            .rejects.toBeInstanceOf(RefStaleError);
    });

    it('hover with coordinate keeps the soft {hovered:false} path on element-not-found', async () => {
        // Coordinate-based callers can legitimately hit empty viewport
        // areas; we shouldn't spam them with RefStaleError because there
        // is no ref to invalidate. Confirm the soft return is preserved.
        const browser = makeBrowser({
            executeScriptStub: () => ({ hovered: false, reason: 'element-not-found' }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        const result = await handler({ action: 'hover', tabId: 1, coordinate: [9999, 9999] }, TEST_CTX);
        expect(result.hovered).toBe(false);
        expect(result.reason).toBe('element-not-found');
    });

    it('type returns the method on success', async () => {
        const browser = makeBrowser({
            executeScriptStub: () => ({ typed: true, method: 'execCommand' }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        const result = await handler({ action: 'type', tabId: 1, text: 'hello' }, TEST_CTX);
        expect(result.typed).toBe(true);
        expect(result.method).toBe('execCommand');
    });

    it('type rethrows as NotSupportedError when the page reports failure', async () => {
        const browser = makeBrowser({
            executeScriptStub: () => ({ typed: false, reason: 'unsupported-active-element' }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        await expect(handler({ action: 'type', tabId: 1, text: 'x' }, TEST_CTX))
            .rejects.toBeInstanceOf(NotSupportedError);
    });

    it('key throws NotSupportedError citing P11', async () => {
        const browser = makeBrowser();
        const handler = buildComputerHandler({ browser, refMap });
        await expect(handler({ action: 'key', tabId: 1, text: 'a' }, TEST_CTX))
            .rejects.toBeInstanceOf(NotSupportedError);
    });

    it('left_click with coordinate dispatches coordinateClickInjected (no ref needed)', async () => {
        // Mouse actions are now handled entirely in JS via synthetic DOM events.
        // A coordinate-only left_click hits coordinateClickInjected which uses
        // document.elementFromPoint — no ref required.
        const browser = makeBrowser({
            executeScriptStub: () => ({ clicked: true, visible: true }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        const result = await handler({ action: 'left_click', tabId: 1, coordinate: [10, 20] }, TEST_CTX);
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
        const handler = buildComputerHandler({ browser, refMap });
        await expect(handler({ action: 'left_click', tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    describe('ref-based clicks', () => {
        // Each click variant resolves a ref via the ref-map, injects
        // clickInjected into the page world, and echoes the resolved
        // viewport-center coordinate back to the caller.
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
                resetRefMapForTesting();
                // RefMap.selector stores the ISOLATED registry key (`inj_<N>`)
                // — the cross-world bridge looks the element up via
                // `__csc_ref_registry__v1.idToRef`, not via querySelector.
                const entry = refMap.allocate(1, MCP_A, 'inj_4');
                const browser = makeBrowser({
                    executeScriptStub: () => ({ clicked: true, coordinate: [42, 99] }),
                });
                const handler = buildComputerHandler({ browser, refMap });
                const result = await handler({ action, tabId: 1, ref: entry.refId }, TEST_CTX);
                expect(result.action).toBe(action);
                expect(result.clicked).toBe(true);
                expect(result.ref).toBe(entry.refId);
                expect(result.coordinate).toEqual([42, 99]);
                expect(browser.executeCalls).toHaveLength(1);
                const [call] = browser.executeCalls as [ExecuteScriptCall];
                expect(call.fnName).toBe('clickInjected');
                // Args[0] is the InjectedClickArgs payload; verify the
                // registry key was resolved via the per-tab RefMap and
                // the kind discriminator matches the action.
                const [injectedArgs] = call.args as [{ kind: string, refKey: string }];
                expect(injectedArgs.refKey).toBe('inj_4');
                expect(injectedArgs.kind).toBe(kind);
                // Cluster-1 cross-world bridge: ref-bearing click MUST
                // run in ISOLATED so the registry lookup hits the
                // extension's content-script `__csc_ref_registry__v1`,
                // not the page's main world (which has no visibility).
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
            resetRefMapForTesting();
            const entry = refMap.allocate(1, MCP_A, 'inj_btn2');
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
                }),
            });
            const handler = buildComputerHandler({ browser, refMap });
            const result = await handler({ action: 'left_click', tabId: 1, ref: entry.refId }, TEST_CTX);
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
            resetRefMapForTesting();
            const entry = refMap.allocate(1, MCP_A, 'inj_btn3');
            const browser = makeBrowser({
                executeScriptStub: () => ({ clicked: true, coordinate: [1, 2] }),
            });
            const handler = buildComputerHandler({ browser, refMap });
            const result = await handler({ action: 'left_click', tabId: 1, ref: entry.refId }, TEST_CTX);
            expect(result.defaults).toBeUndefined();
        });

        it('throws RefUnknownError when the ref is not in the ref-map (L-02)', async () => {
            resetRefMapForTesting();
            const browser = makeBrowser();
            const handler = buildComputerHandler({ browser, refMap });
            // `ref_999` is well-formed (passes validateRefId) but absent
            // from the empty RefMap → RefUnknownError.
            await expect(handler({ action: 'left_click', tabId: 1, ref: 'ref_999' }, TEST_CTX))
                .rejects.toBeInstanceOf(RefUnknownError);
            // The injected script must NOT have been called when the ref
            // resolution failed up front.
            expect(browser.executeCalls).toHaveLength(0);
        });

        describe('_resolveOnly (dispatcher-internal ref resolution)', () => {
            // When the Swift dispatcher needs to click a ref-based target
            // via CGEvent, it issues an internal `_resolveOnly: true` flag
            // so the JS handler returns the rect-center coordinate WITHOUT
            // dispatching synthetic events. Swift then converts the
            // viewport coordinate to a screen point and synthesizes a real
            // CGEvent click via `CGEvent.postToPid` — no double-fire.

            it('returns rect-center coordinate without dispatching synthetic events', async () => {
                resetRefMapForTesting();
                const entry = refMap.allocate(1, MCP_A, 'inj_resolve');
                let injectedName = '';
                const browser = makeBrowser({
                    executeScriptStub: (call) => {
                        injectedName = call.fnName;
                        // Resolve-only injection returns the geometry, not
                        // a synthetic-click outcome. Mirror what
                        // `refCoordinateInjected` produces in production.
                        return { found: true, x: 42, y: 99, visible: true };
                    },
                });
                const handler = buildComputerHandler({ browser, refMap });
                const result = await handler({
                    action:       'left_click',
                    tabId:        1,
                    ref:          entry.refId,
                    _resolveOnly: true,
                }, TEST_CTX);
                expect(result.clicked).toBe(true);
                expect(result.coordinate).toEqual([42, 99]);
                expect(result.ref).toBe(entry.refId);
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
                resetRefMapForTesting();
                const entry = refMap.allocate(1, MCP_A, 'inj_screen');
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
                    }),
                });
                const handler = buildComputerHandler({ browser, refMap });
                const result = await handler({
                    action:       'left_click',
                    tabId:        1,
                    ref:          entry.refId,
                    _resolveOnly: true,
                }, TEST_CTX);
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
                resetRefMapForTesting();
                const browser = makeBrowser({
                    executeScriptStub: () => ({
                        // windowScreenOriginInjected returns viewport origin
                        // (already chrome-offset: screenY + outerHeight - innerHeight).
                        found:   true,
                        screenX: 0,   // viewport left = outer left (no left chrome)
                        screenY: 91,  // viewport top  = 39 + (1290 - 1238) = 91
                    }),
                });
                const handler = buildComputerHandler({ browser, refMap });
                const result = await handler({
                    action:       'left_click',
                    tabId:        1,
                    coordinate:   [996, 613],
                    _resolveOnly: true,
                }, TEST_CTX);
                // screenCoordinate = (0 + 996, 91 + 613) = (996, 704)
                expect(result.screenCoordinate).toEqual([996, 704]);
            });

            it('coordinate resolve without chrome: screenCoordinate = viewportOrigin + coord (zero inset)', async () => {
                // Variant: window with no browser chrome inset (e.g. a test
                // browser or a future chromeless window mode). outerHeight ==
                // innerHeight, so the viewport Y-origin equals screenY exactly.
                resetRefMapForTesting();
                const browser = makeBrowser({
                    executeScriptStub: () => ({
                        found:   true,
                        screenX: 100,
                        screenY: 50,  // no chrome: outerHeight == innerHeight
                    }),
                });
                const handler = buildComputerHandler({ browser, refMap });
                const result = await handler({
                    action:       'left_click',
                    tabId:        1,
                    coordinate:   [200, 300],
                    _resolveOnly: true,
                }, TEST_CTX);
                expect(result.screenCoordinate).toEqual([300, 350]);
            });

            it('drag resolve: screenCoordinate + screenEndCoordinate use viewportOrigin', async () => {
                // For left_click_drag, both endpoints use the same viewport
                // origin (same window). `coordinate` is passed as the
                // start point in the resolveOnly call; `start_coordinate`
                // is the end point. Both must have the chrome offset applied.
                resetRefMapForTesting();
                const browser = makeBrowser({
                    executeScriptStub: () => ({
                        found:   true,
                        screenX: 0,
                        screenY: 91,
                    }),
                });
                const handler = buildComputerHandler({ browser, refMap });
                const result = await handler({
                    action:           'left_click_drag',
                    tabId:            1,
                    coordinate:       [100, 200],
                    start_coordinate: [50, 100],
                    _resolveOnly:     true,
                }, TEST_CTX);
                expect(result.screenCoordinate).toEqual([100, 291]);    // 0+100, 91+200
                expect(result.screenEndCoordinate).toEqual([50, 191]); // 0+50,  91+100
            });

            it('throws RefStaleError when resolve-only returns found:false (L-02)', async () => {
                // L-02: RefMap had the entry but the ISOLATED registry
                // lookup came back empty → `ref_stale`.
                resetRefMapForTesting();
                const entry = refMap.allocate(1, MCP_A, 'inj_gone');
                const browser = makeBrowser({
                    executeScriptStub: () => ({ found: false, reason: 'ref-stale' }),
                });
                const handler = buildComputerHandler({ browser, refMap });
                await expect(handler({
                    action:       'left_click',
                    tabId:        1,
                    ref:          entry.refId,
                    _resolveOnly: true,
                }, TEST_CTX)).rejects.toBeInstanceOf(RefStaleError);
            });

            it('throws RefUnknownError when resolve-only ref is missing from the map (L-02)', async () => {
                // L-02: no RefMap entry → `ref_unknown`.
                resetRefMapForTesting();
                const browser = makeBrowser();
                const handler = buildComputerHandler({ browser, refMap });
                await expect(handler({
                    action:       'left_click',
                    tabId:        1,
                    ref:          'ref_404',
                    _resolveOnly: true,
                }, TEST_CTX)).rejects.toBeInstanceOf(RefUnknownError);
                // No script call should have happened — we fail at
                // ref-map resolution before injection.
                expect(browser.executeCalls).toHaveLength(0);
            });
        });

        it('throws RefStaleError when the page reports the ref no longer resolves (L-02)', async () => {
            // L-02: ref was in the RefMap but the ISOLATED registry lookup
            // came back empty — the page rerendered between read_page and
            // this call. The injected click returns clicked:false with
            // `reason:'ref-stale'`, and the handler escalates to
            // `RefStaleError` so the model can re-read.
            resetRefMapForTesting();
            const entry = refMap.allocate(1, MCP_A, 'inj_gone2');
            const browser = makeBrowser({
                executeScriptStub: () => ({ clicked: false, reason: 'ref-stale' }),
            });
            const handler = buildComputerHandler({ browser, refMap });
            await expect(handler({ action: 'left_click', tabId: 1, ref: entry.refId }, TEST_CTX))
                .rejects.toBeInstanceOf(RefStaleError);
        });

        it('left_click_drag with a ref endpoint is rejected as InvalidParamsError (v1 narrowing)', async () => {
            resetRefMapForTesting();
            const browser = makeBrowser();
            const handler = buildComputerHandler({ browser, refMap });
            await expect(handler({ action: 'left_click_drag', tabId: 1, ref: 'ref_1' }, TEST_CTX))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('rejects ref that does not match the allowlist (selector-injection guard)', async () => {
            // CSS-selector-injection payload: would close the
            // `[data-claude-ref="..."]` attribute selector in clickInjected
            // / scrollToInjected / hoverInjected. validateRefId must reject
            // at parseParams before the ref ever reaches refMap.resolve or
            // executeScript.
            resetRefMapForTesting();
            const browser = makeBrowser();
            const handler = buildComputerHandler({ browser, refMap });
            for(const action of ['left_click', 'right_click', 'double_click', 'triple_click', 'scroll_to', 'hover'] as const) {
                await expect(handler({ action, tabId: 1, ref: 'x"],*[id="' }, TEST_CTX))
                    .rejects.toBeInstanceOf(InvalidRefError);
                await expect(handler({ action, tabId: 1, ref: 'ref_abc' }, TEST_CTX))
                    .rejects.toBeInstanceOf(InvalidRefError);
                await expect(handler({ action, tabId: 1, ref: '' }, TEST_CTX))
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
            const handler = buildComputerHandler({ browser, refMap, cropImage });
            const result = await handler({ action: 'zoom', tabId: 1, region: [10, 20, 110, 220] }, TEST_CTX);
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
            const handler = buildComputerHandler({ browser, refMap, cropImage });
            const result = await handler({ action: 'zoom', tabId: 1, region: [0, 0, 10, 10], save_to_disk: true }, TEST_CTX);
            expect(result.saveToDiskRequested).toBe(true);
        });

        it('scales the region by the tab devicePixelRatio before cropping (Retina bug fix)', async () => {
            // The HIGH-severity zoom bug: captureVisibleTab returns a
            // DEVICE-pixel PNG but `region` is in CSS/viewport pixels. On a 2×
            // Retina display the crop must be scaled up by devicePixelRatio so
            // it grabs the correct area at the correct size. The handler reads
            // the tab's DPR via a page-world injection (devicePixelRatioInjected)
            // and scales the region before handing it to the crop seam.
            let cropRegion: readonly [number, number, number, number] | undefined;
            const browser = makeBrowser({
                capturedDataUrl:   'data:image/png;base64,AAA',
                // The only executeScript call on the zoom path is the DPR read;
                // return a Retina ratio so the region gets doubled.
                executeScriptStub: call => (call.fnName === 'devicePixelRatioInjected' ? { dpr: 2 } : { ok: true }),
            });
            const cropImage = async (_dataUrl: string, region: readonly [number, number, number, number]): Promise<{ dataUrl: string }> => {
                cropRegion = region;
                return { dataUrl: 'cropped' };
            };
            const handler = buildComputerHandler({ browser, refMap, cropImage });
            const result = await handler({ action: 'zoom', tabId: 1, region: [10, 20, 110, 220] }, TEST_CTX);
            // Crop seam receives the DEVICE-pixel region (each coord ×2).
            expect(cropRegion).toEqual([20, 40, 220, 440]);
            // …but the wire response echoes the ORIGINAL CSS region so callers
            // can correlate the crop back to the viewport coords they asked for.
            expect(result.region).toEqual([10, 20, 110, 220]);
        });

        it('falls back to dpr=1 (no scaling) when the DPR read returns no usable value', async () => {
            // Guard: a page world that doesn't expose devicePixelRatio (or a
            // failed injection) must NOT throw — it falls back to dpr=1, which
            // reproduces the historical pre-fix behaviour (region passed
            // through unscaled). Here the stub omits `dpr` entirely.
            let cropRegion: readonly [number, number, number, number] | undefined;
            const browser = makeBrowser({
                capturedDataUrl:   'data:image/png;base64,AAA',
                executeScriptStub: () => ({ ok: true }),
            });
            const cropImage = async (_dataUrl: string, region: readonly [number, number, number, number]): Promise<{ dataUrl: string }> => {
                cropRegion = region;
                return { dataUrl: 'cropped' };
            };
            const handler = buildComputerHandler({ browser, refMap, cropImage });
            await handler({ action: 'zoom', tabId: 1, region: [5, 6, 105, 206] }, TEST_CTX);
            // dpr=1 fallback → region unchanged.
            expect(cropRegion).toEqual([5, 6, 105, 206]);
        });

        it('requires region', async () => {
            const browser = makeBrowser();
            const handler = buildComputerHandler({ browser, refMap });
            await expect(handler({ action: 'zoom', tabId: 1 }, TEST_CTX))
                .rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('maps a missing tab to TabNotFoundError', async () => {
            const browser = makeBrowser({ tabs: [{ id: 5, windowId: 50 }] });
            const cropImage = async (_dataUrl: string, _region: readonly [number, number, number, number]): Promise<{ dataUrl: string }> =>
                ({ dataUrl: 'cropped' });
            const handler = buildComputerHandler({ browser, refMap, cropImage });
            await expect(handler({ action: 'zoom', tabId: 99, region: [0, 0, 10, 10] }, TEST_CTX))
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

    describe('scaleRegionByDpr', () => {
        it('is a no-op at dpr=1 (pre-fix behaviour preserved)', () => {
            expect(scaleRegionByDpr([10, 20, 110, 220], 1))
                .toEqual([10, 20, 110, 220]);
        });

        it('doubles every coordinate at the 2× Retina ratio', () => {
            // The exact bug: a CSS region must map to a device-pixel region
            // on a 2× display. (10,20)-(110,220) CSS → (20,40)-(220,440) device.
            expect(scaleRegionByDpr([10, 20, 110, 220], 2))
                .toEqual([20, 40, 220, 440]);
        });

        it('handles a fractional ratio (e.g. 1.5× external display)', () => {
            expect(scaleRegionByDpr([0, 0, 100, 200], 1.5))
                .toEqual([0, 0, 150, 300]);
        });

        it('preserves an inverted region (normalizeCropRect sorts later)', () => {
            // scaleRegionByDpr is pure multiply; it does not normalize order.
            expect(scaleRegionByDpr([110, 220, 10, 20], 2))
                .toEqual([220, 440, 20, 40]);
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
        const handler = buildComputerHandler({ browser, refMap });
        await expect(handler({ action: 'bogus', tabId: 1 }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidParamsError);
    });

    it('throws TabNotFoundError when the screenshot target is missing', async () => {
        const browser = makeBrowser({ tabs: [{ id: 5, windowId: 50 }] });
        const handler = buildComputerHandler({ browser, refMap });
        await expect(handler({ action: 'screenshot', tabId: 99 }, TEST_CTX))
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

            const handler = buildComputerHandler({ browser, refMap });
            await expect(handler({
                action:        'hover',
                tabId:         999_999,
                coordinate:    [0, 0],
                _resolveOnly:  true,
                _skipActivate: true,
            }, TEST_CTX)).rejects.toBeInstanceOf(TabNotFoundError);
        });

        it('rejects with TabNotFoundError when tabs.get resolves to undefined (polyfill absent-tab form)', async () => {
            // Case (b): some polyfills resolve to undefined rather than reject
            // for an unknown tabId.  Must also surface as TabNotFoundError.
            const browser = makeBrowser({ tabs: [] });
            (browser.tabs as Record<string, unknown>).get = (_tabId: number) =>
                Promise.resolve(undefined);

            const handler = buildComputerHandler({ browser, refMap });
            await expect(handler({
                action:        'hover',
                tabId:         999_999,
                coordinate:    [0, 0],
                _resolveOnly:  true,
                _skipActivate: true,
            }, TEST_CTX)).rejects.toBeInstanceOf(TabNotFoundError);
        });

        it('resolves successfully when the tab exists but has no URL (about:blank best-effort path preserved)', async () => {
            // Preservation test: a real tab with url undefined or empty string
            // MUST NOT throw.  The dispatcher still gets a result and can
            // proceed (windowMatchURL will simply be absent).
            const browser = makeBrowser({
                tabs: [{ id: 42, windowId: 200 }],  // url intentionally absent
            });

            const handler = buildComputerHandler({ browser, refMap });
            const result = await handler({
                action:        'hover',
                tabId:         42,
                coordinate:    [0, 0],
                _resolveOnly:  true,
                _skipActivate: true,
            }, TEST_CTX);
            expect(result.action).toBe('hover');
            expect(result.clicked).toBe(true);
            // windowMatchURL must be absent — best-effort about:blank branch.
            expect(result.windowMatchURL).toBeUndefined();
        });
    });

    describe('findTabsUpdate binding (Safari WebExtension this-binding fix)', () => {
        // Safari WebExtension API methods lose their `this` binding when extracted
        // from their host object. `findTabsUpdate` must return `t.update.bind(t)`
        // so the call in `doResolveOnly` doesn't throw when invoked detached.
        // This test uses a fake `tabs` host whose `update` method throws when
        // called with a detached `this` (not the original `tabs` object).

        it('calls tabs.update with correct this binding via _resolveOnly path', async () => {
            resetRefMapForTesting();
            const entry = refMap.allocate(1, MCP_A, 'inj_bind_test');

            // Track calls and validate `this`
            const tabsUpdateCalls: { tabId: number, thisIsCorrect: boolean }[] = [];

            // Build a browser that adds a `tabs.update` method which records
            // whether `this` is the `tabs` object (i.e., binding was preserved).
            const base = makeBrowser({
                executeScriptStub: () => ({ found: true, x: 5, y: 10, visible: true }),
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

            const handler = buildComputerHandler({ browser: augmented, refMap });
            await handler({
                action:       'left_click',
                tabId:        1,
                ref:          entry.refId,
                _resolveOnly: true,
            }, TEST_CTX);

            expect(tabsUpdateCalls).toHaveLength(1);
            expect(tabsUpdateCalls[0]?.tabId).toBe(1);
            // The binding fix: `this` inside `update` must be the `tabs` object.
            // Before the fix, `this` would be `undefined` (strict mode) or `global`.
            expect(tabsUpdateCalls[0]?.thisIsCorrect).toBe(true);
        });
    });
});
