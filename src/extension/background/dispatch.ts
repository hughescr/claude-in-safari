/**
 * Tool-request dispatcher for the background service worker.
 *
 * Inbound envelopes from the native handler arrive on the
 * {@link ReconnectingBridge}; this module decides what to do with each:
 *   - `tool_request` → look up the tool in {@link defaultRegistry} (or a
 *     test-injected registry), invoke, send a `tool_response`.
 *   - `hello` / `heartbeat` → no-op; the extension is the originator of these
 *     for the native side, not the receiver.
 *   - any other envelope kind → unreachable per the discriminated union; a
 *     defensive `assertNever` catches future protocol additions at compile
 *     time.
 *
 * The default registry wires each tool to its concrete handler via
 * {@link buildProductionRegistry}.
 *
 * ## Error handling
 *
 * Anything that throws — typed `SafariConnectorError`, plain `Error`, or
 * non-Error throws — is converted to a `ToolResponseErr`. We call the
 * subclass's `toJSON()` for typed errors so the wire payload includes the
 * right `code` / `message` / `data` triple. Untyped throws are wrapped in
 * `InternalError` so the dispatcher never sees a half-shaped response.
 */

import {
    InternalError,
    NotSupportedError,
    SafariConnectorError,
    UnknownToolError
} from '../../errors';
import {
    type Envelope,
    type Hello,
    newId,
    PROTOCOL_VERSION,
    type RefMap,
    TOOL_NAMES,
    type ToolName,
    type ToolRequest,
    type ToolResponse,
    type ToolResponseErr,
    type ToolResponseOk
} from '../../shared';
import { assertNever } from '../../utils';
import {
    buildBrowserBatchHandler,
    type BatchHandlerLookup
} from '../batch';
import {
    buildComputerHandler,
    buildGifCreatorHandler,
    buildUploadImageHandler,
    type ComputerBrowserApi,
    type DownloadsApi,
    resolveImageBytes
} from '../capture';
import {
    buildFindHandler,
    buildGetPageTextHandler,
    buildReadPageHandler,
    type DomBrowserApi
} from '../dom';
import {
    buildReadConsoleMessagesHandler,
    buildReadNetworkRequestsHandler,
    type DrainSource,
    type TabUrlLookup
} from '../drains';
import {
    buildFormInputHandler,
    buildJavascriptHandler,
    type InputBrowserApi
} from '../input';
import {
    buildFileUploadHandler,
    buildShortcutsExecuteHandler,
    buildShortcutsListHandler,
    buildSwitchBrowserHandler
} from '../stubs';
import {
    buildNavigateHandler,
    buildResizeWindowHandler,
    buildTabsCloseHandler,
    buildTabsContextHandler,
    buildTabsCreateHandler,
    type NavigateBrowserApi,
    type ResizeBrowserApi,
    type TabsBrowserApi,
    waitForTabComplete
} from '../tabs';

/**
 * Per-request context passed to every tool handler.
 *
 * `mcpUuid` identifies which MCP server instance sent this request. Required
 * as of Phase 2 (wire protocol v=2): the field is now mandatory on every
 * `tool_request` envelope and validated by the Zod schema before dispatch.
 */
interface ToolHandlerContext {
    mcpUuid: string
}

/** A tool handler resolves with the `result` field of `ToolResponseOk`. */
export type ToolHandler = (params: unknown, ctx: ToolHandlerContext) => Promise<unknown>;

/** Map of tool name → handler. */
export type ToolRegistry = Readonly<Record<ToolName, ToolHandler>>;

/**
 * Build the default registry where every tool is a stub returning
 * `NotSupportedError`. Exported as a function (not a constant) so tests can
 * call it without sharing identity with the runtime registry.
 */
export function buildDefaultRegistry(): ToolRegistry {
    const entries = TOOL_NAMES.map((name): readonly [ToolName, ToolHandler] => [
        name,
        (_params, _ctx) => Promise.reject(
            new NotSupportedError(
                `Tool '${name}' is not yet implemented`,
                { tool: name }
            )
        ),
    ]);
    return Object.fromEntries(entries) as ToolRegistry;
}

/**
 * Singleton default registry. The default is the `NotSupportedError`-only
 * registry from {@link buildDefaultRegistry}; production wiring overlays the
 * real handlers via {@link buildProductionRegistry} at composition time.
 */
export const defaultRegistry: ToolRegistry = buildDefaultRegistry();

/**
 * Aggregate browser-API surface required by the production registry. Each
 * sub-shape is the union of slices the per-tool handlers actually call.
 */
export type ProductionBrowserApi = NavigateBrowserApi & TabsBrowserApi & ResizeBrowserApi & DomBrowserApi & InputBrowserApi & ComputerBrowserApi;

interface ProductionRegistryDeps {
    browser:     ProductionBrowserApi
    refMap:      RefMap
    /**
     * Drain adapter over the per-tab capture buffers. The composition root
     * (`background/index.ts`) constructs a `BufferStore` and passes its bound
     * `drainConsole` / `drainNetwork` methods here.
     */
    drainSource: DrainSource
}

/**
 * Build a {@link TabUrlLookup} over `browser.tabs.get(tabId)`. The
 * `ProductionBrowserApi` types `tabs.get`'s result narrowly (just `windowId`
 * for `resize_window`), but the real `browser.tabs.get` returns a full
 * `Tabs.Tab` carrying `url`; we read it through a narrow cast. Rejections
 * (closed / unknown tab) propagate so the handler's `try` swallows them into a
 * non-privileged fall-through.
 */
/**
 * Build the {@link DownloadsApi} `gif_creator` uses to deliver an encoded GIF,
 * probing `browser.downloads.download` at runtime. `ProductionBrowserApi` does
 * not statically declare `downloads` (it's only needed by one tool), so we read
 * it through a narrow cast — mirroring the `tabs.update` / `tabs.query` runtime
 * probes in `screenshot.ts`. Returns `undefined` when the runtime lacks
 * `chrome.downloads` (no `downloads` permission, or a test browser); the
 * gif_creator export path then degrades to a typed `not_supported` rather than
 * throwing an internal error.
 */
function makeDownloadsApi(browser: ProductionBrowserApi): DownloadsApi | undefined {
    // boundary cast: downloads is not on the typed ProductionBrowserApi surface; probe it at runtime in the Safari polyfill.
    const d = (browser as unknown as { downloads?: { download?: unknown } }).downloads;
    if(d === undefined || typeof d.download !== 'function') {
        return undefined;
    }
    const download = d.download.bind(d) as (opts: { url: string, filename: string, saveAs?: boolean }) => Promise<number>;
    return { download };
}

function makeTabUrlLookup(browser: ProductionBrowserApi): TabUrlLookup {
    return async (tabId: number): Promise<string | undefined> => {
        const tab = await browser.tabs.get(tabId) as { url?: unknown };
        return typeof tab.url === 'string' ? tab.url : undefined;
    };
}

/**
 * Build the production registry, overlaying real handlers onto the
 * `NotSupportedError` stubs. Tools that haven't been implemented yet keep
 * their stub.
 *
 * `browser_batch` is wired last and gets a closure over the rest of the
 * registry via {@link BatchHandlerLookup}; the closure resolves at call time
 * so the lookup sees the final, composed registry (including itself, but the
 * handler rejects nested calls explicitly).
 */
export function buildProductionRegistry(deps: ProductionRegistryDeps): ToolRegistry {
    const stubs = buildDefaultRegistry();
    const overlay: Partial<Record<ToolName, ToolHandler>> = {
        // Browser / DOM / input handlers
        navigate:              buildNavigateHandler(deps.browser),
        tabs_create:           buildTabsCreateHandler(deps.browser),
        tabs_close:            buildTabsCloseHandler(deps.browser),
        tabs_context:          buildTabsContextHandler(deps.browser),
        read_page:             buildReadPageHandler({ browser: deps.browser, refMap: deps.refMap }),
        get_page_text:         buildGetPageTextHandler({ browser: deps.browser, refMap: deps.refMap }),
        find:                  buildFindHandler({ browser: deps.browser, refMap: deps.refMap }),
        javascript_tool:       buildJavascriptHandler({ browser: deps.browser, refMap: deps.refMap }),
        form_input:            buildFormInputHandler({ browser: deps.browser, refMap: deps.refMap }),
        resize_window:         buildResizeWindowHandler(deps.browser),
        // Capture / drain-backed handlers. `read_console_messages` gets a live
        // tab-URL lookup so it can report `permission_denied` for tabs parked on
        // a privileged URL (where the content script — hence the capture shim —
        // can't attach, so no console entries are ever buffered). The matcher
        // arg is left `undefined` to keep the worker-backed default.
        read_console_messages: buildReadConsoleMessagesHandler(deps.drainSource, undefined, makeTabUrlLookup(deps.browser)),
        read_network_requests: buildReadNetworkRequestsHandler(deps.drainSource),
        gif_creator:           buildGifCreatorHandler({
            browser:   deps.browser,
            downloads: makeDownloadsApi(deps.browser),
        }),
        computer:     buildComputerHandler({ browser: deps.browser, refMap: deps.refMap }),
        upload_image: buildUploadImageHandler({
            browser: deps.browser,
            refMap:  deps.refMap,
            resolveImageBytes,
        }),
        // Stubs awaiting a native-bridge implementation
        file_upload:       buildFileUploadHandler(),
        switch_browser:    buildSwitchBrowserHandler(),
        shortcuts_execute: buildShortcutsExecuteHandler(),
        shortcuts_list:    buildShortcutsListHandler(),
    };
    const composed: Record<ToolName, ToolHandler> = { ...stubs, ...overlay };
    // browser_batch wires last; closing over `composed` so it dispatches into
    // the final overlay (the production handlers, not the default stubs).
    // Pass `waitForTabComplete` so the batch handler can pause after a navigate
    // step until the new page finishes loading.
    const lookup: BatchHandlerLookup = name => composed[name as ToolName];
    composed.browser_batch = buildBrowserBatchHandler(lookup, waitForTabComplete);
    return composed;
}

/**
 * Outbound sink. The background entry-point passes
 * `bridge.postMessage.bind(bridge)` here; tests pass a spy.
 */
export type SendFn = (response: ToolResponse) => void;

/**
 * Outbound sink for lifecycle envelopes (hello, heartbeat).
 * The background entry-point passes `bridge.postMessage.bind(bridge)` here;
 * tests pass a spy.
 */
type SendHelloFn = (hello: Hello) => void;

/**
 * Greeted-set interface. Tracks which `mcpUuid`s have already received a
 * directed hello. Implementations may be backed by `chrome.storage.session`
 * (production) or a plain in-memory `Set` (tests).
 */
export interface GreetedSet {
    has(mcpUuid: string): boolean
    add(mcpUuid: string): void
}

export interface DispatchOptions {
    registry?:         ToolRegistry
    /**
     * If provided, `dispatch` will call `sendHello(hello)` the first time it
     * sees a `tool_request` with a new `mcpUuid`, then mark the UUID as greeted
     * in `greetedSet`. If `greetedSet` already contains the UUID the hello is
     * skipped.
     *
     * Both `sendHello` and `greetedSet` must be provided together; either alone
     * is a no-op.
     */
    sendHello?:        SendHelloFn
    greetedSet?:       GreetedSet
    /**
     * Extension version and userAgent for the directed hello payload.
     * Defaults to `'0.0.0'` / `'unknown'` when not provided.
     */
    extensionVersion?: string
    userAgent?:        string
    /**
     * Gate: tool_request handler execution waits for this promise before
     * invoking any handler. Listener *registration* remains synchronous
     * (Safari's nonpersistent SW requirement); only the dispatch *body* awaits
     * this gate.
     *
     * Pass `hydratePromise.catch(() => {})` from the background composition
     * root so that:
     *   - A resolved promise (storage unavailable or hydration already done)
     *     makes the await a microtask — essentially free.
     *   - A pending promise holds dispatch until hydration completes, preventing
     *     `refMap.allocate` from writing into an empty map that hydration will
     *     subsequently blit over with stale allocateAt data.
     *   - A rejected promise (storage failure) resolves the gate as if hydration
     *     succeeded — in-memory state stays empty, identical to first-run. This
     *     avoids deadlocking the MCP server when storage is broken.
     *
     * Omitting this field (or passing `undefined`) disables the gate — safe for
     * tests that construct dispatch options without a hydration context.
     */
    hydrateReady?:     Promise<void>
}

/**
 * Process a single inbound envelope.
 *
 * Always resolves; only the `send` callback signals work-completion. Errors
 * thrown by handlers are converted to `tool_response` envelopes — they don't
 * propagate.
 *
 * @param env Inbound envelope (already parsed/validated by `NativePort`).
 * @param send Callback to forward the response back to native.
 * @param options Optional registry override (tests).
 */
export async function dispatch(
    env: Envelope,
    send: SendFn,
    options: DispatchOptions = {}
): Promise<void> {
    const registry = options.registry ?? defaultRegistry;

    switch(env.kind) {
        case 'tool_request': {
            // Phase 3: directed hello — first contact with a new mcpUuid.
            maybeGreet(env, options);
            await handleToolRequest(env, send, registry, options.hydrateReady);
            return;
        }
        case 'hello':
        case 'heartbeat': {
            // Lifecycle envelopes are extension → native. Native shouldn't
            // send them; if it does, ignore them silently.
            return;
        }
        case 'tool_response': {
            // Native sending us a tool_response would mean it's acting like a
            // requester. Outside this phase's scope; ignore.
            return;
        }
        default: {
            // Exhaustiveness check: protocol additions become a TS error here.
            assertNever(env);
        }
    }
}

/**
 * If `options.sendHello` and `options.greetedSet` are both provided and the
 * request's `mcpUuid` hasn't been greeted yet, send a directed hello and
 * add the UUID to the greeted set.
 */
function maybeGreet(req: ToolRequest, options: DispatchOptions): void {
    const { sendHello, greetedSet } = options;
    if(sendHello === undefined || greetedSet === undefined) {
        return;
    }
    if(greetedSet.has(req.mcpUuid)) {
        return;
    }

    const hello: Hello = {
        v:                PROTOCOL_VERSION,
        id:               newId(),
        kind:             'hello',
        extensionVersion: options.extensionVersion ?? '0.0.0',
        userAgent:        options.userAgent ?? 'unknown',
        mcpUuid:          req.mcpUuid,
    };
    sendHello(hello);
    greetedSet.add(req.mcpUuid);
}

async function handleToolRequest(
    req: ToolRequest,
    send: SendFn,
    registry: ToolRegistry,
    hydrateReady?: Promise<void>
): Promise<void> {
    // Gate: wait for hydration to complete before executing any handler.
    // This prevents refMap.allocate() from writing ref IDs into an empty
    // in-memory scope that a concurrent hydrateBackgroundState() would then
    // blit over via allocateAt(), silently replacing the freshly-allocated
    // ref with stale persisted data.
    //
    // Once resolved, awaiting this promise costs one microtask — negligible.
    // Rejection is swallowed by the .catch(() => {}) at the call site, so a
    // broken storage path does not deadlock the MCP server.
    if(hydrateReady !== undefined) {
        await hydrateReady;
    }

    // Phase 2: `mcpUuid` is required on the envelope (validated by Zod before
    // this function is called). Use it directly from the typed request.
    const ctx: ToolHandlerContext = {
        mcpUuid: req.mcpUuid,
    };
    try {
        const handler = (registry as Record<string, ToolHandler | undefined>)[req.tool];
        if(handler === undefined) {
            throw new UnknownToolError(`Unknown tool: ${req.tool}`, { tool: req.tool });
        }
        const result = await handler(req.params, ctx);
        const ok: ToolResponseOk = {
            v:       PROTOCOL_VERSION,
            id:      req.id,
            kind:    'tool_response',
            mcpUuid: req.mcpUuid,
            ok:      true,
            result,
        };
        send(ok);
    } catch (err) {
        send(buildErrorResponse(req.id, req.mcpUuid, err));
    }
}

function buildErrorResponse(id: string, mcpUuid: string, err: unknown): ToolResponseErr {
    const wrapped = wrapError(err);
    return {
        v:     PROTOCOL_VERSION,
        id,
        kind:  'tool_response',
        mcpUuid,
        ok:    false,
        error: wrapped.toJSON(),
    };
}

function wrapError(err: unknown): SafariConnectorError {
    if(err instanceof SafariConnectorError) {
        return err;
    }
    if(err instanceof Error) {
        return new InternalError(err.message, { name: err.name });
    }
    const value = typeof err === 'string' ? err : String(err);
    return new InternalError('Unknown error', { value });
}
