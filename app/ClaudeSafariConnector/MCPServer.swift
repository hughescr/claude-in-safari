import Foundation
import Darwin
import os.log

/// MCP stdio server. Reads newline-delimited JSON-RPC 2.0 messages from
/// stdin and writes newline-delimited JSON-RPC responses to stdout.
///
/// MCP stdio framing is **newline-delimited JSON**, not LSP-style
/// `Content-Length` framing. Each message is a single line. We mirror the
/// behavior of the official `@modelcontextprotocol/sdk` stdio transport.
///
/// ## Critical I/O constraint
///
/// **stdout MUST contain only valid JSON-RPC responses.** A stray `print(...)`
/// or `NSLog(...)` corrupts the stream and the client tears down. We log
/// exclusively via `os.log` (which goes to the unified log) and `stderr`.
final class MCPServer {

    /// Hard ceiling on a single inbound (client → server) line. JSON-RPC
    /// requests are O(KB); 16 MiB is a generous bound on what a client may
    /// send. Outbound responses are not bounded by it — they travel as
    /// fragments with no size limit. A peer that streams bytes without ever
    /// emitting a `\n` past this limit is treated as malicious or wedged
    /// — we log to stderr and exit non-zero so the host can distinguish
    /// an honest EOF (exit 0) from a fault (exit 1) and relaunch us.
    static let maxLineBytes: Int = 16 * 1024 * 1024

    /// Peel newline-delimited lines off the front of `buffer`, trimming
    /// any trailing `\r` (CRLF tolerance). `buffer` is mutated in place
    /// so the unconsumed tail (a partial line still being received) is
    /// preserved. Empty lines are skipped.
    ///
    /// Pulled out as a static helper so it's unit-testable without
    /// faking stdin.
    static func extractLines(buffer: inout Data) -> [Data] {
        var lines: [Data] = []
        while let nl = buffer.firstIndex(of: 0x0A) {
            let lineRange = buffer.startIndex ..< nl
            var line = buffer.subdata(in: lineRange)
            buffer.removeSubrange(buffer.startIndex ... nl)
            // Trim trailing CR for CRLF-terminated input. Some MCP
            // transports (and Windows-style tooling) emit `\r\n`; the
            // bare-`\n` split would otherwise leave a stray `\r` at the
            // end of the JSON body and trip the decoder.
            if line.last == 0x0D {
                line = line.dropLast()
            }
            if line.isEmpty { continue }
            lines.append(line)
        }
        return lines
    }

    // MARK: - Wire types

    /// JSON-RPC 2.0 request envelope (we only handle a small fixed set of
    /// methods). `id` may be a number, string, or absent (notification).
    private struct RPCRequest: Decodable {
        let jsonrpc: String
        let id: JSONValue?
        let method: String
        let params: JSONValue?
    }

    private struct RPCError: Encodable {
        let code: Int
        let message: String
        let data: JSONValue?
    }

    // MARK: - Dependencies

    private let registry: ToolRegistry
    private let dispatcher: ToolDispatcher
    private let transport: MCPTransport
    private let logger = Logger(subsystem: "com.rungie.claude-in-safari",
                                category: "MCPServer")

    /// Invoked from `emit()` when `transport.write(_:)` throws. Threads the
    /// "fatal vs. per-session" decision (plan §6 / G5) OUT of `MCPServer`:
    ///
    /// - `nil` (the default / single-session stdio host): `emit()` falls back
    ///   to the historical behavior — `MCPServerCleanup.cleanupNow()` +
    ///   `Darwin.exit(1)` — because that process IS the one MCP session and a
    ///   dead stdout means the host is gone.
    /// - non-`nil` (the worker): the worker passes a closure that
    ///   tears down ONLY this session (closing its sockets so `run()`'s next
    ///   `transport.read()` returns EOF and the loop unwinds) and leaves the
    ///   worker process alive serving other sessions.
    ///
    /// Set after construction by the worker (`runWorkerMode`); the
    /// direct-stdio and test paths leave it `nil`.
    var onWriteFault: ((TransportError) -> Void)?

    /// stdout writes must be serialized to keep responses non-interleaved.
    /// Sole writer hops onto this queue before emitting.
    private let writeQueue = DispatchQueue(label: "com.rungie.claude-in-safari.mcp.write")

    /// Cap on concurrent in-flight `tools/call` handlers (Task H-4).
    ///
    /// Without a cap, each incoming `tools/call` spawns an unbounded
    /// `Task.detached` — a misbehaving or overzealous client can fan out
    /// thousands of in-flight invocations, each holding an IPC slot, a
    /// heartbeat write, and potentially an Apple-Events probe. Beyond
    /// memory pressure this starves the mailbox of useful work and can
    /// queue responses indefinitely.
    ///
    /// 32 is a deliberate ceiling: well above realistic concurrency for a
    /// human-driven session (typically 1–4) and high enough that automated
    /// agents using parallel tool batches (computer_batch, browser_batch)
    /// stay below the cap, but low enough that a runaway loop is bounded.
    /// Excess calls queue automatically — the AsyncSemaphore awaits a slot
    /// before doing work, so callers see backpressure rather than rejection.
    static let toolsCallConcurrencyLimit = 32
    private let toolsCallLimiter = AsyncSemaphore(value: MCPServer.toolsCallConcurrencyLimit)

    /// - Parameter transport: the byte-chunk source/sink under the server.
    ///   Defaults to `StdioTransport()` so every existing call site and the
    ///   statics-only `MCPServerTests` keep compiling and behaving as before.
    init(registry: ToolRegistry,
         dispatcher: ToolDispatcher,
         transport: MCPTransport = StdioTransport()) {
        self.registry = registry
        self.dispatcher = dispatcher
        self.transport = transport
    }

    // MARK: - Run loop

    /// Block forever (until stdin EOF) running the JSON-RPC dispatch loop.
    func run() {
        logger.info("MCPServer starting (server=\(AppConstants.mcpServerName, privacy: .public))")

        // Buffered line reader over the injected transport. For the direct
        // stdio host the transport blocks on `FileHandle.standardInput`
        // (allowed to block, pipes); for the worker it blocks on the
        // per-session `<mcpUuid>.mcp.sock` channel. Either way an empty `Data`
        // means EOF and a thrown read error is treated as EOF teardown.
        var buffer = Data()

        readLoop: while true {
            let chunk: Data
            do {
                // Blocks until ≥1 byte is readable, or returns empty on EOF.
                chunk = try transport.read()
            } catch {
                // A hard transport read fault (e.g. socket error mid-session)
                // is treated like EOF: flush any residual and tear down. We
                // do NOT exit here — for the worker this must end only this
                // session's loop; for stdio the host exits after run() returns.
                logger.error("transport read fault: \(String(describing: error), privacy: .public); shutting down")
                Self.flushResidualBuffer(&buffer, handle: handleLine, logger: logger)
                break readLoop
            }
            if chunk.isEmpty {
                // Review pass #10: a trailing partial line (bytes received
                // that never got a `\n` before EOF) used to be silently
                // dropped. JSON-RPC stdio is conventionally newline-delimited
                // but a robust server should at least try to parse the
                // residual buffer as a final message — anything else is
                // silent data loss. If parsing fails we log to stderr
                // (NEVER stdout — that channel is reserved for JSON-RPC
                // responses and a stray write would corrupt the stream).
                Self.flushResidualBuffer(&buffer, handle: handleLine, logger: logger)
                logger.info("stdin EOF; shutting down")
                break readLoop
            }
            buffer.append(chunk)

            for line in Self.extractLines(buffer: &buffer) {
                handleLine(line)
            }

            // Cap how much we'll buffer between newlines. A peer streaming
            // bytes without a delimiter past this limit is treated as
            // malicious / wedged.
            //
            // Single-session stdio host (`onWriteFault == nil`): log and exit
            // non-zero so the host distinguishes a fault from a clean EOF
            // (exit 0) and can relaunch us. Resident worker (`onWriteFault`
            // set): this is ONE session's wedged channel — must NOT kill the
            // worker. Break the loop so run() returns; the worker tears down
            // only this session.
            if buffer.count > Self.maxLineBytes {
                FileHandle.standardError.write(
                    Data("MCPServer: input line exceeded \(Self.maxLineBytes) bytes without newline; shutting down\n".utf8)
                )
                logger.error("input line exceeded max line bytes; shutting down")
                if onWriteFault == nil {
                    Darwin.exit(1)
                }
                break readLoop
            }
        }
    }

    /// Flush a non-empty residual buffer at EOF. Trims a trailing `\r`
    /// (CRLF tolerance, same as `extractLines`) and dispatches the bytes
    /// as a final JSON-RPC line. If the buffer is empty this is a no-op.
    /// Pulled out as a static helper so the EOF-flush behavior is
    /// unit-testable without faking stdin (mirroring `extractLines`).
    static func flushResidualBuffer(
        _ buffer: inout Data,
        handle: (Data) -> Void,
        logger: Logger? = nil
    ) {
        guard !buffer.isEmpty else { return }
        var line = buffer
        if line.last == 0x0D { line = line.dropLast() }
        // The post-trim line may be empty (e.g. a bare `\r` before EOF);
        // skip in that case so we don't ask `handleLine` to parse zero
        // bytes (it would emit a spurious `-32700 Parse error`).
        if !line.isEmpty {
            logger?.info("flushing \(line.count, privacy: .public)-byte residual buffer at EOF")
            handle(line)
        }
        buffer.removeAll(keepingCapacity: false)
    }

    // MARK: - Per-message handling

    private func handleLine(_ line: Data) {
        let req: RPCRequest
        do {
            req = try JSONDecoder().decode(RPCRequest.self, from: line)
        } catch {
            // Parse error — JSON-RPC defines error code -32700.
            sendError(id: nil, code: -32700, message: "Parse error: \(error)")
            return
        }

        guard req.jsonrpc == "2.0" else {
            sendError(id: req.id, code: -32600, message: "Invalid JSON-RPC version")
            return
        }

        switch req.method {
        case "initialize":
            handleInitialize(req)
        case "initialized", "notifications/initialized":
            // Notification: no response.
            return
        case "tools/list":
            handleToolsList(req)
        case "tools/call":
            // Async — we return the response when the dispatcher resolves.
            // Concurrency is bounded by `toolsCallLimiter` inside the
            // handler itself (acquire-on-entry, release-on-exit). The
            // detached Task still launches immediately so the await on
            // the limiter does not block stdin parsing — excess calls
            // queue inside the semaphore rather than the dispatch loop.
            Task.detached { [weak self] in
                await self?.handleToolsCall(req)
            }
        case "ping":
            sendResult(id: req.id, result: .object([:]))
        default:
            sendError(id: req.id, code: -32601, message: "Method not found: \(req.method)")
        }
    }

    /// MCP `serverInfo.version` value. Pulled from the bundle's
    /// `CFBundleShortVersionString` (which xcodegen wires to
    /// `MARKETING_VERSION` in `app/project.yml`) so bumping the bundle
    /// version automatically updates the MCP advertisement. Falls back to
    /// `"0.0.0"` when running outside a bundle (e.g. unit tests against
    /// the built XCTest bundle).
    static var serverInfoVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.0.0"
    }

    private func handleInitialize(_ req: RPCRequest) {
        // Reply with our capabilities. We advertise `tools` only.
        let result: JSONValue = .object([
            "protocolVersion": .string("2024-11-05"),
            "capabilities": .object([
                "tools": .object([
                    "listChanged": .bool(false)
                ])
            ]),
            "serverInfo": .object([
                "name": .string(AppConstants.mcpServerName),
                "version": .string(Self.serverInfoVersion)
            ])
        ])
        sendResult(id: req.id, result: result)
    }

    private func handleToolsList(_ req: RPCRequest) {
        // Apply the Safari-specific overlays at the serving layer so the
        // snapshot resource (the upstream-pin source of truth) stays
        // untouched while the model still sees a Safari-correct view of
        // each tool. Two layers of overlay run here:
        //
        //   * `applyAddendum` appends per-tool prose addenda to the
        //     description (e.g. `tabs_context` returning all profile
        //     tabs, `switch_browser` being unsupported single-instance).
        //   * `applyOverlay` rewrites targeted slots in the inputSchema
        //     (today: `form_input.value` accepts `string[]` to reach the
        //     `<select multiple>` REPLACE-semantics path).
        //
        // Both paths preserve the snapshot bytes on disk; the upstream
        // pin test (`tests/schemas/upstream-pin.test.ts`) verifies that
        // invariant.
        let tools: [JSONValue] = registry.tools.map { def in
            .object([
                "name": .string(def.name),
                "description": .string(ToolRegistry.applyAddendum(name: def.name, base: def.description)),
                "inputSchema": ToolRegistry.applyOverlay(name: def.name, base: def.inputSchema)
            ])
        }
        sendResult(id: req.id, result: .object([
            "tools": .array(tools)
        ]))
    }

    private func handleToolsCall(_ req: RPCRequest) async {
        // H-4: cap concurrent in-flight invocations. Acquire BEFORE we
        // start any work; release in a defer so every exit path (early
        // validation failure, dispatcher throw, normal success) returns
        // the slot. The await is the only place an excess call parks —
        // backpressure is naturally surfaced as queueing.
        await toolsCallLimiter.wait()
        defer { Task { await toolsCallLimiter.signal() } }

        // Task #6: write a heartbeat file on every tools/call so the
        // SwiftUI status view can show a live "MCP session active"
        // indicator. Best-effort — errors are swallowed inside the
        // helper; if the App Group container is unavailable or a write
        // races, the UI just shows "idle". Fire-and-forget on a detached
        // Task so the heartbeat write never blocks the tool dispatch.
        Task.detached { MCPHeartbeatWriter.recordCall() }

        guard case let .object(params)? = req.params else {
            sendError(id: req.id, code: -32602, message: "Invalid params: expected object")
            return
        }
        guard case let .string(name)? = params["name"] else {
            sendError(id: req.id, code: -32602, message: "Invalid params: missing 'name'")
            return
        }
        // Strip ANY underscore-prefixed dispatcher-internal sentinels
        // from MCP-client-supplied arguments before they flow to the
        // dispatcher. Today the only such sentinel is `_resolveOnly`
        // (the click-family ref-resolve short-circuit), but the prefix
        // convention is reserved for future internal flags. Defense in
        // depth: the dispatcher also refuses to recurse into the
        // resolve path if `_resolveOnly` slipped through.
        let arguments = Self.sanitizeMCPArguments(params["arguments"] ?? .object([:]))

        // Defense in depth: validate `arguments` against the tool's
        // declared `inputSchema` *before* we burn an IPC round-trip.
        // The TS handlers re-validate via Zod, but rejecting obvious
        // garbage here gives the MCP client a clear, fast error.
        //
        // We validate against the OVERLAID schema (the same schema served
        // to clients via `tools/list`) so a Safari client honoring the
        // documented schema isn't rejected here, and so the overlay-added
        // `read_network_requests.details` enum is enforced (a bad value
        // is rejected with -32602 before the IPC hop). Tying validation
        // to the same view the client sees keeps the two paths from
        // drifting.
        if let def = registry.getTool(name: name) {
            let effectiveSchema = ToolRegistry.applyOverlay(name: name, base: def.inputSchema)
            let validation = SchemaValidator.validate(arguments, against: effectiveSchema)
            if case let .invalid(path, message) = validation {
                sendError(
                    id: req.id,
                    code: -32602,
                    message: "Invalid params for tool '\(name)': \(path): \(message)"
                )
                return
            }
        }

        do {
            let result = try await dispatcher.call(name: name, params: arguments)
            // MCP `tools/call` result shape: `{ content: [{ type: "text", text: <stringified> }] }`.
            // We pass the raw JSON through as the text payload. Clients that
            // know the schema (which is what `tools/list` returns) parse it.
            //
            // Special case: when the result object (or a `browser_batch`
            // step's result) contains a top-level `dataUrl` field whose value
            // starts with `data:image/<mediaType>;base64,`, the image moves
            // out of the JSON text into an MCP image block placed right after
            // the text it belongs to (see `buildContentBlocks` for the exact
            // shapes). The MCP client (and the model) then sees the actual
            // image rather than a giant opaque base64 text blob. Results
            // without such a `dataUrl` pass through unchanged. The dispatcher
            // has already applied the reply's inline budgets: an image over
            // `ToolDispatcher.maxInlineImageBytes` was saved to disk and its
            // `dataUrl` removed, and a result (or batch step) whose text is
            // over `ToolDispatcher.maxInlineTextBytes` was saved to a file
            // and replaced by its path and a note (a batch whose reply text
            // would still exceed `ToolDispatcher.maxBatchReplyTextBytes` was
            // saved whole).
            let contentBlocks = Self.buildContentBlocks(toolName: name,
                                                        result: result,
                                                        jsonString: { self.jsonString(from: $0) })
            let mcpResult: JSONValue = .object([
                "content": .array(contentBlocks),
                "isError": .bool(false)
            ])
            sendResult(id: req.id, result: mcpResult)
        } catch let err as ToolDispatcher.DispatchError {
            sendResult(id: req.id, result: Self.toolErrorResult(err))
        } catch {
            sendError(id: req.id, code: -32603,
                      message: "Internal error: \(ToolDispatcher.boundedErrorText(String(describing: error)))")
        }
    }

    /// The MCP result of a failed tool call: `isError: true` content so MCP
    /// clients can display it. `_meta` carries the machine-readable error
    /// metadata. `requires` (the capability token — e.g. native_bridge,
    /// accessibility_grant) is a TOP-LEVEL sibling of `code`/`data`, not
    /// nested inside `data`, matching the canonical
    /// `{code, message, requires?, data?}` wire envelope and the TS
    /// `SafariConnectorError.toJSON()` lift; omitted when nil so error
    /// responses stay compact. The message and `data` are bounded by
    /// `ToolDispatcher.boundedErrorText` / `boundedErrorData`.
    static func toolErrorResult(_ err: ToolDispatcher.DispatchError) -> JSONValue {
        let code = err.code.rawValue
        var meta: [String: JSONValue] = [
            "code": .string(code),
            "data": err.data.map(ToolDispatcher.boundedErrorData) ?? .null
        ]
        if let requires = err.requires {
            meta["requires"] = .string(requires)
        }
        return .object([
            "content": .array([
                .object([
                    "type": .string("text"),
                    "text": .string("[\(code)] \(ToolDispatcher.boundedErrorText(err.message))")
                ])
            ]),
            "isError": .bool(true),
            "_meta": .object(meta)
        ])
    }

    // MARK: - Argument sanitization

    /// Strip underscore-prefixed keys recursively from a `tools/call`
    /// arguments value so MCP clients cannot reach dispatcher-internal
    /// sentinels (notably `_resolveOnly`). Descends into nested
    /// objects and arrays so a future tool that nests parameters can't
    /// smuggle a sentinel one level deep.
    ///
    /// The `_` prefix is the reserved namespace for dispatcher-internal
    /// sentinels — documented in `docs/PROTOCOL.md`. Recursive
    /// sanitization is defense in depth: today no nested sentinel
    /// exists, but a future contributor adding a tool with nested
    /// object params + an internal sentinel would otherwise create a
    /// privilege-escalation path silently.
    ///
    /// The static helper exists separately from `handleToolsCall` so
    /// it can be unit-tested without driving the full MCP run loop.
    static func sanitizeMCPArguments(_ value: JSONValue) -> JSONValue {
        switch value {
        case .object(let dict):
            var sanitized: [String: JSONValue] = [:]
            sanitized.reserveCapacity(dict.count)
            for (k, v) in dict where !k.hasPrefix("_") {
                sanitized[k] = sanitizeMCPArguments(v)
            }
            return .object(sanitized)
        case .array(let arr):
            return .array(arr.map(sanitizeMCPArguments))
        default:
            return value
        }
    }

    // MARK: - Image-content detection

    /// Build the MCP content block array for a successful tool result.
    ///
    /// One result object (a top-level call, or one `browser_batch` step):
    /// - If it has a top-level `dataUrl` field whose value matches
    ///   `data:image/<type>;base64,<data>`, two blocks:
    ///   1. `{ type: "text", text: <metadata JSON (dataUrl omitted)> }`
    ///   2. `{ type: "image", data: <raw base64>, mimeType: "image/<type>" }`
    /// - Otherwise a single `{ type: "text", text: <full JSON> }` block.
    ///
    /// `browser_batch` (`toolName`), when at least one step's result carries
    /// such a `dataUrl`: one text block per step, in step order, holding that
    /// step's entry plus `"step": <index>` with `dataUrl` removed from its
    /// result, each directly followed by that step's image block if it has
    /// one; then, if the batch has fields besides `results` (`stoppedAt`), one
    /// last text block with exactly those fields. A batch with no images is a
    /// single text block like any other result.
    ///
    /// A `browser_batch` saved whole (`ToolDispatcher.fileWholeBatch`) is its
    /// stand-in without `filedBatchImagesField` as one text block, followed
    /// by one image block per entry of that field, in step order.
    ///
    /// `includeImageData: false` leaves every image block's `data` empty,
    /// for measuring the text without copying image data
    /// (`replyTextBytes`).
    static func buildContentBlocks(
        toolName: String,
        result: JSONValue,
        jsonString: (JSONValue) -> String,
        includeImageData: Bool = true
    ) -> [JSONValue] {
        if toolName == "browser_batch" {
            if let blocks = filedBatchContentBlocks(result: result, jsonString: jsonString,
                                                    includeImageData: includeImageData) {
                return blocks
            }
            if let blocks = batchContentBlocks(result: result, jsonString: jsonString,
                                               includeImageData: includeImageData) {
                return blocks
            }
        }
        guard let lifted = liftImage(from: result, includeData: includeImageData) else {
            return [textBlock(jsonString(result))]
        }
        return [textBlock(jsonString(lifted.meta)), lifted.image]
    }

    /// The UTF-8 bytes of every text block `buildContentBlocks` makes for
    /// `result`: exactly the reply text the client gets. Image data is never
    /// copied.
    static func replyTextBytes(toolName: String, result: JSONValue) -> Int {
        let blocks = buildContentBlocks(toolName: toolName, result: result,
                                        jsonString: { String(decoding: jsonData($0), as: UTF8.self) },
                                        includeImageData: false)
        return blocks.reduce(0) { sum, block in
            guard case .object(let fields) = block, case .string(let text)? = fields["text"] else { return sum }
            return sum + text.utf8.count
        }
    }

    /// Reserved field of a `browser_batch` stand-in
    /// (`ToolDispatcher.fileWholeBatch`): the images still sent inline, as
    /// `{"dataUrl": …}` objects in step order. Never sent as text.
    static let filedBatchImagesField = "_inlineImages"

    private static func textBlock(_ text: String) -> JSONValue {
        .object(["type": .string("text"), "text": .string(text)])
    }

    /// The one image lifter: split an object result's top-level
    /// `data:image/<type>;base64,<data>` `dataUrl` (`InlineImage`) into the
    /// object without it and an MCP image block. `nil` when there is no such
    /// `dataUrl` (absent, not a string, malformed, or not an image).
    ///
    /// Every image that reaches here is within the reply's inline budget:
    /// `ToolDispatcher.postProcess` has already moved any over-budget image
    /// to disk and removed its `dataUrl`.
    private static func liftImage(from result: JSONValue,
                                  includeData: Bool) -> (meta: JSONValue, image: JSONValue)? {
        guard let inline = InlineImage(result: result), case .object(var fields) = result else {
            return nil
        }
        fields.removeValue(forKey: "dataUrl")
        let image: JSONValue = .object([
            "type": .string("image"),
            "data": .string(includeData ? String(inline.base64) : ""),
            "mimeType": .string(inline.mimeType)
        ])
        return (.object(fields), image)
    }

    /// Blocks of a `browser_batch` saved whole (see `buildContentBlocks`),
    /// or `nil` when the result carries no `filedBatchImagesField`.
    private static func filedBatchContentBlocks(
        result: JSONValue,
        jsonString: (JSONValue) -> String,
        includeImageData: Bool
    ) -> [JSONValue]? {
        guard case .object(var standIn) = result,
              case .array(let images)? = standIn.removeValue(forKey: filedBatchImagesField) else {
            return nil
        }
        return [textBlock(jsonString(.object(standIn)))]
            + images.compactMap { liftImage(from: $0, includeData: includeImageData)?.image }
    }

    /// `browser_batch` blocks (see `buildContentBlocks`), or `nil` when the
    /// result is not batch-shaped or no step carries an image.
    private static func batchContentBlocks(
        result: JSONValue,
        jsonString: (JSONValue) -> String,
        includeImageData: Bool
    ) -> [JSONValue]? {
        guard case .object(var batch) = result, case .array(let items)? = batch["results"] else {
            return nil
        }
        let steps: [(entry: JSONValue, image: JSONValue?)] = items.map { item in
            guard case .object(var entry) = item,
                  let stepResult = entry["result"],
                  let lifted = liftImage(from: stepResult, includeData: includeImageData) else { return (item, nil) }
            entry["result"] = lifted.meta
            return (.object(entry), lifted.image)
        }
        guard steps.contains(where: { $0.image != nil }) else { return nil }

        var blocks: [JSONValue] = []
        for (index, step) in steps.enumerated() {
            var text = step.entry
            if case .object(var entry) = step.entry {
                entry["step"] = .int(Int64(index))
                text = .object(entry)
            }
            blocks.append(textBlock(jsonString(text)))
            if let image = step.image { blocks.append(image) }
        }
        batch.removeValue(forKey: "results")
        if !batch.isEmpty {
            blocks.append(textBlock(jsonString(.object(batch))))
        }
        return blocks
    }

    // MARK: - Output helpers

    private func sendResult(id: JSONValue?, result: JSONValue) {
        var obj: [String: JSONValue] = [
            "jsonrpc": .string("2.0"),
            "result": result
        ]
        if let id { obj["id"] = id }
        emit(.object(obj))
    }

    private func sendError(id: JSONValue?, code: Int, message: String, data: JSONValue? = nil) {
        var errObj: [String: JSONValue] = [
            "code": .int(Int64(code)),
            "message": .string(message)
        ]
        if let data { errObj["data"] = data }
        var obj: [String: JSONValue] = [
            "jsonrpc": .string("2.0"),
            "error": .object(errObj)
        ]
        if let id { obj["id"] = id } else { obj["id"] = .null }
        emit(.object(obj))
    }

    /// Serialize the JSON value and write it as a single newline-terminated
    /// line to stdout. All writes go through the dedicated queue so async
    /// completions don't interleave bytes.
    ///
    /// If stdout's read end has been closed (e.g. Claude Code exited),
    /// `write(2)` returns `EPIPE`. Continuing past that wedges the server
    /// in a state where every response is silently dropped — better to
    /// log to stderr and exit non-zero so the host can distinguish an
    /// honest EOF (exit 0) from an aborted run (exit 1) and the process
    /// is reaped cleanly so the host can relaunch us on the next request.
    ///
    /// Before any forced `Darwin.exit(1)` we call `MCPServerCleanup.cleanupNow()`
    /// to unlink the per-server socket and lockfile. `atexit` handlers do NOT
    /// run on a hard `exit(3)` call after a fatal stdout failure (well, they
    /// do — but only after main returns; the cleanup here is belt-and-braces
    /// to avoid relying on atexit semantics under unusual signal/state). Skipping
    /// this would leave stale `<uuid>.sock` and `<uuid>.sock.lock` files in the
    /// App Group container until the startup reaper sweeps them on the next
    /// launch (Task M-4).
    private func emit(_ value: JSONValue) {
        let line = jsonString(from: value) + "\n"
        guard let data = line.data(using: .utf8) else { return }
        // Only the id is kept for the too-large fallback, not the whole value.
        var requestId: JSONValue = .null
        if case .object(let obj) = value, let id = obj["id"] { requestId = id }
        // Use `async` (not `sync`) so a client that stops draining during a
        // multi-MiB write does NOT block the calling cooperative thread.
        // With `sync`, a wedged peer could pin up to `toolsCallConcurrencyLimit`
        // (32) cooperative threads inside writeQueue.sync, starving all Swift
        // concurrency work process-wide. `async` enqueues the work and returns
        // immediately; serialization is preserved (writeQueue is serial).
        //
        // The write-fault path (onWriteFault / exit) is preserved exactly:
        // it fires from inside the async block, which is correct — the fault
        // is detected when the write actually executes, not when emit() is
        // called. No caller uses emit()'s return value (it's Void), so the
        // sync→async switch is safe.
        writeQueue.async { [weak self] in
            guard let self else { return }
            do {
                do {
                    try self.transport.write(data)
                } catch let TransportError.messageTooLarge(bytes) {
                    // Nothing was written and the stream is intact: answer
                    // THIS request with an error and keep the session.
                    try self.transport.write(Self.tooLargeErrorLine(id: requestId, bytes: bytes))
                }
            } catch let fault as TransportError {
                // Write fault handling is host-policy (plan §6 / G5):
                //
                //  - Single-session stdio host (`onWriteFault == nil`): a dead
                //    stdout means the host is gone. Preserve the historical
                //    behavior — unlink the per-server socket pair and exit
                //    non-zero so the host can distinguish a fault (1) from a
                //    clean EOF (0) and relaunch us.
                //
                //  - Resident worker (`onWriteFault` set): a write fault on ONE
                //    session's closed socket must tear down only THAT session,
                //    never the worker. Hand the fault to the worker's handler
                //    and return; the worker closes this session's channel,
                //    which drives run()'s next read to EOF and unwinds the loop.
                FileHandle.standardError.write(
                    Data("MCPServer: transport write failed (\(String(describing: fault))); shutting down\n".utf8)
                )
                if let onWriteFault = self.onWriteFault {
                    onWriteFault(fault)
                } else {
                    MCPServerCleanup.cleanupNow()
                    Darwin.exit(1)
                }
            } catch {
                // Non-TransportError (shouldn't occur from the transport
                // contract) — log and, on the stdio path, fall back to the
                // fatal behavior to avoid silently wedging the stream.
                FileHandle.standardError.write(
                    Data("MCPServer: unexpected transport write error: \(error); shutting down\n".utf8)
                )
                if self.onWriteFault == nil {
                    MCPServerCleanup.cleanupNow()
                    Darwin.exit(1)
                }
            }
        }
    }

    /// The small JSON-RPC error line sent in place of a message the transport
    /// refused as over its safety ceiling, keyed to that message's `id`.
    static func tooLargeErrorLine(id: JSONValue, bytes: Int) -> Data {
        let message = "The result was \(bytes) bytes, over the connector's "
            + "\(FragmentLimits.messageCeilingBytes / (1024 * 1024)) MiB safety ceiling, so it was not sent. "
            + "Request less at once (for example a smaller batch or a lower max_chars)."
        let error: JSONValue = .object([
            "jsonrpc": .string("2.0"),
            "id": id,
            "error": .object(["code": .int(-32603), "message": .string(message)])
        ])
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        let line = (try? encoder.encode(error)) ?? Data(#"{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"result too large"}}"#.utf8)
        return line + Data("\n".utf8)
    }

    private func jsonString(from value: JSONValue) -> String {
        String(decoding: Self.jsonData(value), as: UTF8.self)
    }

    /// The JSON text of `value` exactly as a reply's text block carries it
    /// (`JSONEncoder`, slashes unescaped; `null` if it cannot be encoded).
    /// The one encoder of reply text: `ToolDispatcher` measures the inline
    /// text budget with it, so what it counts is byte for byte what is sent.
    static func jsonData(_ value: JSONValue) -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        return (try? encoder.encode(value)) ?? Data("null".utf8)
    }
}

/// A result object's top-level `dataUrl` of the form
/// `data:image/<type>;base64,<data>` (`<type>` one or more of
/// `[A-Za-z0-9.+-]`, `<data>` non-empty): exactly the images
/// `MCPServer.buildContentBlocks` lifts into MCP image blocks. The one parser
/// of that field — `ToolDispatcher` uses it to budget exactly the images
/// that would be lifted. Other data URIs (`data:application/…`, a malformed
/// prefix) are not images and stay in the text.
///
/// Parses only the short prefix; the payload is a slice, never copied or
/// scanned (screenshots can be tens of megabytes).
struct InlineImage {
    /// `image/<type>`.
    let mimeType: String
    /// The base64 payload: the image block's `data`.
    let base64: Substring

    init?(result: JSONValue) {
        guard case .object(let fields) = result, case .string(let dataUrl)? = fields["dataUrl"] else {
            return nil
        }
        let utf8 = dataUrl.utf8
        let prefix = "data:image/".utf8
        let marker = ";base64,".utf8
        guard utf8.starts(with: prefix) else { return nil }
        let typeStart = utf8.index(utf8.startIndex, offsetBy: prefix.count)
        var typeEnd = typeStart
        while typeEnd != utf8.endIndex, Self.isMediaSubtypeByte(utf8[typeEnd]) {
            typeEnd = utf8.index(after: typeEnd)
        }
        guard typeEnd != typeStart, utf8[typeEnd...].starts(with: marker) else { return nil }
        let dataStart = utf8.index(typeEnd, offsetBy: marker.count)
        guard dataStart != utf8.endIndex else { return nil }
        mimeType = "image/" + String(dataUrl[typeStart ..< typeEnd])
        base64 = dataUrl[dataStart...]
    }

    /// The decoded image size in bytes, from the base64 length and its
    /// trailing `=` padding (exact for valid base64; nothing is decoded).
    var decodedByteCount: Int {
        let utf8 = base64.utf8
        var end = utf8.endIndex
        var padding = 0
        while padding < 2, end != utf8.startIndex {
            let previous = utf8.index(before: end)
            guard utf8[previous] == UInt8(ascii: "=") else { break }
            padding += 1
            end = previous
        }
        return (utf8.count - padding) * 3 / 4
    }

    private static func isMediaSubtypeByte(_ byte: UInt8) -> Bool {
        switch byte {
        case UInt8(ascii: "a") ... UInt8(ascii: "z"), UInt8(ascii: "A") ... UInt8(ascii: "Z"),
             UInt8(ascii: "0") ... UInt8(ascii: "9"),
             UInt8(ascii: "."), UInt8(ascii: "+"), UInt8(ascii: "-"):
            return true
        default:
            return false
        }
    }
}

/// Async-friendly counting semaphore. Backed by an actor so the count and
/// waiter queue are mutated under serial isolation; `wait()` suspends
/// (rather than blocking a thread) when no permits are available, and
/// `signal()` resumes the longest-waiting awaiter in FIFO order.
///
/// Used by `MCPServer` to cap concurrent `tools/call` handlers (H-4). The
/// semantics match `DispatchSemaphore` for the non-contended case
/// (`wait` decrements, `signal` increments) but cooperate with Swift
/// concurrency so a parked awaiter does not occupy an actor thread.
///
/// Not generally reusable as a library: there is no `wait(timeout:)`
/// because no caller in this codebase needs one — H-4 wants pure
/// backpressure, not timeout-and-drop semantics.
actor AsyncSemaphore {
    private var permits: Int
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(value: Int) {
        precondition(value >= 0, "AsyncSemaphore initial value must be non-negative")
        self.permits = value
    }

    /// Acquire one permit, suspending until one is available. FIFO order.
    func wait() async {
        if permits > 0 {
            permits -= 1
            return
        }
        await withCheckedContinuation { continuation in
            waiters.append(continuation)
        }
    }

    /// Release one permit. If any awaiter is parked, resume the
    /// longest-waiting one instead of incrementing the count (avoids a
    /// brief permits++ → permits-- round-trip).
    func signal() {
        if waiters.isEmpty {
            permits += 1
        } else {
            let next = waiters.removeFirst()
            next.resume()
        }
    }
}
