import Foundation

// MARK: - Mailbox protocol shared between the .app and the .appex.
//
// The TS spec lives in `src/shared/envelope.ts`. This file mirrors that wire
// shape exactly so the JSON written by the Swift mailbox is byte-compatible
// with the TS Zod schemas the extension uses today (and the contract tests
// exercise both directions).
//
// ## Transport (Unix domain socket)
//
// - The .app is the *server*: it `bind(2)`s and `listen(2)`s on a Unix domain
//   socket placed inside the App Group container so both the .app (sandboxed
//   to its own container plus the group container) and the .appex (sandboxed
//   to *only* the group container) can reach it.
// - Paths: `<appGroupContainer>/mailboxes/<uuid>.sock`, one per MCP server
//   process. Each MCP server generates a 12-char Crockford base-32 UUID at
//   startup and binds its own socket in the `mailboxes/` subdirectory.
//   Unix-socket paths inside the shared App Group container are reachable from
//   both processes; this is the canonical pattern Apple documents for App-Group
//   IPC. We avoid `/private/tmp` and `~/Library` because the .appex sandbox
//   blocks both.
// - Each direction is one Envelope JSON object preceded by a 4-byte big-endian
//   unsigned-int length prefix. The length covers the JSON bytes only.
// - The .appex's `SafariWebExtensionHandler` resolves the destination socket
//   from the `mcpUuid` field in the response envelope and routes each response
//   to the originating MCP server's socket. Multiple concurrent MCP servers
//   are each served by their own socket.
//
// ## Why a Unix socket and not a file queue
//
// File-based queues require both ends to coordinate `flock`/atomic-rename
// around append+read, plus a `dispatch_source_t` VNODE for change
// notification. Unix sockets give us the same "App Group writable, both
// sandboxes can reach it" property with kernel-level framing/backpressure
// for free. If a future Safari sandbox change blocks `connect(2)` on
// container-internal sockets we'll fall back to the file-queue alternative
// documented in the phase plan.

/// Wire protocol version. Mirrors `PROTOCOL_VERSION` in
/// `src/shared/envelope.ts`. Bumping here requires bumping the TS side and
/// re-running the contract tests.
public let mailboxProtocolVersion = 2

// MARK: - Error codes (mirror src/errors/codes.ts)

/// Wire-level error codes shared with the TS extension. Raw values match
/// `src/errors/codes.ts` exactly; do not change without updating both sides.
public enum MailboxErrorCode: String, Codable, Sendable {
    case envelopeParseError  = "envelope_parse_error"
    case unknownTool         = "unknown_tool"
    case invalidParams       = "invalid_params"
    case notSupported        = "not_supported"
    case browserUnavailable  = "browser_unavailable"
    case mailboxTimeout      = "mailbox_timeout"
    case invariantViolation  = "invariant_violation"
    case internalError       = "internal_error"
    case permissionDenied    = "permission_denied"
    case tabNotFound         = "tab_not_found"
    // Legacy umbrella for ref-resolution failures. `validateRefId`
    // (parse-time allowlist rejection of malformed `ref_<digits>`)
    // continues to throw this. New code prefers `refUnknown` / `refStale`.
    case invalidRef          = "invalid_ref"
    // L-02 (cluster 1 / B-01 follow-up): the supplied `ref_id` is
    // well-formed but the background `RefMap` has no entry for it under
    // the current (tabId, mcpUuid) scope. See `docs/PROTOCOL.md`
    // "Ref-resolution errors".
    case refUnknown          = "ref_unknown"
    // L-02: the RefMap had the entry but the ISOLATED-world registry
    // no longer has a live element for the corresponding `inj_<N>` key
    // (the page rerendered between `read_page`/`find` and this call).
    case refStale            = "ref_stale"
    case invalidState        = "invalid_state"
    /// Pre-/post-verify on the native keyboard fast-path detected that the
    /// requested tab was NOT the active tab in its window (either at the
    /// moment of delivery, or focus was stolen mid-delivery). The dispatcher
    /// raises this rather than silently typing into the wrong tab.
    /// See `ErrorCode.TabMismatch` in `src/errors/codes.ts`.
    case tabMismatch         = "tab_mismatch"
    /// Returned by the `navigate` tool (directly, or inside a `browser_batch`
    /// step) when URL pre-validation rejects the input, or when the
    /// post-navigation short-timeout (`no_load_event`) fires. Carries a
    /// `data.reason` string naming which check failed. Mirrors
    /// `ErrorCode.InvalidUrl` in `src/errors/codes.ts`. The TS `browser_batch`
    /// handler aborts the rest of the batch on this code so a typo doesn't
    /// fan out to N stuck mailbox round-trips.
    case invalidUrl          = "invalid_url"
    /// Screenshot pre-capture activation (`tabs.update({active:true})` +
    /// `windows.update({focused:true})`) succeeded but a subsequent
    /// `tabs.query({active:true, windowId})` verify showed a different tab
    /// is active, even after N retries. Indicates multi-agent foreground
    /// contention — another agent's `tabs.update` is racing ours.
    /// See `ErrorCode.TabActivationLost` in `src/errors/codes.ts`.
    case tabActivationLost   = "tab_activation_lost"
}

// MARK: - Codable JSON value (we preserve `params`/`result` verbatim)

/// Loosely-typed JSON value used for the opaque payload fields (`params`,
/// `result`, `error.data`). We can't use `Any` because Codable doesn't
/// accept `Any`; this enum gives us a JSON-shaped type that round-trips.
public indirect enum JSONValue: Codable, Sendable, Equatable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() {
            self = .null
            return
        }
        if let v = try? c.decode(Bool.self) {
            self = .bool(v)
            return
        }
        if let v = try? c.decode(Int64.self) {
            self = .int(v)
            return
        }
        if let v = try? c.decode(Double.self) {
            self = .double(v)
            return
        }
        if let v = try? c.decode(String.self) {
            self = .string(v)
            return
        }
        if let v = try? c.decode([JSONValue].self) {
            self = .array(v)
            return
        }
        if let v = try? c.decode([String: JSONValue].self) {
            self = .object(v)
            return
        }
        throw DecodingError.dataCorruptedError(
            in: c,
            debugDescription: "Unrecognized JSON value"
        )
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null:            try c.encodeNil()
        case .bool(let v):     try c.encode(v)
        case .int(let v):      try c.encode(v)
        case .double(let v):   try c.encode(v)
        case .string(let v):   try c.encode(v)
        case .array(let v):    try c.encode(v)
        case .object(let v):   try c.encode(v)
        }
    }

    /// Convert to an `Any` tree for interop with `JSONSerialization`-style
    /// callers (e.g. MCP's JSON-RPC layer that wants `[String: Any]`).
    public func asAny() -> Any {
        switch self {
        case .null:            return NSNull()
        case .bool(let v):     return v
        case .int(let v):      return v
        case .double(let v):   return v
        case .string(let v):   return v
        case .array(let v):    return v.map { $0.asAny() }
        case .object(let v):   return v.mapValues { $0.asAny() }
        }
    }

    /// Best-effort lift from a JSONSerialization-style `Any` tree.
    public static func from(_ any: Any?) -> JSONValue {
        guard let any = any else { return .null }
        if any is NSNull { return .null }
        if let v = any as? Bool { return .bool(v) }
        if let v = any as? Int { return .int(Int64(v)) }
        if let v = any as? Int64 { return .int(v) }
        if let v = any as? Double { return .double(v) }
        if let v = any as? NSNumber {
            // NSNumber is ambiguous; pick the narrowest representation.
            let cfType = CFNumberGetType(v as CFNumber)
            switch cfType {
            case .charType:
                return .bool(v.boolValue)
            case .floatType, .float32Type, .float64Type, .doubleType, .cgFloatType:
                return .double(v.doubleValue)
            default:
                return .int(v.int64Value)
            }
        }
        if let v = any as? String { return .string(v) }
        if let v = any as? [Any] { return .array(v.map { JSONValue.from($0) }) }
        if let v = any as? [String: Any] {
            return .object(v.mapValues { JSONValue.from($0) })
        }
        return .null
    }
}

// MARK: - Envelope (mirrors src/shared/envelope.ts discriminated union)

public struct ToolRequest: Codable, Sendable, Equatable {
    public let v: Int
    public let id: String
    public let kind: String  // always "tool_request"
    public let mcpUuid: String
    public let tool: String
    public let params: JSONValue

    public init(id: String, mcpUuid: String, tool: String, params: JSONValue) {
        self.v = mailboxProtocolVersion
        self.id = id
        self.kind = "tool_request"
        self.mcpUuid = mcpUuid
        self.tool = tool
        self.params = params
    }
}

public struct ToolResponseError: Codable, Sendable, Equatable {
    public let code: MailboxErrorCode
    public let message: String
    /// Promoted top-level token identifying *why* the tool is unavailable.
    /// Mirrors the canonical envelope shape `{code, message, requires?, ...extras}`
    /// documented in `docs/PROTOCOL.md`. Always one of the documented tokens
    /// (`native_bridge`, `platform_specific_capability`, `gif_encoder_bundle`,
    /// `accessibility_grant`, `apple_events_grant`).
    ///
    /// Historically callers read this from `error.data.requires`. The TS-side
    /// dispatcher's `SafariConnectorError.toJSON()` lifts `data.requires`
    /// (string) up to this field and strips it from `data`, so the top-level
    /// field is the single source of truth on the wire.
    public let requires: String?
    public let data: JSONValue?

    public init(code: MailboxErrorCode, message: String, requires: String? = nil, data: JSONValue? = nil) {
        self.code = code
        self.message = message
        self.requires = requires
        self.data = data
    }
}

/// `tool_response` is a discriminated union on `ok` in the TS schema. We
/// represent it as a struct with both shapes encoded; the codable impl makes
/// sure either `result` (ok) or `error` (err) is present.
public struct ToolResponse: Codable, Sendable, Equatable {
    public let v: Int
    public let id: String
    public let kind: String  // always "tool_response"
    public let mcpUuid: String
    public let ok: Bool
    public let result: JSONValue?
    public let error: ToolResponseError?

    public static func okResponse(id: String, mcpUuid: String, result: JSONValue) -> ToolResponse {
        ToolResponse(
            v: mailboxProtocolVersion,
            id: id,
            kind: "tool_response",
            mcpUuid: mcpUuid,
            ok: true,
            result: result,
            error: nil
        )
    }

    public static func errResponse(id: String, mcpUuid: String, error: ToolResponseError) -> ToolResponse {
        ToolResponse(
            v: mailboxProtocolVersion,
            id: id,
            kind: "tool_response",
            mcpUuid: mcpUuid,
            ok: false,
            result: nil,
            error: error
        )
    }

    enum CodingKeys: String, CodingKey {
        case v, id, kind, mcpUuid, ok, result, error
    }

    public init(
        v: Int,
        id: String,
        kind: String,
        mcpUuid: String,
        ok: Bool,
        result: JSONValue?,
        error: ToolResponseError?
    ) {
        self.v = v
        self.id = id
        self.kind = kind
        self.mcpUuid = mcpUuid
        self.ok = ok
        self.result = result
        self.error = error
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        v = try c.decode(Int.self, forKey: .v)
        id = try c.decode(String.self, forKey: .id)
        kind = try c.decode(String.self, forKey: .kind)
        mcpUuid = try c.decode(String.self, forKey: .mcpUuid)
        ok = try c.decode(Bool.self, forKey: .ok)
        if ok {
            result = try c.decode(JSONValue.self, forKey: .result)
            error = nil
        } else {
            result = nil
            error = try c.decode(ToolResponseError.self, forKey: .error)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(v, forKey: .v)
        try c.encode(id, forKey: .id)
        try c.encode(kind, forKey: .kind)
        try c.encode(mcpUuid, forKey: .mcpUuid)
        try c.encode(ok, forKey: .ok)
        if ok, let r = result {
            try c.encode(r, forKey: .result)
        } else if !ok, let e = error {
            try c.encode(e, forKey: .error)
        }
    }
}

public struct Hello: Codable, Sendable, Equatable {
    public let v: Int
    public let id: String
    public let kind: String  // always "hello"
    public let extensionVersion: String
    public let userAgent: String
    /// Optional on the wire. Set to the destination MCP server's UUID when the
    /// .appex sends a "directed hello" on first contact with a new MCP server
    /// instance. `nil` when omitted (legacy hellos from pre-Phase-3 builds).
    public let mcpUuid: String?

    /// Memberwise init. `mcpUuid` defaults to `nil` (undirected / legacy).
    public init(
        v: Int,
        id: String,
        kind: String,
        extensionVersion: String,
        userAgent: String,
        mcpUuid: String? = nil
    ) {
        self.v = v
        self.id = id
        self.kind = kind
        self.extensionVersion = extensionVersion
        self.userAgent = userAgent
        self.mcpUuid = mcpUuid
    }
}

public struct Heartbeat: Codable, Sendable, Equatable {
    public let v: Int
    public let id: String
    public let kind: String  // always "heartbeat"
    public let uptimeMs: Int
}

/// Top-level envelope; encodes/decodes via the `kind` discriminator.
public enum Envelope: Codable, Sendable, Equatable {
    case toolRequest(ToolRequest)
    case toolResponse(ToolResponse)
    case hello(Hello)
    case heartbeat(Heartbeat)

    /// Discriminator + version keys read up-front in `init(from:)` so the
    /// version check happens once for every envelope variant rather than
    /// being duplicated per-case. Mirrors the TS-side `z.literal(PROTOCOL_VERSION)`
    /// guard in `src/shared/envelope.ts`.
    enum HeaderKey: String, CodingKey {
        case kind
        case v
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: HeaderKey.self)
        // Enforce the wire protocol version BEFORE dispatching to the variant
        // decoder. `docs/PROTOCOL.md` mandates `v: 2`; the TS side enforces
        // via `z.literal(PROTOCOL_VERSION)` in `src/shared/envelope.ts`. Without
        // this guard a drifted peer sending a wrong `v` would be silently
        // accepted and the variant decoder would happily produce a struct with
        // a `v` field nobody validated. Thrown as a typed `DecodingError` so the
        // framing layer's `decodeWithFrame` recovery path handles it the same
        // way it handles any other malformed body — the connection survives
        // and the dispatcher emits an `envelope_parse_error` keyed to `id`.
        let v = try c.decode(Int.self, forKey: .v)
        guard v == mailboxProtocolVersion else {
            throw DecodingError.dataCorrupted(
                .init(
                    codingPath: decoder.codingPath,
                    debugDescription:
                        "Unsupported envelope version: got \(v), expected \(mailboxProtocolVersion)"
                )
            )
        }
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "tool_request":
            self = .toolRequest(try ToolRequest(from: decoder))
        case "tool_response":
            self = .toolResponse(try ToolResponse(from: decoder))
        case "hello":
            self = .hello(try Hello(from: decoder))
        case "heartbeat":
            self = .heartbeat(try Heartbeat(from: decoder))
        default:
            throw DecodingError.dataCorrupted(
                .init(
                    codingPath: decoder.codingPath,
                    debugDescription: "Unknown envelope kind: \(kind)"
                )
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        switch self {
        case .toolRequest(let v):  try v.encode(to: encoder)
        case .toolResponse(let v): try v.encode(to: encoder)
        case .hello(let v):        try v.encode(to: encoder)
        case .heartbeat(let v):    try v.encode(to: encoder)
        }
    }
}

// MARK: - Framing (4-byte BE length prefix + UTF-8 JSON)

/// Wire framing helpers. Each frame is `[u32 BE length][UTF-8 JSON bytes]`.
/// We cap the length at 16 MiB to bound a malicious peer; practical envelopes
/// are O(KB).
public enum MailboxFraming {
    /// Hard ceiling on a single frame. Anything bigger and we abort the
    /// connection: the protocol is for tool-call envelopes, not bulk data.
    public static let maxFrameBytes: Int = 16 * 1024 * 1024

    /// Errors thrown by the framing layer. Distinct from envelope/tool
    /// errors because they indicate a transport-level fault.
    public enum FramingError: Error, Equatable {
        case lengthExceedsLimit(length: Int)
        case truncatedFrame
        case invalidUTF8
        /// JSON decode failure where we have no recovery info.
        case decode(String)
        /// JSON decode failure carrying the (well-framed) body and the
        /// number of bytes the caller should consume to advance past it.
        /// This lets the caller skip a single bad envelope and keep
        /// reading instead of severing the entire connection.
        case decodeWithFrame(description: String, frameBody: Data, bytesConsumed: Int)
    }

    /// Encode an envelope to a single `[length][bytes]` Data frame.
    public static func encode(_ envelope: Envelope) throws -> Data {
        let encoder = JSONEncoder()
        // Stable key order helps debugging and contract testing.
        encoder.outputFormatting = [.sortedKeys]
        let json = try encoder.encode(envelope)
        guard json.count <= maxFrameBytes else {
            throw FramingError.lengthExceedsLimit(length: json.count)
        }
        var prefix = UInt32(json.count).bigEndian
        var out = Data(capacity: 4 + json.count)
        withUnsafeBytes(of: &prefix) { out.append(contentsOf: $0) }
        out.append(json)
        return out
    }

    /// Try to peel one frame off the front of `buffer`. On success returns
    /// the decoded envelope and the number of bytes consumed (so the caller
    /// can drop them). On `nil` the buffer doesn't yet hold a complete frame.
    ///
    /// On a body that fails to JSON-decode we still report the consumed
    /// frame size via `FramingError.decode(_:bytesConsumed:)` so the caller
    /// can choose to drop just that frame and keep the connection alive.
    public static func decodeOne(from buffer: Data) throws -> (Envelope, Int)? {
        guard let (length, prefixSize) = peekLength(from: buffer) else { return nil }
        guard length <= maxFrameBytes else {
            throw FramingError.lengthExceedsLimit(length: length)
        }
        guard buffer.count >= prefixSize + length else { return nil }
        let bodyStart = buffer.startIndex + prefixSize
        let bodyEnd   = bodyStart + length
        guard bodyEnd <= buffer.endIndex else {
            // count-based guard above passed, so this should be unreachable in
            // correct callers; treat as truncated frame rather than trapping.
            return nil
        }
        let body = buffer.subdata(in: bodyStart ..< bodyEnd)
        do {
            let env = try JSONDecoder().decode(Envelope.self, from: body)
            return (env, prefixSize + length)
        } catch {
            throw FramingError.decodeWithFrame(
                description: String(describing: error),
                frameBody: body,
                bytesConsumed: prefixSize + length
            )
        }
    }

    /// Best-effort extraction of an envelope `id` from a raw JSON body
    /// whose Envelope-shape decode failed. Used for Bug-3 recovery: if
    /// the wire frame is well-formed JSON but doesn't satisfy the
    /// `Envelope` discriminator (e.g. unknown `kind`, missing fields)
    /// we can still send back a wire-level `envelope_parse_error`
    /// response keyed to the same id.
    public static func extractIdLoosely(fromBody body: Data) -> String? {
        guard let any = try? JSONSerialization.jsonObject(with: body, options: []) else {
            return nil
        }
        guard let dict = any as? [String: Any] else { return nil }
        return dict["id"] as? String
    }

    /// Peek the 4-byte big-endian length prefix without consuming it.
    /// Returns `(length, prefixSize)` (always `prefixSize == 4` today; the
    /// pair shape leaves room for variable-length framing later). Returns
    /// `nil` if the buffer is too short to contain a length prefix.
    ///
    /// Uses `loadUnaligned` because `Data.prefix`/slice backing storage is
    /// not guaranteed to be naturally aligned and `load(as:)` traps on
    /// platforms that enforce 4-byte alignment.
    public static func peekLength(from buffer: Data) -> (length: Int, prefixSize: Int)? {
        guard buffer.count >= 4 else { return nil }
        let raw = buffer.prefix(4).withUnsafeBytes { ptr -> UInt32 in
            ptr.loadUnaligned(as: UInt32.self).bigEndian
        }
        return (Int(raw), 4)
    }
}

// MARK: - App-Group socket path

public enum MailboxLocation {
    /// Legacy socket file name used by the pre-multi-MCP single-client build.
    /// Now only referenced during the one-shot migration cleanup in `App.swift`.
    public static let legacySocketFileName = "mailbox.sock"

    /// Subdirectory name inside the App Group container that holds all
    /// per-MCP-server socket files. Created by the MCP server on startup.
    public static let mailboxesSubdir = "mailboxes"

    /// Crockford base-32 regex used to validate MCP UUIDs.
    /// Matches `McpInstanceId.generate()` output: 12 chars from `0-9A-HJKMNPQRSTVWXYZ`.
    private static let mcpUuidRegex = try! NSRegularExpression(
        pattern: #"^[0-9A-HJKMNPQRSTVWXYZ]{12}$"#
    )

    /// Resolve the directory that holds all per-MCP socket files:
    /// `<App Group>/mailboxes/`. Returns `nil` if the App Group container
    /// is unreachable.
    public static func mailboxesDir(appGroupId: String) -> URL? {
        guard let containerURL = FileManager.default
            .containerURL(forSecurityApplicationGroupIdentifier: appGroupId)
        else {
            return nil
        }
        return containerURL.appendingPathComponent(mailboxesSubdir, isDirectory: true)
    }

    /// Resolve the per-MCP-server socket path:
    /// `<App Group>/mailboxes/<mcpUUID>.sock`.
    ///
    /// Returns `nil` if:
    ///   - the App Group container is unreachable, or
    ///   - `mcpUUID` does not match the Crockford base-32 pattern
    ///     `^[0-9A-HJKMNPQRSTVWXYZ]{12}$`.
    public static func socketURL(appGroupId: String, mcpUUID: String) -> URL? {
        // Validate UUID format before using it in a file path.
        let range = NSRange(mcpUUID.startIndex..., in: mcpUUID)
        guard mcpUuidRegex.firstMatch(in: mcpUUID, range: range) != nil else {
            return nil
        }
        guard let dir = mailboxesDir(appGroupId: appGroupId) else {
            return nil
        }
        return dir.appendingPathComponent("\(mcpUUID).sock")
    }

    /// File name of the worker's well-known accept listener:
    /// `worker.accept.sock`. The SMAppService worker binds this single
    /// socket and the stdio shim connects to it to request a per-`mcpUuid`
    /// session (sending `{mcpUuid}`, awaiting `{ready}`). One binder per
    /// launchd `jobLabel`, so the flock on `<path>.lock` is held for the
    /// worker's process lifetime.
    ///
    /// Note: ends `.sock` but is NOT a per-MCP `<uuid>.sock` — the reaper's
    /// `.sock`/`.mcp.sock` sweeps must treat this as worker-owned (see the
    /// dedicated `worker.accept.sock` sweep clause in `App.reaperSweep`).
    public static let acceptSocketFileName = "worker.accept.sock"

    /// Resolve the worker's accept-listener path:
    /// `<App Group>/mailboxes/worker.accept.sock`.
    ///
    /// Returns `nil` if the App Group container is unreachable.
    public static func acceptSocketURL(appGroupId: String) -> URL? {
        guard let dir = mailboxesDir(appGroupId: appGroupId) else {
            return nil
        }
        return dir.appendingPathComponent(acceptSocketFileName)
    }

    /// Resolve the per-session shim↔worker JSON-RPC channel path:
    /// `<App Group>/mailboxes/<mcpUUID>.mcp.sock`.
    ///
    /// This socket carries raw MCP JSON-RPC bytes (framed by
    /// `MailboxFraming`'s 4-byte BE length prefix) between the stdio shim
    /// and the worker — distinct from `<mcpUUID>.sock`, which
    /// carries `Envelope`-typed appex traffic. Gated by the SAME Crockford
    /// regex as `socketURL`.
    ///
    /// Returns `nil` if:
    ///   - the App Group container is unreachable, or
    ///   - `mcpUUID` does not match the Crockford base-32 pattern.
    public static func mcpSocketURL(appGroupId: String, mcpUUID: String) -> URL? {
        let range = NSRange(mcpUUID.startIndex..., in: mcpUUID)
        guard mcpUuidRegex.firstMatch(in: mcpUUID, range: range) != nil else {
            return nil
        }
        guard let dir = mailboxesDir(appGroupId: appGroupId) else {
            return nil
        }
        return dir.appendingPathComponent("\(mcpUUID).mcp.sock")
    }
}
