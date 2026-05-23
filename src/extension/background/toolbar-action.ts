/**
 * Toolbar-action wiring: clicking the extension's toolbar button raises the
 * native Claude Safari Connector UI window via a native-message signal.
 *
 * ## Mechanism
 *
 * Rather than opening a custom-scheme tab (which proved unreliable in Safari —
 * the tab opens but the app handoff is not triggered), the toolbar button
 * sends a fire-and-forget native message `{ type: "csc:show-ui" }` to the
 * native host. The `.appex`'s `SafariWebExtensionHandler.beginRequest` detects
 * this payload via `isShowUISignal` (NOT routed through the Envelope codec)
 * and calls `notify_post(AppConstants.showUINotificationName)`. Every running
 * MCP-server process receives the Darwin notification via
 * `notify_register_dispatch` and calls `navigateTo(.status)` to lazily build
 * and raise the UI window.
 *
 * Contract: the payload shape `{ type: "csc:show-ui" }` and the string
 * `"csc:show-ui"` are shared with the Swift side. Any change here must be
 * mirrored in `app/Extension/SafariWebExtensionHandler.isShowUISignal`.
 *
 * If no MCP server process is running (cold launch / no active Claude session)
 * the native message silently fails (no host to receive it) — this is a
 * deliberate silent no-op; the URL-scheme path (`App.swift` `application(_:open:)`)
 * remains in place for cold launches triggered via other means.
 *
 * ## Synchronous listener registration requirement
 *
 * Safari wakes the non-persistent background page only for events whose
 * listeners were registered at the top level (synchronously) during the
 * previous load. `wireToolbarAction` must therefore be called at module
 * evaluation time in `background/index.ts` — before any `await` or
 * asynchronous branching.
 */

/**
 * Narrow slice of `browser.action.onClicked` consumed by this module.
 * Typed as a narrowed interface (rather than the full extension API) so
 * unit tests can pass a minimal stub without constructing the entire
 * `browser` / `chrome` global shape.
 */
interface ActionApi {
    onClicked: {
        addListener(callback: () => void): void
    }
}

/**
 * Narrow slice of `browser.runtime` consumed by this module.
 */
interface RuntimeApi {
    sendNativeMessage(
        hostName: string,
        message:  object,
        callback?: (response: unknown) => void
    ): void
}

/** Aggregate browser API shape consumed by {@link wireToolbarAction}. */
export interface ToolbarActionBrowserApi {
    action:  ActionApi
    runtime: RuntimeApi
}

/**
 * Register the toolbar-button click handler.
 *
 * On click, sends a fire-and-forget native message `{ type: "csc:show-ui" }`
 * to `hostName`. The native host (`SafariWebExtensionHandler`) detects this
 * payload and broadcasts a Darwin notification to all running MCP-server
 * processes, which raise the UI window via `navigateTo(.status)`.
 *
 * If `sendNativeMessage` rejects (no host registered, extension not connected)
 * the error is silently swallowed — there is nothing useful the user can do
 * about it from the toolbar button.
 *
 * @param browserApi - Resolved `browser` / `chrome` surface. Must expose
 *   `action.onClicked` and `runtime.sendNativeMessage`.
 * @param hostName - Native messaging host identifier. Defaults to the
 *   production value `'com.rungie.claude-in-safari'`. Tests pass a stub.
 */
export function wireToolbarAction(
    browserApi: ToolbarActionBrowserApi,
    hostName = 'com.rungie.claude-in-safari'
): void {
    browserApi.action.onClicked.addListener(() => {
        // Fire-and-forget: send the show-UI signal to the native host.
        // The payload shape is a contract with Swift's isShowUISignal:
        //   app/Extension/SafariWebExtensionHandler.swift
        browserApi.runtime.sendNativeMessage(
            hostName,
            { type: 'csc:show-ui' }
        );
        // Ignore any response / error — the listener is fire-and-forget.
    });
}
