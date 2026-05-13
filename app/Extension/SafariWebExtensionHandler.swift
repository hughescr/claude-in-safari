import Foundation
import SafariServices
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
// We code defensively for both lifecycles by keeping the mailbox
// connection lazy: the first request to arrive opens the socket; later
// requests reuse it; if the socket is dropped (e.g. the .app quits)
// we surface a `browser_unavailable` envelope to the JS side and let
// the JS-side reconnect logic (`ReconnectingBridge`) try again on the
// next message.
//
// ## What we do NOT do
//
// - Launch the .app. The .appex sandbox doesn't allow it. The MCP
//   client running the .app in stdio mode is responsible for staying
//   alive; if it isn't there we tell the JS side and let it retry.
// - Persist any state across handler instances except via the mailbox
//   itself. macOS owns the lifecycle.

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    private let logger = Logger(
        subsystem: "com.rungie.claude-in-safari.Extension",
        category: "SafariWebExtensionHandler"
    )

    /// The mailbox client. Lazily connected on first request; may be
    /// `nil` if the App Group container is unreachable (entitlement bug)
    /// or `disconnected` if the .app has gone away.
    private var client: MailboxClient?

    override init() {
        super.init()
        // Try to build the client eagerly so we surface entitlement
        // problems in a log line before the first request arrives.
        do {
            self.client = try MailboxClient(appGroupId: AppConstants.appGroupId)
        } catch {
            logger.error(
                "Failed to construct MailboxClient: \(String(describing: error), privacy: .public)"
            )
            self.client = nil
        }
    }

    // MARK: - NSExtensionRequestHandling

    func beginRequest(with context: NSExtensionContext) {
        // 1) Pull the JSON message the JS side posted.
        guard
            let item = context.inputItems.first as? NSExtensionItem,
            let userInfo = item.userInfo as? [String: Any],
            let raw = userInfo[SFExtensionMessageKey]
        else {
            logger.error("beginRequest: missing SFExtensionMessageKey payload")
            complete(
                context: context,
                response: makeProtocolErrorResponse(
                    id: "00000000-0000-0000-0000-000000000000",
                    mcpUuid: "000000000000",
                    code: .envelopeParseError,
                    message: "Native handler did not receive a SFExtensionMessageKey payload."
                )
            )
            return
        }

        // 2) Convert the userInfo payload to an Envelope. The JS side
        //    posts plain JSON-compatible objects; macOS hands them to
        //    us as a Foundation tree, so re-serialize through
        //    JSONSerialization.
        let envelope: Envelope
        let envelopeId: String
        do {
            (envelope, envelopeId) = try Self.decodeEnvelope(fromUserInfoValue: raw)
        } catch {
            logger.error(
                "beginRequest: envelope parse failed: \(String(describing: error), privacy: .public)"
            )
            complete(
                context: context,
                response: makeProtocolErrorResponse(
                    id: "00000000-0000-0000-0000-000000000000",
                    mcpUuid: "000000000000",
                    code: .envelopeParseError,
                    message: "Failed to parse envelope: \(error.localizedDescription)"
                )
            )
            return
        }

        // 3) Forward to the mailbox and acknowledge. All JS-originated
        //    envelopes (hello, heartbeat, tool_response) are forwarded
        //    unchanged. Tool requests now arrive from the host via
        //    SFSafariApplication.dispatchMessage and never reach here.
        handle(envelope: envelope, envelopeId: envelopeId, context: context)
    }

    // MARK: - Per-request handling

    private func handle(
        envelope: Envelope,
        envelopeId: String,
        context: NSExtensionContext
    ) {
        // Extract mcpUuid from the envelope for use in ack/error responses.
        // The .appex echoes it back so the JS side can correlate acks.
        let mcpUuid: String
        switch envelope {
        case .toolRequest(let r):  mcpUuid = r.mcpUuid
        case .toolResponse(let r): mcpUuid = r.mcpUuid
        case .hello, .heartbeat:   mcpUuid = "000000000000"
        }

        guard let client = client else {
            complete(
                context: context,
                response: makeProtocolErrorResponse(
                    id: envelopeId,
                    mcpUuid: mcpUuid,
                    code: .browserUnavailable,
                    message: "App Group container is unreachable; check entitlements."
                )
            )
            return
        }

        // Lazily (re)connect if needed.
        if !client.isConnected {
            do {
                try client.connect()
            } catch {
                logger.info(
                    "Mailbox not reachable: \(String(describing: error), privacy: .public)"
                )
                complete(
                    context: context,
                    response: makeProtocolErrorResponse(
                        id: envelopeId,
                        mcpUuid: mcpUuid,
                        code: .browserUnavailable,
                        message: "ClaudeSafariConnector.app is not running. Start the app or the MCP server, then try again."
                    )
                )
                return
            }
        }

        // Forward the envelope to the host mailbox and acknowledge.
        // After Phase 1, the JS service worker no longer sends tool_request
        // envelopes to native — those arrive from the host via
        // SFSafariApplication.dispatchMessage and are dispatched within JS.
        // Envelopes arriving here are `hello`, `heartbeat`, and
        // `tool_response`; all are forwarded unchanged and acknowledged
        // with a null-result ok response so the JS port promise resolves.
        //
        // A `tool_request` arriving here is a JS-side bug: surface it as
        // a warning so the regression is visible, but still forward so we
        // don't lose the message.
        if case .toolRequest(let req) = envelope {
            logger.warning(
                "Unexpected tool_request arrived at .appex; tool_requests should come via dispatchMessage, not port.postMessage. id=\(req.id, privacy: .public)"
            )
        }
        do {
            try client.send(envelope)
        } catch {
            logger.error(
                "Mailbox send failed: \(String(describing: error), privacy: .public)"
            )
            complete(
                context: context,
                response: makeProtocolErrorResponse(
                    id: envelopeId,
                    mcpUuid: mcpUuid,
                    code: .browserUnavailable,
                    message: "Failed to send to mailbox: \(error.localizedDescription)"
                )
            )
            return
        }
        complete(context: context, response: makeAck(id: envelopeId, mcpUuid: mcpUuid))
    }

    // MARK: - Response plumbing

    /// Serialize a `ToolResponse` (the only thing we ever return to the
    /// JS side here) into the userInfo dict the OS hands back.
    private func complete(context: NSExtensionContext, response: ToolResponse) {
        let item = NSExtensionItem()
        do {
            let any = try Self.encodeToolResponseAsAny(response)
            item.userInfo = [SFExtensionMessageKey: any]
        } catch {
            logger.error(
                "Failed to encode response: \(String(describing: error), privacy: .public)"
            )
            // Last-ditch effort: send a minimal protocol error.
            item.userInfo = [
                SFExtensionMessageKey: [
                    "v": AppConstants.protocolVersion,
                    "id": response.id,
                    "kind": "tool_response",
                    "ok": false,
                    "error": [
                        "code": MailboxErrorCode.internalError.rawValue,
                        "message": "Failed to encode response payload"
                    ]
                ] as [String: Any]
            ]
        }
        context.completeRequest(returningItems: [item], completionHandler: nil)
    }

    /// Build a synthetic `tool_response` carrying a wire-level error.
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

    /// Acknowledge a fire-and-forget envelope (hello/heartbeat). We
    /// fabricate an `ok` response with a `null` result so the JS side's
    /// promise resolves cleanly.
    private func makeAck(id: String, mcpUuid: String) -> ToolResponse {
        ToolResponse.okResponse(id: id, mcpUuid: mcpUuid, result: .null)
    }

    // MARK: - Codable plumbing

    /// Decode an inbound envelope from the heterogeneous `userInfo`
    /// value the OS gives us. We accept both `String` (already JSON
    /// serialized — what `chrome.runtime.sendNativeMessage` ends up
    /// passing in some host configurations) and `[String: Any]`
    /// (Foundation tree — the documented Safari shape) so we don't
    /// have to chase down which path the polyfill takes.
    static func decodeEnvelope(fromUserInfoValue raw: Any) throws -> (Envelope, String) {
        let data: Data
        if let s = raw as? String, let d = s.data(using: .utf8) {
            data = d
        } else if let dict = raw as? [String: Any] {
            data = try JSONSerialization.data(withJSONObject: dict, options: [])
        } else if let arr = raw as? [Any] {
            data = try JSONSerialization.data(withJSONObject: arr, options: [])
        } else {
            throw NSError(
                domain: "ClaudeSafariConnector.Extension",
                code: -1,
                userInfo: [NSLocalizedDescriptionKey: "Unsupported userInfo payload type"]
            )
        }
        let env = try JSONDecoder().decode(Envelope.self, from: data)
        // Dig out the id field for error reporting if anything goes wrong later.
        let id: String
        switch env {
        case .toolRequest(let r):  id = r.id
        case .toolResponse(let r): id = r.id
        case .hello(let r):        id = r.id
        case .heartbeat(let r):    id = r.id
        }
        return (env, id)
    }

    /// Encode a `ToolResponse` into the Foundation `Any` tree Safari
    /// needs in `userInfo[SFExtensionMessageKey]`.
    static func encodeToolResponseAsAny(_ response: ToolResponse) throws -> Any {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(response)
        return try JSONSerialization.jsonObject(with: data, options: [])
    }
}
