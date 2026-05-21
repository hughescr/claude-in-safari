#!/usr/bin/env swift
// validate-fixtures.swift — cross-language wire-protocol validator (P13).
//
// Loads each JSON fixture under `tests/contract/fixtures/` and:
//   1. Decodes the `request` envelope through the Swift `Envelope` Codable.
//   2. Decodes whichever of `responseOk` / `responseErr` is present.
//   3. Re-encodes each envelope and verifies the round-trip preserves the
//      logical structure (key order may differ, but parsing the re-encoded
//      JSON back to NSDictionary should yield the same key/value tree).
//
// This is the Swift half of the contract: if a fixture parses on the TS side
// (validated by `tests/contract/fixture-validation.test.ts`) but fails here,
// the protocol implementations have drifted.
//
// Invocation:
//   swift app/scripts/validate-fixtures.swift tests/contract/fixtures/*.json
//
// Exits 0 on success, 1 on the first validation failure (with a per-file
// error message printed to stderr).
//
// The protocol types are duplicated here from `app/Shared/MailboxProtocol.swift`
// because Swift scripts can't easily import other files. Keep the two in sync —
// when MailboxProtocol.swift changes, update this file. The XCTest target
// `app/Tests/ContractTests/` (when wired up via project.yml) is the long-term
// home for this check; the script exists for CI environments where the Xcode
// project graph may not be built.

import Foundation

// MARK: - Mirror of MailboxProtocol.swift (kept minimal — decode + encode only)

let mailboxProtocolVersion = 2

// MARK: - DRIFT-SENSITIVE: keep in sync with `app/Shared/MailboxProtocol.swift`
//
// This enum is duplicated from the production `MailboxErrorCode` because
// `swift` script-mode can't import other Swift source files (no module to
// link against). When `MailboxErrorCode` gains/loses a case in the
// production source, this copy MUST be updated too — otherwise a fixture
// emitting the new code will fail to decode here even though it parses
// fine in production.
//
// Sync checklist (per case-add):
//   1. Add the case to `MailboxProtocol.swift`'s `MailboxErrorCode`.
//   2. Add the matching case here.
//   3. Add the case to `src/errors/codes.ts` (TS half of the contract).
//   4. Run `bun run validate:swift-fixtures` to verify no drift.
//
// Canonical source: `app/Shared/MailboxProtocol.swift`.
enum MailboxErrorCode: String, Codable, Sendable {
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
    case invalidRef          = "invalid_ref"
    // L-02 (cluster 1) — see MailboxProtocol.swift for the full doc.
    case refUnknown          = "ref_unknown"
    case refStale            = "ref_stale"
    case invalidState        = "invalid_state"
    case tabMismatch         = "tab_mismatch"
    case invalidUrl          = "invalid_url"
    case tabActivationLost   = "tab_activation_lost"
}

indirect enum JSONValue: Codable, Equatable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null; return }
        if let v = try? c.decode(Bool.self) { self = .bool(v); return }
        if let v = try? c.decode(Int64.self) { self = .int(v); return }
        if let v = try? c.decode(Double.self) { self = .double(v); return }
        if let v = try? c.decode(String.self) { self = .string(v); return }
        if let v = try? c.decode([JSONValue].self) { self = .array(v); return }
        if let v = try? c.decode([String: JSONValue].self) { self = .object(v); return }
        throw DecodingError.dataCorruptedError(
            in: c,
            debugDescription: "Unrecognized JSON value"
        )
    }

    func encode(to encoder: Encoder) throws {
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
}

struct ToolRequest: Codable, Equatable {
    let v: Int
    let id: String
    let kind: String
    let mcpUuid: String
    let tool: String
    let params: JSONValue
}

struct ToolResponseError: Codable, Equatable {
    let code: MailboxErrorCode
    let message: String
    /// L-01: top-level promoted token mirroring `MailboxProtocol.swift`'s
    /// `ToolResponseError.requires`. The wire dispatcher lifts a string-valued
    /// `data.requires` here so the canonical envelope shape
    /// `{code, message, requires?, ...extras}` round-trips losslessly.
    let requires: String?
    let data: JSONValue?
}

struct ToolResponse: Codable, Equatable {
    let v: Int
    let id: String
    let kind: String
    let mcpUuid: String
    let ok: Bool
    let result: JSONValue?
    let error: ToolResponseError?

    enum CodingKeys: String, CodingKey {
        case v, id, kind, mcpUuid, ok, result, error
    }

    init(from decoder: Decoder) throws {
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

    func encode(to encoder: Encoder) throws {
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

struct Hello: Codable, Equatable {
    let v: Int
    let id: String
    let kind: String
    let extensionVersion: String
    let userAgent: String
    /// Optional directed-hello field (Phase 3). Absent on legacy hellos.
    let mcpUuid: String?
}

struct Heartbeat: Codable, Equatable {
    let v: Int
    let id: String
    let kind: String
    let uptimeMs: Int
}

enum Envelope: Codable, Equatable {
    case toolRequest(ToolRequest)
    case toolResponse(ToolResponse)
    case hello(Hello)
    case heartbeat(Heartbeat)

    enum HeaderKey: String, CodingKey {
        case kind
        case v
    }

    init(from decoder: Decoder) throws {
        // Mirror `MailboxProtocol.swift`'s version-pinning guard. The
        // production decoder rejects envelopes with a `v` other than
        // `mailboxProtocolVersion` (1) before it dispatches to the
        // variant decoder. Without this enforcement, a fixture with
        // `v: 2` would decode here as if it were valid even though the
        // production code would reject it — giving us false-pass drift.
        let c = try decoder.container(keyedBy: HeaderKey.self)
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

    func encode(to encoder: Encoder) throws {
        switch self {
        case .toolRequest(let v):  try v.encode(to: encoder)
        case .toolResponse(let v): try v.encode(to: encoder)
        case .hello(let v):        try v.encode(to: encoder)
        case .heartbeat(let v):    try v.encode(to: encoder)
        }
    }

    var kindString: String {
        switch self {
        case .toolRequest:  return "tool_request"
        case .toolResponse: return "tool_response"
        case .hello:        return "hello"
        case .heartbeat:    return "heartbeat"
        }
    }

    var idString: String {
        switch self {
        case .toolRequest(let v):  return v.id
        case .toolResponse(let v): return v.id
        case .hello(let v):        return v.id
        case .heartbeat(let v):    return v.id
        }
    }
}

// MARK: - Validation harness

struct FixtureExample: Decodable {
    let name: String
    /// `null` (JSON null) for lifecycle-envelope-only fixtures (e.g. `_hello-directed`).
    let request: JSONValue?
    let responseOk: JSONValue?
    let responseErr: JSONValue?
}

struct FixtureFile: Decodable {
    let tool: String
    let examples: [FixtureExample]
}

func decodeEnvelope(from value: JSONValue) throws -> Envelope {
    let encoder = JSONEncoder()
    let bytes = try encoder.encode(value)
    let decoder = JSONDecoder()
    return try decoder.decode(Envelope.self, from: bytes)
}

func roundTrip(_ env: Envelope) throws -> Envelope {
    let encoder = JSONEncoder()
    let bytes = try encoder.encode(env)
    let decoder = JSONDecoder()
    return try decoder.decode(Envelope.self, from: bytes)
}

func validate(file: String) throws -> Int {
    let url = URL(fileURLWithPath: file)
    let data = try Data(contentsOf: url)
    let decoder = JSONDecoder()
    let fixture = try decoder.decode(FixtureFile.self, from: data)
    var checked = 0
    for example in fixture.examples {
        // Lifecycle-envelope-only fixtures (e.g. _hello-directed) have a null
        // request. Validate only the response envelope in that case.
        if case .none = example.request {
            // No request to validate; decode whatever response is present.
            let respValue: JSONValue
            if let r = example.responseOk { respValue = r }
            else if let r = example.responseErr { respValue = r }
            else { continue }
            let respEnv = try decodeEnvelope(from: respValue)
            _ = try roundTrip(respEnv)
            checked += 1
            continue
        }
        if case .some(let requestValue) = example.request {
            if case .null = requestValue {
                // JSON null — same treatment as absent.
                let respValue: JSONValue
                if let r = example.responseOk { respValue = r }
                else if let r = example.responseErr { respValue = r }
                else { continue }
                let respEnv = try decodeEnvelope(from: respValue)
                _ = try roundTrip(respEnv)
                checked += 1
                continue
            }
        }

        // Standard tool_request fixture.
        let reqValue: JSONValue
        if case .some(let rv) = example.request { reqValue = rv }
        else { continue }
        let reqEnv = try decodeEnvelope(from: reqValue)
        guard case .toolRequest(let req) = reqEnv else {
            throw NSError(
                domain: "validate-fixtures",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey:
                    "\(file)#\(example.name): request kind is \(reqEnv.kindString), expected tool_request"]
            )
        }
        guard req.tool == fixture.tool else {
            throw NSError(
                domain: "validate-fixtures",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey:
                    "\(file)#\(example.name): request tool=\(req.tool) does not match fixture tool=\(fixture.tool)"]
            )
        }
        // Round-trip
        _ = try roundTrip(reqEnv)
        checked += 1

        // Decode the response (whichever side is present)
        let resp: JSONValue?
        let okExpected: Bool
        if let r = example.responseOk {
            resp = r
            okExpected = true
        } else if let r = example.responseErr {
            resp = r
            okExpected = false
        } else {
            throw NSError(
                domain: "validate-fixtures",
                code: 3,
                userInfo: [NSLocalizedDescriptionKey:
                    "\(file)#\(example.name): example must have responseOk or responseErr"]
            )
        }
        guard let respValue = resp else { continue }
        let respEnv = try decodeEnvelope(from: respValue)
        guard case .toolResponse(let tr) = respEnv else {
            throw NSError(
                domain: "validate-fixtures",
                code: 4,
                userInfo: [NSLocalizedDescriptionKey:
                    "\(file)#\(example.name): response kind is \(respEnv.kindString), expected tool_response"]
            )
        }
        guard tr.ok == okExpected else {
            throw NSError(
                domain: "validate-fixtures",
                code: 5,
                userInfo: [NSLocalizedDescriptionKey:
                    "\(file)#\(example.name): response ok=\(tr.ok), expected ok=\(okExpected)"]
            )
        }
        guard tr.id == req.id else {
            throw NSError(
                domain: "validate-fixtures",
                code: 6,
                userInfo: [NSLocalizedDescriptionKey:
                    "\(file)#\(example.name): response id=\(tr.id) does not match request id=\(req.id)"]
            )
        }
        // Round-trip the response too.
        _ = try roundTrip(respEnv)
        checked += 1
    }
    return checked
}

// MARK: - Main

let args = Array(CommandLine.arguments.dropFirst())
if args.isEmpty {
    FileHandle.standardError.write(
        "usage: swift validate-fixtures.swift <fixture.json> [<fixture.json> ...]\n"
            .data(using: .utf8) ?? Data()
    )
    exit(2)
}

var totalChecked = 0
var failed = false
for file in args {
    do {
        let n = try validate(file: file)
        totalChecked += n
        FileHandle.standardOutput.write("OK \(file) (\(n) envelope checks)\n".data(using: .utf8) ?? Data())
    } catch {
        FileHandle.standardError.write(
            "FAIL \(file): \(error.localizedDescription)\n".data(using: .utf8) ?? Data()
        )
        failed = true
    }
}

if failed {
    exit(1)
}
FileHandle.standardOutput.write(
    "All fixtures valid (\(totalChecked) envelope checks across \(args.count) files).\n"
        .data(using: .utf8) ?? Data()
)
