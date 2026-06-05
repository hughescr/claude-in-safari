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
    /// `chrome.runtime.sendNativeMessage` rather than an Envelope. We detect
    /// it here — before the `decodeEnvelope` step — so the Envelope codec is
    /// never involved and the wire protocol remains untouched.
    ///
    /// Detection criteria (all must hold):
    ///  - `raw` is a `[String: Any]` dict.
    ///  - `type` key equals `"csc:show-ui"` (the contract with the TS toolbar-action
    ///    module — see `src/extension/background/toolbar-action.ts`).
    ///  - The dict does NOT contain `v` or `kind` keys (Envelope discriminators),
    ///    ruling out a coincidentally-shaped real Envelope.
    ///
    /// Pure static function — no side effects — so it is unit-testable without
    /// instantiating the handler or touching the extension context.
    static func isShowUISignal(_ raw: Any) -> Bool {
        guard let dict = raw as? [String: Any] else { return false }
        guard (dict["type"] as? String) == "csc:show-ui" else { return false }
        // Confirm this is NOT an Envelope (defensive: an Envelope always has
        // both `v` and `kind`; a show-ui signal has neither).
        guard dict["v"] == nil, dict["kind"] == nil else { return false }
        return true
    }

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

        // 1a) Check for a toolbar-button show-UI signal BEFORE decoding as an
        //     Envelope. `{ type: "csc:show-ui" }` is not an Envelope — routing
        //     it through the Envelope codec would produce a parse error.
        //
        //     On signal: broadcast the Darwin notification to every running MCP
        //     server process (they listen via notify_register_dispatch), then ack
        //     the extension immediately. The notification name is in the shared
        //     App Group namespace so it crosses sandbox boundaries cleanly.
        //
        //     Contract with the TS side: src/extension/background/toolbar-action.ts
        //     posts `{ type: "csc:show-ui" }` and the payload shape is validated
        //     by `isShowUISignal` above.
        if Self.isShowUISignal(raw) {
            logger.info("beginRequest: received csc:show-ui signal — posting Darwin notification")
            notify_post(AppConstants.showUINotificationName)

            // Belt-and-suspenders zero-instance launch: open the custom URL
            // scheme via LaunchServices so that, when no MCP-server process is
            // alive to receive the Darwin notification above, LaunchServices
            // launches a fresh MCP Connector.app UI instance.
            //
            // When one or more MCP-server processes ARE alive the Darwin
            // notification already woke them; this open() call is a harmless
            // no-op for them (an already-running process receives
            // application(_:open:) and the flock ensures exactly one window
            // appears). Either way, the flock in UIWindowClaim arbitrates.
            //
            // NSWorkspace.shared.open(_:) is permitted from a sandboxed .appex:
            // it routes through LaunchServices (an IPC call) and does not touch
            // the filesystem. Any failure (sandbox denial, misconfigured LS
            // registration) is non-fatal — the Darwin notification is the
            // fast-path for alive processes.
            let launchURL = Self.showUILaunchURL()
            if !NSWorkspace.shared.open(launchURL) {
                logger.warning(
                    "beginRequest: NSWorkspace.open(\(launchURL.absoluteString, privacy: .public)) returned false — LaunchServices could not find a handler"
                )
            }

            // Ack the extension with a minimal well-formed response. We fabricate
            // a zero-UUID response because there is no envelope id or mcpUuid to
            // echo back; the JS side fire-and-forgets and ignores the reply.
            complete(
                context: context,
                response: makeAck(
                    id: "00000000-0000-0000-0000-000000000000",
                    mcpUuid: "000000000000"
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
        // undirected lifecycle envelopes (hello with mcpUuid == nil, heartbeat).
        // These are proactive startup signals from the bg page — broadcast them
        // to every listening MCP server so each server's isBgPageReady flips
        // and its waitForBgPageReady unblocks.
        if mcpUuid == "000000000000" {
            broadcastUndirectedLifecycleEnvelope(
                envelope: envelope,
                envelopeId: envelopeId,
                context: context
            )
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
                        message: "MCP Connector.app is not running. Start the app or the MCP server, then try again."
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
                    message: "MCP Connector.app is not running. Start the app or the MCP server, then try again."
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

    // MARK: - Undirected lifecycle broadcast

    /// Broadcast an undirected lifecycle envelope (hello with nil mcpUuid,
    /// heartbeat) to every MCP server socket currently in
    /// `<App Group>/mailboxes/`.
    ///
    /// When the bg page boots it emits a proactive `hello` (mcpUuid: nil)
    /// before any tool_request arrives. The directed-hello design (Phase 3)
    /// means `isBgPageReady` on each mailbox is only flipped when a hello
    /// arrives on that mailbox's socket. Dropping undirected hellos (the old
    /// behavior) prevented this flag from flipping — so `waitForBgPageReady`
    /// in the cold-launch path would time out even though the bg page was
    /// genuinely alive.
    ///
    /// Fix: scan the mailboxes directory and fan-out the envelope to every
    /// `.sock` file. Per-socket connect failures (ECONNREFUSED / ENOENT —
    /// the MCP server exited) are logged at debug level and skipped; they do
    /// not fail the overall broadcast. An empty mailboxes directory is also a
    /// debug-level event (normal when no MCP server is running).
    ///
    /// This method is `internal` (not `private`) so tests can exercise the
    /// broadcast logic directly via a factored-out helper.
    ///
    /// ## Cold-launch port-lifetime fix
    ///
    /// `SFSafariApplication.dispatchMessage` delivers tool_requests to the bg
    /// page via `port.onMessage` on the active `connectNative` port. That port
    /// is held open by the .appex for the lifetime of the current
    /// `NSExtensionRequestHandling` request — i.e. until `completeRequest` is
    /// called here.
    ///
    /// The cold-launch bug: after Swift's `waitForBgPageReady` wakes (because
    /// the hello was forwarded to the mailbox), Swift proceeds to call
    /// `dispatchMessage`. But the Swift async continuation resumes on a thread
    /// pool, and by the time `dispatchMessage` fires the .appex may have already
    /// called `completeRequest` (closing the port). With no active port, Safari
    /// silently drops the `dispatchMessage` payload and the mailbox waiter times
    /// out at 30 s.
    ///
    /// Fix: delay calling `completeRequest` for undirected lifecycle envelopes
    /// by `lifecycleAckDelayMs` milliseconds. This keeps the `connectNative`
    /// port alive long enough for Swift to call `dispatchMessage` on it.
    /// The delay is deliberately short (300 ms): generous for the Swift
    /// async/thread-pool overhead, negligible relative to the 7–15 s cold-launch
    /// startup cost, and well within Safari's native-messaging request timeout.
    static let lifecycleAckDelayMs: Int = 300

    func broadcastUndirectedLifecycleEnvelope(
        envelope: Envelope,
        envelopeId: String,
        context: NSExtensionContext
    ) {
        guard let mailboxesDir = MailboxLocation.mailboxesDir(
            appGroupId: AppConstants.appGroupId
        ) else {
            logger.error("broadcastUndirectedLifecycleEnvelope: App Group container unreachable")
            complete(context: context, response: makeAck(id: envelopeId, mcpUuid: "000000000000"))
            return
        }
        Self.broadcastLifecycleEnvelope(
            envelope: envelope,
            mailboxesDir: mailboxesDir,
            logger: logger
        )
        // Delay completeRequest so the connectNative port stays open for the
        // cold-launch dispatchMessage window. See the class-level doc above.
        let ack = makeAck(id: envelopeId, mcpUuid: "000000000000")
        DispatchQueue.global(qos: .userInitiated).asyncAfter(
            deadline: .now() + .milliseconds(Self.lifecycleAckDelayMs)
        ) { [weak self] in
            guard let self else { return }
            self.complete(context: context, response: ack)
        }
    }

    /// Factored-out broadcast logic that takes `mailboxesDir` explicitly.
    /// Separated from `broadcastUndirectedLifecycleEnvelope` so tests can
    /// pass an arbitrary temp directory without needing the App Group.
    ///
    /// - Parameters:
    ///   - envelope: The undirected lifecycle envelope to broadcast.
    ///   - mailboxesDir: The directory that contains `<mcpUuid>.sock` files.
    ///   - logger: Logger for diagnostics.
    static func broadcastLifecycleEnvelope(
        envelope: Envelope,
        mailboxesDir: URL,
        logger: Logger
    ) {
        let sockFiles: [URL]
        do {
            let contents = try FileManager.default.contentsOfDirectory(
                at: mailboxesDir,
                includingPropertiesForKeys: nil,
                options: .skipsHiddenFiles
            )
            // Only target bare `<uuid>.sock` MCP-server mailboxes.
            // Exclude worker.accept.sock (the worker's control-rendezvous
            // socket — sending a lifecycle Envelope there causes
            // WorkerSessionManager to log "[worker] malformed session
            // request; rejecting" every 60 s when the heartbeat fires) and
            // `*.mcp.sock` relay channels (shim↔worker JSON-RPC pipes, not
            // lifecycle-envelope targets). Note: App.swift's
            // appexSockPredicate (`hasSuffix(".sock") && !hasSuffix(".mcp.sock")`)
            // does NOT exclude accept.sock — the reaper only spares it
            // because the worker holds its flock. The two explicit exclusions
            // here are the real fix.
            sockFiles = contents.filter {
                $0.pathExtension == "sock"
                    && $0.lastPathComponent != MailboxLocation.acceptSocketFileName
                    && !$0.lastPathComponent.hasSuffix(".mcp.sock")
            }
        } catch {
            logger.debug(
                "broadcastLifecycleEnvelope: could not list mailboxes dir: \(String(describing: error), privacy: .public)"
            )
            return
        }

        if sockFiles.isEmpty {
            logger.debug("broadcastLifecycleEnvelope: no MCP servers listening — dropping undirected envelope")
            return
        }

        logger.debug(
            "broadcastLifecycleEnvelope: broadcasting undirected lifecycle envelope to \(sockFiles.count, privacy: .public) socket(s)"
        )

        for sockURL in sockFiles {
            // Extract the mcpUuid from the filename (`<mcpUuid>.sock`).
            let mcpUuid = sockURL.deletingPathExtension().lastPathComponent
            let client = MailboxClient(socketURL: sockURL)
            do {
                try client.connect()
            } catch let err as MailboxClientError {
                switch err {
                case .connectFailed(let e) where e == ECONNREFUSED || e == ENOENT:
                    // Peer is gone — stale socket file. Debug-level; the reaper
                    // will clean it up on the next MCP server startup.
                    logger.debug(
                        "broadcastLifecycleEnvelope: peer gone for \(mcpUuid, privacy: .public) (ECONNREFUSED/ENOENT)"
                    )
                    continue
                default:
                    logger.debug(
                        "broadcastLifecycleEnvelope: connect failed for \(mcpUuid, privacy: .public): \(err, privacy: .public)"
                    )
                    continue
                }
            } catch {
                logger.debug(
                    "broadcastLifecycleEnvelope: connect failed for \(mcpUuid, privacy: .public): \(String(describing: error), privacy: .public)"
                )
                continue
            }
            do {
                try client.send(envelope)
            } catch {
                logger.debug(
                    "broadcastLifecycleEnvelope: send failed for \(mcpUuid, privacy: .public): \(String(describing: error), privacy: .public)"
                )
            }
            client.disconnect()
        }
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
