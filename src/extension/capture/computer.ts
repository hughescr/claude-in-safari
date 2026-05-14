/**
 * `computer` tool handler.
 *
 * The Chrome-upstream `computer` action is a kitchen sink covering pointer,
 * keyboard, scroll, and capture. On Safari WebExtensions:
 *
 * | Action            | v1 status   | Why |
 * |-------------------|-------------|-----|
 * | `screenshot`      | implemented (JS, primary) | `captureVisibleTab` |
 * | `wait`            | implemented (JS, primary) | `setTimeout`, capped at 10s — **not alarm-safe, see note below** |
 * | `scroll`          | implemented (JS, primary) | `executeScript` injects `window.scrollBy` |
 * | `scroll_to`       | implemented (JS, primary) | ref-map → `scrollIntoView` |
 * | `hover`           | partial (JS, primary)     | synthetic `mouseover` (no native CSS hover) |
 * | `type`            | implemented (Swift `InputEventBridge`, primary) — JS `execCommand` impl below is a fallback |
 * | `key`             | implemented (Swift `InputEventBridge`, primary) — JS throws `NotSupportedError` if reached |
 * | `left_click` and friends | implemented (Swift `InputEventBridge` for `coordinate`; JS synthetic-event for `ref`) |
 * | `left_click_drag` | implemented (Swift `InputEventBridge` for both-coords; JS path narrowed — see below) |
 * | `zoom`            | NotSupported | OffscreenCanvas + cropping deferred to a future phase |
 * | `save_to_disk` flag | NotSupported on this layer | will return data URL only; persistence needs the host app |
 *
 * ## Routing
 *
 * In production, `app/ClaudeSafariConnector/ToolDispatcher.swift` intercepts
 * click / drag / type / key actions that carry an explicit `coordinate` and
 * serves them via `CGEventBridge` (real OS-level HID events). When a click
 * action carries a `ref` instead — the common pattern after `read_page` /
 * `find` — the native path can't resolve the per-tab ref-map and defers to
 * the JS code below.
 *
 * The JS click/drag handler resolves the ref through the per-tab ref-map,
 * injects a page-world function via `executeScript({ world: 'MAIN' })` that
 * scrolls the element into view and dispatches a synthetic `MouseEvent`,
 * and echoes the resolved viewport-center coordinate back to the caller.
 * Synthetic DOM events are not OS-level: most sites accept them
 * transparently; a few sites (e.g. heavy anti-bot frameworks) distinguish
 * synthesized from real events. Documented v1 trade-off.
 *
 * `left_click_drag` is intentionally narrowed in the JS path: only the
 * "both endpoints are pixel coordinates" case routes through the native
 * bridge; `ref`-based start/end raise `InvalidParamsError` here, with a
 * clear pointer to use coordinates until follow-up work covers it.
 *
 * The remaining `NotSupportedError`s carry a `requires` tag identifying
 * the missing capability (e.g. `native_bridge` for actions that need the
 * Swift host process) so the dispatcher's tooling can surface a coherent
 * message if a future code path does route through the .appex (e.g. a
 * non-macOS host).
 *
 * ## v1 limitation: `wait` and bg-page unloads
 *
 * The `computer.wait` action suspends execution via `setTimeout` for up to
 * 10 s. If Safari unloads the bg page mid-wait (idle-unload cycle), the
 * `await` is abandoned — the host's 30 s mailbox timeout will eventually
 * surface the failure to the model as a timeout error. There is no reliable
 * workaround within the WebExtensions model for a multi-second synchronous
 * wait that must survive a page unload. Callers should avoid issuing `wait`
 * actions during periods when the bg page is likely to be idle.
 */

import {
    InvalidParamsError,
    InvalidRefError,
    InvariantViolationError,
    NotSupportedError,
    TabNotFoundError
} from '../../errors';
import { type RefMap, validateRefId } from '../../shared';
import { isObject } from '../../utils';
import {
    type InjectedClickArgs,
    type InjectedClickDefaults,
    type InjectedClickResult,
    type InjectedHoverArgs,
    type InjectedHoverResult,
    type InjectedScrollArgs,
    type InjectedScrollResult,
    type InjectedScrollToArgs,
    type InjectedScrollToResult,
    type InjectedTypeArgs,
    type InjectedTypeResult,
    clickInjected,
    hoverInjected,
    scrollInjected,
    scrollToInjected,
    typeInjected
} from './injected-scroll';
import { type CaptureBrowserApi, captureTabScreenshot } from './screenshot';

interface ExecuteScriptFrameResult<T> { result?: T, error?: unknown }

/** Aggregate browser API surface used by computer. */
export interface ComputerBrowserApi extends CaptureBrowserApi {
    scripting: {
        executeScript: <T, A extends unknown[]>(
            details: {
                target: { tabId: number, allFrames?: boolean }
                func:   (...args: A) => T
                args:   A
                world?: 'MAIN' | 'ISOLATED'
            }
        ) => Promise<ExecuteScriptFrameResult<T>[]>
    }
}

/**
 * Optional `tabs.update` shape used by the `_resolveOnly` path to
 * activate the target tab in its window. Kept SEPARATE from
 * `ComputerBrowserApi` because different consumers (the production
 * polyfill, the contract-test browser, the unit-test fake) supply
 * subtly different `tabs.update` signatures — typing it directly on
 * `ComputerBrowserApi` would force them all to widen to a shared
 * superset.
 *
 * We probe at runtime via `findTabsUpdate(deps.browser)` instead and
 * accept whichever signature happens to be present. The only
 * properties we ever set on the second arg are `active: true`;
 * never `focused: true` (that would bring Safari to the foreground).
 */
interface TabsUpdateLike {
    update: (tabId: number, properties: { active?: boolean }) => Promise<unknown>
}

function findTabsUpdate(browser: ComputerBrowserApi): TabsUpdateLike['update'] | undefined {
    const t = (browser as unknown as { tabs?: { update?: unknown } }).tabs;
    if(t && typeof t.update === 'function') {
        return t.update as TabsUpdateLike['update'];
    }
    return undefined;
}

/** Action subset implemented client-side. */
type ComputerAction
    = | 'screenshot'
      | 'wait'
      | 'scroll'
      | 'scroll_to'
      | 'hover'
      | 'type'
      | 'key'
      | 'left_click'
      | 'right_click'
      | 'double_click'
      | 'triple_click'
      | 'left_click_drag'
      | 'zoom';

const ALL_ACTIONS: ReadonlySet<ComputerAction> = new Set<ComputerAction>([
    'screenshot', 'wait', 'scroll', 'scroll_to', 'hover', 'type', 'key',
    'left_click', 'right_click', 'double_click', 'triple_click',
    'left_click_drag', 'zoom',
]);

interface ComputerParams {
    action:           ComputerAction
    tabId:            number
    duration?:        number
    coordinate?:      readonly [number, number]
    startCoordinate?: readonly [number, number]
    region?:          readonly [number, number, number, number]
    text?:            string
    ref?:             string
    scrollDirection?: 'up' | 'down' | 'left' | 'right'
    scrollAmount?:    number
    saveToDisk?:      boolean
    /**
     * Internal sentinel set by the Swift `ToolDispatcher` when it needs the
     * click-family handler to resolve `ref` → element bounding-rect center
     * WITHOUT dispatching the synthetic mouse-event sequence. The dispatcher
     * uses the returned coordinate to synthesize a real CGEvent click via
     * `CGEvent.postToPid`. The synthetic-event fallback path is suppressed
     * so the user-visible result is a single, trusted-event click rather
     * than overlapping synthetic + native dispatches.
     *
     * Never set by MCP clients — the parameter is not in the upstream
     * schema and would be silently ignored even if it were. It's a
     * dispatcher-internal protocol detail.
     */
    resolveOnly?:     boolean
}

const MAX_WAIT_SECONDS = 10;

function parseParams(raw: unknown): ComputerParams {
    if(!isObject(raw)) {
        throw new InvalidParamsError('computer: params must be an object');
    }
    const { action, tabId } = raw;
    if(typeof action !== 'string' || !ALL_ACTIONS.has(action as ComputerAction)) {
        throw new InvalidParamsError(`computer: unknown action "${String(action)}"`, { received: action });
    }
    if(typeof tabId !== 'number' || !Number.isInteger(tabId)) {
        throw new InvalidParamsError('computer: tabId must be an integer', { received: tabId });
    }
    const out: ComputerParams = {
        action: action as ComputerAction,
        tabId,
    };
    const { duration, coordinate, start_coordinate: startCoordinate, region, text, ref, scroll_direction: scrollDirection, scroll_amount: scrollAmount, save_to_disk: saveToDisk, _resolveOnly: resolveOnly } = raw;
    if(duration !== undefined) {
        if(typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
            throw new InvalidParamsError('computer: duration must be a non-negative number', { received: duration });
        }
        out.duration = duration;
    }
    if(coordinate !== undefined) {
        out.coordinate = parseTuple(coordinate, 2, 'coordinate') as [number, number];
    }
    if(startCoordinate !== undefined) {
        out.startCoordinate = parseTuple(startCoordinate, 2, 'start_coordinate') as [number, number];
    }
    if(region !== undefined) {
        out.region = parseTuple(region, 4, 'region') as [number, number, number, number];
    }
    if(text !== undefined) {
        if(typeof text !== 'string') {
            throw new InvalidParamsError('computer: text must be a string', { received: text });
        }
        out.text = text;
    }
    if(ref !== undefined) {
        // Allowlist enforcement at the boundary: every ref-accepting computer
        // action (left_click, right_click, double_click, triple_click,
        // left_click_drag, scroll_to, hover) must reject anything outside
        // `ref_<digits>` before the value is forwarded to the per-tab
        // ref-map. See `validateRefId` docstring for the threat model.
        validateRefId(ref, 'computer');
        out.ref = ref;
    }
    if(scrollDirection !== undefined) {
        if(scrollDirection !== 'up' && scrollDirection !== 'down' && scrollDirection !== 'left' && scrollDirection !== 'right') {
            throw new InvalidParamsError('computer: scroll_direction must be up|down|left|right', { received: scrollDirection });
        }
        out.scrollDirection = scrollDirection;
    }
    if(scrollAmount !== undefined) {
        if(typeof scrollAmount !== 'number' || !Number.isFinite(scrollAmount) || scrollAmount <= 0) {
            throw new InvalidParamsError('computer: scroll_amount must be a positive number', { received: scrollAmount });
        }
        out.scrollAmount = scrollAmount;
    }
    if(saveToDisk !== undefined) {
        if(typeof saveToDisk !== 'boolean') {
            throw new InvalidParamsError('computer: save_to_disk must be a boolean', { received: saveToDisk });
        }
        out.saveToDisk = saveToDisk;
    }
    if(resolveOnly !== undefined) {
        // Parsed for ANY action even though only click-family,
        // `left_click_drag`, `type`, and `key` actually consume it.
        // The Swift dispatcher is the only legitimate caller (the MCP
        // server strips underscore-prefixed args at the boundary —
        // see `MCPServer.sanitizeMCPArguments`), so we trust it
        // enough to validate type only and pass through. Harmless on
        // other actions: `doResolveOnly` runs the JS short-circuit
        // and returns whatever rect data the page world exposes.
        if(typeof resolveOnly !== 'boolean') {
            throw new InvalidParamsError('computer: _resolveOnly must be a boolean', { received: resolveOnly });
        }
        out.resolveOnly = resolveOnly;
    }
    return out;
}

function parseTuple(value: unknown, length: 2 | 4, field: string): readonly number[] {
    if(!Array.isArray(value) || value.length !== length) {
        throw new InvalidParamsError(`computer: ${field} must be an array of length ${length.toString()}`, { received: value });
    }
    for(const v of value) {
        if(typeof v !== 'number' || !Number.isFinite(v)) {
            throw new InvalidParamsError(`computer: ${field} entries must be finite numbers`, { received: value });
        }
    }
    return value as readonly number[];
}

interface ComputerHandlerDeps {
    browser:     ComputerBrowserApi
    refMap:      RefMap
    /** Override `setTimeout` for `wait` action. Tests pass a deterministic stub. */
    setTimeout?: (cb: () => void, ms: number) => unknown
}

function unwrapFrame<T>(frames: ExecuteScriptFrameResult<T>[], action: string, tabId: number): T {
    if(frames.length === 0) {
        throw new InvariantViolationError(`computer.${action}`, 'executeScript returned no frame results', { tabId });
    }
    const first = frames[0];
    if(first === undefined) {
        throw new InvariantViolationError(`computer.${action}`, 'first frame result undefined', { tabId });
    }
    if(first.error !== undefined) {
        const err = first.error;
        if(err instanceof Error && /no tab with id/i.test(err.message)) {
            throw new TabNotFoundError(`computer.${action}: tab ${tabId.toString()} not found`, { tabId });
        }
        if(err instanceof Error) {
            throw err;
        }
        throw new InvariantViolationError(`computer.${action}`, 'executeScript reported a non-Error error', { error: err });
    }
    if(first.result === undefined) {
        throw new InvariantViolationError(`computer.${action}`, 'executeScript returned no result', { tabId });
    }
    return first.result;
}

function callExecuteScript<T, A extends unknown[]>(
    deps: ComputerHandlerDeps,
    tabId: number,
    func: (...args: A) => T,
    args: A
): Promise<ExecuteScriptFrameResult<T>[]> {
    return deps.browser.scripting.executeScript<T, A>({
        target: { tabId },
        func,
        args,
        world:  'MAIN',
    });
}

interface ComputerResult {
    action:               ComputerAction
    tabId:                number
    /** Present for `screenshot` and `zoom`. */
    imageId?:             string
    format?:              'png'
    dataUrl?:             string
    /** Present for `wait`. */
    waitedMs?:            number
    /** Present for `scroll`. */
    scrolledX?:           number
    scrolledY?:           number
    /** Present for `scroll_to`. */
    scrolled?:            boolean
    /** Present for `hover`. */
    hovered?:             boolean
    /** Present for `type`. */
    typed?:               boolean
    method?:              'execCommand' | 'value-set'
    reason?:              string
    /** Echo of the requested save_to_disk flag for the screenshot path. */
    saveToDiskRequested?: boolean
    /** Present for click actions: synthetic-event success + resolved center. */
    clicked?:             boolean
    /** Echo of the resolved ref (click via ref-map). */
    ref?:                 string
    /** Resolved viewport-center coordinate after a ref-based click. */
    coordinate?:          readonly [number, number]
    /**
     * Present for click actions: `false` if the resolved element had a
     * zero-area bounding rect (e.g. `display: none`, off-screen, collapsed).
     * Events were still dispatched, but the click is unlikely to have a
     * user-visible effect.
     */
    visible?:             boolean
    /**
     * Per-event `defaultPrevented` flags from the synthetic click sequence.
     * Each key (`pointerdown`, `mousedown`, `pointerup`, `mouseup`, `click`
     * or `contextmenu`, optional `dblclick`) is `true` when a page listener
     * called `preventDefault()` on that step, `false` otherwise. Lets the
     * model detect input throttling, drag-prevention, or anti-bot handlers
     * that actively reject the click. See {@link InjectedClickDefaults}.
     */
    defaults?:            InjectedClickDefaults
    /**
     * Present on `_resolveOnly` responses: the target tab's OUTER
     * WINDOW rectangle in global screen coordinates (top-left origin,
     * matching CGEvent's coordinate space). The Swift dispatcher uses
     * this rect to identify the target tab's AX window in multi-window
     * Safari sessions; it then descends INTO that window's AX hierarchy
     * to read the AXWebArea position+size, which is the precise
     * viewport origin for coordinate translation. Never set by MCP
     * clients; it's a dispatcher-internal protocol field tied to
     * `_resolveOnly`.
     */
    windowScreenRect?:    { x: number, y: number, width: number, height: number }
}

export function buildComputerHandler(deps: ComputerHandlerDeps): (params: unknown, ctx: { mcpUuid: string }) => Promise<ComputerResult> {
    const setTimeoutFn = deps.setTimeout ?? globalThis.setTimeout.bind(globalThis);
    return async (rawParams: unknown, ctx: { mcpUuid: string }): Promise<ComputerResult> => {
        const parsed = parseParams(rawParams);
        const mcpUuid = ctx.mcpUuid;
        // Dispatcher-internal "resolve only" short-circuit. The Swift
        // dispatcher invokes this to (a) resolve a `ref` to its rect
        // center, AND/OR (b) fetch the target tab's viewport screen
        // rect so it can translate viewport coords to screen coords
        // for the CORRECT tab's window — even when Safari has multiple
        // windows. Returns without dispatching synthetic events.
        // Accepted on any click-family action (and on `type`/`key`
        // with no coordinate, where Swift only needs the rect to
        // identify the AX window).
        if(parsed.resolveOnly === true) {
            return doResolveOnly(parsed, deps, mcpUuid);
        }
        switch(parsed.action) {
            case 'screenshot': {
                return doScreenshot(parsed, deps.browser);
            }
            case 'wait': {
                return doWait(parsed, setTimeoutFn);
            }
            case 'scroll': {
                return doScroll(parsed, deps);
            }
            case 'scroll_to': {
                return doScrollTo(parsed, deps, mcpUuid);
            }
            case 'hover': {
                return doHover(parsed, deps, mcpUuid);
            }
            case 'type': {
                return doType(parsed, deps);
            }
            case 'key': {
                throw new NotSupportedError(
                    'computer.key: synthetic KeyboardEvents do not trigger native input handling. '
                    + 'Real key presses require the native bridge (planned: P11 CGEvent).',
                    { tool: 'computer', action: 'key', requires: 'native_bridge' }
                );
            }
            case 'left_click':
            case 'right_click':
            case 'double_click':
            case 'triple_click': {
                return doRefClick(parsed.action, parsed, deps, mcpUuid);
            }
            case 'left_click_drag': {
                return doRefDrag(parsed);
            }
            case 'zoom': {
                throw new NotSupportedError(
                    'computer.zoom: viewport-region capture (capture + canvas crop) is '
                    + 'deferred to a follow-up phase.',
                    { tool: 'computer', action: 'zoom' }
                );
            }
        }
    };
}

async function doScreenshot(
    params: ComputerParams,
    browser: ComputerBrowserApi
): Promise<ComputerResult> {
    const shot = await captureTabScreenshot(browser, params.tabId);
    const out: ComputerResult = {
        action:  'screenshot',
        tabId:   params.tabId,
        imageId: shot.imageId,
        format:  shot.format,
        dataUrl: shot.dataUrl,
    };
    if(params.saveToDisk === true) {
        // Document that disk persistence is a P11 native-bridge job; we still
        // return the data URL so the caller has the bytes.
        out.saveToDiskRequested = true;
    }
    return out;
}

async function doWait(
    params: ComputerParams,
    setTimeoutFn: (cb: () => void, ms: number) => unknown
): Promise<ComputerResult> {
    if(params.duration === undefined) {
        throw new InvalidParamsError('computer.wait: duration is required');
    }
    const seconds = Math.min(params.duration, MAX_WAIT_SECONDS);
    const ms = Math.max(0, Math.floor(seconds * 1000));
    await new Promise<void>((resolve) => {
        setTimeoutFn(() => {
            resolve();
        }, ms);
    });
    return { action: 'wait', tabId: params.tabId, waitedMs: ms };
}

async function doScroll(
    params: ComputerParams,
    deps: ComputerHandlerDeps
): Promise<ComputerResult> {
    if(params.scrollDirection === undefined) {
        throw new InvalidParamsError('computer.scroll: scroll_direction is required');
    }
    const args: InjectedScrollArgs = {
        direction: params.scrollDirection,
        amount:    params.scrollAmount ?? 3,
    };
    if(params.coordinate !== undefined) {
        args.x = params.coordinate[0];
        args.y = params.coordinate[1];
    }
    let frames: ExecuteScriptFrameResult<InjectedScrollResult>[];
    try {
        frames = await callExecuteScript(deps, params.tabId, scrollInjected, [args]);
    } catch (err) {
        if(err instanceof Error && /no tab with id/i.test(err.message)) {
            throw new TabNotFoundError(`computer.scroll: tab ${params.tabId.toString()} not found`, { tabId: params.tabId });
        }
        throw err;
    }
    const result = unwrapFrame(frames, 'scroll', params.tabId);
    return {
        action:    'scroll',
        tabId:     params.tabId,
        scrolledX: result.scrolledX,
        scrolledY: result.scrolledY,
    };
}

async function doScrollTo(
    params: ComputerParams,
    deps: ComputerHandlerDeps,
    mcpUuid: string
): Promise<ComputerResult> {
    if(params.ref === undefined) {
        throw new InvalidParamsError('computer.scroll_to: ref is required');
    }
    const entry = deps.refMap.resolve(params.tabId, mcpUuid, params.ref);
    if(entry === undefined) {
        // Distinct from `InvalidParamsError`: the ref is well-formed (it
        // passed `validateRefId` at parse time) but no longer present in the
        // per-tab ref-map — typically because the tab was reloaded/navigated
        // since `read_page` last allocated it. `InvalidRefError` signals
        // "re-issue read_page", whereas `InvalidParamsError` would imply the
        // caller sent garbage. Mirrors `doRefClick`'s behavior so the model
        // sees a consistent error code across all ref-accepting actions.
        throw new InvalidRefError(
            `computer.scroll_to: ref "${params.ref}" not found for tab ${params.tabId.toString()}`,
            { ref: params.ref, tabId: params.tabId }
        );
    }
    const args: InjectedScrollToArgs = { selector: entry.selector };
    let frames: ExecuteScriptFrameResult<InjectedScrollToResult>[];
    try {
        frames = await callExecuteScript(deps, params.tabId, scrollToInjected, [args]);
    } catch (err) {
        if(err instanceof Error && /no tab with id/i.test(err.message)) {
            throw new TabNotFoundError(`computer.scroll_to: tab ${params.tabId.toString()} not found`, { tabId: params.tabId });
        }
        throw err;
    }
    const result = unwrapFrame(frames, 'scroll_to', params.tabId);
    if(!result.scrolled) {
        // Ref was in the map but the element vanished from the live DOM
        // between `read_page` and now (page rerendered). Same semantic as
        // `doRefClick`: throw `InvalidRefError` so the caller knows to
        // re-issue `read_page` rather than re-trying with the stale ref.
        throw new InvalidRefError(
            `computer.scroll_to: ref "${params.ref}" did not resolve to an element on the live page`,
            { ref: params.ref, tabId: params.tabId, reason: result.reason }
        );
    }
    const out: ComputerResult = {
        action:   'scroll_to',
        tabId:    params.tabId,
        scrolled: result.scrolled,
    };
    if(result.reason !== undefined) {
        out.reason = result.reason;
    }
    return out;
}

async function doHover(
    params: ComputerParams,
    deps: ComputerHandlerDeps,
    mcpUuid: string
): Promise<ComputerResult> {
    const args: InjectedHoverArgs = {};
    const ref = params.ref;
    const usingRef = typeof ref === 'string';
    if(usingRef) {
        const entry = deps.refMap.resolve(params.tabId, mcpUuid, ref);
        if(entry === undefined) {
            // See doScrollTo / doRefClick: ref well-formed but absent from
            // the per-tab map — escalate to `InvalidRefError` so the model
            // gets a uniform "re-issue read_page" signal.
            throw new InvalidRefError(
                `computer.hover: ref "${ref}" not found for tab ${params.tabId.toString()}`,
                { ref, tabId: params.tabId }
            );
        }
        args.selector = entry.selector;
    } else if(params.coordinate === undefined) {
        throw new InvalidParamsError('computer.hover: either ref or coordinate is required');
    } else {
        args.x = params.coordinate[0];
        args.y = params.coordinate[1];
    }
    let frames: ExecuteScriptFrameResult<InjectedHoverResult>[];
    try {
        frames = await callExecuteScript(deps, params.tabId, hoverInjected, [args]);
    } catch (err) {
        if(err instanceof Error && /no tab with id/i.test(err.message)) {
            throw new TabNotFoundError(`computer.hover: tab ${params.tabId.toString()} not found`, { tabId: params.tabId });
        }
        throw err;
    }
    const result = unwrapFrame(frames, 'hover', params.tabId);
    if(!result.hovered && usingRef) {
        // Ref-based hover where the live DOM no longer holds the element.
        // Coordinate-based hover staying with the soft `{hovered:false}`
        // path is intentional: a coordinate that lands on whitespace is a
        // legitimate user query, not a stale ref. Refs, by contrast, were
        // earned via `read_page` and silent failure would leave the model
        // with no recovery path other than refetching anyway.
        throw new InvalidRefError(
            `computer.hover: ref "${ref}" did not resolve to an element on the live page`,
            { ref, tabId: params.tabId, reason: result.reason }
        );
    }
    const out: ComputerResult = {
        action:  'hover',
        tabId:   params.tabId,
        hovered: result.hovered,
    };
    if(result.reason !== undefined) {
        out.reason = result.reason;
    }
    return out;
}

async function doType(
    params: ComputerParams,
    deps: ComputerHandlerDeps
): Promise<ComputerResult> {
    if(typeof params.text !== 'string') {
        throw new InvalidParamsError('computer.type: text is required');
    }
    const args: InjectedTypeArgs = { text: params.text };
    let frames: ExecuteScriptFrameResult<InjectedTypeResult>[];
    try {
        frames = await callExecuteScript(deps, params.tabId, typeInjected, [args]);
    } catch (err) {
        if(err instanceof Error && /no tab with id/i.test(err.message)) {
            throw new TabNotFoundError(`computer.type: tab ${params.tabId.toString()} not found`, { tabId: params.tabId });
        }
        throw err;
    }
    const result = unwrapFrame(frames, 'type', params.tabId);
    if(!result.typed) {
        throw new NotSupportedError(
            'computer.type: synthetic typing failed for this element. Real keyboard '
            + 'input requires the native bridge (planned: P11 CGEvent).',
            { tool: 'computer', action: 'type', reason: result.reason, requires: 'native_bridge' }
        );
    }
    const out: ComputerResult = {
        action: 'type',
        tabId:  params.tabId,
        typed:  result.typed,
    };
    if(result.method !== undefined) {
        out.method = result.method;
    }
    return out;
}

type ClickAction = 'left_click' | 'right_click' | 'double_click' | 'triple_click';

/**
 * Map a click action to the {@link InjectedClickArgs.kind} discriminator.
 * The call site in {@link doRefClick} has already narrowed to {@link ClickAction},
 * so this is a static record lookup with no runtime branching.
 */
const CLICK_KIND_BY_ACTION: Readonly<Record<ClickAction, InjectedClickArgs['kind']>> = {
    left_click:   'left',
    right_click:  'right',
    double_click: 'double',
    triple_click: 'triple',
};

/**
 * Click resolution path for `left_click` / `right_click` / `double_click` /
 * `triple_click`. The native Swift bridge already handles the
 * `coordinate`-only case; this handler runs when the dispatcher deferred
 * because the call carries a `ref` (or no positional info at all).
 *
 * Strategy: resolve the ref → CSS selector via the per-tab ref-map, then
 * inject {@link clickInjected} into the page world to dispatch the
 * appropriate synthetic `MouseEvent` and report back the bounding-rect
 * center so callers can echo it.
 */
async function doRefClick(
    action: ClickAction,
    params: ComputerParams,
    deps: ComputerHandlerDeps,
    mcpUuid: string
): Promise<ComputerResult> {
    if(typeof params.ref !== 'string') {
        throw new InvalidParamsError(
            `computer.${action}: ref or coordinate is required`,
            { tool: 'computer', action }
        );
    }
    const entry = deps.refMap.resolve(params.tabId, mcpUuid, params.ref);
    if(entry === undefined) {
        throw new InvalidRefError(
            `computer.${action}: ref "${params.ref}" not found for tab ${params.tabId.toString()}`,
            { ref: params.ref, tabId: params.tabId }
        );
    }
    const args: InjectedClickArgs = {
        kind:     CLICK_KIND_BY_ACTION[action],
        selector: entry.selector,
    };
    let frames: ExecuteScriptFrameResult<InjectedClickResult>[];
    try {
        frames = await callExecuteScript(deps, params.tabId, clickInjected, [args]);
    } catch (err) {
        if(err instanceof Error && /no tab with id/i.test(err.message)) {
            throw new TabNotFoundError(
                `computer.${action}: tab ${params.tabId.toString()} not found`,
                { tabId: params.tabId }
            );
        }
        throw err;
    }
    const result = unwrapFrame(frames, action, params.tabId);
    if(!result.clicked) {
        throw new InvalidRefError(
            `computer.${action}: ref "${params.ref}" did not resolve to an element on the live page`,
            { ref: params.ref, tabId: params.tabId, reason: result.reason }
        );
    }
    const out: ComputerResult = {
        action,
        tabId:   params.tabId,
        clicked: true,
        ref:     params.ref,
    };
    if(result.coordinate !== undefined) {
        out.coordinate = result.coordinate;
    }
    if(result.visible !== undefined) {
        out.visible = result.visible;
    }
    if(result.defaults !== undefined) {
        out.defaults = result.defaults;
    }
    return out;
}

/**
 * Resolve `selector` to its element's bounding-rect center in viewport
 * coordinates, WITHOUT dispatching any events. Used by the dispatcher's
 * ref-resolve hop: Swift takes the returned coordinate, converts viewport
 * → screen via Safari's WebArea frame, and synthesizes a CGEvent click.
 *
 * Errors:
 *   - `InvalidRefError` if the element is gone from the live DOM, or has
 *     a zero-area bounding rect (`display: none`, detached). A real click
 *     at a zero-area rect would be a no-op; surfacing the failure here
 *     lets the model re-issue `read_page` rather than getting a silent
 *     "nothing happened" outcome.
 *   - `TabNotFoundError` if the tab vanished between the parse and the
 *     `executeScript` call.
 */
/**
 * Centralised `_resolveOnly` dispatch. Returns viewport screen-rect
 * information for the target tab (and, when `params.ref` is set, the
 * ref's resolved rect-center coordinate). The Swift dispatcher uses
 * the returned rect to translate viewport coords to screen coords
 * for `CGEvent.postToPid` correctly per-tab — multi-window Safari
 * sessions route input to the right window.
 *
 * Important: the resolve hop also activates the target tab in its
 * window via `chrome.tabs.update({active: true})`. This is the
 * mechanism that, combined with Swift setting `kAXMainAttribute` on
 * the matching AX window, ensures `CGEvent.postToPid` keystrokes
 * land in the requested tab rather than whatever was previously
 * focused in Safari.
 */
async function doResolveOnly(
    params: ComputerParams,
    deps: ComputerHandlerDeps,
    mcpUuid: string
): Promise<ComputerResult> {
    // Activate the requested tab in its window FIRST so the JS that
    // computes window.screenX/Y reflects the (now-active) target tab.
    // Some Safari multi-window setups can have stale chrome geometry
    // for backgrounded tabs; activating before geometry resolution
    // eliminates that race.
    //
    // The activation is a no-op when the tab is already active, and
    // does NOT bring Safari to the foreground (only `windows.update`
    // with `focused: true` would do that, which we never call).
    try {
        const tabsUpdate = findTabsUpdate(deps.browser);
        if(tabsUpdate !== undefined) {
            await tabsUpdate(params.tabId, { active: true });
        }
    } catch (err) {
        if(err instanceof Error && /no tab with id/i.test(err.message)) {
            throw new TabNotFoundError(
                `computer.${params.action}: tab ${params.tabId.toString()} not found`,
                { tabId: params.tabId }
            );
        }
        // Other failures are non-fatal — Swift can still post events
        // to Safari's PID; only the window-focus invariant is weaker.
    }

    if(typeof params.ref === 'string') {
        // Ref-bearing resolve: look up the selector, then ask the
        // page world for both the rect center AND the viewport screen
        // rect in a single injected hop.
        const entry = deps.refMap.resolve(params.tabId, mcpUuid, params.ref);
        if(entry === undefined) {
            throw new InvalidRefError(
                `computer.${params.action}: ref "${params.ref}" not found for tab ${params.tabId.toString()}`,
                { ref: params.ref, tabId: params.tabId }
            );
        }
        const action = params.action as ClickAction;
        return resolveRefCoordinate(action, entry.selector, params, deps);
    }
    // Coordinate-only / focus-only resolve: just fetch the viewport
    // screen rect. Used by Swift for coordinate clicks (to translate
    // the user-supplied viewport coordinate) and for type/key without
    // coordinate (to find the matching AX window for focus).
    let frames: ExecuteScriptFrameResult<RefCoordinateResult>[];
    try {
        frames = await callExecuteScript(deps, params.tabId, viewportRectInjected, []);
    } catch (err) {
        if(err instanceof Error && /no tab with id/i.test(err.message)) {
            throw new TabNotFoundError(
                `computer.${params.action}: tab ${params.tabId.toString()} not found`,
                { tabId: params.tabId }
            );
        }
        throw err;
    }
    const result = unwrapFrame(frames, params.action, params.tabId);
    // `clicked: true` doubles as the resolve-only success sentinel.
    // The Swift dispatcher only inspects `windowScreenRect` (and
    // `coordinate` for ref-bearing resolves) from this payload; the
    // bool tells it the JS hop completed without throwing.
    const out: ComputerResult = {
        action:  params.action,
        tabId:   params.tabId,
        clicked: true,
    };
    if(result.windowScreenRect !== undefined) {
        out.windowScreenRect = result.windowScreenRect;
    }
    return out;
}

/**
 * Inject-into-page-world: return the target tab's OUTER WINDOW rect in
 * screen coordinates. Used by the resolve-only path when no ref is
 * supplied (i.e. coordinate-only clicks and type/key focus-fetch).
 *
 * The Swift dispatcher uses this rect to identify the target tab's
 * AX window in multi-window Safari sessions; it then descends the
 * matched window's AX hierarchy to find the AXWebArea and uses ITS
 * position as the viewport origin for coordinate translation. This
 * cleanly separates concerns: JS owns window identity (via
 * `window.screenX/Y/outerWidth/outerHeight`, which uniquely identify
 * the window), Swift owns intra-window geometry (via AX).
 *
 * Why NOT chrome-symmetry math here: subtracting half of
 * `outerWidth - innerWidth` to estimate the viewport's left edge
 * assumes browser chrome is split equally left/right. Safari with a
 * vertical tab sidebar puts ALL the chrome-width on the left, so
 * half-math under-shifts by tens of pixels and clicks land in the
 * sidebar. The window-rect-plus-AX-WebArea path bypasses this
 * assumption entirely.
 *
 * Return shape: the Swift dispatcher only inspects `windowScreenRect`
 * from this payload — the rect is absent (undefined) when
 * `screenX`/`screenY` are unavailable (cross-origin-locked-down page
 * world); in that case Swift falls back to AX-only translation. The
 * `found` field is fixed to `true` here purely so the shared
 * `RefCoordinateResult` type still typechecks; it carries no
 * semantic meaning on the geometry-only path (the element-resolution
 * meaning belongs to `refCoordinateInjected`).
 *
 * Geometry logic is inlined because `executeScript` serializes the
 * function and runs it in the page world — captured closures are
 * not available across that boundary.
 */
function viewportRectInjected(): RefCoordinateResult {
    const w = globalThis.window;
    if(typeof w.screenX !== 'number' || typeof w.screenY !== 'number') {
        // No screenX/Y available: omit `windowScreenRect` so the
        // dispatcher's `if (windowScreenRect !== undefined)` branch
        // routes to the AX-only fallback. `found: true` is a no-op
        // here — see the JSDoc on this function.
        return { found: true };
    }
    return {
        found:            true,
        windowScreenRect: {
            x:      w.screenX,
            y:      w.screenY,
            width:  w.outerWidth,
            height: w.outerHeight,
        },
    };
}

async function resolveRefCoordinate(
    action: ClickAction,
    selector: string,
    params: ComputerParams,
    deps: ComputerHandlerDeps
): Promise<ComputerResult> {
    let frames: ExecuteScriptFrameResult<RefCoordinateResult>[];
    try {
        frames = await callExecuteScript(deps, params.tabId, refCoordinateInjected, [{ selector }]);
    } catch (err) {
        if(err instanceof Error && /no tab with id/i.test(err.message)) {
            throw new TabNotFoundError(
                `computer.${action}: tab ${params.tabId.toString()} not found`,
                { tabId: params.tabId }
            );
        }
        throw err;
    }
    const result = unwrapFrame(frames, action, params.tabId);
    if(!result.found || result.x === undefined || result.y === undefined) {
        throw new InvalidRefError(
            `computer.${action}: ref "${params.ref ?? ''}" did not resolve to an element on the live page`,
            { ref: params.ref, tabId: params.tabId, reason: result.reason }
        );
    }
    const out: ComputerResult = {
        action,
        tabId:      params.tabId,
        clicked:    true,
        ref:        params.ref,
        coordinate: [result.x, result.y] as readonly [number, number],
        visible:    result.visible ?? true,
    };
    if(result.windowScreenRect !== undefined) {
        out.windowScreenRect = result.windowScreenRect;
    }
    return out;
}

/**
 * Shape returned by {@link refCoordinateInjected} (ref-bearing resolve)
 * AND {@link viewportRectInjected} (geometry-only resolve). Carries the
 * resolved viewport coordinate plus the target tab's OUTER WINDOW rect
 * in screen coordinates. Swift uses the window rect to identify the
 * matching AX window in multi-window Safari sessions, then descends to
 * find the AXWebArea inside that window — which is the precise viewport
 * origin for coordinate translation.
 *
 * NOTE on `found`: this field is **overloaded** across the two
 * functions that return this shape:
 *
 * - `refCoordinateInjected` (selector-based): `found` is the element-
 *   resolution result — `true` means the selector matched, `false`
 *   plus `reason` means it didn't.
 * - `viewportRectInjected` (geometry-only): `found` is fixed to `true`
 *   regardless of whether `windowScreenRect` is present. The caller
 *   distinguishes "rect available" from "rect unavailable" by checking
 *   `windowScreenRect !== undefined`, NOT `found`.
 *
 * Splitting the type would be cleaner, but the two functions share the
 * `unwrapFrame` plumbing — keeping a single shape avoids duplicating
 * the executeScript wrapper for each variant.
 */
interface RefCoordinateResult {
    found:             boolean
    x?:                number
    y?:                number
    visible?:          boolean
    reason?:           string
    /**
     * The target tab's OUTER window rect in global screen coordinates
     * (top-left origin, points). Computed from `window.screenX`,
     * `window.screenY`, `window.outerWidth`, `window.outerHeight` —
     * the bounds of the entire Safari window including chrome.
     *
     * Used by Swift to find the matching AX window in multi-window
     * sessions. Swift then descends INTO that window's AX hierarchy
     * to read the AXWebArea position+size, which IS the viewport
     * origin (no chrome-symmetry assumptions). Absent only if the
     * page world is cross-origin-locked down enough that `screenX`
     * is unavailable; in that case Swift falls back to the AX
     * front-window WebArea (legacy path, multi-window unsafe).
     */
    windowScreenRect?: { x: number, y: number, width: number, height: number }
}

/**
 * Inject-into-page-world function: resolve `selector` to its first match,
 * scroll it into view, and return its bounding-rect center in viewport
 * CSS pixels PLUS the target tab's OUTER WINDOW rect in screen
 * coordinates. The window rect lets Swift identify the matching AX
 * window in multi-window Safari sessions.
 *
 * `window.screenX`/`screenY` give the window's top-left corner in
 * screen coords (origin: top-left of the primary display, matching
 * CGEvent's coordinate space). `window.outerWidth`/`outerHeight` give
 * the entire window's size including chrome. Swift descends into the
 * matched AX window to find the AXWebArea, which gives the precise
 * viewport origin — no chrome-symmetry math required (which would
 * break with Safari's vertical tab sidebar putting all chrome on the
 * left).
 */
function refCoordinateInjected(args: { selector: string }): RefCoordinateResult {
    // Geometry computation is inlined (rather than calling a helper)
    // because this function is serialized and executed in the page
    // world via `executeScript({ world: 'MAIN' })`; closures referenced
    // here would NOT be available across that boundary.
    const w = globalThis.window;
    let windowScreenRect: { x: number, y: number, width: number, height: number } | undefined;
    if(typeof w.screenX === 'number' && typeof w.screenY === 'number') {
        windowScreenRect = {
            x:      w.screenX,
            y:      w.screenY,
            width:  w.outerWidth,
            height: w.outerHeight,
        };
    }
    const el = globalThis.document.querySelector(args.selector);
    if(el === null) {
        return { found: false, reason: 'element-not-found', windowScreenRect };
    }
    el.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    const visible = rect.width > 0 && rect.height > 0;
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    return { found: true, x, y, visible, windowScreenRect };
}

/**
 * `left_click_drag` JS-path handler. The native Swift bridge serves the
 * "both endpoints are pixel coordinates" case directly. This JS path is
 * only reached when at least one endpoint is missing / `ref`-based — and
 * for v1 that's an explicit error: drag with a ref endpoint requires
 * resolving two element rects in the page world plus pointerdown /
 * pointermove / pointerup synthesis, which is out of scope here.
 */
function doRefDrag(_params: ComputerParams): Promise<ComputerResult> {
    return Promise.reject(new InvalidParamsError(
        'computer.left_click_drag: ref-based drag start/end is not yet supported '
        + 'in the JS path; pass both `start_coordinate` and `coordinate` as pixel '
        + 'tuples so the native bridge can synthesize the drag.',
        { tool: 'computer', action: 'left_click_drag', requires: 'native_bridge' }
    ));
}
