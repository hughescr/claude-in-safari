// validate-fragment-fixtures — Swift half of the fragment-layer drift gate.
//
// Compiled together with the PRODUCTION `app/Shared/Fragment.swift` (no copy
// of the types, so there is nothing to drift):
//
//   swiftc -o <out> app/Shared/Fragment.swift app/scripts/validate-fragment-fixtures/main.swift
//   <out> tests/contract/fragments/*.json
//
// `bun run validate:swift-fixtures` does both. For each golden fixture it
// checks that the Swift splitter reproduces the `split.fragments` exactly and
// that a Swift reassembler fed the `steps` gives every expected outcome and
// the expected bytes. The TS half is `tests/contract/fragment-fixtures.test.ts`.
//
// Exits 0 when every file passes, 1 otherwise (one line per failure on stderr).

import Foundation

struct Fixture: Decodable {
    struct Options: Decodable {
        let channel: String?
        let maxDataBytes: Int?
        let ceiling: Int?
        let maxIncompleteSets: Int?
        let maxPendingBytes: Int?
        let completedMemoryMs: Int?
        let maxCompleted: Int?
    }
    struct Message: Decodable {
        let text: String?
        let base64: String?
    }
    struct Split: Decodable {
        let message: Message
        let id: String
        let mcpUuid: String
        let sliceBytes: Int?
        let fragments: [Fragment]
    }
    let description: String
    let options: Options?
    let split: Split?
}

struct ValidationFailure: Error, CustomStringConvertible {
    let description: String
}

func describe(_ outcome: FragmentOutcome) -> String {
    switch outcome {
    case .pending: return "pending"
    case .duplicate: return "duplicate"
    case .complete: return "complete"
    case .rejected(let reason, _, _): return "rejected:\(reason.rawValue)"
    }
}

func checkSplit(_ split: Fixture.Split) throws {
    let message: Data
    if let text = split.message.text {
        message = Data(text.utf8)
    } else if let b64 = split.message.base64, let decoded = Data(base64Encoded: b64) {
        message = decoded
    } else {
        throw ValidationFailure(description: "split.message has neither valid text nor base64")
    }
    let fragments = try FragmentCodec.split(
        message,
        id: split.id,
        mcpUuid: split.mcpUuid,
        sliceBytes: split.sliceBytes ?? FragmentLimits.sliceBytes
    )
    guard fragments == split.fragments else {
        throw ValidationFailure(description: "Swift split differs from the golden fragments")
    }
}

/// Mutable clock shared with the reassembler (seconds; fixtures give `atMs`).
final class FixtureClock {
    var seconds: TimeInterval = 0
}

func makeReassembler(_ options: Fixture.Options?, clock: FixtureClock) throws -> FragmentReassembler {
    var channel = FragmentChannel.routed
    if let name = options?.channel {
        guard let parsed = FragmentChannel(rawValue: name) else {
            throw ValidationFailure(description: "unknown channel \(name)")
        }
        channel = parsed
    }
    return FragmentReassembler(
        channel: channel,
        now: { clock.seconds },
        maxIncompleteSets: options?.maxIncompleteSets ?? FragmentLimits.maxIncompleteSets,
        ceiling: options?.ceiling ?? FragmentLimits.messageCeilingBytes,
        maxDataBytes: options?.maxDataBytes ?? FragmentLimits.maxDataBytes,
        maxPendingBytes: options?.maxPendingBytes ?? FragmentLimits.maxPendingBytes,
        completedMemory: options?.completedMemoryMs.map { TimeInterval($0) / 1000 } ?? FragmentLimits.completedMemory,
        maxCompleted: options?.maxCompleted ?? FragmentLimits.maxCompletedIds
    )
}

/// Steps are decoded from the raw JSON array so malformed fragments reach the
/// reassembler exactly as written (via `accept(frameBody:)`).
func checkSteps(_ steps: [[String: Any]], options: Fixture.Options?) throws -> Int {
    let clock = FixtureClock()
    let reassembler = try makeReassembler(options, clock: clock)
    for (index, step) in steps.enumerated() {
        guard let fragment = step["fragment"], let expected = step["expect"] as? String else {
            throw ValidationFailure(description: "step \(index) lacks fragment/expect")
        }
        if let atMs = step["atMs"] as? Double { clock.seconds = atMs / 1000 }
        let body = try JSONSerialization.data(withJSONObject: fragment, options: [])
        let outcome = reassembler.accept(frameBody: body)
        let got = describe(outcome)
        guard got == expected else {
            throw ValidationFailure(description: "step \(index): expected \(expected), got \(got)")
        }
        if case .complete(_, _, let message) = outcome {
            guard let b64 = step["messageBase64"] as? String, Data(base64Encoded: b64) == message else {
                throw ValidationFailure(description: "step \(index): reassembled bytes differ")
            }
        }
    }
    return steps.count
}

func validate(file: String) throws -> Int {
    let data = try Data(contentsOf: URL(fileURLWithPath: file))
    let fixture = try JSONDecoder().decode(Fixture.self, from: data)
    var checks = 0
    if let split = fixture.split {
        try checkSplit(split)
        checks += 1
    }
    let root = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    if let steps = root?["steps"] as? [[String: Any]] {
        checks += try checkSteps(steps, options: fixture.options)
    }
    return checks
}

let files = Array(CommandLine.arguments.dropFirst())
if files.isEmpty {
    FileHandle.standardError.write(Data("usage: validate-fragment-fixtures <fixture.json> ...\n".utf8))
    exit(2)
}
var total = 0
var failed = false
for file in files {
    do {
        let n = try validate(file: file)
        total += n
        print("OK \(file) (\(n) fragment checks)")
    } catch {
        FileHandle.standardError.write(Data("FAIL \(file): \(error)\n".utf8))
        failed = true
    }
}
if failed { exit(1) }
print("All fragment fixtures valid (\(total) checks across \(files.count) files).")
