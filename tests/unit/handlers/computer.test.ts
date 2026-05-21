import { describe, expect, it } from 'bun:test';
import { InvalidParamsError, InvalidRefError, NotSupportedError, TabNotFoundError } from '@/errors';
import { buildComputerHandler } from '@/extension/capture';
import { refMap, resetRefMapForTesting } from '@/extension/dom';

// MCP UUID used by the test handler context — must match the scope used when
// pre-allocating refs in the ref-map so that resolve() finds them.
const MCP_A   = 'test-mcp-a';
const TEST_CTX = { mcpUuid: MCP_A };

interface ExecuteScriptCall {
    tabId:  number
    args:   unknown[]
    fnName: string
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

    it('scroll_to resolves the ref via the ref-map', async () => {
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="x"]');
        const browser = makeBrowser({
            executeScriptStub: () => ({ scrolled: true }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        const result = await handler({ action: 'scroll_to', tabId: 1, ref: entry.refId }, TEST_CTX);
        expect(result.scrolled).toBe(true);
    });

    it('scroll_to throws InvalidRefError when the ref is not in the ref-map', async () => {
        // Pass #7 unification: `doScrollTo` previously threw
        // `InvalidParamsError` for a missing ref — same code as truly
        // malformed inputs. `doRefClick` already used `InvalidRefError`
        // for this. Now the three ref-accepting paths agree, so the model
        // can react to "your ref is gone, re-issue read_page" via the
        // error code alone.
        resetRefMapForTesting();
        const browser = makeBrowser();
        const handler = buildComputerHandler({ browser, refMap });
        await expect(handler({ action: 'scroll_to', tabId: 1, ref: 'ref_missing' }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidRefError);
        // Injection must NOT have fired when the ref didn't resolve.
        expect(browser.executeCalls).toHaveLength(0);
    });

    it('scroll_to throws InvalidRefError when the page reports element-not-found', async () => {
        // Pass #7: stale-ref escalation. The ref WAS in the map but the
        // injected scrollTo couldn't find the element on the live page
        // (page rerendered between read_page and scroll_to). Mirrors the
        // existing doRefClick behavior so the model gets a single
        // recovery code (re-issue read_page) regardless of which tool
        // detected the staleness.
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="gone"]');
        const browser = makeBrowser({
            executeScriptStub: () => ({ scrolled: false, reason: 'element-not-found' }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        await expect(handler({ action: 'scroll_to', tabId: 1, ref: entry.refId }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidRefError);
    });

    it('hover with coordinate dispatches synthetic events', async () => {
        const browser = makeBrowser({
            executeScriptStub: () => ({ hovered: true }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        const result = await handler({ action: 'hover', tabId: 1, coordinate: [10, 20] }, TEST_CTX);
        expect(result.hovered).toBe(true);
    });

    it('hover throws InvalidRefError when the ref is not in the ref-map', async () => {
        // Pass #7 unification — see scroll_to counterpart above. The
        // missing-ref code is now `InvalidRefError`, not `InvalidParamsError`.
        resetRefMapForTesting();
        const browser = makeBrowser();
        const handler = buildComputerHandler({ browser, refMap });
        await expect(handler({ action: 'hover', tabId: 1, ref: 'ref_missing' }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidRefError);
        expect(browser.executeCalls).toHaveLength(0);
    });

    it('hover throws InvalidRefError when ref is in the map but the page reports element-not-found', async () => {
        // Pass #7: stale-ref escalation for hover, same as scroll_to and
        // ref-clicks. Note the asymmetry — coordinate-based hover keeps
        // the soft {hovered:false} path because hovering on whitespace is
        // a legitimate query, but a ref earned via read_page should never
        // silently no-op.
        resetRefMapForTesting();
        const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="gone"]');
        const browser = makeBrowser({
            executeScriptStub: () => ({ hovered: false, reason: 'element-not-found' }),
        });
        const handler = buildComputerHandler({ browser, refMap });
        await expect(handler({ action: 'hover', tabId: 1, ref: entry.refId }, TEST_CTX))
            .rejects.toBeInstanceOf(InvalidRefError);
    });

    it('hover with coordinate keeps the soft {hovered:false} path on element-not-found', async () => {
        // Coordinate-based callers can legitimately hit empty viewport
        // areas; we shouldn't spam them with InvalidRefError because there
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
                const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="btn-1"]');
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
                // selector was resolved via ref-map (not passed through
                // raw) and the kind discriminator matches the action.
                const [injectedArgs] = call.args as [{ kind: string, selector: string }];
                expect(injectedArgs.selector).toBe('[data-claude-ref="btn-1"]');
                expect(injectedArgs.kind).toBe(kind);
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
            const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="btn-2"]');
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
            const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="btn-3"]');
            const browser = makeBrowser({
                executeScriptStub: () => ({ clicked: true, coordinate: [1, 2] }),
            });
            const handler = buildComputerHandler({ browser, refMap });
            const result = await handler({ action: 'left_click', tabId: 1, ref: entry.refId }, TEST_CTX);
            expect(result.defaults).toBeUndefined();
        });

        it('throws InvalidRefError when the ref is not in the ref-map', async () => {
            resetRefMapForTesting();
            const browser = makeBrowser();
            const handler = buildComputerHandler({ browser, refMap });
            await expect(handler({ action: 'left_click', tabId: 1, ref: 'ref_does_not_exist' }, TEST_CTX))
                .rejects.toBeInstanceOf(InvalidRefError);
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
                const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="btn-resolve"]');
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
                const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="btn-screen"]');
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

            it('throws InvalidRefError when resolve-only returns found:false', async () => {
                resetRefMapForTesting();
                const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="gone"]');
                const browser = makeBrowser({
                    executeScriptStub: () => ({ found: false, reason: 'element-not-found' }),
                });
                const handler = buildComputerHandler({ browser, refMap });
                await expect(handler({
                    action:       'left_click',
                    tabId:        1,
                    ref:          entry.refId,
                    _resolveOnly: true,
                }, TEST_CTX)).rejects.toBeInstanceOf(InvalidRefError);
            });

            it('throws InvalidRefError when resolve-only ref is missing from the map', async () => {
                resetRefMapForTesting();
                const browser = makeBrowser();
                const handler = buildComputerHandler({ browser, refMap });
                await expect(handler({
                    action:       'left_click',
                    tabId:        1,
                    ref:          'ref_404',
                    _resolveOnly: true,
                }, TEST_CTX)).rejects.toBeInstanceOf(InvalidRefError);
                // No script call should have happened — we fail at
                // ref-map resolution before injection.
                expect(browser.executeCalls).toHaveLength(0);
            });
        });

        it('throws InvalidRefError when the page reports element-not-found', async () => {
            resetRefMapForTesting();
            const entry = refMap.allocate(1, MCP_A, '[data-claude-ref="gone"]');
            // Ref exists in the map but the element was removed before
            // we could click it (page DOM mutated). The injected script
            // returns clicked:false with a reason, and we wrap that as
            // InvalidRefError so the model can re-read_page.
            const browser = makeBrowser({
                executeScriptStub: () => ({ clicked: false, reason: 'element-not-found' }),
            });
            const handler = buildComputerHandler({ browser, refMap });
            await expect(handler({ action: 'left_click', tabId: 1, ref: entry.refId }, TEST_CTX))
                .rejects.toBeInstanceOf(InvalidRefError);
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

    it('zoom throws NotSupportedError with requires: "native_bridge"', async () => {
        const browser = makeBrowser();
        const handler = buildComputerHandler({ browser, refMap });
        try {
            await handler({ action: 'zoom', tabId: 1, region: [0, 0, 100, 100] }, TEST_CTX);
            throw new Error('expected handler to reject');
        } catch (err) {
            expect(err).toBeInstanceOf(NotSupportedError);
            const e = err as NotSupportedError;
            // L-01: every NotSupported envelope carries a `requires` token.
            expect(e.data).toMatchObject({ tool: 'computer', action: 'zoom', requires: 'native_bridge' });
        }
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
});
