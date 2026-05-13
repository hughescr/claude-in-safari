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
    type ComputerBrowserApi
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
    type DrainSource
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
    buildSwitchBrowserHandler,
    buildUploadImageHandler
} from '../stubs';
import {
    buildNavigateHandler,
    buildResizeWindowHandler,
    buildTabsCloseHandler,
    buildTabsContextHandler,
    buildTabsCreateHandler,
    type NavigateBrowserApi,
    type ResizeBrowserApi,
    type TabsBrowserApi
} from '../tabs';

/**
 * Per-request context passed to every tool handler.
 *
 * `mcpUuid` identifies which MCP server instance sent this request. In Phase 1
 * it is optional on the wire (set to `'__legacy__'` when absent). Phase 2 will
 * make it required and remove the sentinel.
 */
export interface ToolHandlerContext {
    /** Optional in Phase 1 (set to `LEGACY_MCP_UUID` by the dispatcher when absent). */
    mcpUuid?: string
}

/**
 * The sentinel MCP UUID used when the request envelope does not carry a
 * `mcpUuid` field (Phase 1 compatibility; removed in Phase 2).
 */
export const LEGACY_MCP_UUID = '__legacy__';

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
        tabs_create_mcp:       buildTabsCreateHandler(deps.browser),
        tabs_close_mcp:        buildTabsCloseHandler(deps.browser),
        tabs_context_mcp:      buildTabsContextHandler(deps.browser),
        read_page:             buildReadPageHandler({ browser: deps.browser, refMap: deps.refMap }),
        get_page_text:         buildGetPageTextHandler({ browser: deps.browser, refMap: deps.refMap }),
        find:                  buildFindHandler({ browser: deps.browser, refMap: deps.refMap }),
        javascript_tool:       buildJavascriptHandler({ browser: deps.browser, refMap: deps.refMap }),
        form_input:            buildFormInputHandler({ browser: deps.browser, refMap: deps.refMap }),
        resize_window:         buildResizeWindowHandler(deps.browser),
        // Capture / drain-backed handlers
        read_console_messages: buildReadConsoleMessagesHandler(deps.drainSource),
        read_network_requests: buildReadNetworkRequestsHandler(deps.drainSource),
        gif_creator:           buildGifCreatorHandler({ browser: deps.browser }),
        computer:              buildComputerHandler({ browser: deps.browser, refMap: deps.refMap }),
        // Stubs awaiting a native-bridge implementation
        file_upload:           buildFileUploadHandler(),
        upload_image:          buildUploadImageHandler(),
        switch_browser:        buildSwitchBrowserHandler(),
        shortcuts_execute:     buildShortcutsExecuteHandler(),
        shortcuts_list:        buildShortcutsListHandler(),
    };
    const composed: Record<ToolName, ToolHandler> = { ...stubs, ...overlay };
    // browser_batch wires last; closing over `composed` so it dispatches into
    // the final overlay (the production handlers, not the default stubs).
    const lookup: BatchHandlerLookup = name => composed[name as ToolName];
    composed.browser_batch = buildBrowserBatchHandler(lookup);
    return composed;
}

/**
 * Outbound sink. The background entry-point passes
 * `bridge.postMessage.bind(bridge)` here; tests pass a spy.
 */
export type SendFn = (response: ToolResponse) => void;

export interface DispatchOptions {
    registry?: ToolRegistry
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
            await handleToolRequest(env, send, registry);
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

async function handleToolRequest(
    req: ToolRequest,
    send: SendFn,
    registry: ToolRegistry
): Promise<void> {
    // Phase 1: `mcpUuid` is optional on the envelope (Phase 2 will require it).
    // Fall back to the sentinel so all ref-map operations have a stable bucket.
    const mcpUuid = (req as { mcpUuid?: unknown }).mcpUuid;
    const ctx: ToolHandlerContext = {
        mcpUuid: typeof mcpUuid === 'string' && mcpUuid.length > 0 ? mcpUuid : LEGACY_MCP_UUID,
    };
    try {
        const handler = (registry as Record<string, ToolHandler | undefined>)[req.tool];
        if(handler === undefined) {
            throw new UnknownToolError(`Unknown tool: ${req.tool}`, { tool: req.tool });
        }
        const result = await handler(req.params, ctx);
        const ok: ToolResponseOk = {
            v:    PROTOCOL_VERSION,
            id:   req.id,
            kind: 'tool_response',
            ok:   true,
            result,
        };
        send(ok);
    } catch (err) {
        send(buildErrorResponse(req.id, err));
    }
}

function buildErrorResponse(id: string, err: unknown): ToolResponseErr {
    const wrapped = wrapError(err);
    return {
        v:     PROTOCOL_VERSION,
        id,
        kind:  'tool_response',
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
