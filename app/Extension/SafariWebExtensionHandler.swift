import AppKit
import Foundation
import SafariServices
import notify
import os.log

// MARK: - SafariWebExtensionHandler (P10)
//
// Bridges the Safari Web Extension's JS-side messages to the .app's
// IPC mailbox. macOS instantiates this class to service every native-
// messaging request the extension sends; both `sendNativeMessage` (one
// message per handler instance) and `connectNative` (port-based, where
// the system *may* keep one handler alive across multiple
// `port.postMessage` calls) eventually drop down to a `beginRequest`
// invocation per JS → native message.
//
// Every message the extension sends travels as fragments
// (`app/Shared/Fragment.swift`), one `port.postMessage` — so one
// `beginRequest` — per fragment. The handler never opens the payload and
// never reassembles: it routes each fragment by its `mcpUuid` to
// `<App Group>/mailboxes/<mcpUuid>.sock` (or broadcasts the undirected
// sentinel to every session) via `AppexForwarder`, and replies with a small,
// UNFRAGMENTED ack: a `tool_response`-shaped object whose `id` is the
// fragment `id` plus a top-level `seq` echoing the fragment's `seq`
// (`ok: true, result: null`, or `ok: false` with an error).
// That ack is a transport acknowledgement of one fragment, not a message;
// the extension sends the next fragment only after it arrives.
//
// ## What we do NOT do
//
// - Launch the .app. The .appex sandbox doesn't allow it. The MCP
//   client running the .app in stdio mode is responsible for staying
//   alive; if it isn't there we log at error level and drop the fragment.
// - Persist any state across handler instances. macOS owns the lifecycle.

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    private let logger = Logger(
        subsystem: "com.rungie.claude-in-safari.Extension",
        category: "SafariWebExtensionHandler"
    )

    /// Ack id when the request carried no usable id.
    private static let zeroId = "00000000-0000-0000-0000-000000000000"

    // MARK: - Show-UI signal recognizer

    /// The URL opened via LaunchServices when the toolbar button signals show-UI.
    ///
    /// Extracted as a pure static function so unit tests can assert the correct
    /// scheme and host without importing or mocking `NSWorkspace`.
    static func showUILaunchURL() -> URL {
        // Force-unwrap is safe: the literal is a compile-time constant that
        // will always produce a valid URL.
        // swiftlint:disable:next force_unwrapping
        URL(string: "claude-safari-connector://status")!
    }

    /// Returns `true` iff `raw` is a `csc:show-ui` signal from the toolbar button.
    ///
    /// The toolbar-button click path posts `{ type: "csc:show-ui" }` via
    /// `chrome.runtime.sendNativeMessage` rather than a fragment. We detect
    /// it here — before fragment decoding — so the transport layer is never
    /// involved.
    ///
    /// Detection criteria (all must hold):
    ///  - `raw` is a `[String: Any]` dict.
    ///  - `type` key equals `"csc:show-ui"` (the contract with the TS toolbar-action
    ///    module — see `src/extension/background/toolbar-action.ts`).
    ///  - The dict does NOT contain `v` or `kind` keys, ruling out a
    ///    coincidentally-shaped fragment or envelope.
    ///
    /// Pure static function — no side effects — so it is unit-testable without
    /// instantiating the handler or touching the extension context.
    static func isShowUISignal(_ raw: Any) -> Bool {
        guard let dict = raw as? [String: Any] else { return false }
        guard (dict["type"] as? String) == "csc:show-ui" else { return false }
        guard dict["v"] == nil, dict["kind"] == nil else { return false }
        return true
    }

    // MARK: - NSExtensionRequestHandling

    func beginRequest(with context: NSExtensionContext) {
        // 1) Pull the JSON message the JS side posted.
        guard
            let item = context.inputItems.first as? NSExtensionItem,
            let userInfo = item.userInfo as? [String: Any],
            let raw = userInfo[SFExtensionMessageKey]
        else {
            // No payload, so no `id` or `seq` to echo. The extension matches
            // acks by `id` AND `seq`: it reports this seq-less ack as a parse
            // error and settles nothing, so a send that somehow produced it
            // fails only at its ack timeout (`ACK_TIMEOUT_MS`, 10 s). The
            // extension always posts an object, so this is not expected.
            logger.error("beginRequest: missing SFExtensionMessageKey payload")
            complete(
                context: context,
                response: makeProtocolErrorResponse(
                    id: Self.zeroId,
                    mcpUuid: FragmentLimits.undirectedMcpUuid,
                    code: .envelopeParseError,
                    message: "Native handler did not receive a SFExtensionMessageKey payload."
                )
            )
            return
        }

        // 1a) Toolbar-button show-UI signal (not a fragment).
        //
        //     On signal: broadcast the Darwin notification to every running MCP
        //     server process (they listen via notify_register_dispatch), then ack
        //     the extension immediately. The notification name is in the shared
        //     App Group namespace so it crosses sandbox boundaries cleanly.
        if Self.isShowUISignal(raw) {
            logger.info("beginRequest: received csc:show-ui signal — posting Darwin notification")
            notify_post(AppConstants.showUINotificationName)

            // Belt-and-suspenders zero-instance launch: open the custom URL
            // scheme via LaunchServices so that, when no MCP-server process is
            // alive to receive the Darwin notification above, LaunchServices
            // launches a fresh MCP Connector.app UI instance. When one or more
            // ARE alive the open() is a harmless no-op for them; the flock in
            // UIWindowClaim arbitrates. NSWorkspace.shared.open(_:) is permitted
            // from a sandboxed .appex (LaunchServices IPC); a failure is
            // non-fatal.
            let launchURL = Self.showUILaunchURL()
            if !NSWorkspace.shared.open(launchURL) {
                logger.warning(
                    "beginRequest: NSWorkspace.open(\(launchURL.absoluteString, privacy: .public)) returned false — LaunchServices could not find a handler"
                )
            }
            // The JS side fire-and-forgets and ignores the reply.
            complete(context: context, response: makeAck(id: Self.zeroId, mcpUuid: FragmentLimits.undirectedMcpUuid))
            return
        }

        // 2) Everything else must be one fragment. A non-fragment is a JS-side
        //    bug; ack it with an error keyed to whatever `id` and integer
        //    `seq` it carries so the sender fails promptly. Without a usable
        //    `id` or `seq` the extension cannot match the ack (it reports a
        //    parse error and settles nothing), and that send fails at its
        //    10 s ack timeout instead.
        guard let fragment = FragmentCodec.decode(foundationObject: raw) else {
            let looseId = (raw as? [String: Any])?["id"] as? String ?? Self.zeroId
            logger.error("beginRequest: payload is not a fragment (id=\(looseId, privacy: .public))")
            complete(
                context: context,
                response: makeProtocolErrorResponse(
                    id: looseId,
                    mcpUuid: FragmentLimits.undirectedMcpUuid,
                    code: .envelopeParseError,
                    message: "Native handler expected a fragment."
                ),
                seq: FragmentCodec.looseSeq(foundationObject: raw)
            )
            return
        }

        // 3) Route without opening the payload.
        if AppexForwarder.isUndirected(fragment) {
            broadcastUndirected(fragment, context: context)
            return
        }
        forwardDirected(fragment, context: context)
    }

    // MARK: - Directed fragments

    private func forwardDirected(_ fragment: Fragment, context: NSExtensionContext) {
        guard let socketURL = MailboxLocation.socketURL(
            appGroupId: AppConstants.appGroupId, mcpUUID: fragment.mcpUuid
        ) else {
            logger.error(
                "No mailbox path for mcpUuid=\(fragment.mcpUuid, privacy: .public); App Group container unreachable?"
            )
            complete(
                context: context,
                response: makeProtocolErrorResponse(
                    id: fragment.id,
                    mcpUuid: fragment.mcpUuid,
                    code: .browserUnavailable,
                    message: "App Group container is unreachable; check entitlements."
                ),
                seq: fragment.seq
            )
            return
        }
        switch AppexForwarder.forward(fragment, to: socketURL, logger: logger) {
        case .delivered, .peerGone:
            // A gone peer is not waiting for this traffic: ack OK and drop.
            complete(context: context, response: makeAck(id: fragment.id, mcpUuid: fragment.mcpUuid), seq: fragment.seq)
        case .failed(let code, let message):
            complete(
                context: context,
                response: makeProtocolErrorResponse(id: fragment.id, mcpUuid: fragment.mcpUuid, code: code, message: message),
                seq: fragment.seq
            )
        }
    }

    // MARK: - Undirected (lifecycle) broadcast

    /// Broadcast an undirected fragment (the extension's startup hello and
    /// heartbeats carry the sentinel mcpUuid) to every MCP session mailbox.
    ///
    /// When the bg page opens its port it emits a proactive hello before any
    /// tool_request arrives; each mailbox that receives it advances its
    /// startup-hello generation, waking `waitForStartupHello` (the cold-launch
    /// wait, and the re-send of a request the loading page may have missed).
    ///
    /// ## Cold-launch port-lifetime fix
    ///
    /// `SFSafariApplication.dispatchMessage` delivers tool_request fragments
    /// to the bg page via `port.onMessage` on the active `connectNative`
    /// port. That port is held open by the .appex for the lifetime of the
    /// current `NSExtensionRequestHandling` request — i.e. until
    /// `completeRequest` is called here. After the app's `waitForStartupHello`
    /// wakes on the hello, its async continuation resumes on a thread pool;
    /// if the .appex has already called `completeRequest` (closing the port)
    /// by the time `dispatchMessage` fires, Safari silently drops the payload
    /// and the call times out at 30 s.
    ///
    /// Fix: delay `completeRequest` for undirected fragments by
    /// `lifecycleAckDelayMs`, keeping the port alive for the cold-launch
    /// `dispatchMessage` window. The sentinel routing key identifies exactly
    /// the fragments that used to get this delay (undirected hello and
    /// heartbeat), so the payload never needs opening. 300 ms is generous
    /// for the thread-pool hop, negligible next to the 7–15 s cold-launch
    /// cost, and well within Safari's native-messaging request timeout.
    static let lifecycleAckDelayMs: Int = 300

    private func broadcastUndirected(_ fragment: Fragment, context: NSExtensionContext) {
        let ack = makeAck(id: fragment.id, mcpUuid: FragmentLimits.undirectedMcpUuid)
        guard let mailboxesDir = MailboxLocation.mailboxesDir(appGroupId: AppConstants.appGroupId) else {
            logger.error("broadcastUndirected: App Group container unreachable")
            complete(context: context, response: ack, seq: fragment.seq)
            return
        }
        AppexForwarder.broadcast(fragment, mailboxesDir: mailboxesDir, logger: logger)
        // Delay completeRequest so the connectNative port stays open for the
        // cold-launch dispatchMessage window. See the doc above.
        DispatchQueue.global(qos: .userInitiated).asyncAfter(
            deadline: .now() + .milliseconds(Self.lifecycleAckDelayMs)
        ) { [weak self] in
            guard let self else { return }
            self.complete(context: context, response: ack, seq: fragment.seq)
        }
    }

    // MARK: - Response plumbing

    /// Serialize an ack (a `ToolResponse`) into the userInfo dict the OS
    /// hands back to the JS port. A fragment's ack also carries the
    /// fragment's `seq` as a top-level sibling: every fragment of a message
    /// shares one `id`, so the extension matches acks by `id` AND `seq`.
    private func complete(context: NSExtensionContext, response: ToolResponse, seq: Int? = nil) {
        let item = NSExtensionItem()
        var payload: [String: Any]
        do {
            payload = try Self.encodeToolResponseAsAny(response)
        } catch {
            logger.error(
                "Failed to encode response: \(String(describing: error), privacy: .public)"
            )
            // Last-ditch effort: send a minimal protocol error that the
            // TS-side schema (v:2, mcpUuid required) accepts.
            payload = [
                "v": mailboxProtocolVersion,
                "id": response.id,
                "mcpUuid": response.mcpUuid,
                "kind": "tool_response",
                "ok": false,
                "error": [
                    "code": MailboxErrorCode.internalError.rawValue,
                    "message": "Failed to encode response payload"
                ]
            ]
        }
        if let seq { payload["seq"] = seq }
        item.userInfo = [SFExtensionMessageKey: payload]
        context.completeRequest(returningItems: [item], completionHandler: nil)
    }

    /// Build an error ack.
    private func makeProtocolErrorResponse(
        id: String,
        mcpUuid: String,
        code: MailboxErrorCode,
        message: String
    ) -> ToolResponse {
        ToolResponse.errResponse(
            id: id,
            mcpUuid: mcpUuid,
            error: ToolResponseError(code: code, message: message)
        )
    }

    /// Build an OK ack (`ok: true, result: null`).
    private func makeAck(id: String, mcpUuid: String) -> ToolResponse {
        ToolResponse.okResponse(id: id, mcpUuid: mcpUuid, result: .null)
    }

    // MARK: - Codable plumbing

    /// Encode a `ToolResponse` into the Foundation dictionary Safari
    /// needs in `userInfo[SFExtensionMessageKey]`.
    static func encodeToolResponseAsAny(_ response: ToolResponse) throws -> [String: Any] {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(response)
        guard let object = try JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            throw EncodingError.invalidValue(
                response, .init(codingPath: [], debugDescription: "ToolResponse did not encode as a JSON object")
            )
        }
        return object
    }
}
