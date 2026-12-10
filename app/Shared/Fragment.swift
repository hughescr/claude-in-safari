import Foundation

// MARK: - Fragment transport layer (mirror of src/shared/fragment.ts)
//
// Every message on every hop between the extension and the app — the exact
// UTF-8 JSON bytes of an `Envelope` on hops 1-3, a JSON-RPC line on the
// shim↔worker hop 4 — is sent as one or more `Fragment`s and reassembled on
// arrival. Even a tiny message is one fragment (`total: 1`), so there is
// exactly one send path and one receive path. The layer sits BELOW
// `Envelope`: a fragment is not an envelope kind.
//
// The TS mirror is `src/shared/fragment.ts`; the golden fixtures under
// `tests/contract/fragments/` are checked against both (see
// `app/scripts/validate-fragment-fixtures/main.swift`). This file must stay
// Foundation-only and self-contained: the fixture validator compiles it on its
// own with `swiftc`. See `docs/PROTOCOL.md` "Fragment layer".

/// Shared limits. Values mirror the `FRAGMENT_*` constants in
/// `src/shared/fragment.ts`.
public enum FragmentLimits {
    /// Raw bytes per fragment a sender cuts. Receivers must not rely on it.
    public static let sliceBytes = 512 * 1024
    /// Largest decoded `data` a receiver accepts in one fragment.
    public static let maxDataBytes = 1024 * 1024
    /// Runaway guard on one message's size (`bytes`). Not a protocol limit.
    public static let messageCeilingBytes = 256 * 1024 * 1024
    /// Most incomplete messages one reassembler holds at a time.
    public static let maxIncompleteSets = 64
    /// An incomplete message is dropped after this long without a new fragment.
    public static let reassemblyTimeout: TimeInterval = 30
    /// Longest fragment `id` accepted (ids are UUIDs in practice).
    public static let maxIdLength = 128
    /// `mcpUuid` of a message addressed to no particular session (the
    /// extension's startup hello and heartbeats). The appex broadcasts it.
    public static let undirectedMcpUuid = "000000000000"
    /// `mcpUuid` every fragment on the shim↔worker hop 4 carries, and the only
    /// one a `.local` reassembler accepts. Deliberately NOT a Crockford id: a
    /// worker or shim built before the fragment layer reads the first fragment
    /// frame as its `{"mcpUuid": …}` session request, and this value fails its
    /// Crockford check, so it refuses the request instead of binding a session.
    public static let localChannelMcpUuid = "local"
    /// Most bytes (the declared `bytes` of every incomplete message) one
    /// reassembler holds at a time; a new multi-fragment message that would
    /// exceed it is refused.
    public static let maxPendingBytes = 512 * 1024 * 1024
    /// How long a reassembler remembers a completed message's (`mcpUuid`,
    /// `id`); any later fragment for it is an ignored duplicate, so a re-sent
    /// sequence is never delivered twice.
    public static let completedMemory: TimeInterval = 60
    /// Most completed (`mcpUuid`, `id`) keys remembered at once (oldest
    /// forgotten first).
    public static let maxCompletedIds = 4096
}

/// Which `mcpUuid` values a reassembler accepts. Mirrors the TS
/// `FragmentChannel`.
public enum FragmentChannel: String, Sendable {
    /// Hops 1-3: a 12-character Crockford session id (or the undirected
    /// sentinel, which is one).
    case routed
    /// Hop 4: only `FragmentLimits.localChannelMcpUuid`.
    case local
}

/// Validation of 12-character Crockford base-32 session ids. Full-string
/// check over the UTF-8 bytes: no regex anchors, so a trailing newline (or
/// anything else) can never slip through.
public enum CrockfordId {
    /// `0-9A-HJKMNPQRSTVWXYZ` (no I, L, O, U).
    private static let alphabet = Set("0123456789ABCDEFGHJKMNPQRSTVWXYZ".utf8)

    /// True iff `value` is exactly 12 characters of the Crockford alphabet.
    public static func isValid(_ value: String) -> Bool {
        let bytes = value.utf8
        return bytes.count == 12 && bytes.allSatisfy { alphabet.contains($0) }
    }
}

/// Strict base64, the same rule as `decodeBase64` in `src/shared/fragment.ts`:
/// standard alphabet, padded to a multiple of 4, `=` only as trailing padding,
/// no whitespace, and canonical (zero) unused bits before the padding.
/// Foundation's `Data(base64Encoded:)` alone is more lenient (`QUJD====`,
/// `AB=C`, `QR==`), so the text is checked first.
public enum StrictBase64 {
    private static func value(_ byte: UInt8) -> UInt8? {
        switch byte {
        case 0x41...0x5A: return byte - 0x41        // A-Z
        case 0x61...0x7A: return byte - 0x61 + 26   // a-z
        case 0x30...0x39: return byte - 0x30 + 52   // 0-9
        case 0x2B: return 62                        // +
        case 0x2F: return 63                        // /
        default: return nil
        }
    }

    /// Decode `text`, or `nil` if it breaks any rule above.
    public static func decode(_ text: String) -> Data? {
        let bytes = Array(text.utf8)
        guard bytes.count % 4 == 0 else { return nil }
        var pad = 0
        if bytes.last == 0x3D { pad = bytes.count >= 2 && bytes[bytes.count - 2] == 0x3D ? 2 : 1 }
        let body = bytes.count - pad
        var last: UInt8 = 0
        for index in 0..<body {
            guard let v = value(bytes[index]) else { return nil }
            last = v
        }
        if pad == 2 && last & 0x0F != 0 { return nil }
        if pad == 1 && last & 0x03 != 0 { return nil }
        return Data(base64Encoded: text)
    }
}

/// One slice of a message. Field names and meaning match the TS `Fragment`.
public struct Fragment: Codable, Sendable, Equatable {
    /// Always `"fragment"`.
    public let kind: String
    /// Unique per split message; shared by all its fragments.
    public let id: String
    /// Routing key: the session the message is for, or the undirected sentinel.
    public let mcpUuid: String
    /// 0-based position of this slice.
    public let seq: Int
    /// Number of fragments in the message.
    public let total: Int
    /// Byte length of the whole message.
    public let bytes: Int
    /// Base64 of this slice of the message bytes.
    public let data: String

    public init(id: String, mcpUuid: String, seq: Int, total: Int, bytes: Int, data: String) {
        self.kind = "fragment"
        self.id = id
        self.mcpUuid = mcpUuid
        self.seq = seq
        self.total = total
        self.bytes = bytes
        self.data = data
    }
}

/// Splitting and (de)serialisation of fragments.
public enum FragmentCodec {

    /// Thrown when a message cannot be split.
    public enum SizeError: Error, Equatable {
        case empty
        case overCeiling(bytes: Int, ceiling: Int)
    }

    /// Cut `message` into fragments of `sliceBytes` raw bytes (the last may be
    /// shorter). Byte-exact: a multi-byte UTF-8 character may straddle two
    /// fragments; reassembly restores it.
    public static func split(
        _ message: Data,
        id: String,
        mcpUuid: String,
        sliceBytes: Int = FragmentLimits.sliceBytes,
        ceiling: Int = FragmentLimits.messageCeilingBytes
    ) throws -> [Fragment] {
        guard !message.isEmpty else { throw SizeError.empty }
        guard message.count <= ceiling else {
            throw SizeError.overCeiling(bytes: message.count, ceiling: ceiling)
        }
        precondition(sliceBytes > 0, "sliceBytes must be positive")
        let total = (message.count + sliceBytes - 1) / sliceBytes
        var fragments: [Fragment] = []
        fragments.reserveCapacity(total)
        let start = message.startIndex
        for seq in 0..<total {
            let lower = start + seq * sliceBytes
            let upper = min(lower + sliceBytes, message.endIndex)
            fragments.append(Fragment(
                id: id,
                mcpUuid: mcpUuid,
                seq: seq,
                total: total,
                bytes: message.count,
                data: message.subdata(in: lower..<upper).base64EncodedString()
            ))
        }
        return fragments
    }

    /// JSON body for one fragment (sorted keys for stable output).
    public static func encode(_ fragment: Fragment) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return try encoder.encode(fragment)
    }

    /// Decode a fragment JSON body; `nil` if it is not a fragment-shaped
    /// object. Field VALUES are validated by `FragmentReassembler.accept`.
    public static func decode(_ body: Data) -> Fragment? {
        guard let fragment = try? JSONDecoder().decode(Fragment.self, from: body),
              fragment.kind == "fragment" else { return nil }
        return fragment
    }

    /// Decode a fragment from a Foundation tree (what Safari hands the appex
    /// and the extension hands `dispatchMessage`).
    public static func decode(foundationObject raw: Any) -> Fragment? {
        guard JSONSerialization.isValidJSONObject(raw),
              let body = try? JSONSerialization.data(withJSONObject: raw, options: []) else {
            return nil
        }
        return decode(body)
    }

    /// The `seq` of a payload that may not be a valid fragment, so the
    /// appex's error ack can still echo it (the extension matches acks by
    /// `id` AND `seq`, and settles nothing for an ack without `seq`). nil
    /// unless `raw` is an object whose `seq` is a non-negative integer no
    /// larger than 2^53 − 1 (what the extension accepts): a Boolean or a
    /// fractional number is not a `seq`.
    public static func looseSeq(foundationObject raw: Any) -> Int? {
        guard let number = (raw as? [String: Any])?["seq"] as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID(),
              let seq = Int(exactly: number.doubleValue),
              seq >= 0, seq <= 9_007_199_254_740_991 else { return nil }
        return seq
    }

    /// The Foundation-tree form of a fragment (the `dispatchMessage` userInfo).
    public static func foundationObject(_ fragment: Fragment) -> [String: Any] {
        [
            "kind": fragment.kind,
            "id": fragment.id,
            "mcpUuid": fragment.mcpUuid,
            "seq": fragment.seq,
            "total": fragment.total,
            "bytes": fragment.bytes,
            "data": fragment.data
        ]
    }
}

/// Why a fragment was refused. Raw values match `FragmentRejectReason` in TS.
/// Never carries payload content, so it is safe to log.
public enum FragmentRejectReason: String, Sendable, Equatable {
    case malformed = "malformed"
    case overCeiling = "over_ceiling"
    case impossibleTotal = "impossible_total"
    case seqOutOfRange = "seq_out_of_range"
    case oversizeData = "oversize_data"
    case invalidBase64 = "invalid_base64"
    case inconsistentSet = "inconsistent_set"
    case conflictingDuplicate = "conflicting_duplicate"
    case sizeMismatch = "size_mismatch"
    case tooManyIncomplete = "too_many_incomplete"
    case overBudget = "over_budget"
}

/// Result of feeding one fragment to a reassembler.
public enum FragmentOutcome: Equatable, Sendable {
    case pending(id: String, mcpUuid: String)
    case duplicate(id: String, mcpUuid: String)
    case complete(id: String, mcpUuid: String, message: Data)
    case rejected(FragmentRejectReason, id: String?, mcpUuid: String?)
}

/// Puts fragments back into messages. Pure apart from the injected clock and
/// NOT thread-safe: the owner serialises calls (on its I/O queue or reader
/// thread), calls `expire()` from its own timer, and `discardSession` /
/// `clear()` when a session or connection stops. Fragments may arrive in any
/// order and interleaved across messages.
public final class FragmentReassembler {

    private struct Key: Hashable {
        let mcpUuid: String
        let id: String
    }

    private struct PendingSet {
        let total: Int
        let bytes: Int
        var slices: [Int: Data]
        var received: Int
        var lastSeen: TimeInterval
    }

    private var sets: [Key: PendingSet] = [:]
    /// Sum of the declared `bytes` of every incomplete message held.
    private var pendingBytes = 0
    /// Completed keys → completion time, plus their completion order (oldest
    /// first, from `completedHead`) for expiry and the count cap.
    private var completed: [Key: TimeInterval] = [:]
    private var completedOrder: [(key: Key, at: TimeInterval)] = []
    private var completedHead = 0
    private let now: () -> TimeInterval
    private let timeout: TimeInterval
    private let maxIncompleteSets: Int
    private let ceiling: Int
    private let maxDataBytes: Int
    private let channel: FragmentChannel
    private let maxPendingBytes: Int
    private let completedMemory: TimeInterval
    private let maxCompleted: Int

    /// Default clock: monotonic seconds since boot.
    public static func monotonicSeconds() -> TimeInterval { ProcessInfo.processInfo.systemUptime }

    public init(
        channel: FragmentChannel = .routed,
        now: @escaping () -> TimeInterval = FragmentReassembler.monotonicSeconds,
        timeout: TimeInterval = FragmentLimits.reassemblyTimeout,
        maxIncompleteSets: Int = FragmentLimits.maxIncompleteSets,
        ceiling: Int = FragmentLimits.messageCeilingBytes,
        maxDataBytes: Int = FragmentLimits.maxDataBytes,
        maxPendingBytes: Int = FragmentLimits.maxPendingBytes,
        completedMemory: TimeInterval = FragmentLimits.completedMemory,
        maxCompleted: Int = FragmentLimits.maxCompletedIds
    ) {
        self.channel = channel
        self.now = now
        self.timeout = timeout
        self.maxIncompleteSets = maxIncompleteSets
        self.ceiling = ceiling
        self.maxDataBytes = maxDataBytes
        self.maxPendingBytes = maxPendingBytes
        self.completedMemory = completedMemory
        self.maxCompleted = maxCompleted
    }

    /// Number of incomplete messages held.
    public var pendingCount: Int { sets.count }

    /// Decode one frame body as a fragment and accept it.
    public func accept(frameBody: Data) -> FragmentOutcome {
        guard let fragment = FragmentCodec.decode(frameBody) else {
            _ = expire()
            return .rejected(.malformed, id: nil, mcpUuid: nil)
        }
        return accept(fragment)
    }

    /// Take one fragment. Any inconsistency rejects the fragment AND discards
    /// everything held for its message.
    public func accept(_ fragment: Fragment) -> FragmentOutcome {
        _ = expire()
        guard isWellFormed(fragment) else {
            return .rejected(.malformed, id: nil, mcpUuid: nil)
        }
        let key = Key(mcpUuid: fragment.mcpUuid, id: fragment.id)
        // A fragment of a message completed within `completedMemory` (a
        // re-sent sequence) is ignored: it must never deliver the message again.
        if completed[key] != nil {
            return .duplicate(id: fragment.id, mcpUuid: fragment.mcpUuid)
        }
        if let reason = headerRefusal(fragment) {
            return reject(key, reason)
        }
        guard let slice = StrictBase64.decode(fragment.data) else {
            return reject(key, .invalidBase64)
        }
        guard slice.count <= maxDataBytes else {
            return reject(key, .oversizeData)
        }
        return store(key, fragment, slice)
    }

    /// Drop incomplete messages idle for at least the timeout, and forget
    /// completed keys older than `completedMemory`. Returns how many
    /// incomplete messages were dropped.
    @discardableResult
    public func expire() -> Int {
        let current = now()
        forgetCompleted(before: current - completedMemory)
        let cutoff = current - timeout
        let stale = sets.filter { $0.value.lastSeen <= cutoff }.map(\.key)
        for key in stale { removeSet(key) }
        return stale.count
    }

    /// Drop every incomplete message for one session. Returns how many.
    @discardableResult
    public func discardSession(_ mcpUuid: String) -> Int {
        let keys = sets.keys.filter { $0.mcpUuid == mcpUuid }
        for key in keys { removeSet(key) }
        return keys.count
    }

    /// Drop everything held (incomplete messages and completed keys).
    public func clear() {
        sets.removeAll()
        pendingBytes = 0
        completed.removeAll()
        completedOrder.removeAll()
        completedHead = 0
    }

    // MARK: - Private

    private func isWellFormed(_ f: Fragment) -> Bool {
        guard f.kind == "fragment",
              !f.id.isEmpty, f.id.utf16.count <= FragmentLimits.maxIdLength,
              f.seq >= 0, f.total >= 1, f.bytes >= 1 else { return false }
        switch channel {
        case .routed: return CrockfordId.isValid(f.mcpUuid)
        case .local: return f.mcpUuid == FragmentLimits.localChannelMcpUuid
        }
    }

    private func removeSet(_ key: Key) {
        if let set = sets.removeValue(forKey: key) { pendingBytes -= set.bytes }
    }

    private func rememberCompleted(_ key: Key) {
        let at = now()
        completed[key] = at
        completedOrder.append((key, at))
        while completed.count > maxCompleted, completedHead < completedOrder.count {
            dropOldestCompleted()
        }
    }

    private func forgetCompleted(before cutoff: TimeInterval) {
        while completedHead < completedOrder.count, completedOrder[completedHead].at <= cutoff {
            dropOldestCompleted()
        }
    }

    private func dropOldestCompleted() {
        let oldest = completedOrder[completedHead]
        completedHead += 1
        if completed[oldest.key] == oldest.at { completed.removeValue(forKey: oldest.key) }
        if completedHead >= 1024, completedHead * 2 >= completedOrder.count {
            completedOrder.removeFirst(completedHead)
            completedHead = 0
        }
    }

    /// Header checks that need no decoding.
    private func headerRefusal(_ f: Fragment) -> FragmentRejectReason? {
        if f.bytes > ceiling { return .overCeiling }
        // More fragments than bytes, or too few to carry `bytes` at the
        // receiver's per-fragment maximum: no honest sender produces either.
        let minimumTotal = (f.bytes + maxDataBytes - 1) / maxDataBytes
        if f.total > f.bytes || f.total < minimumTotal { return .impossibleTotal }
        if f.seq >= f.total { return .seqOutOfRange }
        if f.data.utf16.count > (maxDataBytes + 2) / 3 * 4 { return .oversizeData }
        return nil
    }

    private func reject(_ key: Key, _ reason: FragmentRejectReason) -> FragmentOutcome {
        removeSet(key)
        return .rejected(reason, id: key.id, mcpUuid: key.mcpUuid)
    }

    private func store(_ key: Key, _ f: Fragment, _ slice: Data) -> FragmentOutcome {
        var set: PendingSet
        if let existing = sets[key] {
            guard existing.total == f.total, existing.bytes == f.bytes else {
                return reject(key, .inconsistentSet)
            }
            set = existing
        } else {
            if f.total > 1 && sets.count >= maxIncompleteSets {
                return .rejected(.tooManyIncomplete, id: f.id, mcpUuid: f.mcpUuid)
            }
            if f.total > 1 && pendingBytes + f.bytes > maxPendingBytes {
                return .rejected(.overBudget, id: f.id, mcpUuid: f.mcpUuid)
            }
            set = PendingSet(total: f.total, bytes: f.bytes, slices: [:], received: 0, lastSeen: now())
        }
        if let held = set.slices[f.seq] {
            return held == slice
                ? .duplicate(id: f.id, mcpUuid: f.mcpUuid)
                : reject(key, .conflictingDuplicate)
        }
        set.slices[f.seq] = slice
        set.received += slice.count
        set.lastSeen = now()
        guard set.received <= set.bytes else {
            return reject(key, .sizeMismatch)
        }
        guard set.slices.count == set.total else {
            if sets.updateValue(set, forKey: key) == nil { pendingBytes += set.bytes }
            return .pending(id: f.id, mcpUuid: f.mcpUuid)
        }
        removeSet(key)
        guard set.received == set.bytes else {
            return .rejected(.sizeMismatch, id: f.id, mcpUuid: f.mcpUuid)
        }
        var message = Data(capacity: set.bytes)
        for seq in 0..<set.total {
            if let part = set.slices[seq] { message.append(part) }
        }
        rememberCompleted(key)
        return .complete(id: f.id, mcpUuid: f.mcpUuid, message: message)
    }
}
