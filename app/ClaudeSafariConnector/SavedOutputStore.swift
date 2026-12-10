import Foundation
import os.log

/// Per-kind rules for files the app saves on the agent's behalf.
///
/// Every kind lives in its own subdirectory of the app's Caches directory
/// (the sandbox container: `~/Library/Containers/<bundle-id>/Data/Library/Caches/<subdirectory>/`).
struct SavedOutputPolicy: Equatable {
    /// Subdirectory of Caches holding this kind's files.
    let subdirectory: String
    /// Files older than this (by modification date) are pruned.
    let maxAge: TimeInterval
    /// At most this many files are kept, the just-written one included.
    let maxCount: Int
    /// Optional cap on the total size of this kind's files, the just-written
    /// one included.
    let maxTotalBytes: Int64?
    /// Only files with these (lower-case) extensions are counted and pruned.
    let fileExtensions: Set<String>
    /// POSIX permissions for written files and the subdirectory.
    let filePermissions: Int16
    let directoryPermissions: Int16
    /// Session-scoped files are named `<mcpUuid>-…`, saved only while that
    /// MCP session is live, and deleted when it ends
    /// (`SavedOutputStore.deleteFiles(forSession:)`). The worker's startup
    /// sweep removes the ones left by sessions of earlier processes.
    let sessionScoped: Bool

    /// `computer` screenshot / zoom with `save_to_disk: true`.
    static let screenshots = SavedOutputPolicy(
        subdirectory: "screenshots",
        maxAge: 24 * 60 * 60,
        maxCount: 100,
        maxTotalBytes: nil,
        fileExtensions: ["png"],
        filePermissions: 0o600,
        directoryPermissions: 0o700,
        sessionScoped: false
    )

    /// Full output of a truncated `read_page` / `get_page_text`.
    static let pageReads = SavedOutputPolicy(
        subdirectory: "page-reads",
        maxAge: 60 * 60,
        maxCount: 50,
        maxTotalBytes: 100_000_000,
        fileExtensions: ["json", "txt"],
        filePermissions: 0o600,
        directoryPermissions: 0o700,
        sessionScoped: true
    )

    /// The kinds whose files are tied to an MCP session.
    static let sessionScopedKinds: [SavedOutputPolicy] = [.pageReads]
}

/// The one file-saving path for agent-requested output (screenshots and
/// full page reads).
///
/// `save` creates the subdirectory and tightens it to the policy's mode
/// (0700), then creates the file itself with
/// `open(O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW, 0600)`: the final name is never
/// a temp file, never written through a symlink (a pre-planted one, even
/// dangling, makes the create fail with `EEXIST`), and never readable by
/// anyone else for even a moment. `EEXIST` moves on to the next `-N` name. A
/// failed or short write unlinks the file. The file is then excluded from
/// backups and the kind is pruned by age, count and total bytes without ever
/// touching the file just written. Pruning errors are logged and ignored.
///
/// Session-scoped kinds refuse to save for a session that has ended:
/// `deleteFiles(forSession:)` records the session as ended and deletes its
/// files under the same lock that `save` checks, so an in-flight call that
/// finishes after the session ended can never leave a file behind.
///
/// All stores in the process share one lock (and the ended-session set), so
/// concurrent sessions never interleave a write with another session's prune
/// or delete.
final class SavedOutputStore: @unchecked Sendable {
    /// A save failure. `message` describes it without a tool prefix; callers
    /// add their own.
    struct SaveError: Error, Equatable {
        let message: String
    }

    let policy: SavedOutputPolicy

    /// Test seam: the directory to use instead of `Caches/<subdirectory>`.
    var directoryOverride: URL?

    /// Test seam: the "current time" for pruning and timestamped names.
    var nowOverride: Date?

    /// Test seam that REPLACES the real prune after a write, called with
    /// `(directory, justWritten)`. Lets tests observe or skip pruning.
    var pruneOverrideForTest: ((URL, URL) -> Void)?

    #if DEBUG
    /// Test seam: when set, a store with no `directoryOverride` uses
    /// `<this>/<subdirectory>` instead of the real Caches directory, so tests
    /// can drive production defaults that build their own stores (e.g.
    /// `WorkerSessionManager.deleteSessionScopedFiles`).
    nonisolated(unsafe) static var cachesRootOverrideForTests: URL?
    #endif

    private static let lock = NSLock()
    /// `mcpUuid`s whose sessions have ended. Guarded by `lock`. One short
    /// string per ended session for the life of the process.
    nonisolated(unsafe) private static var endedSessions = Set<String>()
    private let logger = Logger(subsystem: "com.rungie.claude-in-safari", category: "SavedOutputStore")

    init(policy: SavedOutputPolicy, directoryOverride: URL? = nil) {
        self.policy = policy
        self.directoryOverride = directoryOverride
    }

    var now: Date { nowOverride ?? Date() }

    /// `now` as integer milliseconds since 1970, for timestamped names.
    var nowMilliseconds: Int { Int(now.timeIntervalSince1970 * 1000) }

    /// The kind's directory. Resolving the real Caches directory can throw;
    /// the subdirectory itself is not created here.
    func directoryURL() throws -> URL {
        if let override = directoryOverride { return override }
        #if DEBUG
        if let root = Self.cachesRootOverrideForTests {
            return root.appendingPathComponent(policy.subdirectory, isDirectory: true)
        }
        #endif
        let caches = try FileManager.default.url(
            for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true
        )
        return caches.appendingPathComponent(policy.subdirectory, isDirectory: true)
    }

    /// A session id usable as a file-name prefix.
    private static func isValidSessionId(_ id: String) -> Bool {
        !id.isEmpty && !id.contains("/") && !id.contains("\0")
    }

    // MARK: - Save

    /// Write `data` as `<stem>.<ext>` (or `<stem>-N.<ext>` on a collision) and
    /// return the file's URL. `stem` must already be a safe single path
    /// component; containment is re-checked anyway.
    ///
    /// A session-scoped kind requires `session` (the `mcpUuid`): the file is
    /// named `<session>-<stem>.<ext>`, and the save is refused if that session
    /// has ended. Other kinds ignore `session`.
    func save(_ data: Data, stem: String, ext: String, session: String? = nil) throws -> URL {
        Self.lock.lock()
        defer { Self.lock.unlock() }

        var fullStem = stem
        if policy.sessionScoped {
            guard let session, Self.isValidSessionId(session) else {
                throw SaveError(message: "\(policy.subdirectory) files need a session id")
            }
            guard !Self.endedSessions.contains(session) else {
                throw SaveError(message: "session \(session) has ended; not saving")
            }
            fullStem = "\(session)-\(stem)"
        }

        let dir = try directoryURL()
        do {
            try FileManager.default.createDirectory(
                at: dir,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: NSNumber(value: policy.directoryPermissions)]
            )
        } catch {
            throw SaveError(message:
                "could not create \(policy.subdirectory) directory at \(dir.path): \(error.localizedDescription)")
        }
        // An existing directory keeps its old mode through createDirectory;
        // tighten it.
        if chmod(dir.path, mode_t(policy.directoryPermissions)) != 0 {
            let reason = String(cString: strerror(errno))
            logger.warning("could not set \(self.policy.subdirectory, privacy: .public) directory mode: \(reason, privacy: .public)")
        }

        let finalURL = try createFile(in: dir, stem: fullStem, ext: ext, data: data)

        // Saved output is ephemeral and can be large: keep it out of Time
        // Machine / iCloud backups.
        var resValues = URLResourceValues()
        resValues.isExcludedFromBackup = true
        var mutableURL = finalURL
        try? mutableURL.setResourceValues(resValues)

        logger.info("saved \(data.count) bytes to \(finalURL.path, privacy: .public)")

        if let override = pruneOverrideForTest {
            override(dir, finalURL)
        } else {
            prune(in: dir, justWritten: finalURL, justWrittenBytes: Int64(data.count))
        }
        return finalURL
    }

    /// Create `<stem>.<ext>` exclusively (no symlink follow) and write `data`
    /// to it; on `EEXIST` increment a trailing `-N` on the stem (or append
    /// `-1`) and try again. Every candidate must stay inside `dir`.
    private func createFile(in dir: URL, stem initialStem: String, ext: String, data: Data) throws -> URL {
        let resolvedDir = dir.standardizedFileURL.path
        let maxAttempts = 1000
        var stem = initialStem
        var attempt = 0
        while true {
            let candidate = dir.appendingPathComponent("\(stem).\(ext)")
            guard candidate.standardizedFileURL.path.hasPrefix(resolvedDir + "/") else {
                throw SaveError(message: attempt == 0
                    ? "resolved file path escapes \(policy.subdirectory) directory"
                    : "candidate file path escapes \(policy.subdirectory) directory")
            }
            let fd = open(candidate.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC,
                          mode_t(policy.filePermissions))
            if fd >= 0 {
                try write(data, to: fd, at: candidate, ext: ext)
                return candidate
            }
            let openErrno = errno
            guard openErrno == EEXIST else {
                throw SaveError(message:
                    "failed to write \(ext.uppercased()) to \(candidate.path): \(String(cString: strerror(openErrno)))")
            }
            attempt += 1
            if attempt >= maxAttempts {
                throw SaveError(message: "could not find a free filename after \(maxAttempts) attempts")
            }
            if let range = stem.range(of: #"-(\d+)$"#, options: .regularExpression) {
                let next = (Int(stem[range].dropFirst()) ?? 0) + 1
                stem = stem.replacingCharacters(in: range, with: "-\(next)")
            } else {
                stem += "-1"
            }
        }
    }

    /// Write all of `data` through `fd`, set the exact file mode, and close.
    /// Any failure (a write error, a zero-byte write, a failed close) unlinks
    /// the half-written file and throws.
    private func write(_ data: Data, to fd: Int32, at url: URL, ext: String) throws {
        // The open mode is masked by the umask; set it exactly.
        _ = fchmod(fd, mode_t(policy.filePermissions))
        var failure: Int32?
        data.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) in
            guard let base = buffer.baseAddress else { return }
            var offset = 0
            while offset < buffer.count {
                let n = Darwin.write(fd, base + offset, buffer.count - offset)
                if n > 0 {
                    offset += n
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    failure = n < 0 ? errno : EIO
                    return
                }
            }
        }
        if close(fd) != 0 && failure == nil {
            failure = errno
        }
        if let failure {
            unlink(url.path)
            throw SaveError(message:
                "failed to write \(ext.uppercased()) to \(url.path): \(String(cString: strerror(failure)))")
        }
    }

    // MARK: - Prune

    private struct Entry {
        let url: URL
        /// nil = modification date unavailable: never age-pruned, sorted as newest.
        let date: Date?
        let bytes: Int64
    }

    /// This kind's files in `dir` (by extension), oldest first, minus `excluding`.
    private func listEntries(in dir: URL, excluding: URL?) -> [Entry]? {
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey]
        guard let urls = try? FileManager.default.contentsOfDirectory(
            at: dir, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles]
        ) else {
            return nil
        }
        let excludedPath = excluding?.standardizedFileURL.path
        let now = self.now
        var entries: [Entry] = []
        for url in urls where policy.fileExtensions.contains(url.pathExtension.lowercased()) {
            if url.standardizedFileURL.path == excludedPath { continue }
            let values = try? url.resourceValues(forKeys: Set(keys))
            entries.append(Entry(url: url, date: values?.contentModificationDate,
                                 bytes: Int64(values?.fileSize ?? 0)))
        }
        entries.sort { ($0.date ?? now) < ($1.date ?? now) }
        return entries
    }

    @discardableResult
    private func remove(_ entry: Entry, reason: String) -> Bool {
        do {
            try FileManager.default.removeItem(at: entry.url)
            logger.info("pruned \(reason) \(entry.url.lastPathComponent, privacy: .public)")
            return true
        } catch {
            logger.warning("could not prune \(entry.url.lastPathComponent, privacy: .public): \(String(describing: error), privacy: .public)")
            return false
        }
    }

    /// Remove `entries` modified strictly before `cutoff` (entries with no
    /// date are kept). Returns the survivors and how many files were removed.
    private func remove(_ entries: [Entry], modifiedBefore cutoff: Date, reason: String) -> (remaining: [Entry], removed: Int) {
        var remaining: [Entry] = []
        var removed = 0
        for entry in entries {
            if let date = entry.date, date < cutoff {
                if remove(entry, reason: reason) { removed += 1 }
            } else {
                remaining.append(entry)
            }
        }
        return (remaining, removed)
    }

    /// Prune after a write: age, then count, then total bytes. `justWritten`
    /// is never a candidate.
    private func prune(in dir: URL, justWritten: URL, justWrittenBytes: Int64) {
        guard let entries = listEntries(in: dir, excluding: justWritten) else {
            logger.warning("prune could not list directory \(dir.path, privacy: .public)")
            return
        }
        var remaining = remove(entries, modifiedBefore: now.addingTimeInterval(-policy.maxAge), reason: "old").remaining

        // Count cap, leaving room for the just-written file.
        let countLimit = max(0, policy.maxCount - 1)
        if remaining.count > countLimit {
            for entry in remaining.prefix(remaining.count - countLimit) {
                remove(entry, reason: "excess")
            }
            remaining = Array(remaining.suffix(countLimit))
        }

        // Byte cap, counting the just-written file. A file that could not be
        // deleted still counts.
        if let cap = policy.maxTotalBytes {
            var total = remaining.reduce(justWrittenBytes) { $0 + $1.bytes }
            var index = 0
            while total > cap, index < remaining.count {
                if remove(remaining[index], reason: "over-size") {
                    total -= remaining[index].bytes
                }
                index += 1
            }
        }
    }

    // MARK: - Session and startup cleanup

    /// Mark `mcpUuid`'s session as ended and delete every file of this
    /// (session-scoped) kind that belongs to it, under the store lock. Any
    /// later `save` for that session is refused, so a tool call still in
    /// flight cannot leave a file behind. Returns how many files were removed.
    /// No-op for kinds that are not session-scoped. Errors are logged and
    /// skipped.
    @discardableResult
    func deleteFiles(forSession mcpUuid: String) -> Int {
        guard policy.sessionScoped, Self.isValidSessionId(mcpUuid) else { return 0 }
        Self.lock.lock()
        defer { Self.lock.unlock() }
        Self.endedSessions.insert(mcpUuid)
        guard let dir = try? directoryURL(),
              let entries = listEntries(in: dir, excluding: nil) else { return 0 }
        let prefix = "\(mcpUuid)-"
        var removed = 0
        for entry in entries where entry.url.lastPathComponent.hasPrefix(prefix) {
            do {
                try FileManager.default.removeItem(at: entry.url)
                removed += 1
            } catch {
                logger.warning("could not delete session file \(entry.url.lastPathComponent, privacy: .public): \(String(describing: error), privacy: .public)")
            }
        }
        if removed > 0 {
            logger.info("deleted \(removed) \(self.policy.subdirectory, privacy: .public) file(s) for session \(mcpUuid, privacy: .public)")
        }
        return removed
    }

    /// Remove this kind's files modified strictly before `cutoff`. Returns how
    /// many were removed.
    @discardableResult
    func sweepFiles(modifiedBefore cutoff: Date) -> Int {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        guard let dir = try? directoryURL(),
              let entries = listEntries(in: dir, excluding: nil) else { return 0 }
        return remove(entries, modifiedBefore: cutoff, reason: "orphaned").removed
    }

    /// The worker's startup sweep for every session-scoped kind: delete every
    /// file modified before `workerStartedAt` (this worker's launch time).
    /// Every session this worker serves started after that, so such a file
    /// belongs to a session of an earlier process (a crash, a SIGKILL, a
    /// stdout-fault exit) and no live session of this worker can own it.
    static func sweepSessionScopedKinds(workerStartedAt: Date,
                                        directoryOverride: ((SavedOutputPolicy) -> URL?)? = nil) {
        for policy in SavedOutputPolicy.sessionScopedKinds {
            SavedOutputStore(policy: policy, directoryOverride: directoryOverride?(policy))
                .sweepFiles(modifiedBefore: workerStartedAt)
        }
    }
}
