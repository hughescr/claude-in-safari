import Foundation
import os.log

/// Per-kind rules for files the app saves on the agent's behalf.
///
/// Every kind lives in its own subdirectory of the app's Caches directory
/// (the sandbox container: `~/Library/Containers/<bundle-id>/Data/Library/Caches/<subdirectory>/`).
struct SavedOutputPolicy: Equatable {
    /// Subdirectory of Caches holding this kind's files.
    let subdirectory: String
    /// Files older than this (by modification date) are pruned. Also the age
    /// past which a leftover hidden temp file is removed.
    let maxAge: TimeInterval
    /// At most this many files are kept, the just-written one included:
    /// per session for a session-scoped kind (a save counts, and prunes,
    /// only its own session's files, so one session's many saves never push
    /// out another's), across the directory otherwise. Files of tool calls
    /// still in flight are never pruned, so one call can exceed this.
    let maxCount: Int
    /// Optional cap on the total size of this kind's files across the
    /// directory (every session's), the just-written one included. Like
    /// `maxCount`, one call can exceed it.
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

    /// `computer` screenshot / zoom with `save_to_disk: true`, and any image
    /// over the reply's inline image budget
    /// (`ToolDispatcher.maxInlineImageBytes`).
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

    /// Any tool result over the reply's inline text limit
    /// (`ToolDispatcher.maxInlineTextBytes`), the full tree of a `read_page`
    /// over `max_chars`, and a `browser_batch` reply saved whole. 50 files per
    /// session, 100 MB across all sessions, 1 hour. The name (and the
    /// `page-reads` directory) date from when it held page reads only; they
    /// are kept so installed copies and their docs stay valid.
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

    /// A `pageDiff` over what is left of the reply's text limit
    /// (`ToolDispatcher.attachPageDiff`), as `.txt`. Session-scoped like
    /// `.pageReads` but counted apart from it, so the diffs of many acting
    /// calls never push out a `read_page` / `get_page_text` file the model
    /// still needs. A diff is read right after the call that made it, so the
    /// caps are small: 20 files per session (the latest 20 acting calls that
    /// overflowed), 50 MB across all sessions (each snapshot is at most
    /// `fullOutputMax` characters, so one diff can be several MB), 1 hour.
    static let pageDiffs = SavedOutputPolicy(
        subdirectory: "page-diffs",
        maxAge: 60 * 60,
        maxCount: 20,
        maxTotalBytes: 50_000_000,
        fileExtensions: ["txt"],
        filePermissions: 0o600,
        directoryPermissions: 0o700,
        sessionScoped: true
    )

    /// `gif_creator` `export` GIFs (`ToolDispatcher.persistGifExport`), each at
    /// most `ToolDispatcher.gifExportMaxBytes`. Like screenshots, not tied to
    /// a session (a GIF is a deliverable that outlives the session that made
    /// it): 24 hours, 20 files, 250 MB across the directory.
    static let recordings = SavedOutputPolicy(
        subdirectory: "recordings",
        maxAge: 24 * 60 * 60,
        maxCount: 20,
        maxTotalBytes: 250_000_000,
        fileExtensions: ["gif"],
        filePermissions: 0o600,
        directoryPermissions: 0o700,
        sessionScoped: false
    )

    /// The kinds whose files are tied to an MCP session.
    static let sessionScopedKinds: [SavedOutputPolicy] = [.pageReads, .pageDiffs]

    /// Every kind (the worker's startup sweep visits each).
    static let allKinds: [SavedOutputPolicy] = [.screenshots, .pageReads, .pageDiffs, .recordings]
}

/// The one file-saving path for output saved for the agent (screenshots,
/// `gif_creator` exports, and every result too large to send inline).
///
/// `save` creates the subdirectory, opens it `O_DIRECTORY|O_NOFOLLOW` (a
/// symlink in its place is refused before anything is written) and tightens
/// it to the policy's mode (0700). The content is written to a hidden temp
/// file in that directory, created `O_CREAT|O_EXCL|O_NOFOLLOW` with mode
/// 0600, then moved to its final name with `renameatx_np(RENAME_EXCL)`: a
/// final name only ever appears complete, is never written through a symlink
/// and never replaces anything (a taken name, symlinks included, moves on to
/// the next `-N` name). Any failure removes the temp file. The file is then
/// excluded from backups and the kind is pruned by age, count and total
/// bytes. Pruning never removes a file written by a tool call that is still
/// being post-processed (`CallScope`), and removes this store's leftover temp
/// files once they are older than the policy's `maxAge`; the worker's startup
/// sweep (`sweepAtWorkerStart`) removes every temp file older than the
/// worker. Pruning errors are logged and ignored.
///
/// Session-scoped kinds refuse to save for a session that has ended:
/// `deleteFiles(forSession:)` records the session as ended and deletes its
/// files under the same lock that `save` checks, so an in-flight call that
/// finishes after the session ended can never leave a file behind.
///
/// All stores in the process share one lock (and the ended-session and
/// protected-path sets), so concurrent sessions never interleave a write with
/// another session's prune or delete.
final class SavedOutputStore: @unchecked Sendable {
    /// A save failure. `message` describes it without a tool prefix; callers
    /// add their own.
    struct SaveError: Error, Equatable {
        let message: String
    }

    /// The files saved during one tool call (a `browser_batch` is one call).
    /// While the scope is open, no prune by any store in this process removes
    /// them; `end()` releases them to normal pruning. Not shared across
    /// threads: one call's post-processing uses it.
    final class CallScope: @unchecked Sendable {
        /// Keys (`SavedOutputStore.key(for:)`) saved in this scope. Guarded
        /// by `SavedOutputStore.lock`.
        private var keys = Set<String>()
        private var ended = false

        init() {}

        /// True iff `path` names a file saved in this scope.
        func wrote(_ path: String) -> Bool {
            let key = SavedOutputStore.key(for: URL(fileURLWithPath: path))
            return SavedOutputStore.lock.withLock { keys.contains(key) }
        }

        /// Release this scope's files to normal pruning. Idempotent.
        func end() {
            SavedOutputStore.lock.withLock {
                guard !ended else { return }
                ended = true
                for key in keys {
                    let count = (SavedOutputStore.protectedKeys[key] ?? 1) - 1
                    SavedOutputStore.protectedKeys[key] = count > 0 ? count : nil
                }
            }
        }

        /// Caller holds `SavedOutputStore.lock`.
        fileprivate func addLocked(_ key: String) {
            guard !ended, keys.insert(key).inserted else { return }
            SavedOutputStore.protectedKeys[key, default: 0] += 1
        }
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

    /// Test seam: when set, writing the temp file fails with this errno after
    /// the temp file was created.
    var simulatedWriteErrnoForTest: Int32?
    #endif

    /// Name prefix of this store's hidden temp files.
    static let tempFilePrefix = ".saving-"

    fileprivate static let lock = NSLock()
    /// `mcpUuid`s whose sessions have ended. Guarded by `lock`. One short
    /// string per ended session for the life of the process.
    nonisolated(unsafe) private static var endedSessions = Set<String>()
    /// Files saved by tool calls still being post-processed, with how many
    /// open `CallScope`s hold each (a name can be reused once its file is
    /// gone). Guarded by `lock`. Never pruned.
    nonisolated(unsafe) fileprivate static var protectedKeys = [String: Int]()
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

    /// The identity of a saved file for protection and `CallScope.wrote`.
    fileprivate static func key(for url: URL) -> String {
        url.standardizedFileURL.path
    }

    // MARK: - Save

    /// Write `data` as `<stem>.<ext>` (or `<stem>-N.<ext>` on a collision) and
    /// return the file's URL. `stem` must already be a safe single path
    /// component; containment is re-checked anyway.
    ///
    /// A session-scoped kind requires `session` (the `mcpUuid`): the file is
    /// named `<session>-<stem>.<ext>`, and the save is refused if that session
    /// has ended. Other kinds ignore `session`.
    ///
    /// With `scope`, the file stays protected from every prune in the process
    /// until `scope.end()`. Without it, only this save's own prune spares it.
    func save(_ data: Data, stem: String, ext: String, session: String? = nil,
              scope: CallScope? = nil) throws -> URL {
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
        let dirFD = try openDirectory(dir)
        defer { close(dirFD) }

        let finalURL = dir.appendingPathComponent(try createFile(in: dirFD, dir: dir, stem: fullStem, ext: ext, data: data))

        // Saved output is ephemeral and can be large: keep it out of Time
        // Machine / iCloud backups.
        var resValues = URLResourceValues()
        resValues.isExcludedFromBackup = true
        var mutableURL = finalURL
        try? mutableURL.setResourceValues(resValues)

        logger.info("saved \(data.count) bytes to \(finalURL.path, privacy: .public)")

        let key = Self.key(for: finalURL)
        scope?.addLocked(key)
        if let override = pruneOverrideForTest {
            override(dir, finalURL)
        } else {
            prune(in: dir, protecting: Set(Self.protectedKeys.keys).union([key]),
                  countingSession: policy.sessionScoped ? session : nil)
        }
        return finalURL
    }

    /// Create `dir` if needed and open it as a real directory (never through
    /// a symlink), tightened to the policy's mode. The caller closes the fd.
    private func openDirectory(_ dir: URL) throws -> Int32 {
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
        let fd = open(dir.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else {
            throw SaveError(message:
                "\(policy.subdirectory) directory at \(dir.path) is not a real directory: \(String(cString: strerror(errno)))")
        }
        // An existing directory keeps its old mode through createDirectory;
        // tighten it.
        if fchmod(fd, mode_t(policy.directoryPermissions)) != 0 {
            let reason = String(cString: strerror(errno))
            logger.warning("could not set \(self.policy.subdirectory, privacy: .public) directory mode: \(reason, privacy: .public)")
        }
        return fd
    }

    /// Throw unless `name` is one path component that stays inside `dir`.
    private func checkContained(_ name: String, in dir: URL, attempt: Int) throws {
        let resolved = dir.appendingPathComponent(name).standardizedFileURL.path
        let escapes = name.contains("/") || name.contains("\0") || name == "." || name == ".."
            || !resolved.hasPrefix(dir.standardizedFileURL.path + "/")
        guard !escapes else {
            throw SaveError(message: attempt == 0
                ? "resolved file path escapes \(policy.subdirectory) directory"
                : "candidate file path escapes \(policy.subdirectory) directory")
        }
    }

    /// Write `data` to a hidden temp file in `dirFD`, then move it to
    /// `<stem>.<ext>`, or `<stem>-N.<ext>` while names are taken. Returns the
    /// final name. The temp file never survives a failure.
    private func createFile(in dirFD: Int32, dir: URL, stem: String, ext: String, data: Data) throws -> String {
        try checkContained("\(stem).\(ext)", in: dir, attempt: 0)
        let reportPath = dir.appendingPathComponent("\(stem).\(ext)").path
        let tempName = try writeTempFile(data, in: dirFD, ext: ext, reportPath: reportPath)
        do {
            return try moveIntoPlace(tempName, in: dirFD, dir: dir, stem: stem, ext: ext)
        } catch {
            unlinkat(dirFD, tempName, 0)
            throw error
        }
    }

    /// Create a hidden temp file exclusively (no symlink follow), write all
    /// of `data`, set the exact file mode and close. Any failure unlinks it
    /// and throws a message naming `reportPath` (the intended final file).
    private func writeTempFile(_ data: Data, in dirFD: Int32, ext: String, reportPath: String) throws -> String {
        let tempName = "\(Self.tempFilePrefix)\(UUID().uuidString)"
        let fd = openat(dirFD, tempName, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC,
                        mode_t(policy.filePermissions))
        guard fd >= 0 else {
            throw SaveError(message:
                "failed to write \(ext.uppercased()) to \(reportPath): \(String(cString: strerror(errno)))")
        }
        var failure = writeAll(data, to: fd)
        // The open mode is masked by the umask; set it exactly.
        if failure == nil && fchmod(fd, mode_t(policy.filePermissions)) != 0 {
            failure = errno
        }
        if close(fd) != 0 && failure == nil {
            failure = errno
        }
        if let failure {
            unlinkat(dirFD, tempName, 0)
            throw SaveError(message:
                "failed to write \(ext.uppercased()) to \(reportPath): \(String(cString: strerror(failure)))")
        }
        return tempName
    }

    /// Write all of `data` through `fd`. Returns the errno of a failure (a
    /// zero-byte write counts as `EIO`), or nil.
    private func writeAll(_ data: Data, to fd: Int32) -> Int32? {
        #if DEBUG
        if let simulated = simulatedWriteErrnoForTest { return simulated }
        #endif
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
        return failure
    }

    /// Rename `tempName` to the first free `<stem>.<ext>` / `<stem>-N.<ext>`
    /// without ever replacing an existing entry (`RENAME_EXCL`; `EEXIST`
    /// moves on to the next name). Every candidate must stay inside `dir`.
    private func moveIntoPlace(_ tempName: String, in dirFD: Int32, dir: URL, stem initialStem: String, ext: String) throws -> String {
        let maxAttempts = 1000
        var stem = initialStem
        for attempt in 0 ..< maxAttempts {
            let name = "\(stem).\(ext)"
            try checkContained(name, in: dir, attempt: attempt)
            if renameatx_np(dirFD, tempName, dirFD, name, UInt32(RENAME_EXCL)) == 0 {
                return name
            }
            let renameErrno = errno
            guard renameErrno == EEXIST else {
                throw SaveError(message:
                    "failed to write \(ext.uppercased()) to \(dir.appendingPathComponent(name).path): \(String(cString: strerror(renameErrno)))")
            }
            if let range = stem.range(of: #"-(\d+)$"#, options: .regularExpression) {
                let next = (Int(stem[range].dropFirst()) ?? 0) + 1
                stem = stem.replacingCharacters(in: range, with: "-\(next)")
            } else {
                stem += "-1"
            }
        }
        throw SaveError(message: "could not find a free filename after \(maxAttempts) attempts")
    }

    // MARK: - Prune

    private struct Entry {
        let url: URL
        /// nil = modification date unavailable: never age-pruned, sorted as newest.
        let date: Date?
        let bytes: Int64
    }

    /// True iff `dir` is a directory itself, not a symlink to one.
    private static func isRealDirectory(_ dir: URL) -> Bool {
        var info = stat()
        return lstat(dir.path, &info) == 0 && (info.st_mode & S_IFMT) == S_IFDIR
    }

    /// This kind's files in `dir` (by extension, hidden files never
    /// included), oldest first. nil if `dir` cannot be listed or is not a
    /// real directory.
    private func listEntries(in dir: URL) -> [Entry]? {
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey]
        guard Self.isRealDirectory(dir),
              let urls = try? FileManager.default.contentsOfDirectory(
                at: dir, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles]
              ) else {
            return nil
        }
        let now = self.now
        var entries: [Entry] = []
        for url in urls where policy.fileExtensions.contains(url.pathExtension.lowercased()) {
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

    /// Prune after a write: stale temp files, then age, count and total
    /// bytes. Files in `protected` (the just-written one, and every file of a
    /// tool call still being post-processed) are never removed but count
    /// against the caps. With `countingSession`, the count cap counts and
    /// removes only that session's files (`<session>-…`); age and bytes
    /// still apply to the whole directory.
    private func prune(in dir: URL, protecting protected: Set<String>, countingSession session: String?) {
        removeTempFiles(in: dir, modifiedBefore: now.addingTimeInterval(-policy.maxAge))
        guard let entries = listEntries(in: dir) else {
            logger.warning("prune could not list directory \(dir.path, privacy: .public)")
            return
        }
        let kept = entries.filter { protected.contains(Self.key(for: $0.url)) }
        let candidates = entries.filter { !protected.contains(Self.key(for: $0.url)) }
        var remaining = remove(candidates, modifiedBefore: now.addingTimeInterval(-policy.maxAge), reason: "old").remaining

        // Count cap, leaving room for the protected files it counts.
        let counted: (Entry) -> Bool = { entry in
            guard let session else { return true }
            return entry.url.lastPathComponent.hasPrefix("\(session)-")
        }
        let countable = remaining.filter(counted)
        let countLimit = max(0, policy.maxCount - kept.filter(counted).count)
        if countable.count > countLimit {
            let excess = countable.prefix(countable.count - countLimit)
            for entry in excess {
                remove(entry, reason: "excess")
            }
            let removed = Set(excess.map(\.url))
            remaining = remaining.filter { !removed.contains($0.url) }
        }

        // Byte cap, counting the protected files. A file that could not be
        // deleted still counts.
        if let cap = policy.maxTotalBytes {
            var total = (kept + remaining).reduce(Int64(0)) { $0 + $1.bytes }
            var index = 0
            while total > cap, index < remaining.count {
                if remove(remaining[index], reason: "over-size") {
                    total -= remaining[index].bytes
                }
                index += 1
            }
        }
    }

    /// Remove this store's hidden temp files (`tempFilePrefix`) modified
    /// strictly before `cutoff`: leftovers of a crash or kill between write
    /// and rename (pruning passes `maxAge` ago; the worker's startup sweep
    /// passes its start time). Caller holds `lock`, so none of this
    /// process's own writes is in flight. Returns how many were removed.
    @discardableResult
    private func removeTempFiles(in dir: URL, modifiedBefore cutoff: Date) -> Int {
        guard Self.isRealDirectory(dir),
              let urls = try? FileManager.default.contentsOfDirectory(
                at: dir, includingPropertiesForKeys: [.contentModificationDateKey], options: []
              ) else { return 0 }
        var removed = 0
        for url in urls where url.lastPathComponent.hasPrefix(Self.tempFilePrefix) {
            guard let date = try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
                  date < cutoff else { continue }
            if remove(Entry(url: url, date: date, bytes: 0), reason: "stale temp") { removed += 1 }
        }
        return removed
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
              let entries = listEntries(in: dir) else { return 0 }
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

    /// The session id a session-scoped file name starts with (`<id>-…`), or
    /// nil when it has none. Session ids (`mcpUuid`s) never contain `-`.
    private static func sessionId(ofFileNamed name: String) -> String? {
        guard let dash = name.firstIndex(of: "-"), dash != name.startIndex else { return nil }
        return String(name[..<dash])
    }

    /// Remove this kind's files modified strictly before `cutoff`, except
    /// those whose `<id>-` prefix names a session for which `isSpared(id)` is
    /// true. Returns how many were removed.
    @discardableResult
    func sweepFiles(modifiedBefore cutoff: Date, sparing isSpared: (String) -> Bool) -> Int {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        guard let dir = try? directoryURL(),
              let entries = listEntries(in: dir) else { return 0 }
        let unspared = entries.filter { entry in
            guard let id = Self.sessionId(ofFileNamed: entry.url.lastPathComponent) else { return true }
            return !isSpared(id)
        }
        return remove(unspared, modifiedBefore: cutoff, reason: "orphaned").removed
    }

    /// Remove this kind's hidden temp files (`tempFilePrefix`) modified
    /// strictly before `cutoff`. Returns how many were removed.
    @discardableResult
    func sweepTempFiles(modifiedBefore cutoff: Date) -> Int {
        Self.lock.lock()
        defer { Self.lock.unlock() }
        guard let dir = try? directoryURL() else { return 0 }
        return removeTempFiles(in: dir, modifiedBefore: cutoff)
    }

    /// The worker's startup sweep. For every kind, delete this store's
    /// hidden temp files (`.saving-…`) modified before `workerStartedAt`
    /// (this worker's launch time): the content of a write that a crash or
    /// SIGKILL cut off between write and rename. Every write of this process
    /// holds the store lock, so none of its own temp files can be in flight.
    /// Real screenshot and GIF files keep their normal retention (24 h / 100
    /// and 20 files).
    /// For every session-scoped kind, also delete every file modified before
    /// `workerStartedAt` unless it belongs to a session this worker has
    /// admitted (`isAdmittedSession`, i.e.
    /// `WorkerSessionManager.hasAdmittedSession`). What is left to delete
    /// belongs to sessions of earlier processes (a crash, a SIGKILL, a
    /// stdout-fault exit). The admitted-session check keeps a live session's
    /// file even when its modification date is before the worker start (the
    /// clock stepped back) or the sweep runs late.
    static func sweepAtWorkerStart(workerStartedAt: Date,
                                   isAdmittedSession: (String) -> Bool,
                                   directoryOverride: ((SavedOutputPolicy) -> URL?)? = nil) {
        for policy in SavedOutputPolicy.allKinds {
            let store = SavedOutputStore(policy: policy, directoryOverride: directoryOverride?(policy))
            store.sweepTempFiles(modifiedBefore: workerStartedAt)
            if policy.sessionScoped {
                store.sweepFiles(modifiedBefore: workerStartedAt, sparing: isAdmittedSession)
            }
        }
    }
}
