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
// Phase 3 multi-client routing: each `tool_response` envelope carries a
// `mcpUuid` field identifying which MCP server process sent the original
// request. `beginRequest` constructs a fresh `MailboxClient` targeting
// `<App Group>/mailboxes/<mcpUuid>.sock` and sends the envelope there.
// No eager connection is held — each invocation is a single connect → send
// → disconnect cycle.
//
// ## What we do NOT do
//
// - Launch the .app. The .appex sandbox doesn't allow it. The MCP
//   client running the .app in stdio mode is responsible for staying
//   alive; if it isn't there we log at error level and drop the message.
// - Persist any state across handler instances. macOS owns the lifecycle.

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    private let logger = Logger(
        subsystem: "com.rungie.claude-in-safari.Extension",
        category: "SafariWebExtensionHandler"
    )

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
        // Extract mcpUuid from the envelope for use in routing and ack responses.
        // Phase 3: tool_response and hello envelopes carry mcpUuid to identify
        // which MCP server's socket to route the message to.
        let mcpUuid: String
        switch envelope {
        case .toolRequest(let r):  mcpUuid = r.mcpUuid
        case .toolResponse(let r): mcpUuid = r.mcpUuid
        case .hello(let h):        mcpUuid = h.mcpUuid ?? "000000000000"
        case .heartbeat:           mcpUuid = "000000000000"
        }

        // Build a per-request MailboxClient targeting <mcpUuid>.sock.
        // Envelopes without a valid mcpUuid (sentinel "000000000000") are
        // lifecycle envelopes (undirected hello, heartbeat) that arrived
        // without routing information. The legacy mailbox.sock path no longer
        // exists (Phase 3 removed it). Log at error level and drop — the
        // sender has no way to receive a response anyway.
        if mcpUuid == "000000000000" {
            logger.error(
                "Dropping lifecycle envelope without mcpUuid (kind: \(String(describing: envelope), privacy: .public)); legacy socket path is gone"
            )
            // Ack the JS side so the port promise resolves cleanly.
            complete(context: context, response: makeAck(id: envelopeId, mcpUuid: mcpUuid))
            return
        }
        let client: MailboxClient
        do {
            client = try MailboxClient(appGroupId: AppConstants.appGroupId, mcpUUID: mcpUuid)
        } catch {
            logger.error(
                "Failed to construct MailboxClient for mcpUuid=\(mcpUuid, privacy: .public): \(String(describing: error), privacy: .public)"
            )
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

        // Connect to the target socket.
        do {
            try client.connect()
        } catch let err as MailboxClientError {
            switch err {
            case .connectFailed(let e) where e == ECONNREFUSED || e == ENOENT:
                // The MCP server process is gone. Log and drop — no JS-visible
                // error because the server won't be waiting for a response.
                logger.error(
                    "Mailbox not reachable for mcpUuid=\(mcpUuid, privacy: .public) (peer gone): \(err, privacy: .public)"
                )
                // Acknowledge the JS side anyway so the port promise resolves.
                complete(context: context, response: makeAck(id: envelopeId, mcpUuid: mcpUuid))
                return
            default:
                logger.error(
                    "Mailbox connect failed for mcpUuid=\(mcpUuid, privacy: .public): \(String(describing: err), privacy: .public)"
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
        } catch {
            logger.error(
                "Mailbox connect failed for mcpUuid=\(mcpUuid, privacy: .public): \(String(describing: error), privacy: .public)"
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
                "Mailbox send failed for mcpUuid=\(mcpUuid, privacy: .public): \(String(describing: error), privacy: .public)"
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
            // Include mcpUuid from the response so the TS-side Zod schema
            // (v:2, mcpUuid required) accepts the envelope.
            item.userInfo = [
                SFExtensionMessageKey: [
                    "v": mailboxProtocolVersion,
                    "id": response.id,
                    "mcpUuid": response.mcpUuid,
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
