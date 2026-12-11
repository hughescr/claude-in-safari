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
 * | `scroll`          | implemented (dual-path) | trusted CGEvent fast-path when Safari is key window; synthetic WheelEvent + `scrollBy` fallback |
 * | `scroll_to`       | implemented (JS, primary) | ref registry lookup → `scrollIntoView` (JS-only, no fast-path) |
 * | `hover`           | implemented (dual-path) | trusted CGEvent fast-path when Safari is key window; synthetic pointer/mouse enter+move fallback |
 * | `type`            | implemented (Swift `InputEventBridge`, primary) — JS `execCommand` impl below is a fallback |
 * | `key`             | implemented (Swift `InputEventBridge`, primary) — JS throws `NotSupportedError` if reached |
 * | `left_click` and friends | implemented (dual-path) | trusted CGEvent fast-path when Safari is key window; synthetic DOM PointerEvent/MouseEvent fallback |
 * | `left_click_drag` | implemented (dual-path) | trusted CGEvent fast-path when Safari is key window (Swift `dispatchDragNatively` → `CGEventBridge.mouseDrag`); synthetic pointer/mouse down→move→up sequence fallback |
 * | `zoom`            | implemented (JS, primary) | captureVisibleTab + OffscreenCanvas crop to region |
 * | `save_to_disk` flag | Implemented (Swift post-processing) | JS echoes `saveToDiskRequested:true`; Swift `ToolDispatcher.saveScreenshotToDisk` writes a PNG via `SavedOutputStore` to the sandbox-container Caches `screenshots/` dir and injects `path` into the result |
 *
 * ## Routing
 *
 * Mouse interactions (`left_click`, `right_click`, `double_click`,
 * `triple_click`, `hover`, `scroll`) use a dual-path strategy coordinated
 * by the Swift `ToolDispatcher`:
 *
 *   - **Fast-path (trusted)**: when Safari is the key window AND the front
 *     window's current tab URL matches the target tab, the Swift dispatcher
 *     issues a `_resolveOnly` hop into this handler to translate viewport
 *     coordinates to screen coordinates, then delivers the event as a
 *     trusted CGEvent via the HID event tap (`isTrusted: true`). The MCP
 *     response carries `method: "native"`.
 *   - **Fallback (synthetic)**: any predicate miss silently falls through to
 *     synthetic DOM events injected into the target tab's page world
 *     (`isTrusted: false`). Sites that gate on `event.isTrusted` (anti-bot
 *     protections, native-menu triggers) may not respond on this path.
 *
 * `left_click_drag` now shares the click-family dual-path: a trusted CGEvent
 * fast-path in Swift (`dispatchDragNatively` → `CGEventBridge.mouseDrag`) when
 * Safari is the key window, with the JS-synthetic down→move→up sequence here as
 * the fallback. `scroll_to` remains JS-only (no fast-path).
 *
 * Keyboard (`type`, `key`) always routes through the native Swift
 * `InputEventBridge` (CGEvent.postToPid), which delivers real OS-level
 * HID events with `isTrusted: true`. The Swift dispatcher makes a
 * `_resolveOnly: true` hop back into this handler for type/key solely
 * to look up the target tab's URL so Safari's window stack can be
 * reordered to route keystrokes to the correct window.
 *
 * The `_resolveOnly` path is therefore used both for the mouse fast-path
 * (coordinate/screen translation) and for keyboard routing (URL lookup).
 *
 * The remaining `NotSupportedError`s carry a `requires` tag identifying
 * the missing capability (e.g. `native_bridge` for actions that need the
 * Swift host process).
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
 *
 * ## Hard-fail surface (synthetic DOM events cannot help)
 *
 * These actions cannot be accomplished with synthetic DOM events:
 * - Native `<input type=file>` picker
 * - WebAuthn / Passkey prompts (browser-gated, require real user gesture)
 * - `beforeunload` confirmation dialogs
 * - Autoplay / fullscreen / clipboard-paste user-activation gates
 * - Native OS drag-and-drop targets (desktop file drop)
 * - Gesture-gated OAuth `window.open` popups
 */

import {
    InvalidParamsError,
    InvariantViolationError,
    NotSupportedError
} from '../../errors';
import {
    type ExecuteScriptBrowserApi,
    type ExecuteScriptFrameResult,
    type RefHwm,
    callExecuteScript,
    refMissError,
    refNumber,
    requireTab,
    unwrapFrame as unwrapSharedFrame,
    validateRefId
} from '../../shared';
import { isObject } from '../../utils';
import {
    devicePixelRatioInjected,
    refCoordinateInjected,
    windowScreenOriginInjected
} from './injected-coordinates';
import {
    type InjectedClickArgs,
    type InjectedClickDefaults,
    type InjectedCoordinateClickArgs,
    type InjectedDragArgs,
    type InjectedHoverArgs,
    type InjectedScrollArgs,
    type InjectedScrollToArgs,
    type InjectedTypeArgs,
    clickInjected,
    coordinateClickInjected,
    dragInjected,
    hoverInjected,
    scrollInjected,
    scrollToInjected,
    typeInjected
} from './injected-scroll';
import { type CaptureBrowserApi, captureTabScreenshot } from './screenshot';
import { type ViewportSize, insideViewport } from './synthetic-events';

/** Aggregate browser API surface used by computer. */
export type ComputerBrowserApi = CaptureBrowserApi & ExecuteScriptBrowserApi;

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
    // boundary cast: ComputerBrowserApi is a minimal structural type; tabs.update exists at runtime but is not declared to avoid over-constraining the interface
    const t = (browser as unknown as { tabs?: { update?: unknown } }).tabs;
    if(t && typeof t.update === 'function') {
        // Bind to `t` so the method is not called detached — Safari's WebExtension
        // API methods lose their `this` binding when extracted from their host
        // object (same class of bug as connectNative; see connect.ts). Without
        // the bind, `tabs.update({active:true})` fires `onDisconnect` immediately
        // in Safari 26.
        return t.update.bind(t) as TabsUpdateLike['update'];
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
     * Optional modifier keys as a "+" separated string (e.g. "cmd+shift").
     * Parsed from the `modifiers` parameter; forwarded to injected event
     * helpers so synthetic events carry the correct `ctrlKey`/`shiftKey`/
     * `altKey`/`metaKey` flags.
     */
    modifiers?:       string
    /**
     * Internal sentinel set by the Swift `ToolDispatcher` when it needs the
     * click-family handler to resolve `ref` → element bounding-rect center
     * WITHOUT dispatching the synthetic mouse-event sequence. Used by the
     * native keyboard path (`type`, `key`) to look up the target tab's URL
     * so Swift can reorder Safari's window stack via Apple Events before
     * dispatching CGEvent keystrokes.
     *
     * Never set by MCP clients — the parameter is not in the upstream
     * schema and would be silently ignored even if it were. It's a
     * dispatcher-internal protocol detail.
     */
    resolveOnly?:     boolean
    /**
     * Internal sentinel (H-02): pair with `_resolveOnly: true` to suppress
     * the `tabs.update({active: true})` side-effect — the JS hop reads the
     * current active-tab state of the requested tab's window without
     * touching it. Used by the dispatcher's pre-/post-delivery verify on
     * the native keyboard fast-path so a successful verify isn't a
     * self-fulfilling prophecy.
     *
     * Like `_resolveOnly`, never set by MCP clients.
     */
    skipActivate?:    boolean
}

const MAX_WAIT_SECONDS = 10;

/** Validate and extract `duration` field into `out`. */
function parseDuration(raw: Record<string, unknown>, out: ComputerParams): void {
    const { duration } = raw;
    if(duration === undefined) {
        return;
    }
    if(typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0) {
        throw new InvalidParamsError('computer: duration must be a non-negative number', { received: duration });
    }
    out.duration = duration;
}

/** Validate and extract scroll fields into `out`. */
function parseScrollFields(raw: Record<string, unknown>, out: ComputerParams): void {
    const { scroll_direction: scrollDirection, scroll_amount: scrollAmount } = raw;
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
}

/** Validate and extract `text` field into `out`. */
function parseText(raw: Record<string, unknown>, out: ComputerParams): void {
    const { text } = raw;
    if(text === undefined) {
        return;
    }
    if(typeof text !== 'string') {
        throw new InvalidParamsError('computer: text must be a string', { received: text });
    }
    out.text = text;
}

/** Validate and extract scalar string/bool fields into `out`. */
function parseScalarFields(raw: Record<string, unknown>, out: ComputerParams): void {
    const { save_to_disk: saveToDisk, modifiers } = raw;
    if(saveToDisk !== undefined) {
        if(typeof saveToDisk !== 'boolean') {
            throw new InvalidParamsError('computer: save_to_disk must be a boolean', { received: saveToDisk });
        }
        out.saveToDisk = saveToDisk;
    }
    if(modifiers !== undefined) {
        if(typeof modifiers !== 'string') {
            throw new InvalidParamsError('computer: modifiers must be a string', { received: modifiers });
        }
        out.modifiers = modifiers;
    }
}

/** Validate and extract internal sentinel fields into `out`. */
function parseInternalFields(raw: Record<string, unknown>, out: ComputerParams): void {
    const { _resolveOnly: resolveOnly, _skipActivate: skipActivate } = raw;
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
    if(skipActivate !== undefined) {
        // Internal sentinel paired with `_resolveOnly: true` for the
        // pre-/post-delivery verify hop on the native keyboard fast-path.
        // Suppresses the `tabs.update({active: true})` side-effect so the
        // verify reads state without changing it.
        if(typeof skipActivate !== 'boolean') {
            throw new InvalidParamsError('computer: _skipActivate must be a boolean', { received: skipActivate });
        }
        out.skipActivate = skipActivate;
    }
}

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
    const { coordinate, start_coordinate: startCoordinate, region, ref } = raw;
    parseDuration(raw, out);
    if(coordinate !== undefined) {
        out.coordinate = parseTuple(coordinate, 2, 'coordinate') as [number, number];
    }
    if(startCoordinate !== undefined) {
        out.startCoordinate = parseTuple(startCoordinate, 2, 'start_coordinate') as [number, number];
    }
    if(region !== undefined) {
        out.region = parseTuple(region, 4, 'region') as [number, number, number, number];
    }
    parseText(raw, out);
    if(ref !== undefined) {
        // Allowlist enforcement at the boundary: every ref-accepting computer
        // action (left_click, right_click, double_click, triple_click,
        // left_click_drag, scroll_to, hover) must reject anything outside
        // `ref_<digits>` before its number is sent to the page as a
        // registry key. See `validateRefId` docstring for the threat model.
        validateRefId(ref, 'computer');
        out.ref = ref;
    }
    parseScrollFields(raw, out);
    parseScalarFields(raw, out);
    parseInternalFields(raw, out);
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
    /** The global ref high-water mark (`refHwm` singleton in production). */
    refHwm:      RefHwm
    /** Override `setTimeout` for `wait` action. Tests pass a deterministic stub. */
    setTimeout?: (cb: () => void, ms: number) => unknown
    /**
     * Override the OffscreenCanvas crop for `zoom`. Tests pass a deterministic
     * stub. Production default uses `fetch` + `createImageBitmap` +
     * `OffscreenCanvas` (available in the Safari WebExtension background page).
     */
    cropImage?:  (dataUrl: string, region: readonly [number, number, number, number]) => Promise<{ dataUrl: string }>
}

/** The shared {@link unwrapSharedFrame}, naming the tool `computer.<action>`. */
function unwrapFrame<T>(frames: ExecuteScriptFrameResult<T>[], action: string, tabId: number): T {
    return unwrapSharedFrame(frames, `computer.${action}`, tabId);
}

/**
 * The one out-of-viewport error. Every coordinate-taking pointer action's
 * injected function checks its points against the page viewport before it
 * does anything (`viewportMiss`), and reports `outsideViewport` instead of
 * acting; this turns that report into an `invalid_params` error naming the
 * first point outside. On the native path the report comes from the resolve
 * hop, so no screen point is produced and nothing is posted.
 */
function rejectOutsideViewport(result: { outsideViewport?: ViewportSize }, params: ComputerParams): void {
    const size = result.outsideViewport;
    if(size === undefined) {
        return;
    }
    const outside = pointerPoints(params).find(([, point]) => !insideViewport(point[0], point[1], size));
    const [name, point] = outside ?? ['coordinate', [Number.NaN, Number.NaN] as const];
    throw new InvalidParamsError(
        `computer.${params.action}: ${name} (${point[0].toString()}, ${point[1].toString()}) is outside the viewport `
        + `(${size.width.toString()}×${size.height.toString()} CSS pixels); scroll the target into view or use its ref.`,
        { tool: 'computer', action: params.action, [name]: point, viewport: size }
    );
}

/**
 * The viewport points a pointer action uses, each with its parameter name:
 * a drag's `start_coordinate` and `coordinate`, else the `coordinate` (if
 * any). These are the points its injected function checks.
 */
function pointerPoints(params: ComputerParams): [string, readonly [number, number]][] {
    const points: [string, readonly [number, number]][] = [];
    if(params.action === 'left_click_drag' && params.startCoordinate !== undefined) {
        points.push(['start_coordinate', params.startCoordinate]);
    }
    if(params.coordinate !== undefined) {
        points.push(['coordinate', params.coordinate]);
    }
    return points;
}

/**
 * `world` is selectable per call: coordinate-based actions (no ref) run
 * in MAIN since they hit-test via `elementFromPoint` and don't need the
 * ISOLATED-world registry. Ref-bearing actions (left_click(ref:),
 * hover(ref:), scroll_to, _resolveOnly with ref) run in ISOLATED because
 * the ref registry (`__csc_ref_registry__v3`) lives on the extension
 * content-script global — MAIN has no visibility into it, and the page
 * cannot read or tamper with it.
 *
 * The shared {@link callExecuteScript}, naming the tool `computer.<action>`:
 * a rejection for a tab that is gone is a `TabNotFoundError`, any other is
 * rethrown as it is.
 */
function executeInTab<T, A extends unknown[]>(
    deps: ComputerHandlerDeps,
    action: string,
    tabId: number,
    func: (...args: A) => T,
    args: A,
    world: 'MAIN' | 'ISOLATED' = 'MAIN'
): Promise<ExecuteScriptFrameResult<T>[]> {
    return callExecuteScript(deps, tabId, func, args, world, `computer.${action}`);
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
    /** Echo of the resolved ref (ref-based click). */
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
     * Present on `_resolveOnly` responses: the JS-computed screen-space
     * point Swift should dispatch the CGEvent at. Computed by adding
     * the viewport's screen origin (NOT simply `window.screenX/Y` — see
     * {@link windowScreenOriginInjected} for the chrome-offset derivation)
     * to the resolved viewport coordinate. JS owns this translation
     * because a sandboxed macOS app cannot use Accessibility APIs to
     * read another process's window geometry (see `docs/ENTITLEMENTS.md`).
     */
    screenCoordinate?:    readonly [number, number]
    /**
     * Present on `_resolveOnly` responses for `left_click_drag`: the
     * JS-computed screen-space point for the OTHER drag endpoint
     * (start vs. end is symmetric — the dispatcher passes its second
     * viewport coord in via the resolve request's `start_coordinate`
     * field and reads the JS translation back from this field).
     */
    screenEndCoordinate?: readonly [number, number]
    /**
     * Present on `_resolveOnly` responses: the URL of the target tab,
     * used by Swift as the match key when asking Safari (via Apple
     * Events) to reorder its window stack:
     *
     *     tell application "Safari"
     *       repeat with w in windows
     *         if URL of current tab of w is "<this-url>" then
     *           set index of w to 1
     *           exit repeat
     *         end if
     *       end repeat
     *     end tell
     *
     * Why URL and not `chrome.windows.id`: Safari's AppleScript window
     * ids are NOT the same numbers as the Web Extension `chrome.windows`
     * ids (smoke tests showed e.g. JS-id 209 vs AppleScript-id 18823).
     * There is no Web Extension API that exposes the AppleScript id.
     * `URL of current tab of window N` is a documented Safari
     * AppleScript property and is observable from both sides, so we
     * use it as the cross-runtime identifier.
     *
     * Match is exact-string against `chrome.tabs.get(tabId).url`. URL
     * collisions (two tabs at the same URL in different windows) would
     * route to whichever window matches first in Safari's iteration
     * order — a sentinel-fragment approach is a potential future
     * mitigation if URL collisions prove problematic in practice.
     */
    windowMatchURL?:      string
    /**
     * Present on `_resolveOnly` responses when the dispatcher pairs the
     * resolve with `_skipActivate: true` (the pre-/post-delivery verify
     * hop on the native keyboard fast-path). The id of the currently-
     * active tab in the requested tab's window. Compared against the
     * requested `tabId` to detect focus theft before/after CGEvent
     * keystroke delivery — a mismatch becomes a `tab_mismatch` error
     * rather than silent misdelivery (H-02).
     */
    activeTabIdInWindow?: number
    /**
     * URL of the active tab in the requested tab's window. Carried
     * alongside {@link activeTabIdInWindow} so the dispatcher can
     * surface a human-readable error payload on mismatch.
     */
    activeUrlInWindow?:   string
    /**
     * Present on `_resolveOnly` + `_skipActivate` responses: the
     * WebExtension window id of the requested tab (`tabs.get(tabId).windowId`).
     * `resize_window` returns it as its `windowId`.
     */
    windowId?:            number
    /**
     * Present for `zoom`: echo of the requested crop rect
     * `[x0, y0, x1, y1]` in viewport pixels. Lets callers correlate the
     * cropped image back to the original viewport coordinates.
     */
    region?:              readonly [number, number, number, number]
}

export function buildComputerHandler(deps: ComputerHandlerDeps): (params: unknown) => Promise<ComputerResult> {
    const setTimeoutFn = deps.setTimeout ?? globalThis.setTimeout.bind(globalThis);
    const cropImageFn = deps.cropImage ?? defaultCropImage;
    return async (rawParams: unknown): Promise<ComputerResult> => {
        const parsed = parseParams(rawParams);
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
            return doResolveOnly(parsed, deps);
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
                return doScrollTo(parsed, deps);
            }
            case 'hover': {
                return doHover(parsed, deps);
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
                return doClick(parsed.action, parsed, deps);
            }
            case 'left_click_drag': {
                return doDrag(parsed, deps);
            }
            case 'zoom': {
                return doZoom(parsed, deps, cropImageFn);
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
        // Disk persistence is handled by the Swift ToolDispatcher after
        // this JS result is returned: it decodes the dataUrl, writes a PNG
        // to the sandbox-container Caches `screenshots/` directory, and
        // injects a `path` field into the result object. We echo
        // saveToDiskRequested as OUTPUT metadata (parity with the upstream
        // Chrome connector), and keep the dataUrl so the bytes are available
        // for the MCP image content block regardless.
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
    if(params.modifiers !== undefined) {
        args.modifiers = params.modifiers;
    }
    const frames = await executeInTab(deps, 'scroll', params.tabId, scrollInjected, [args]);
    const result = unwrapFrame(frames, 'scroll', params.tabId);
    rejectOutsideViewport(result, params);
    return {
        action:    'scroll',
        tabId:     params.tabId,
        scrolledX: result.scrolledX,
        scrolledY: result.scrolledY,
    };
}

async function doScrollTo(
    params: ComputerParams,
    deps: ComputerHandlerDeps
): Promise<ComputerResult> {
    if(params.ref === undefined) {
        throw new InvalidParamsError('computer.scroll_to: ref is required');
    }
    const args: InjectedScrollToArgs = { ref: refNumber(params.ref) };
    // ISOLATED world: the ref registry lives there.
    const frames = await executeInTab(deps, 'scroll_to', params.tabId, scrollToInjected, [args], 'ISOLATED');
    const result = unwrapFrame(frames, 'scroll_to', params.tabId);
    deps.refHwm.observe(result.counter);
    if(!result.scrolled) {
        throw refMissError(
            'computer.scroll_to',
            params.ref,
            params.tabId,
            deps.refHwm.get(),
            result.reason ?? 'element-not-found'
        );
    }
    return {
        action:   'scroll_to',
        tabId:    params.tabId,
        scrolled: result.scrolled,
    };
}

async function doHover(
    params: ComputerParams,
    deps: ComputerHandlerDeps
): Promise<ComputerResult> {
    const args: InjectedHoverArgs = {};
    const ref = params.ref;
    const usingRef = typeof ref === 'string';
    if(usingRef) {
        args.ref = refNumber(ref);
    } else if(params.coordinate === undefined) {
        throw new InvalidParamsError('computer.hover: either ref or coordinate is required');
    } else {
        args.x = params.coordinate[0];
        args.y = params.coordinate[1];
    }
    if(params.modifiers !== undefined) {
        args.modifiers = params.modifiers;
    }
    // Ref path runs in ISOLATED (registry lookup); coordinate path
    // runs in MAIN (uses `elementFromPoint`, doesn't touch registry).
    const world: 'MAIN' | 'ISOLATED' = usingRef ? 'ISOLATED' : 'MAIN';
    const frames = await executeInTab(deps, 'hover', params.tabId, hoverInjected, [args], world);
    const result = unwrapFrame(frames, 'hover', params.tabId);
    rejectOutsideViewport(result, params);
    if(result.counter !== undefined) {
        deps.refHwm.observe(result.counter);
    }
    if(!result.hovered && usingRef) {
        // Ref-based hover where the page no longer holds the element.
        // Coordinate-based hover staying with the soft `{hovered:false}`
        // path is intentional: a coordinate that lands on whitespace is a
        // legitimate user query, not a stale ref.
        throw refMissError(
            'computer.hover',
            ref,
            params.tabId,
            deps.refHwm.get(),
            result.reason === 'disconnected' ? 'disconnected' : 'element-not-found'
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
    const frames = await executeInTab(deps, 'type', params.tabId, typeInjected, [args]);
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
 * Unified click handler for `left_click` / `right_click` / `double_click` /
 * `triple_click`. Accepts either a `coordinate` (viewport CSS px) or a `ref`
 * from a prior `read_page` / `find` call.
 *
 * This function is the JS **fallback** path. The Swift `ToolDispatcher` may
 * intercept these actions before they reach here and deliver them as trusted
 * CGEvents via the HID event tap when the key-window predicate is satisfied
 * (see the "Routing" section at the top of this file). When the fast-path
 * fires, Swift does NOT call this handler for the synthetic event sequence —
 * only the `_resolveOnly` hop runs in JS.
 *
 * On the fallback path, both coordinate- and ref-based variants dispatch a
 * faithful synthetic DOM PointerEvent/MouseEvent sequence into the page world.
 * Events have `isTrusted: false` — sites that gate on that flag (anti-bot,
 * native-menu triggers) may not respond. For all other sites (React, Vue,
 * standard DOM listeners) the sequence is indistinguishable from a real click
 * at the browser-DOM level.
 *
 * Coordinate path: injects {@link coordinateClickInjected} which does
 * hit-testing via `elementFromPoint` and dispatches on the resolved element.
 * Ref path: passes the ref's number to {@link clickInjected}, which looks it
 * up in the page's ref registry, scrolls the element into view and dispatches
 * on it.
 */
/** Coordinate-based click path for doClick. */
async function doCoordinateClick(
    action: ClickAction,
    params: ComputerParams & { coordinate: [number, number] },
    deps: ComputerHandlerDeps,
    kind: InjectedClickArgs['kind']
): Promise<ComputerResult> {
    const args: InjectedCoordinateClickArgs = {
        kind,
        x:         params.coordinate[0],
        y:         params.coordinate[1],
        modifiers: params.modifiers,
    };
    const frames = await executeInTab(deps, action, params.tabId, coordinateClickInjected, [args]);
    const result = unwrapFrame(frames, action, params.tabId);
    rejectOutsideViewport(result, params);
    const out: ComputerResult = {
        action,
        tabId:      params.tabId,
        clicked:    result.clicked,
        coordinate: [args.x, args.y],
    };
    if(result.visible !== undefined) {
        out.visible = result.visible;
    }
    if(result.defaults !== undefined) {
        out.defaults = result.defaults;
    }
    return out;
}

/** Ref-based click path for doClick. */
async function doRefClick(
    action: ClickAction,
    params: ComputerParams & { ref: string },
    deps: ComputerHandlerDeps,
    kind: InjectedClickArgs['kind']
): Promise<ComputerResult> {
    const args: InjectedClickArgs = {
        kind,
        ref:       refNumber(params.ref),
        modifiers: params.modifiers,
    };
    // ISOLATED: clickInjected resolves the ref via the registry; the
    // synthetic event dispatch reaches all listeners regardless of
    // world because both worlds share the same live DOM.
    const frames = await executeInTab(deps, action, params.tabId, clickInjected, [args], 'ISOLATED');
    const result = unwrapFrame(frames, action, params.tabId);
    deps.refHwm.observe(result.counter);
    if(!result.clicked) {
        throw refMissError(
            `computer.${action}`,
            params.ref,
            params.tabId,
            deps.refHwm.get(),
            result.reason === 'disconnected' ? 'disconnected' : 'element-not-found'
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

async function doClick(
    action: ClickAction,
    params: ComputerParams,
    deps: ComputerHandlerDeps
): Promise<ComputerResult> {
    const kind = CLICK_KIND_BY_ACTION[action];

    if(params.coordinate !== undefined) {
        return doCoordinateClick(action, params as ComputerParams & { coordinate: [number, number] }, deps, kind);
    }
    if(typeof params.ref !== 'string') {
        throw new InvalidParamsError(
            `computer.${action}: ref or coordinate is required`,
            { tool: 'computer', action }
        );
    }
    return doRefClick(action, params as ComputerParams & { ref: string }, deps, kind);
}

/**
 * Centralised `_resolveOnly` dispatch.
 *
 * The Swift `ToolDispatcher` delegates viewport→screen translation
 * to this handler entirely. Why: a sandboxed macOS app cannot use
 * Accessibility APIs to read another process's window geometry
 * (`AXUIElementCopyAttributeValue` silently fails at the sandbox-IPC
 * layer regardless of TCC grants — see `docs/ENTITLEMENTS.md`). The
 * content script, by contrast, knows `window.screenX/Y` for its own
 * window, so JS is the only sandbox-compatible source of truth for
 * per-tab screen-position.
 *
 * For each invocation the resolve hop:
 *   0. For supplied coordinates, refuses any point outside the viewport
 *      before anything else ({@link refuseOutsideViewportBeforeActivating}),
 *      so a refused call does not switch tabs.
 *   1. Activates the target tab via `chrome.tabs.update({active: true})`
 *      so `window.screenX/Y` reflects the right tab. `active` does NOT
 *      bring Safari to the foreground (`focused: true` would — we
 *      never set it).
 *   2. If a `ref` was supplied: looks it up in the page's ref registry
 *      (ISOLATED world), takes the element's bounding-rect center as the viewport
 *      coordinate.
 *   3. If a `coordinate` was supplied by Swift: uses it verbatim as
 *      the viewport coordinate.
 *   4. Translates viewport→screen via `viewportOrigin + viewportCoord`.
 *      The viewport screen origin is NOT simply `window.screenX/Y`
 *      (which is the outer window's top-left, including native chrome).
 *      The correct formula is `screenX + (outerWidth - innerWidth)` /
 *      `screenY + (outerHeight - innerHeight)`. JS computes this inside
 *      the injected functions so Swift receives a ready-to-use screen
 *      point. See `windowScreenOriginInjected` and
 *      `refCoordinateInjected` for the derivation and empirical
 *      verification.
 *   5. Looks up the target tab's URL via `chrome.tabs.get` so Swift
 *      can ask Safari (via Apple Events) to reorder its window stack
 *      by matching `URL of current tab of window N` against this URL.
 *
 * For drag (`left_click_drag`), Swift passes BOTH viewport endpoints
 * — `coordinate` is the primary, `start_coordinate` is the secondary
 * — and the handler returns `screenCoordinate` + `screenEndCoordinate`.
 *
 * A `chrome.tabs.update` failure for a tab that is gone becomes
 * `TabNotFoundError`; other activation failures are non-fatal — Swift can still reach
 * Safari via `postToPid` even without per-tab window focus.
 */
// eslint-disable-next-line complexity, sonarjs/cognitive-complexity -- mouse fast-path predicate; CLAUDE.md forbids restructuring control flow on this path (no foreground-raising/activation may be added); extracting helpers would require passing sensitive params through additional call sites
async function doResolveOnly(
    params: ComputerParams,
    deps: ComputerHandlerDeps
): Promise<ComputerResult> {
    // Activate the requested tab in its window so `window.screenX/Y`
    // computation later runs in the (now-active) target tab's world.
    // The activation is a no-op when the tab is already active and
    // does NOT bring Safari to the foreground.
    //
    // The pre-/post-delivery verify hop on the native keyboard fast-path
    // pairs `_resolveOnly: true` with `_skipActivate: true` to suppress
    // this side-effect — otherwise the verify would re-activate the
    // requested tab and always "succeed" even when focus was stolen.
    if(params.skipActivate !== true) {
        await refuseOutsideViewportBeforeActivating(params, deps);
        try {
            const tabsUpdate = findTabsUpdate(deps.browser);
            if(tabsUpdate !== undefined) {
                await tabsUpdate(params.tabId, { active: true });
            }
        } catch{
            // A vanished tab is a TabNotFoundError (the shared probe);
            // other failures are non-fatal — Swift can still post events
            // to Safari's PID; only per-tab window focus is weaker.
            await requireTab(deps.browser.tabs, `computer.${params.action}`, params.tabId);
        }
    }

    // Tab URL lookup — used by Swift's AppleEvent window-reorder as
    // the match key (`URL of current tab of window N` is a documented
    // Safari AppleScript property; the Web Extension `chrome.windows.id`
    // and Safari's AppleScript window id are NOT the same numbers, so
    // we identify the target window by its current-tab URL instead).
    // Best-effort: failure here doesn't block the resolve, the
    // dispatcher just skips the reorder when no URL comes back.
    const requestedTab = await tryLookupTab(params.tabId, deps);
    const windowMatchURL = requestedTab.url;

    // Verify hop short-circuit (H-02): when paired with `_skipActivate:
    // true`, the dispatcher is asking "what's the active tab in the
    // requested tab's window?" — not "translate this viewport to screen".
    // Skip the executeScript injection entirely; just look up the active
    // tab via `chrome.tabs.query({active:true, windowId})` and return.
    // The verify response carries `activeTabIdInWindow`,
    // `activeUrlInWindow`, and `windowMatchURL` (the requested tab's URL).
    if(params.skipActivate === true) {
        const out: ComputerResult = {
            action:  params.action,
            tabId:   params.tabId,
            clicked: true,
        };
        if(windowMatchURL !== undefined) {
            out.windowMatchURL = windowMatchURL;
        }
        if(requestedTab.windowId !== undefined) {
            out.windowId = requestedTab.windowId;
        }
        try {
            const lookup = await lookupActiveTabInRequestedWindow(params.tabId, deps);
            if(lookup.activeTabId !== undefined) {
                out.activeTabIdInWindow = lookup.activeTabId;
            }
            if(lookup.activeUrl !== undefined) {
                out.activeUrlInWindow = lookup.activeUrl;
            }
        } catch{
            // Inconclusive — dispatcher pre-verify will fail-closed,
            // post-verify will swallow.
        }
        return out;
    }

    // Decide the viewport coordinate Swift wants translated:
    //   - ref-based:    look the ref up in the registry, take rect-center.
    //   - coord-based:  Swift's supplied `params.coordinate`.
    //   - type/key:     no viewport coord; we still return windowMatchURL.
    const viewportCoord: readonly [number, number] | undefined = params.coordinate;
    if(typeof params.ref === 'string') {
        const refResult = await injectRefCoordinate(params.ref, params, deps);
        const out: ComputerResult = {
            action:     params.action,
            tabId:      params.tabId,
            clicked:    true,
            ref:        params.ref,
            coordinate: [refResult.x, refResult.y] as readonly [number, number],
            visible:    refResult.visible,
        };
        if(refResult.screenX !== undefined && refResult.screenY !== undefined) {
            out.screenCoordinate = [
                refResult.screenX + refResult.x,
                refResult.screenY + refResult.y,
            ] as readonly [number, number];
        }
        if(windowMatchURL !== undefined) {
            out.windowMatchURL = windowMatchURL;
        }
        return out;
    }

    // No ref — inject just to read `window.screenX/Y` (and translate
    // the supplied viewport coords). For type/key resolves the inject
    // is still required because Swift may want to know whether the
    // screen-coordinate would be valid (it doesn't, but injecting is
    // cheap and keeps the return shape uniform).
    const windowOrigin = await injectWindowScreenOrigin(params, deps);

    const out: ComputerResult = {
        action:  params.action,
        tabId:   params.tabId,
        clicked: true,
    };
    if(windowMatchURL !== undefined) {
        out.windowMatchURL = windowMatchURL;
    }
    if(
        viewportCoord !== undefined
        && windowOrigin.screenX !== undefined
        && windowOrigin.screenY !== undefined
    ) {
        out.screenCoordinate = [
            windowOrigin.screenX + viewportCoord[0],
            windowOrigin.screenY + viewportCoord[1],
        ] as readonly [number, number];
    }
    if(
        params.startCoordinate !== undefined
        && windowOrigin.screenX !== undefined
        && windowOrigin.screenY !== undefined
    ) {
        out.screenEndCoordinate = [
            windowOrigin.screenX + params.startCoordinate[0],
            windowOrigin.screenY + params.startCoordinate[1],
        ] as readonly [number, number];
    }
    return out;
}

/**
 * Look up the target tab's URL and window id via `chrome.tabs.get`. Each
 * field is `undefined` when it is unavailable (tab has no URL yet,
 * `tabs.get` is unavailable) — the dispatcher then skips the AE reorder
 * (or, for `resize_window`, refuses) rather than surfacing the failure.
 * An unknown tab is a `TabNotFoundError`.
 *
 * The URL is Swift's window-match key: it iterates Safari's window
 * list via AppleScript and picks the window whose `URL of current
 * tab` matches this string. See `windowMatchURL` on `ComputerResult`
 * and `AppleScriptBridge.setSafariWindowFront(matchingTabURL:)` for
 * the full rationale (the short version: Web Extension window ids
 * and Safari AppleScript window ids are different numbers).
 */
async function tryLookupTab(tabId: number, deps: ComputerHandlerDeps): Promise<{ url?: string, windowId?: number }> {
    interface TabsGetLike {
        get?: (tabId: number) => Promise<{ url?: string, windowId?: number } | null | undefined>
    }
    // boundary cast: ComputerHandlerDeps.browser is a minimal structural type; tabs.get exists at runtime but is not declared to avoid over-constraining the interface
    const tabs = (deps.browser as unknown as { tabs?: TabsGetLike }).tabs;
    if(tabs === undefined || typeof tabs.get !== 'function') {
        return {};
    }
    const tab = await requireTab({ get: tabs.get.bind(tabs) }, 'computer', tabId);
    // Tab exists — best-effort lookup; about:blank / mid-load tabs
    // have no readable URL yet, return no URL rather than throwing.
    const out: { url?: string, windowId?: number } = {};
    if(typeof tab.url === 'string' && tab.url.length > 0) {
        out.url = tab.url;
    }
    if(typeof tab.windowId === 'number') {
        out.windowId = tab.windowId;
    }
    return out;
}

/**
 * Look up the active tab in the same window as `tabId`. Used by the
 * verify hop (H-02) on the native keyboard fast-path.
 *
 * Steps:
 *   1. `chrome.tabs.get(tabId)` → resolves the requested tab's
 *      `windowId`.
 *   2. `chrome.tabs.query({active: true, windowId})` → finds the
 *      single active tab in that window.
 *
 * Returns `{ activeTabId, activeUrl }`. Either field may be `undefined`
 * if the lookup fails (no `tabs.get`/`tabs.query`, tab gone, no active
 * tab in window). Throws `TabNotFoundError` only when `tabs.get`
 * explicitly reports the tab is gone — that's a hard failure the
 * dispatcher surfaces verbatim. All other failure modes return
 * `undefined` fields and let the dispatcher classify them.
 */
interface LookupActiveTabResult {
    activeTabId?: number
    activeUrl?:   string
}

/** Shared local types for {@link lookupActiveTabInRequestedWindow}. */
interface TabRecord {
    id?:       number
    url?:      string
    windowId?: number
}
interface LookupTabsAPI {
    get?:   (tabId: number) => Promise<TabRecord | null | undefined>
    query?: (info: { active?: boolean, windowId?: number }) => Promise<TabRecord[]>
}

/** Map the first entry returned by `tabs.query({active,windowId})` to a result. */
async function queryActiveInWindow(
    tabs: LookupTabsAPI & { query: NonNullable<LookupTabsAPI['query']> },
    windowId: number
): Promise<LookupActiveTabResult> {
    try {
        const matches = await tabs.query({ active: true, windowId });
        if(!Array.isArray(matches) || matches.length === 0) {
            return {};
        }
        const top = matches[0];
        if(top === undefined) {
            return {};
        }
        const out: LookupActiveTabResult = {};
        if(typeof top.id === 'number') {
            out.activeTabId = top.id;
        }
        if(typeof top.url === 'string' && top.url.length > 0) {
            out.activeUrl = top.url;
        }
        return out;
    } catch{
        return {};
    }
}

async function lookupActiveTabInRequestedWindow(
    tabId: number,
    deps: ComputerHandlerDeps
): Promise<LookupActiveTabResult> {
    // boundary cast: ComputerHandlerDeps.browser is a minimal structural type; tabs.get/query exist at runtime
    const tabs = (deps.browser as unknown as { tabs?: LookupTabsAPI }).tabs;
    if(tabs === undefined || typeof tabs.get !== 'function' || typeof tabs.query !== 'function') {
        return {};
    }
    let windowId: number | undefined;
    const tab = await requireTab({ get: tabs.get.bind(tabs) }, 'computer', tabId);
    if(typeof tab.windowId === 'number') {
        windowId = tab.windowId;
    }
    if(windowId === undefined) {
        return {};
    }
    return queryActiveInWindow(tabs as LookupTabsAPI & { query: NonNullable<LookupTabsAPI['query']> }, windowId);
}

/**
 * Inject {@link refCoordinateInjected} for a ref-bearing resolve.
 * Maps an unresolved ref to `ref_stale` / `ref_unknown` so the model knows to
 * re-issue `read_page`; maps "no tab" to `TabNotFoundError`.
 */
async function injectRefCoordinate(
    ref: string,
    params: ComputerParams,
    deps: ComputerHandlerDeps
): Promise<{ x: number, y: number, visible: boolean, screenX?: number, screenY?: number }> {
    // ISOLATED: refCoordinateInjected looks the ref up in the registry,
    // which only exists in the extension's ISOLATED world.
    // window.screenX/Y are equally readable from ISOLATED.
    const frames = await executeInTab(deps, params.action, params.tabId, refCoordinateInjected, [{ ref: refNumber(ref) }], 'ISOLATED');
    const result = unwrapFrame(frames, params.action, params.tabId);
    if(result.counter !== undefined) {
        deps.refHwm.observe(result.counter);
    }
    if(!result.found || result.x === undefined || result.y === undefined) {
        throw refMissError(
            `computer.${params.action}`,
            ref,
            params.tabId,
            deps.refHwm.get(),
            result.reason ?? 'element-not-found'
        );
    }
    return {
        x:       result.x,
        y:       result.y,
        visible: result.visible ?? true,
        screenX: result.screenX,
        screenY: result.screenY,
    };
}

/**
 * Refuse a coordinate-based pointer resolve whose points lie outside the
 * viewport BEFORE the resolve hop activates the tab, so a refused call
 * changes nothing (not even which tab is selected). The check is the same
 * injected function and `rejectOutsideViewport` the hop runs after the
 * activation, against the tab's viewport as it is now: the size the JS
 * fallback path checks too, since it never activates the tab. A ref-based
 * resolve has no points of its own (they come from the element's box) and
 * needs no pre-check. Costs one extra injection per coordinate-based native
 * pointer call; the later one still reads the screen origin after the
 * activation.
 */
async function refuseOutsideViewportBeforeActivating(params: ComputerParams, deps: ComputerHandlerDeps): Promise<void> {
    if(typeof params.ref === 'string' || pointerPoints(params).length === 0) {
        return;
    }
    await injectWindowScreenOrigin(params, deps);
}

/**
 * Inject {@link windowScreenOriginInjected} to read `window.screenX/Y`.
 * Used when no ref is supplied: Swift gives us a viewport coord, we
 * translate to screen by adding the window origin.
 */
async function injectWindowScreenOrigin(
    params: ComputerParams,
    deps: ComputerHandlerDeps
): Promise<{ screenX?: number, screenY?: number }> {
    const points = pointerPoints(params).map(([, point]): [number, number] => [point[0], point[1]]);
    const frames = await executeInTab(deps, params.action, params.tabId, windowScreenOriginInjected, [{ points }]);
    const result = unwrapFrame(frames, params.action, params.tabId);
    rejectOutsideViewport(result, params);
    return { screenX: result.screenX, screenY: result.screenY };
}

/**
 * Read the target tab's `window.devicePixelRatio` for the zoom crop.
 *
 * Best-effort: ANY failure (no tab, page-world locked down, injection
 * error) resolves to `1` rather than throwing — a `dpr = 1` crop reproduces
 * the historical (pre-DPR-fix) behaviour, which is strictly better than
 * failing the whole `zoom` action. A genuinely-missing tab still surfaces
 * downstream because `captureTabScreenshot` runs first in `doZoom` and
 * raises `TabNotFoundError` before we get here.
 */
async function readDevicePixelRatio(
    params: ComputerParams,
    deps: ComputerHandlerDeps
): Promise<number> {
    try {
        const frames = await executeInTab(deps, params.action, params.tabId, devicePixelRatioInjected, []);
        const first = frames[0];
        const dpr = first?.result?.dpr;
        if(typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0) {
            return dpr;
        }
    } catch{
        // Best-effort — fall through to the dpr=1 default below.
    }
    return 1;
}

/**
 * Scale a viewport/CSS-pixel `region` rect by a device-pixel ratio so it can
 * be cropped against a DEVICE-pixel bitmap.
 *
 * `captureVisibleTab` returns a device-pixel PNG: on a 2× Retina display a
 * 1000×800 CSS viewport produces a 2000×1600 bitmap. The `computer.zoom`
 * `region` (`[x0, y0, x1, y1]`) is specified in CSS/viewport pixels — the same
 * space as the click `coordinate`. To crop the correct area at the correct
 * size we must multiply the region by the capture's device-pixel ratio BEFORE
 * handing it to {@link normalizeCropRect}, which clamps against bitmap pixels.
 *
 * Pure math, exported for direct unit-testing without a real bitmap/canvas.
 * The DPR is guarded by the caller (falsy / non-positive / failed read → 1),
 * so `dpr = 1` here is a faithful no-op reproducing the pre-fix behaviour.
 *
 * @param region - `[x0, y0, x1, y1]` in viewport/CSS pixels (may be inverted).
 * @param dpr    - Device-pixel ratio of the captured tab (e.g. 2 on Retina).
 * @returns The region in DEVICE pixels, same `[x0, y0, x1, y1]` tuple shape.
 */
export function scaleRegionByDpr(
    region: readonly [number, number, number, number],
    dpr: number
): [number, number, number, number] {
    return [
        region[0] * dpr,
        region[1] * dpr,
        region[2] * dpr,
        region[3] * dpr,
    ];
}

/**
 * Compute a normalized, clamped crop rectangle from a raw `region` tuple.
 *
 * Exported for direct unit-testing of the pure math — callers can pass
 * arbitrary `imgW`/`imgH` without needing real canvas APIs.
 *
 * @param region - `[x0, y0, x1, y1]` in DEVICE pixels (may be inverted). The
 *        `computer.zoom` caller scales CSS-pixel regions up by the capture's
 *        device-pixel ratio via {@link scaleRegionByDpr} before this call.
 * @param imgW   - Width of the source image in pixels.
 * @param imgH   - Height of the source image in pixels.
 * @returns Normalized, integer, clamped `{x, y, w, h}` crop rect.
 * @throws {InvalidParamsError} when the rect has zero or negative area after
 *         clamping (fully out of bounds, zero-width, or zero-height region).
 */
export function normalizeCropRect(
    region: readonly [number, number, number, number],
    imgW: number,
    imgH: number
): { x: number, y: number, w: number, h: number } {
    const left   = Math.round(Math.min(region[0], region[2]));
    const top    = Math.round(Math.min(region[1], region[3]));
    const right  = Math.round(Math.max(region[0], region[2]));
    const bottom = Math.round(Math.max(region[1], region[3]));
    const cLeft   = Math.max(0, Math.min(left,   imgW));
    const cTop    = Math.max(0, Math.min(top,    imgH));
    const cRight  = Math.max(0, Math.min(right,  imgW));
    const cBottom = Math.max(0, Math.min(bottom, imgH));
    const cropW = cRight - cLeft;
    const cropH = cBottom - cTop;
    if(cropW <= 0 || cropH <= 0) {
        throw new InvalidParamsError(
            'computer.zoom: region has zero area after clamping to the captured viewport',
            { received: region, imageWidth: imgW, imageHeight: imgH }
        );
    }
    return { x: cLeft, y: cTop, w: cropW, h: cropH };
}

/* eslint-disable no-bitwise -- base64 encoding requires bit manipulation; RFC 4648 indices cannot be expressed cleanly without bitwise shifts and masks */
/**
 * Convert a `Uint8Array` of bytes to a base64 string without relying on
 * `btoa`. RFC 4648 standard alphabet with `=` padding.
 *
 * Why hand-rolled instead of `btoa`: `btoa` only accepts a Latin-1 string and
 * throws an `InvalidCharacterError` on any code unit > 0xFF. The captured image
 * bytes here are an arbitrary-binary `Uint8Array` (from `Blob.arrayBuffer()`),
 * so the usual `btoa(String.fromCharCode(...bytes))` bridge is a footgun: it
 * happens to work for byte values ≤ 0xFF but is conceptually unsound for binary
 * data and brittle to refactors. Encoding the raw bytes directly is the correct,
 * binary-safe choice and avoids the throw entirely.
 *
 * Exported so the padding logic (the `i + 1 < len` / `i + 2 < len` branches,
 * exercised by inputs whose length is ≡ 0, 1, 2 mod 3) is directly
 * unit-testable against a known-good encoder without driving the
 * `OffscreenCanvas` path in {@link defaultCropImage}.
 */
export function bytesToBase64(bytes: Uint8Array): string {
    const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let result = '';
    const len = bytes.length;
    for(let i = 0; i < len; i += 3) {
        const b0 = bytes[i] ?? 0;
        const b1 = bytes[i + 1] ?? 0;
        const b2 = bytes[i + 2] ?? 0;
        result += CHARS[b0 >> 2] ?? '';
        result += CHARS[((b0 & 3) << 4) | (b1 >> 4)] ?? '';
        result += i + 1 < len ? (CHARS[((b1 & 0xF) << 2) | (b2 >> 6)] ?? '') : '=';
        result += i + 2 < len ? (CHARS[b2 & 0x3F] ?? '') : '=';
    }
    return result;
}
/* eslint-enable no-bitwise -- end of base64 bit-manipulation block */

/**
 * Default crop implementation using the real browser APIs available in the
 * Safari WebExtension background page. Fetches the `dataUrl`, decodes it
 * into a `Blob` via `fetch`, creates an `ImageBitmap` with
 * `createImageBitmap`, draws the crop rect onto an `OffscreenCanvas`, and
 * returns the result as a PNG `dataUrl`.
 *
 * `region` arrives here already in DEVICE pixels — `doZoom` scales the
 * caller's CSS/viewport region up by the tab's `devicePixelRatio` (via
 * {@link scaleRegionByDpr}) so it lines up with the device-pixel bitmap
 * `captureVisibleTab` produced. {@link normalizeCropRect} then clamps it.
 *
 * Not used in tests — the `ComputerHandlerDeps.cropImage` seam replaces it.
 */
async function defaultCropImage(
    dataUrl: string,
    region: readonly [number, number, number, number]
): Promise<{ dataUrl: string }> {
    const resp   = await fetch(dataUrl);
    const blob   = await resp.blob();
    const bitmap = await createImageBitmap(blob);
    const { x: cropX, y: cropY, w: cropW, h: cropH } = normalizeCropRect(
        region,
        bitmap.width,
        bitmap.height
    );
    const canvas = new OffscreenCanvas(cropW, cropH);
    const ctx = canvas.getContext('2d');
    if(ctx === null) {
        throw new InvariantViolationError(
            'computer.zoom',
            'OffscreenCanvas 2d context unavailable',
            {}
        );
    }
    ctx.drawImage(bitmap, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
    const outBlob = await canvas.convertToBlob({ type: 'image/png' });
    const arrayBuf = await outBlob.arrayBuffer();
    const b64 = bytesToBase64(new Uint8Array(arrayBuf));
    return { dataUrl: `data:image/png;base64,${b64}` };
}

/** `zoom` action — capture the viewport then crop to the requested region. */
async function doZoom(
    params: ComputerParams,
    deps: ComputerHandlerDeps,
    cropImageFn: (dataUrl: string, region: readonly [number, number, number, number]) => Promise<{ dataUrl: string }>
): Promise<ComputerResult> {
    if(params.region === undefined) {
        throw new InvalidParamsError('computer.zoom: region is required');
    }
    const shot = await captureTabScreenshot(deps.browser, params.tabId);
    // `captureVisibleTab` returns a DEVICE-pixel PNG; `region` is in CSS/
    // viewport pixels (same space as click `coordinate`). On a Retina
    // display the two spaces differ by `devicePixelRatio`, so cropping the
    // raw CSS region against the device-pixel bitmap would grab the wrong
    // area at the wrong size. Read the tab's DPR (best-effort; falls back
    // to 1) and scale the region into device-pixel space before cropping.
    const dpr          = await readDevicePixelRatio(params, deps);
    const deviceRegion = scaleRegionByDpr(params.region, dpr);
    const cropped      = await cropImageFn(shot.dataUrl, deviceRegion);
    const out: ComputerResult = {
        action:  'zoom',
        tabId:   params.tabId,
        imageId: shot.imageId,
        format:  'png',
        dataUrl: cropped.dataUrl,
        // Echo the requested crop rect in the ORIGINAL CSS/viewport pixels
        // (NOT the dpr-scaled device region) so the caller can correlate the
        // cropped image back to the viewport coordinates it asked for.
        region:  params.region,
    };
    // Mirror doScreenshot: echo saveToDiskRequested so the Swift
    // ToolDispatcher knows to write a PNG to the Caches directory.
    if(params.saveToDisk === true) {
        out.saveToDiskRequested = true;
    }
    return out;
}

/**
 * `left_click_drag` handler. Dispatches a synthetic pointer/mouse drag
 * sequence entirely in the page world:
 *   pointerdown + mousedown at start → pointermove + mousemove steps →
 *   pointerup + mouseup at end.
 *
 * Accepts `start_coordinate` + `coordinate` (both required as pixel tuples).
 * Ref-based drag endpoints are not supported — use coordinates from a prior
 * `screenshot` + `read_page` call.
 */
async function doDrag(
    params: ComputerParams,
    deps: ComputerHandlerDeps
): Promise<ComputerResult> {
    if(params.startCoordinate === undefined || params.coordinate === undefined) {
        throw new InvalidParamsError(
            'computer.left_click_drag: both start_coordinate and coordinate are required '
            + '(ref-based drag endpoints are not supported; supply pixel coordinates).',
            { tool: 'computer', action: 'left_click_drag' }
        );
    }
    const args: InjectedDragArgs = {
        startX:    params.startCoordinate[0],
        startY:    params.startCoordinate[1],
        endX:      params.coordinate[0],
        endY:      params.coordinate[1],
        modifiers: params.modifiers,
    };
    const frames = await executeInTab(deps, 'left_click_drag', params.tabId, dragInjected, [args]);
    const result = unwrapFrame(frames, 'left_click_drag', params.tabId);
    rejectOutsideViewport(result, params);
    return {
        action:     'left_click_drag',
        tabId:      params.tabId,
        clicked:    result.dragged,
        coordinate: [args.endX, args.endY],
    };
}
