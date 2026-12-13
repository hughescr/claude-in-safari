/**
 * Wire-protocol contract tests (P13).
 *
 * For every tool registered in `dispatch.ts`, exercise:
 *   1. A valid `ToolRequest` envelope (parsed via `parseEnvelope`)
 *   2. dispatched via `dispatch(env, send)` against a real production-shaped
 *      registry (using the mock browser/refHwm/drainSource).
 *   3. The captured response envelope is then re-validated via `parseEnvelope`.
 *   4. We assert `kind`, `id`, and `ok` match the expected outcome and that
 *      the result/error shape is JSON-serializable.
 *
 * The tools the app serves itself (browser_batch, resize_window), whose
 * extension entries are NotSupportedError stubs, and the export action of
 * gif_creator are exercised on the error path.
 *
 * The tool coverage assertion at the bottom guarantees this test file
 * stays exhaustive: a new tool added to `TOOL_NAMES` will fail the count
 * check until a case is added here.
 */

import { beforeEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { flushMicrotasks } from '../helpers/microtasks';
import { makeListenerSet, missingTabError, type MockListenerSet, type MockTabChangeInfo, normalLoadEvents } from '../helpers/mock-browser';
import { isolateRefState } from '../helpers/ref-hwm';
import { ErrorCode, InvalidStateError } from '@/errors';
import {
    dispatch,
    type ToolHandler,
    type ToolRegistry
} from '@/extension/background/dispatch';
import {
    buildComputerHandler,
    buildGifCreatorHandler,
    type GifEncoderApi,
    type GifFrameOutcome,
    type GifFramesApi,
    resetGifStateForTesting
} from '@/extension/capture';
import {
    buildFindHandler,
    buildGetPageTextHandler,
    buildReadPageHandler,
    refHwm,
    resetRefHwmForTesting
} from '@/extension/dom';
import {
    buildReadConsoleMessagesHandler,
    buildReadNetworkRequestsHandler,
    type DrainConsoleEntry,
    type DrainNetworkEntry,
    type DrainSource
} from '@/extension/drains';
import {
    buildFormInputHandler,
    buildJavascriptHandler
} from '@/extension/input';
import {
    buildBrowserBatchHandler,
    buildResizeWindowHandler
} from '@/extension/stubs';
import {
    buildNavigateHandler,
    buildTabsCloseHandler,
    buildTabsContextHandler,
    buildTabsCreateHandler
} from '@/extension/tabs';
import {
    type ActivityLog,
    parseEnvelope,
    PROTOCOL_VERSION,
    type ToolName,
    TOOL_NAMES,
    type ToolRequest,
    type ToolResponse,
    type ToolResponseErr,
    type ToolResponseOk
} from '@/shared';

interface ContractCaseExpect {
    ok:         boolean
    /** Required when ok=false. */
    errorCode?: ErrorCode
}

interface ContractCase {
    name:    string
    request: { tool: ToolName, params: unknown }
    expect:  ContractCaseExpect
}

interface ToolContract {
    tool:  ToolName
    cases: ContractCase[]
}

// ─── Mock browser API used across all handlers ────────────────────────────

interface ScriptingFrameResult<T> { result?: T, error?: unknown }

interface ContractTabRecord {
    id:       number
    windowId: number
    index:    number
    url:      string
    title:    string
    active:   boolean
}

interface ContractBrowserOptions {
    tabs?:                  ContractTabRecord[]
    /** Default screenshot data URL. */
    screenshot?:            string
    /**
     * Per-call executeScript stub keyed on the function name. The injected
     * functions all carry a `.name` we can switch on (e.g. `readPageInjected`).
     */
    executeScriptByFnName?: Record<string, unknown>
}

interface ContractBrowser {
    tabs: {
        get:               (tabId: number) => Promise<{ id: number, windowId?: number, active?: boolean, url?: string, status?: string }>
        update:            (tabId: number, props: { url: string }) => Promise<{ id: number, url: string }>
        goForward:         (tabId: number) => Promise<void>
        goBack:            (tabId: number) => Promise<void>
        query:             (q: Record<string, unknown>) => Promise<ContractTabRecord[]>
        create:            (props: Record<string, unknown>) => Promise<ContractTabRecord>
        remove:            (tabId: number) => Promise<void>
        captureVisibleTab: (windowId: number | undefined, options: { format?: 'png' | 'jpeg' }) => Promise<string>
        onUpdated:         MockListenerSet<(tabId: number, changeInfo: MockTabChangeInfo) => void>
        onRemoved:         MockListenerSet<(tabId: number) => void>
    }
    windows: {
        update: (windowId: number, props: { width: number, height: number }) => Promise<{ id: number, width: number, height: number }>
        create: (props: Record<string, unknown>) => Promise<{ id: number, tabs: ContractTabRecord[] }>
    }
    scripting: {
        executeScript: <T, A extends unknown[]>(details: {
            target: { tabId: number, allFrames?: boolean }
            func:   (...args: A) => T
            args:   A
            world?: 'MAIN' | 'ISOLATED'
        }) => Promise<ScriptingFrameResult<T>[]>
    }
}

function makeContractBrowser(opts: ContractBrowserOptions = {}): ContractBrowser {
    const baseTab: ContractTabRecord = {
        id:       1,
        windowId: 100,
        index:    0,
        url:      'about:blank',
        title:    '',
        active:   true,
    };
    let tabsList = opts.tabs === undefined ? [baseTab] : [...opts.tabs];
    const screenshot = opts.screenshot ?? 'data:image/png;base64,AAA';
    const findTab = (tabId: number): ContractTabRecord | undefined => tabsList.find(t => t.id === tabId);
    const onUpdated = makeListenerSet<(tabId: number, changeInfo: MockTabChangeInfo) => void>();
    const onRemoved = makeListenerSet<(tabId: number) => void>();
    // Every navigation loads its new document at once (inside the call).
    const reportLoad = (tabId: number, url: string | undefined): void => {
        for(const changeInfo of normalLoadEvents(url)) {
            onUpdated._emit(tabId, changeInfo);
        }
    };
    return {
        tabs: {
            get(tabId) {
                const tab = findTab(tabId);
                if(tab === undefined) {
                    return Promise.reject(missingTabError(tabId));
                }
                return Promise.resolve({ id: tab.id, windowId: tab.windowId, active: tab.active, url: tab.url, status: 'complete' });
            },
            update(tabId, props) {
                const tab = findTab(tabId);
                if(tab === undefined) {
                    return Promise.reject(missingTabError(tabId));
                }
                tab.url = props.url;
                reportLoad(tabId, props.url);
                return Promise.resolve({ id: tab.id, url: tab.url });
            },
            goForward(tabId) {
                if(findTab(tabId) === undefined) {
                    return Promise.reject(missingTabError(tabId));
                }
                reportLoad(tabId, undefined);
                return Promise.resolve();
            },
            goBack(tabId) {
                if(findTab(tabId) === undefined) {
                    return Promise.reject(missingTabError(tabId));
                }
                reportLoad(tabId, undefined);
                return Promise.resolve();
            },
            onUpdated,
            onRemoved,
            query(_q) {
                return Promise.resolve([...tabsList]);
            },
            create(props) {
                const created: ContractTabRecord = {
                    id:       (tabsList.at(-1)?.id ?? 0) + 1,
                    windowId: 1,
                    index:    tabsList.length,
                    url:      typeof props.url === 'string' ? props.url : 'about:blank',
                    title:    '',
                    active:   true,
                };
                tabsList.push(created);
                return Promise.resolve(created);
            },
            remove(tabId) {
                const idx = tabsList.findIndex(t => t.id === tabId);
                if(idx === -1) {
                    return Promise.reject(missingTabError(tabId));
                }
                tabsList = [...tabsList.slice(0, idx), ...tabsList.slice(idx + 1)];
                return Promise.resolve();
            },
            captureVisibleTab(_windowId, _options) {
                return Promise.resolve(screenshot);
            },
        },
        windows: {
            update(windowId, props) {
                return Promise.resolve({ id: windowId, width: props.width, height: props.height });
            },
            create(props) {
                const windowId = (tabsList.at(-1)?.windowId ?? 0) + 1;
                const created: ContractTabRecord = {
                    id:     (tabsList.at(-1)?.id ?? 0) + 1,
                    windowId,
                    index:  0,
                    url:    typeof props.url === 'string' ? props.url : 'about:blank',
                    title:  '',
                    active: true,
                };
                tabsList.push(created);
                return Promise.resolve({ id: windowId, tabs: [created] });
            },
        },
        scripting: {
            executeScript<T, A extends unknown[]>(details: {
                target: { tabId: number, allFrames?: boolean }
                func:   (...args: A) => T
                args:   A
                world?: 'MAIN' | 'ISOLATED'
            }): Promise<ScriptingFrameResult<T>[]> {
                if(findTab(details.target.tabId) === undefined) {
                    return Promise.reject(missingTabError(details.target.tabId));
                }
                const fnName = details.func.name;
                const stub = opts.executeScriptByFnName?.[fnName];
                // A function stub computes the page result from the injected args.
                const stubResult: unknown = typeof stub === 'function' ? (stub as (...args: unknown[]) => unknown)(...details.args) : stub;
                // boundary cast: stubbed result is shaped to match the per-injected-function output type by the test author
                return Promise.resolve([{ result: stubResult as T }]);
            },
        },
    };
}

// ─── Drain source built around in-memory queues ───────────────────────────

interface ContractDrainSeed {
    console?: Map<number, DrainConsoleEntry[]>
    network?: Map<number, DrainNetworkEntry[]>
}

function makeDrainSource(seed: ContractDrainSeed = {}): DrainSource {
    const consoleMap = seed.console ?? new Map<number, DrainConsoleEntry[]>();
    const networkMap = seed.network ?? new Map<number, DrainNetworkEntry[]>();
    return {
        drainConsole(tabId, options): DrainConsoleEntry[] {
            const arr = consoleMap.get(tabId) ?? [];
            const snapshot = [...arr];
            if(options.clear === true) {
                consoleMap.set(tabId, []);
            }
            return snapshot;
        },
        drainNetwork(tabId, options): DrainNetworkEntry[] {
            const arr = networkMap.get(tabId) ?? [];
            const snapshot = [...arr];
            if(options.clear === true) {
                networkMap.set(tabId, []);
            }
            return snapshot;
        },
    };
}

// ─── Build a fully-wired registry with stubs for each handler ─────────────

const SEED_TIMESTAMP = 1_700_000_000_000;

/** MCP UUID used for all contract test requests. */
const CONTRACT_MCP_UUID = 'A1B2C3D4E5F6';

/** Highest ref number the stubbed page registry of tab 1 has issued. */
const PAGE_COUNTER = 5;

/** The stubbed page holds only element number 1. */
function refMiss(args: { ref: number }): { reason: 'element-not-found', counter: number } | undefined {
    return args.ref === 1 ? undefined : { reason: 'element-not-found', counter: PAGE_COUNTER };
}

function formInputStub(args: { ref: number }): Record<string, unknown> {
    const miss = refMiss(args);
    return miss === undefined ? { value: 'hello', applied: true, counter: PAGE_COUNTER } : { value: 'x', applied: false, ...miss };
}

function scrollToStub(args: { ref: number }): Record<string, unknown> {
    const miss = refMiss(args);
    return miss === undefined ? { scrolled: true, counter: PAGE_COUNTER } : { scrolled: false, ...miss };
}

function clickStub(args: { ref: number }): Record<string, unknown> {
    const miss = refMiss(args);
    return miss === undefined ? { clicked: true, coordinate: [100, 200], counter: PAGE_COUNTER } : { clicked: false, ...miss };
}

/** How {@link contractGifEncoder} answers the frames it is given. */
interface ContractGifEncoderOptions {
    /** The bytes every finish gives (default: a 1 × 1 GIF). */
    gif?:      Uint8Array
    /** Refuse the nth frame (1-based) and every one after as over the GIF's size limit. */
    fullFrom?: number
    /** While it is unresolved, frames wait. */
    hold?:     Promise<void>
}

/** A GIF encoder stub for the contract: no worker, no WebAssembly, the GIF it is given. */
function contractGifEncoder(opts: ContractGifEncoderOptions = {}): GifEncoderApi {
    const gif = opts.gif ?? Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    return {
        open: () => {
            let given = 0;
            const add = async (): Promise<GifFrameOutcome> => {
                given += 1;
                const n = given;
                await opts.hold;
                return {
                    fits:      opts.fullFrom === undefined || n < opts.fullFrom,
                    stats:     { gifBytes: gif.length, folded: 0, localPalettes: 0, carriedPalettes: 0, patchedPalettes: 0, unchangedRows: 0 },
                    decodedBy: 'fused',
                };
            };
            return Promise.resolve({
                decodesImages: true,
                decodePath:    'the contract stub decodes nothing',
                start:         () => Promise.resolve(),
                addFrame:      add,
                addFrameImage: add,
                // Plays from the recording's start to the end asked for, as the real encoder's GIF does.
                finish:        (endCs: number) => Promise.resolve({ gif: new Uint8Array(gif), durationCs: endCs }),
                close:         () => undefined,
                onFailure:     () => undefined,
            });
        },
    };
}

function buildContractRegistry(): { registry: ToolRegistry } {
    resetRefHwmForTesting();

    // Ref numbers up to 5 have been issued (the stubbed page registry below
    // reports counter 5). Only `ref_1` is still on the page: `ref_2`..`ref_5`
    // are stale, anything above 5 was never issued.
    refHwm.observe(PAGE_COUNTER);

    const consoleByTab = new Map<number, DrainConsoleEntry[]>([
        [1, [
            { t: SEED_TIMESTAMP, level: 'log', args: ['hello'] },
            { t: SEED_TIMESTAMP + 1, level: 'error', args: ['boom'] },
        ]],
    ]);
    const networkByTab = new Map<number, DrainNetworkEntry[]>([
        [1, [
            { t: SEED_TIMESTAMP, type: 'fetch', method: 'GET', url: 'https://api.example.com/v1/things', status: 200 },
        ]],
    ]);
    const drainSource = makeDrainSource({ console: consoleByTab, network: networkByTab });

    // executeScript stubs keyed by injected fn name.
    const executeScriptByFnName: Record<string, unknown> = {
        readPageInjected: {
            root: {
                refId:      'ref_1',
                tagName:    'BODY',
                role:       '',
                name:       '',
                attributes: {},
                children:   [],
            },
            truncated: false,
            url:       'https://example.com',
            title:     'Example',
            counter:   PAGE_COUNTER,
        },
        getPageTextInjected: {
            text:      'Example body text',
            url:       'https://example.com',
            title:     'Example',
            truncated: false,
        },
        findInjected: {
            matches: [
                {
                    refId:      'ref_1',
                    tagName:    'BUTTON',
                    text:       'Sign in',
                    role:       'button',
                    attributes: { type: 'submit' },
                    score:      100,
                },
            ],
            total:   1,
            counter: PAGE_COUNTER,
        },
        javascriptInjected: { ok: true, result: 2 },
        formInputInjected:  formInputStub,
        scrollInjected:     { scrolledX: 0, scrolledY: 300 },
        scrollToInjected:   scrollToStub,
        hoverInjected:      { hovered: true },
        typeInjected:       { typed: true, method: 'execCommand' },
        clickInjected:      clickStub,
    };

    const browser = makeContractBrowser({ executeScriptByFnName });

    const stubs: Record<ToolName, ToolHandler> = Object.fromEntries(
        TOOL_NAMES.map((name): readonly [ToolName, ToolHandler] => [
            name,
            () => Promise.reject(new Error(`overlay missing for ${name}`)),
        ])
    ) as Record<ToolName, ToolHandler>;

    // Use a fixed timer api for gif_creator so start_recording doesn't kick off
    // a real interval that leaks past the test.
    const gifTimerApi = {
        setInterval:   (_cb: () => void, _ms: number): unknown => 0,
        clearInterval: (_h: unknown): void => undefined,
        // Nothing times out in the contract: every wait answers at once.
        startTimeout:  (_cb: () => void, _ms: number): (() => void) => () => undefined,
        now:           (): number => SEED_TIMESTAMP,
    };
    const syncSetTimeout = (cb: () => void, _ms: number): unknown => {
        cb();
        return 0;
    };

    const overlay: Partial<Record<ToolName, ToolHandler>> = {
        navigate:              buildNavigateHandler(browser),
        tabs_create:           buildTabsCreateHandler(browser),
        tabs_close:            buildTabsCloseHandler(browser),
        tabs_context:          buildTabsContextHandler(browser),
        read_page:             buildReadPageHandler({ browser, refHwm }),
        get_page_text:         buildGetPageTextHandler({ browser }),
        find:                  buildFindHandler({ browser, refHwm }),
        javascript_tool:       buildJavascriptHandler({ browser }),
        form_input:            buildFormInputHandler({ browser, refHwm }),
        read_console_messages: buildReadConsoleMessagesHandler(drainSource),
        read_network_requests: buildReadNetworkRequestsHandler(drainSource),
        gif_creator:           buildGifCreatorHandler({ browser, timerApi: gifTimerApi, encoder: contractGifEncoder(), log: () => undefined }),
        // cropImage seam stubbed for the contract path — OffscreenCanvas isn't
        // available in the test runtime; the wire contract only checks the
        // envelope shape, not pixels.
        computer:              buildComputerHandler({ browser, refHwm, setTimeout: syncSetTimeout, cropImage: dataUrl => Promise.resolve({ dataUrl }) }),
        browser_batch:         buildBrowserBatchHandler(),
        resize_window:         buildResizeWindowHandler(),
    };
    return { registry: { ...stubs, ...overlay } };
}

// ─── Per-tool contract cases ─────────────────────────────────────────────

const CONTRACTS: ToolContract[] = [
    {
        tool:  'navigate',
        cases: [
            {
                name:    'happy',
                request: { tool: 'navigate', params: { url: 'https://example.com', tabId: 1 } },
                expect:  { ok: true },
            },
            {
                name:    'tab-not-found',
                request: { tool: 'navigate', params: { url: 'https://x.com', tabId: 999 } },
                expect:  { ok: false, errorCode: ErrorCode.TabNotFound },
            },
            {
                // H-03: pre-validation rejects chrome:// schemes BEFORE touching
                // browser.tabs.update so the mailbox doesn't hang for ~30 s.
                name:    'invalid-url-disallowed-scheme',
                request: { tool: 'navigate', params: { url: 'chrome://settings/', tabId: 1 } },
                expect:  { ok: false, errorCode: ErrorCode.InvalidUrl },
            },
            {
                // H-03: pre-validation rejects RFC 6761 reserved TLDs.
                name:    'invalid-url-reserved-tld',
                request: { tool: 'navigate', params: { url: 'https://foo.invalid', tabId: 1 } },
                expect:  { ok: false, errorCode: ErrorCode.InvalidUrl },
            },
        ],
    },
    {
        tool:  'tabs_create',
        cases: [{
            name:    'happy',
            request: { tool: 'tabs_create', params: {} },
            expect:  { ok: true },
        }],
    },
    {
        tool:  'tabs_close',
        cases: [
            {
                name:    'happy',
                request: { tool: 'tabs_close', params: { tabId: 1 } },
                expect:  { ok: true },
            },
            {
                name:    'tab-not-found',
                request: { tool: 'tabs_close', params: { tabId: 999 } },
                expect:  { ok: false, errorCode: ErrorCode.TabNotFound },
            },
        ],
    },
    {
        tool:  'tabs_context',
        cases: [{
            name:    'happy',
            request: { tool: 'tabs_context', params: {} },
            expect:  { ok: true },
        }],
    },
    {
        tool:  'read_page',
        cases: [
            {
                name:    'happy',
                request: { tool: 'read_page', params: { tabId: 1, depth: 5, max_chars: 5000 } },
                expect:  { ok: true },
            },
            {
                name:    'invalid-params',
                request: { tool: 'read_page', params: { tabId: 'oops' } },
                expect:  { ok: false, errorCode: ErrorCode.InvalidParams },
            },
        ],
    },
    {
        tool:  'get_page_text',
        cases: [{
            name:    'happy',
            request: { tool: 'get_page_text', params: { tabId: 1 } },
            expect:  { ok: true },
        }],
    },
    {
        tool:  'find',
        cases: [{
            name:    'happy',
            request: { tool: 'find', params: { query: 'Sign in', tabId: 1 } },
            expect:  { ok: true },
        }],
    },
    {
        tool:  'javascript_tool',
        cases: [{
            name:    'happy',
            request: { tool: 'javascript_tool', params: { action: 'javascript_exec', text: '1 + 1', tabId: 1 } },
            expect:  { ok: true },
        }],
    },
    {
        tool:  'form_input',
        cases: [
            {
                name:    'happy',
                request: { tool: 'form_input', params: { ref: 'ref_1', value: 'hello', tabId: 1 } },
                expect:  { ok: true },
            },
            {
                name:    'invalid-ref',
                request: { tool: 'form_input', params: { ref: 'ref_missing', value: 'x', tabId: 1 } },
                expect:  { ok: false, errorCode: ErrorCode.InvalidRef },
            },
            {
                // Issued (3 <= the global high-water mark 5) but not on this tab's page.
                name:    'stale-ref',
                request: { tool: 'form_input', params: { ref: 'ref_3', value: 'x', tabId: 1 } },
                expect:  { ok: false, errorCode: ErrorCode.RefStale },
            },
            {
                // Above the global high-water mark: never issued.
                name:    'unknown-ref',
                request: { tool: 'form_input', params: { ref: 'ref_999', value: 'x', tabId: 1 } },
                expect:  { ok: false, errorCode: ErrorCode.RefUnknown },
            },
            {
                // The `string[]` arm of `value` (in the served schema,
                // `tests/fixtures/tool-schemas.snapshot.json`) is the
                // `<select multiple>` REPLACE path: exactly the listed
                // options end up selected. See `docs/PROTOCOL.md`
                // "Schema additions".
                name:    'select-multiple-array-value',
                request: { tool: 'form_input', params: { ref: 'ref_1', value: ['a', 'c'], tabId: 1 } },
                expect:  { ok: true },
            },
        ],
    },
    {
        tool:  'read_console_messages',
        cases: [
            {
                name:    'happy',
                request: { tool: 'read_console_messages', params: { tabId: 1 } },
                expect:  { ok: true },
            },
            {
                name:    'only-errors-cleared',
                request: { tool: 'read_console_messages', params: { tabId: 1, onlyErrors: true, clear: true } },
                expect:  { ok: true },
            },
        ],
    },
    {
        tool:  'read_network_requests',
        cases: [{
            name:    'happy',
            request: { tool: 'read_network_requests', params: { tabId: 1 } },
            expect:  { ok: true },
        }],
    },
    {
        tool:  'gif_creator',
        cases: [
            {
                name:    'start-recording',
                request: { tool: 'gif_creator', params: { action: 'start_recording', tabId: 1 } },
                expect:  { ok: true },
            },
            {
                name:    'stop-recording',
                request: { tool: 'gif_creator', params: { action: 'stop_recording', tabId: 1 } },
                expect:  { ok: true },
            },
            {
                // export with no captured frames → invalid_state (the
                // contract browser's capture has no PNG header, so no frame is
                // recorded). The happy export path is the fixture-example test
                // below and the unit tests.
                name:    'export-no-frames',
                request: { tool: 'gif_creator', params: { action: 'export', tabId: 1 } },
                expect:  { ok: false, errorCode: ErrorCode.InvalidState },
            },
            {
                name:    'clear',
                request: { tool: 'gif_creator', params: { action: 'clear', tabId: 1 } },
                expect:  { ok: true },
            },
        ],
    },
    {
        tool:  'computer',
        cases: [
            {
                name:    'screenshot',
                request: { tool: 'computer', params: { action: 'screenshot', tabId: 1 } },
                expect:  { ok: true },
            },
            {
                name:    'wait',
                request: { tool: 'computer', params: { action: 'wait', tabId: 1, duration: 0.5 } },
                expect:  { ok: true },
            },
            {
                name:    'scroll',
                request: { tool: 'computer', params: { action: 'scroll', tabId: 1, scroll_direction: 'down' } },
                expect:  { ok: true },
            },
            {
                // Most-common pattern: model called read_page, got ref_1
                // back, now clicks it. The Swift dispatcher routes
                // ref-only clicks to this JS handler, which looks the ref
                // up in the page's ref registry and dispatches a synthetic
                // click in the page world.
                name:    'left-click-by-ref',
                request: { tool: 'computer', params: { action: 'left_click', tabId: 1, ref: 'ref_1' } },
                expect:  { ok: true },
            },
            {
                name:    'left-click-stale-ref',
                request: { tool: 'computer', params: { action: 'left_click', tabId: 1, ref: 'ref_2' } },
                expect:  { ok: false, errorCode: ErrorCode.RefStale },
            },
            {
                name:    'scroll-to-unknown-ref',
                request: { tool: 'computer', params: { action: 'scroll_to', tabId: 1, ref: 'ref_6' } },
                expect:  { ok: false, errorCode: ErrorCode.RefUnknown },
            },
            {
                // Click without ref or coordinate is rejected by the JS
                // path with a clear `invalid_params` error (the native
                // dispatcher only handles the explicit-coordinate path
                // and defers everything else here).
                name:    'left-click-missing-positional',
                request: { tool: 'computer', params: { action: 'left_click', tabId: 1 } },
                expect:  { ok: false, errorCode: ErrorCode.InvalidParams },
            },
            {
                // Drag with a ref endpoint is intentionally narrowed in
                // v1 — see the JSDoc on doRefDrag in computer.ts.
                name:    'drag-with-ref-not-yet-supported',
                request: { tool: 'computer', params: { action: 'left_click_drag', tabId: 1, ref: 'ref_1' } },
                expect:  { ok: false, errorCode: ErrorCode.InvalidParams },
            },
            {
                // Wire-contract coverage for the unified `scroll_to`
                // ref-missing path (Pass #7 unification: missing-ref now
                // surfaces as `InvalidRefError`, not `InvalidParamsError`).
                // Unit tests already pin this behavior at the handler
                // level (`tests/unit/handlers/computer.test.ts:128-159`);
                // this case proves the wire envelope carries the unified
                // code through `dispatch()` and `parseEnvelope()` without
                // drift. `ref_missing` is not `ref_<digits>`, so the handler
                // rejects it before any injection.
                name:    'scroll-to-with-missing-ref',
                request: { tool: 'computer', params: { action: 'scroll_to', tabId: 1, ref: 'ref_missing' } },
                expect:  { ok: false, errorCode: ErrorCode.InvalidRef },
            },
            {
                // Wire-contract counterpart for `hover` — same unified
                // ref-missing lane as `scroll_to` above.
                name:    'hover-with-missing-ref',
                request: { tool: 'computer', params: { action: 'hover', tabId: 1, ref: 'ref_missing' } },
                expect:  { ok: false, errorCode: ErrorCode.InvalidRef },
            },
            {
                // zoom is now implemented as a JS crop (no native bridge).
                // The cropImage seam in buildContractRegistry uses an identity
                // stub, so the contract only verifies the envelope shape.
                name:    'zoom',
                request: { tool: 'computer', params: { action: 'zoom', tabId: 1, region: [0, 0, 100, 100] } },
                expect:  { ok: true },
            },
        ],
    },
    {
        tool:  'resize_window',
        cases: [{
            // The app resizes the window; the extension refuses a stray
            // resize_window request.
            name:    'runs-in-the-app',
            request: { tool: 'resize_window', params: { width: 1280, height: 800, tabId: 1 } },
            expect:  { ok: false, errorCode: ErrorCode.NotSupported },
        }],
    },
    {
        tool:  'browser_batch',
        cases: [{
            // The app runs batches and sends each step as its own request;
            // the extension refuses a stray browser_batch request.
            name:    'runs-in-the-app',
            request: { tool: 'browser_batch', params: { actions: [{ name: 'tabs_context', input: {} }] } },
            expect:  { ok: false, errorCode: ErrorCode.NotSupported },
        }],
    },
];

// Sanity: every TOOL_NAME has at least one contract case.
const COVERED_TOOLS = new Set(CONTRACTS.map(c => c.tool));

isolateRefState();

describe('wire-protocol contract', () => {
    beforeEach(() => {
        // gif_creator owns module-singleton state keyed by tabId. Without an
        // explicit reset, gif cases that ran here can leave entries behind
        // that confuse `tests/unit/handlers/gif-creator.test.ts` (run later
        // in the same Bun process).
        resetGifStateForTesting();
    });

    it('covers every registered tool', () => {
        const missing = TOOL_NAMES.filter(name => !COVERED_TOOLS.has(name));
        expect(missing).toEqual([]);
        expect(COVERED_TOOLS.size).toBe(TOOL_NAMES.length);
    });

    for(const contract of CONTRACTS) {
        describe(contract.tool, () => {
            for(const c of contract.cases) {
                it(c.name, async () => {
                    const { registry } = buildContractRegistry();
                    const id = `req-${contract.tool}-${c.name}`;
                    const rawRequest: ToolRequest = {
                        v:       PROTOCOL_VERSION,
                        id,
                        kind:    'tool_request',
                        mcpUuid: CONTRACT_MCP_UUID,
                        tool:    c.request.tool,
                        params:  c.request.params,
                    };
                    // 1. Round-trip the request through parseEnvelope (validates outbound shape).
                    const reqEnv = parseEnvelope(structuredClone(rawRequest));
                    expect(reqEnv.kind).toBe('tool_request');

                    // 2. Dispatch.
                    const responses: ToolResponse[] = [];
                    await dispatch(reqEnv, (r) => {
                        responses.push(r);
                    }, { registry });

                    expect(responses).toHaveLength(1);
                    const [resp] = responses as [ToolResponse];

                    // 3. Round-trip through parseEnvelope (validates inbound wire shape).
                    const reparsed = parseEnvelope(structuredClone(resp));
                    expect(reparsed.kind).toBe('tool_response');
                    expect(reparsed.id).toBe(id);
                    expect(reparsed.v).toBe(PROTOCOL_VERSION);
                    // mcpUuid must echo back from the request.
                    expect((reparsed as ToolResponseOk | ToolResponseErr).mcpUuid).toBe(CONTRACT_MCP_UUID);

                    if(c.expect.ok) {
                        expect(reparsed.kind === 'tool_response' && reparsed.ok === true).toBe(true);
                        const ok = reparsed as ToolResponseOk;
                        expect(ok.result).toBeDefined();
                    } else {
                        expect(reparsed.kind === 'tool_response' && reparsed.ok === false).toBe(true);
                        const err = reparsed as ToolResponseErr;
                        expect(err.error.code).toBe(c.expect.errorCode ?? ErrorCode.InternalError);
                        expect(err.error.message).toBeTypeOf('string');
                    }
                });
            }
        });
    }

    /**
     * Pass #9 addition: prove the wire envelope can carry the `invalid_state`
     * error code end-to-end. The `gif_creator` race that throws this error
     * (concurrent `clear()` during `start_recording`'s `tabs.get` await) is
     * pinned at the unit-test level — see
     * `tests/unit/handlers/gif-creator.test.ts` "REJECTS with InvalidStateError
     * when clear races during the tabs.get await". Reproducing that race
     * deterministically inside `dispatch()` would require threading a deferred
     * `tabs.get` resolver through `buildContractRegistry`, which is more
     * machinery than the contract test deserves.
     *
     * Instead we install a one-shot stub for `gif_creator` that throws
     * `InvalidStateError` directly. The stub plays the same role as the real
     * handler from the dispatcher's perspective — it returns a rejection
     * carrying a `SafariConnectorError` subclass — and we assert the response
     * envelope round-trips through `parseEnvelope` with `ok: false`,
     * `error.code: 'invalid_state'`. This covers the wire-protocol contract
     * for the new error code without simulating the underlying race twice.
     */
    it('gif_creator invalid_state round-trips through the wire envelope', async () => {
        const { registry: baseRegistry } = buildContractRegistry();
        // Override gif_creator with a handler that simulates the race-fix
        // outcome: the handler observes a superseded session mid-call and
        // throws InvalidStateError with the same shape the production
        // handler emits in `startRecordingCanceledError`. The base registry
        // is `Readonly<Record<...>>`, so we spread + override into a fresh
        // mutable object before re-typing it as `ToolRegistry`.
        const registry: ToolRegistry = {
            ...baseRegistry,
            gif_creator: () => Promise.reject(
                new InvalidStateError(
                    'gif_creator: start_recording was canceled by a concurrent clear()/start_recording call',
                    { tabId: 1, action: 'start_recording' }
                )
            ),
        };

        const id = 'req-gif_creator-invalid-state';
        const rawRequest: ToolRequest = {
            v:       PROTOCOL_VERSION,
            id,
            kind:    'tool_request',
            mcpUuid: CONTRACT_MCP_UUID,
            tool:    'gif_creator',
            params:  { action: 'start_recording', tabId: 1 },
        };
        const reqEnv = parseEnvelope(structuredClone(rawRequest));
        expect(reqEnv.kind).toBe('tool_request');

        const responses: ToolResponse[] = [];
        await dispatch(reqEnv, (r) => {
            responses.push(r);
        }, { registry });

        expect(responses).toHaveLength(1);
        const [resp] = responses as [ToolResponse];
        const reparsed = parseEnvelope(structuredClone(resp));
        expect(reparsed.kind).toBe('tool_response');
        expect(reparsed.id).toBe(id);
        expect(reparsed.v).toBe(PROTOCOL_VERSION);
        expect(reparsed.kind === 'tool_response' && reparsed.ok === false).toBe(true);
        const err = reparsed as ToolResponseErr;
        expect(err.error.code).toBe(ErrorCode.InvalidState);
        expect(err.error.message).toMatch(/canceled by a concurrent/);
        // The data payload survives serialization unchanged — callers can
        // route off `tabId` and `action` to render targeted UI.
        expect(err.error.data).toEqual({ tabId: 1, action: 'start_recording' });
    });

    /**
     * `tabs_context { createIfEmpty: true }` against an EMPTY profile opens a
     * NEW WINDOW (via `browser.windows.create`) and returns the new window's
     * fresh empty tab. The shared `buildContractRegistry` browser is seeded with
     * a tab, so we override `tabs_context` with a handler bound to an
     * empty-profile contract browser to exercise the create lane. This pins the
     * new-window wire shape documented in the "create-if-empty" example of
     * `tests/contract/fixtures/tabs_context.json`.
     */
    it('tabs_context createIfEmpty opens a new window and round-trips its empty tab', async () => {
        const emptyBrowser = makeContractBrowser({ tabs: [] });
        const { registry: baseRegistry } = buildContractRegistry();
        const registry: ToolRegistry = {
            ...baseRegistry,
            tabs_context: buildTabsContextHandler(emptyBrowser),
        };
        const id = 'req-tabs_context-create-if-empty';
        const rawRequest: ToolRequest = {
            v:       PROTOCOL_VERSION,
            id,
            kind:    'tool_request',
            mcpUuid: CONTRACT_MCP_UUID,
            tool:    'tabs_context',
            params:  { createIfEmpty: true },
        };
        const reqEnv = parseEnvelope(structuredClone(rawRequest));
        expect(reqEnv.kind).toBe('tool_request');

        const responses: ToolResponse[] = [];
        await dispatch(reqEnv, (r) => {
            responses.push(r);
        }, { registry });

        expect(responses).toHaveLength(1);
        const [resp] = responses as [ToolResponse];
        const reparsed = parseEnvelope(structuredClone(resp));
        expect(reparsed.kind).toBe('tool_response');
        expect(reparsed.id).toBe(id);
        expect(reparsed.kind === 'tool_response' && reparsed.ok === true).toBe(true);
        const ok = reparsed as ToolResponseOk;
        // The new window's empty tab round-trips intact: one entry, about:blank.
        const result = ok.result as { tabs: { url: string, active: boolean }[] };
        expect(result.tabs).toHaveLength(1);
        expect(result.tabs[0]?.url).toBe('about:blank');
        expect(result.tabs[0]?.active).toBe(true);
    });

    /**
     * `read_console_messages` against a tab parked on a privileged URL
     * (`safari-web-extension://…`, `about:…`, etc.) raises a `permission_denied`
     * envelope rather than a silently-empty result — a privileged tab can't host
     * the content-script capture shim, so no console entries are ever buffered.
     * The shared `buildContractRegistry` browser's `tabs.get` returns no `url`,
     * so we override `read_console_messages` with a handler wired to a
     * privileged-URL tab-URL lookup. This pins the wire shape documented in the
     * "permission-denied" example of
     * `tests/contract/fixtures/read_console_messages.json`: message
     * `read_console_messages: tab 7 is on a privileged URL where content scripts
     * cannot attach` and `data: { tabId, url }`.
     */
    it('read_console_messages on a privileged URL raises a permission_denied envelope', async () => {
        const { registry: baseRegistry } = buildContractRegistry();
        const privilegedLookup = (_tabId: number): Promise<string | undefined> =>
            Promise.resolve('safari-web-extension://internal');
        const registry: ToolRegistry = {
            ...baseRegistry,
            read_console_messages: buildReadConsoleMessagesHandler(
                makeDrainSource(), undefined, privilegedLookup
            ),
        };
        const id = 'req-read_console_messages-permission-denied';
        const rawRequest: ToolRequest = {
            v:       PROTOCOL_VERSION,
            id,
            kind:    'tool_request',
            mcpUuid: CONTRACT_MCP_UUID,
            tool:    'read_console_messages',
            params:  { tabId: 7 },
        };
        const reqEnv = parseEnvelope(structuredClone(rawRequest));
        expect(reqEnv.kind).toBe('tool_request');

        const responses: ToolResponse[] = [];
        await dispatch(reqEnv, (r) => {
            responses.push(r);
        }, { registry });

        expect(responses).toHaveLength(1);
        const [resp] = responses as [ToolResponse];
        const reparsed = parseEnvelope(structuredClone(resp));
        expect(reparsed.kind).toBe('tool_response');
        expect(reparsed.id).toBe(id);
        expect(reparsed.v).toBe(PROTOCOL_VERSION);
        expect(reparsed.kind === 'tool_response' && reparsed.ok === false).toBe(true);
        const err = reparsed as ToolResponseErr;
        expect((err as { mcpUuid: string }).mcpUuid).toBe(CONTRACT_MCP_UUID);
        expect(err.error.code).toBe(ErrorCode.PermissionDenied);
        expect(err.error.message).toBe(
            'read_console_messages: tab 7 is on a privileged URL where content scripts cannot attach'
        );
        expect(err.error.data).toEqual({ tabId: 7, url: 'safari-web-extension://internal' });
    });

    /**
     * `javascript_tool` whose value is over the inline limit: the result is the
     * `{ _truncated, originalSize }` sentinel (no preview) plus the reserved
     * `_fullOutput` side channel, and both round-trip through the wire
     * envelope unchanged. Pins the shape of the "over-limit-with-full-output"
     * example of `tests/contract/fixtures/javascript_tool.json`.
     */
    it('javascript_tool over-limit result round-trips its sentinel and _fullOutput', async () => {
        const preview = { _truncated: true, originalSize: 300_002 };
        const full = { content: '<html><head></head><body>all of it</body></html>', ext: 'txt', truncated: false };
        const overCapBrowser = makeContractBrowser({
            executeScriptByFnName: { javascriptInjected: { ok: true, result: preview, full, via: 'eval' } },
        });
        const { registry: baseRegistry } = buildContractRegistry();
        const registry: ToolRegistry = {
            ...baseRegistry,
            javascript_tool: buildJavascriptHandler({ browser: overCapBrowser }),
        };
        const id = 'req-javascript_tool-over-cap';
        const rawRequest: ToolRequest = {
            v:       PROTOCOL_VERSION,
            id,
            kind:    'tool_request',
            mcpUuid: CONTRACT_MCP_UUID,
            tool:    'javascript_tool',
            params:  { action: 'javascript_exec', text: 'document.documentElement.outerHTML', tabId: 1 },
        };
        const reqEnv = parseEnvelope(structuredClone(rawRequest));
        expect(reqEnv.kind).toBe('tool_request');

        const responses: ToolResponse[] = [];
        await dispatch(reqEnv, (r) => {
            responses.push(r);
        }, { registry });

        expect(responses).toHaveLength(1);
        const [resp] = responses as [ToolResponse];
        const reparsed = parseEnvelope(structuredClone(resp));
        expect(reparsed.kind === 'tool_response' && reparsed.ok === true).toBe(true);
        const ok = reparsed as ToolResponseOk;
        expect(ok.result).toEqual({ result: preview, method: 'eval', _fullOutput: full });
    });

    /**
     * `get_page_text` whose result is over the inline limit: no inline
     * `text`, the whole text in `_fullOutput`, round-tripping through the
     * wire envelope unchanged. Pins the shape of the
     * "over-limit-with-full-output" example of
     * `tests/contract/fixtures/get_page_text.json`.
     */
    it('get_page_text over-limit result round-trips with no inline text and its _fullOutput', async () => {
        const text = 'Example body text, all of it. '.repeat(2000);
        const pageBrowser = makeContractBrowser({
            executeScriptByFnName: {
                getPageTextInjected: { text, url: 'https://example.com', title: 'Example', truncated: false },
            },
        });
        const { registry: baseRegistry } = buildContractRegistry();
        const registry: ToolRegistry = {
            ...baseRegistry,
            get_page_text: buildGetPageTextHandler({ browser: pageBrowser }),
        };
        const rawRequest: ToolRequest = {
            v:       PROTOCOL_VERSION,
            id:      'req-get_page_text-over-limit',
            kind:    'tool_request',
            mcpUuid: CONTRACT_MCP_UUID,
            tool:    'get_page_text',
            params:  { tabId: 1 },
        };
        const responses: ToolResponse[] = [];
        await dispatch(parseEnvelope(structuredClone(rawRequest)), (r) => {
            responses.push(r);
        }, { registry });

        expect(responses).toHaveLength(1);
        const reparsed = parseEnvelope(structuredClone(responses[0]));
        expect(reparsed.kind === 'tool_response' && reparsed.ok === true).toBe(true);
        expect((reparsed as ToolResponseOk).result).toEqual({
            url:         'https://example.com',
            title:       'Example',
            truncated:   true,
            _fullOutput: { content: text, ext: 'txt', truncated: false },
        });
    });

    /**
     * `gif_creator` results: the GIF's bytes travel to the app in the
     * reserved `_gifData` field (base64), round-tripping through the wire
     * envelope unchanged; `download: false` sends only `gifSize`; an export
     * asking for another quality carries a `note`; a recording the connector
     * stopped says why, and one whose captures were skipped says how many.
     * Each result equals its example in `tests/contract/fixtures/gif_creator.json`.
     */
    describe('gif_creator results round-trip as their fixture examples', () => {
        const fixture = JSON.parse(readFileSync(path.join(import.meta.dir, 'fixtures', 'gif_creator.json'), 'utf8')) as {
            examples: { name: string, request: ToolRequest, responseOk?: ToolResponseOk }[]
        };
        const frames: GifFramesApi = {
            keep:   () => Promise.resolve(new Uint8Array(0)),
            decode: () => Promise.resolve(new Uint8Array(4)),
        };
        // A capture whose PNG header says 1 × 1 (all the recorder reads of it), tagged `n`.
        const header = new Uint8Array(24);
        header.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1]);
        const screenshot = (n: number): string => `data:image/png;base64,${Buffer.from(header).toString('base64')}frame${n.toString()}`;
        const base = { v: PROTOCOL_VERSION, kind: 'tool_request', mcpUuid: CONTRACT_MCP_UUID, tool: 'gif_creator' } as const;

        /** A registry whose `gif_creator` records with `encoder`, every capture's bytes distinct; `ticks` runs its capture timer. */
        function gifRegistry(encoder: GifEncoderApi, maxQueuedBytes?: number): { call: (request: ToolRequest) => Promise<ToolResponseOk>, ticks: (() => void)[] } {
            const browser = makeContractBrowser();
            let captures = 0;
            browser.tabs.captureVisibleTab = () => {
                captures += 1;
                return Promise.resolve(screenshot(captures));
            };
            const ticks: (() => void)[] = [];
            const { registry: baseRegistry } = buildContractRegistry();
            const registry: ToolRegistry = {
                ...baseRegistry,
                gif_creator: buildGifCreatorHandler({
                    browser,
                    timerApi: {
                        setInterval: (cb) => {
                            ticks.push(cb);
                            return 0;
                        },
                        clearInterval: () => undefined,
                        startTimeout:  () => () => undefined,
                        now:           () => SEED_TIMESTAMP,
                    },
                    encoder,
                    frames,
                    maxQueuedBytes,
                    log: () => undefined,
                }),
            };
            const call = async (request: ToolRequest): Promise<ToolResponseOk> => {
                const responses: ToolResponse[] = [];
                await dispatch(parseEnvelope(structuredClone(request)), (r) => {
                    responses.push(r);
                }, { registry });
                const reparsed = parseEnvelope(structuredClone(responses[0]));
                expect(reparsed.kind === 'tool_response' && reparsed.ok === true).toBe(true);
                return reparsed as ToolResponseOk;
            };
            return { call, ticks };
        }

        function example(name: string): { request: ToolRequest, result: unknown } {
            const found = fixture.examples.find(e => e.name === name);
            if(found?.responseOk === undefined) {
                throw new Error(`fixture example ${name} missing`);
            }
            return { request: found.request, result: found.responseOk.result };
        }

        it('export-ok, export-size-only and export-quality-note', async () => {
            const { call } = gifRegistry(contractGifEncoder());
            // Two frames: the initial one and the final one.
            await call({ ...base, id: 'gif-start', params: { action: 'start_recording', tabId: 1 } });
            await call({ ...base, id: 'gif-stop', params: { action: 'stop_recording', tabId: 1 } });
            for(const name of ['export-ok', 'export-size-only', 'export-quality-note']) {
                const { request, result } = example(name);
                const response = await call(request);
                expect(response.result).toEqual(result);
            }
        });

        it('stop-recording-auto-stopped: the GIF reached its size cap', async () => {
            const { call, ticks } = gifRegistry(contractGifEncoder({ fullFrom: 2 }));
            await call({ ...base, id: 'gif-start', params: { action: 'start_recording', tabId: 1 } });
            ticks[0]?.();
            await flushMicrotasks();
            const { request, result } = example('stop-recording-auto-stopped');
            const response = await call(request);
            expect(response.result).toEqual(result);
        });

        it('stop-recording-skipped: the final capture found the queue full', async () => {
            let release: () => void = () => undefined;
            const hold = new Promise<void>((resolve) => {
                release = resolve;
            });
            // Room for one capture: the first waits for the encoder, the final one does not fit.
            const { call } = gifRegistry(contractGifEncoder({ hold }), 40);
            await call({ ...base, id: 'gif-start', params: { action: 'start_recording', tabId: 1 } });
            const { request, result } = example('stop-recording-skipped');
            const stopping = call(request);
            await flushMicrotasks();
            release();
            const response = await stopping;
            expect(response.result).toEqual(result);
        });
    });

    /**
     * The app's page-diff snapshot hop: `read_page` with `_snapshot: true`
     * returns the page one node per line with its hash and document id, and
     * with `_since` equal to that hash returns `unchanged: true` without the
     * lines. Each result equals its example in
     * `tests/contract/fixtures/read_page.json` ("snapshot",
     * "snapshot-unchanged"), which the Swift fixture validator also decodes.
     */
    it('read_page snapshot hops round-trip as their fixture examples', async () => {
        const fixture = JSON.parse(readFileSync(path.join(import.meta.dir, 'fixtures', 'read_page.json'), 'utf8')) as {
            examples: { name: string, request: ToolRequest, responseOk?: ToolResponseOk }[]
        };
        const pageBrowser = makeContractBrowser({
            tabs:                  [{ id: 1, windowId: 1, index: 0, url: 'https://example.com', title: 'Example', active: true }],
            executeScriptByFnName: {
                readPageInjected: {
                    root:       { refId: 'ref_1', tagName: 'BODY', role: '', name: '', attributes: {}, children: [] },
                    truncated:  false,
                    url:        'https://example.com',
                    title:      'Example',
                    counter:    PAGE_COUNTER,
                    documentId: 1_700_000_000_123.25,
                },
            },
        });
        const { registry: baseRegistry } = buildContractRegistry();
        const registry: ToolRegistry = { ...baseRegistry, read_page: buildReadPageHandler({ browser: pageBrowser, refHwm }) };
        for(const name of ['snapshot', 'snapshot-unchanged']) {
            const example = fixture.examples.find(e => e.name === name);
            if(example?.responseOk === undefined) {
                throw new Error(`fixture example ${name} missing`);
            }
            const responses: ToolResponse[] = [];
            await dispatch(parseEnvelope(structuredClone(example.request)), (r) => {
                responses.push(r);
            }, { registry });
            const reparsed = parseEnvelope(structuredClone(responses[0]));
            expect(reparsed.kind === 'tool_response' && reparsed.ok === true).toBe(true);
            expect((reparsed as ToolResponseOk).result).toEqual(example.responseOk.result);
        }
    });

    /**
     * The activity fields of the snapshot hops: the "after" hop's report and
     * cursor, the cursor-only hop (`_activity`), and the cursor in the data of
     * a no-page refusal. Each response equals its example in
     * `tests/contract/fixtures/read_page.json` ("snapshot-after-activity",
     * "activity-only", "snapshot-no-page"), which the Swift fixture validator
     * also decodes. The activity log is a fixed fake: what it reports is
     * `tests/unit/drains/activity.test.ts`'s subject.
     */
    it('read_page activity hops round-trip as their fixture examples', async () => {
        const fixture = JSON.parse(readFileSync(path.join(import.meta.dir, 'fixtures', 'read_page.json'), 'utf8')) as {
            examples: { name: string, request: ToolRequest, responseOk?: ToolResponse, responseErr?: ToolResponse }[]
        };
        const epoch = '3f2b9c1e-6a4d-4e8b-9c2a-1d5e7f9a0b3c';
        const activity: ActivityLog = {
            cursor: () => `${epoch}:44`,
            since:  (_tabId, cursor) => (cursor === `${epoch}:41`
                ? {
                    consoleMessages: { entries: [{ level: 'error', text: 'Uncaught TypeError: cart.total is not a function' }] },
                    failedRequests:  { entries: [{ method: 'POST', url: 'https://example.com/api/cart', status: 500 }] },
                }
                : {}),
        };
        const pageBrowser = makeContractBrowser({
            tabs: [
                { id: 1, windowId: 1, index: 0, url: 'https://example.com', title: 'Example', active: true },
                { id: 2, windowId: 1, index: 1, url: '', title: '', active: false },
            ],
            executeScriptByFnName: {
                readPageInjected: {
                    root:       { refId: 'ref_1', tagName: 'BODY', role: '', name: '', attributes: {}, children: [] },
                    truncated:  false,
                    url:        'https://example.com',
                    title:      'Example',
                    counter:    PAGE_COUNTER,
                    documentId: 1_700_000_000_123.25,
                },
            },
        });
        const { registry: baseRegistry } = buildContractRegistry();
        const registry: ToolRegistry = { ...baseRegistry, read_page: buildReadPageHandler({ browser: pageBrowser, refHwm, activity }) };
        for(const name of ['snapshot-after-activity', 'activity-only', 'snapshot-no-page']) {
            const example = fixture.examples.find(e => e.name === name);
            const expected = example?.responseOk ?? example?.responseErr;
            if(example === undefined || expected === undefined) {
                throw new Error(`fixture example ${name} missing`);
            }
            const responses: ToolResponse[] = [];
            await dispatch(parseEnvelope(structuredClone(example.request)), (r) => {
                responses.push(r);
            }, { registry });
            expect(parseEnvelope(structuredClone(responses[0]))).toEqual(expected);
        }
    });
});
