import XCTest
@testable import ClaudeSafariConnector

/// Unit-level tests for the pure JSON-merge helper inside `FirstLaunchManager`.
///
/// We deliberately do NOT exercise `registerMcpServer` here — that path opens
/// an `NSOpenPanel`, which can't run under XCTest, and writes to a
/// security-scoped URL that no CI sandbox will grant. The user-visible
/// behaviour is therefore covered by manual smoke testing (P15).
///
/// The merge logic is a pure function on `Any?` JSON values, so it's both
/// deterministic and trivially testable.
final class FirstLaunchTests: XCTestCase {

    // MARK: - merged() basics

    private let entry = McpServerEntry(
        name: "claude-in-safari",
        command: "/Applications/Claude Safari Connector.app/Contents/MacOS/ClaudeSafariConnector",
        args: []
    )

    func testMergeIntoEmptyConfigCreatesMcpServersMap() throws {
        let merged = try FirstLaunchManager.merged(existing: nil, entry: entry)
        let mcpServers = try XCTUnwrap(merged["mcpServers"] as? [String: Any])
        let our = try XCTUnwrap(mcpServers["claude-in-safari"] as? [String: Any])
        XCTAssertEqual(our["command"] as? String, entry.command)
        XCTAssertEqual(our["args"] as? [String], [])
        // `type: "stdio"` is required by Claude Code as the transport
        // discriminator for stdio-based MCP servers; the installer
        // owns this field on every merge.
        XCTAssertEqual(our["type"] as? String, "stdio")
    }

    func testMergeIntoConfigWithoutMcpServersAddsKey() throws {
        let existing: [String: Any] = [
            "someOtherTopLevel": "preserve me",
            "nested": ["a": 1, "b": [2, 3]],
        ]
        let merged = try FirstLaunchManager.merged(existing: existing, entry: entry)
        XCTAssertEqual(merged["someOtherTopLevel"] as? String, "preserve me")
        XCTAssertNotNil(merged["nested"])
        XCTAssertNotNil(merged["mcpServers"])
        let mcp = try XCTUnwrap(merged["mcpServers"] as? [String: Any])
        XCTAssertEqual((mcp["claude-in-safari"] as? [String: Any])?["command"] as? String, entry.command)
    }

    func testMergePreservesOtherMcpServers() throws {
        let existing: [String: Any] = [
            "mcpServers": [
                "another-server": [
                    "command": "/usr/local/bin/another",
                    "args": ["--flag"],
                ],
            ],
        ]
        let merged = try FirstLaunchManager.merged(existing: existing, entry: entry)
        let mcp = try XCTUnwrap(merged["mcpServers"] as? [String: Any])
        XCTAssertNotNil(mcp["another-server"])
        XCTAssertNotNil(mcp["claude-in-safari"])
        let other = try XCTUnwrap(mcp["another-server"] as? [String: Any])
        XCTAssertEqual(other["command"] as? String, "/usr/local/bin/another")
        XCTAssertEqual(other["args"] as? [String], ["--flag"])
    }

    func testMergeReplacesExistingClaudeInSafariEntry() throws {
        let existing: [String: Any] = [
            "mcpServers": [
                "claude-in-safari": [
                    "command": "/old/path",
                    "args": ["--was", "here"],
                ],
            ],
        ]
        let merged = try FirstLaunchManager.merged(existing: existing, entry: entry)
        let mcp = try XCTUnwrap(merged["mcpServers"] as? [String: Any])
        let our = try XCTUnwrap(mcp["claude-in-safari"] as? [String: Any])
        XCTAssertEqual(our["command"] as? String, entry.command)
        XCTAssertEqual(our["args"] as? [String], [])
    }

    /// Regression for review-pass-#11 fix: re-registering must preserve
    /// keys we don't own (e.g. `env`, `cwd`, future forward-compatible
    /// Claude-side fields). Pre-fix the merge replaced the whole entry
    /// on every launch and silently clobbered user customizations.
    func testMergePreservesUserCustomizedKeysOnOurEntry() throws {
        let existing: [String: Any] = [
            "mcpServers": [
                "claude-in-safari": [
                    "command": "/old/path",
                    "args": ["--was", "here"],
                    "env": [
                        "DEBUG": "true",
                        "RUST_LOG": "info",
                    ],
                    "cwd": "/tmp",
                    // Forward-compat: a hypothetical future Claude key the
                    // user (or a migration script) added that we don't know
                    // about. It must survive verbatim.
                    "futureKey": ["nested": 42],
                ],
            ],
        ]
        let merged = try FirstLaunchManager.merged(existing: existing, entry: entry)
        let mcp = try XCTUnwrap(merged["mcpServers"] as? [String: Any])
        let our = try XCTUnwrap(mcp["claude-in-safari"] as? [String: Any])

        // 1) Fields we own are updated to match our entry.
        XCTAssertEqual(our["command"] as? String, entry.command)
        XCTAssertEqual(our["args"] as? [String], [])

        // 2) User-customized keys are preserved verbatim.
        let env = try XCTUnwrap(our["env"] as? [String: String])
        XCTAssertEqual(env["DEBUG"], "true")
        XCTAssertEqual(env["RUST_LOG"], "info")
        XCTAssertEqual(our["cwd"] as? String, "/tmp")

        // 3) Unknown keys we never heard of are also preserved.
        let future = try XCTUnwrap(our["futureKey"] as? [String: Any])
        XCTAssertEqual(future["nested"] as? Int, 42)
    }

    /// If the user has a malformed entry (not a JSON object — e.g. a bare
    /// string left over from a buggy migration) we replace it wholesale
    /// rather than refuse to merge. The user's overall config is still a
    /// valid object; only our own slot is being healed.
    func testMergeReplacesMalformedNonObjectClaudeInSafariEntry() throws {
        let existing: [String: Any] = [
            "mcpServers": [
                "claude-in-safari": "not-an-object",
            ],
        ]
        let merged = try FirstLaunchManager.merged(existing: existing, entry: entry)
        let mcp = try XCTUnwrap(merged["mcpServers"] as? [String: Any])
        let our = try XCTUnwrap(mcp["claude-in-safari"] as? [String: Any])
        XCTAssertEqual(our["command"] as? String, entry.command)
        XCTAssertEqual(our["args"] as? [String], [])
        // No env/cwd/etc carried in (the source wasn't an object).
        XCTAssertNil(our["env"])
        XCTAssertNil(our["cwd"])
    }

    func testMergeRejectsNonObjectRoot() {
        let existing: Any = ["this", "is", "an", "array"]
        XCTAssertThrowsError(try FirstLaunchManager.merged(existing: existing, entry: entry)) { err in
            guard case FirstLaunchError.configNotJSONObject = err else {
                XCTFail("Expected FirstLaunchError.configNotJSONObject, got \(err)")
                return
            }
        }
    }

    // MARK: - type: "stdio" handling

    /// Pre-existing entries written by older builds (or by a manual
    /// `claude mcp add` invocation that didn't set `type`) lack the
    /// transport discriminator. A re-merge must add it without
    /// disturbing user-customized keys.
    func testMergeAddsTypeStdioToLegacyEntryMissingType() throws {
        let existing: [String: Any] = [
            "mcpServers": [
                "claude-in-safari": [
                    "command": "/old/path",
                    "args": [],
                    "env": ["DEBUG": "true"],
                ],
            ],
        ]
        let merged = try FirstLaunchManager.merged(existing: existing, entry: entry)
        let mcp = try XCTUnwrap(merged["mcpServers"] as? [String: Any])
        let our = try XCTUnwrap(mcp["claude-in-safari"] as? [String: Any])
        XCTAssertEqual(our["type"] as? String, "stdio")
        XCTAssertEqual(our["command"] as? String, entry.command)
        // User-customized env survives.
        let env = try XCTUnwrap(our["env"] as? [String: String])
        XCTAssertEqual(env["DEBUG"], "true")
    }

    /// `type` joins `command`/`args` as installer-owned. If a user (or
    /// migration) somehow stored a different transport, we replace it
    /// — only "stdio" is correct for our binary.
    func testMergeOverwritesNonStdioType() throws {
        let existing: [String: Any] = [
            "mcpServers": [
                "claude-in-safari": [
                    "type": "sse",       // wrong — this is a stdio server
                    "command": "/old/path",
                    "args": [],
                ],
            ],
        ]
        let merged = try FirstLaunchManager.merged(existing: existing, entry: entry)
        let our = try XCTUnwrap(
            (merged["mcpServers"] as? [String: Any])?["claude-in-safari"] as? [String: Any]
        )
        XCTAssertEqual(our["type"] as? String, "stdio")
    }

    /// An entry that already says `type: "stdio"` should remain
    /// `type: "stdio"` after re-merge — the installer owning a key is
    /// idempotent, not destructive.
    func testMergePreservesExistingStdioType() throws {
        let existing: [String: Any] = [
            "mcpServers": [
                "claude-in-safari": [
                    "type": "stdio",
                    "command": "/old/path",
                    "args": [],
                ],
            ],
        ]
        let merged = try FirstLaunchManager.merged(existing: existing, entry: entry)
        let our = try XCTUnwrap(
            (merged["mcpServers"] as? [String: Any])?["claude-in-safari"] as? [String: Any]
        )
        XCTAssertEqual(our["type"] as? String, "stdio")
    }

    // MARK: - registrationStatus() pure helper

    private let currentExePath =
        "/Applications/Claude Safari Connector.app/Contents/MacOS/ClaudeSafariConnector"

    func testRegistrationStatusNilExistingReturnsNotInstalled() {
        let status = FirstLaunchManager.registrationStatus(
            in: nil,
            serverName: "claude-in-safari",
            currentExePath: currentExePath
        )
        XCTAssertEqual(status, .notInstalled)
    }

    func testRegistrationStatusNonObjectRootReturnsNotInstalled() {
        // Top-level isn't a JSON object (array of strings).
        let status = FirstLaunchManager.registrationStatus(
            in: ["this", "is", "an", "array"] as [Any],
            serverName: "claude-in-safari",
            currentExePath: currentExePath
        )
        XCTAssertEqual(status, .notInstalled)
    }

    func testRegistrationStatusNoMcpServersKeyReturnsNotInstalled() {
        let existing: [String: Any] = ["someOtherKey": "value"]
        let status = FirstLaunchManager.registrationStatus(
            in: existing,
            serverName: "claude-in-safari",
            currentExePath: currentExePath
        )
        XCTAssertEqual(status, .notInstalled)
    }

    func testRegistrationStatusMcpServersNotObjectReturnsNotInstalled() {
        // mcpServers exists but isn't a dict — buggy/manually-edited config.
        let existing: [String: Any] = ["mcpServers": "garbage"]
        let status = FirstLaunchManager.registrationStatus(
            in: existing,
            serverName: "claude-in-safari",
            currentExePath: currentExePath
        )
        XCTAssertEqual(status, .notInstalled)
    }

    func testRegistrationStatusNoMatchingServerReturnsNotInstalled() {
        // mcpServers exists with other servers but no claude-in-safari.
        let existing: [String: Any] = [
            "mcpServers": [
                "another-server": ["command": "/usr/local/bin/other", "args": []],
            ],
        ]
        let status = FirstLaunchManager.registrationStatus(
            in: existing,
            serverName: "claude-in-safari",
            currentExePath: currentExePath
        )
        XCTAssertEqual(status, .notInstalled)
    }

    func testRegistrationStatusEntryIsBareStringReturnsNotInstalled() {
        // Malformed entry (bare string instead of an object). The merge
        // path treats this as something to clobber; detection should
        // report not-installed so the UI prompts.
        let existing: [String: Any] = [
            "mcpServers": ["claude-in-safari": "not-an-object"],
        ]
        let status = FirstLaunchManager.registrationStatus(
            in: existing,
            serverName: "claude-in-safari",
            currentExePath: currentExePath
        )
        XCTAssertEqual(status, .notInstalled)
    }

    func testRegistrationStatusCommandMissingReturnsNotInstalled() {
        // Entry exists as an object but lacks `command`.
        let existing: [String: Any] = [
            "mcpServers": [
                "claude-in-safari": ["args": []] as [String: Any],
            ],
        ]
        let status = FirstLaunchManager.registrationStatus(
            in: existing,
            serverName: "claude-in-safari",
            currentExePath: currentExePath
        )
        XCTAssertEqual(status, .notInstalled)
    }

    func testRegistrationStatusCommandNonStringReturnsNotInstalled() {
        // Entry exists with `command` but it's not a string (e.g. number).
        let existing: [String: Any] = [
            "mcpServers": [
                "claude-in-safari": [
                    "command": 42,
                    "args": [],
                ] as [String: Any],
            ],
        ]
        let status = FirstLaunchManager.registrationStatus(
            in: existing,
            serverName: "claude-in-safari",
            currentExePath: currentExePath
        )
        XCTAssertEqual(status, .notInstalled)
    }

    func testRegistrationStatusMatchingPathReturnsAlreadyInstalledHere() {
        let existing: [String: Any] = [
            "mcpServers": [
                "claude-in-safari": [
                    "type": "stdio",
                    "command": currentExePath,
                    "args": [],
                ],
            ],
        ]
        let status = FirstLaunchManager.registrationStatus(
            in: existing,
            serverName: "claude-in-safari",
            currentExePath: currentExePath
        )
        XCTAssertEqual(status, .alreadyInstalledHere)
    }

    func testRegistrationStatusMismatchedPathReturnsInstalledElsewhere() {
        let oldPath = "/Users/dev/Build/Debug/Claude Safari Connector.app/Contents/MacOS/ClaudeSafariConnector"
        let existing: [String: Any] = [
            "mcpServers": [
                "claude-in-safari": [
                    "type": "stdio",
                    "command": oldPath,
                    "args": [],
                ],
            ],
        ]
        let status = FirstLaunchManager.registrationStatus(
            in: existing,
            serverName: "claude-in-safari",
            currentExePath: currentExePath
        )
        XCTAssertEqual(status, .installedElsewhere(commandPath: oldPath))
    }

    func testRegistrationStatusServerNameLookupIsExact() {
        // Asking about a different server name (e.g. another MCP
        // server on the same user's machine) must not be confused
        // with our own.
        let existing: [String: Any] = [
            "mcpServers": [
                "claude-in-safari": [
                    "type": "stdio",
                    "command": currentExePath,
                    "args": [],
                ],
            ],
        ]
        let status = FirstLaunchManager.registrationStatus(
            in: existing,
            serverName: "some-other-server",
            currentExePath: currentExePath
        )
        XCTAssertEqual(status, .notInstalled)
    }

    /// A registration written by the very same merge code we just
    /// updated must round-trip back through detection as
    /// `.alreadyInstalledHere`. This is the behavioural contract that
    /// matters most for the UI: re-launching the app must surface
    /// "already installed" without a re-prompt.
    func testRegistrationStatusRoundTripsWithMergedOutput() throws {
        let merged = try FirstLaunchManager.merged(existing: nil, entry: entry)
        let status = FirstLaunchManager.registrationStatus(
            in: merged,
            serverName: entry.name,
            currentExePath: entry.command
        )
        XCTAssertEqual(status, .alreadyInstalledHere)
    }

    // MARK: - JSON round-trip

    func testMergedOutputRoundTripsThroughJSONSerialization() throws {
        let merged = try FirstLaunchManager.merged(existing: nil, entry: entry)
        let data = try JSONSerialization.data(withJSONObject: merged, options: [.sortedKeys])
        let decoded = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        XCTAssertNotNil(decoded?["mcpServers"])
    }

    // MARK: - Fallback shell command formatting

    func testFallbackShellCommandQuotesPathWithSpaces() {
        let cmd = FirstLaunchManager.shared.makeFallbackShellCommand(entry: entry)
        XCTAssertTrue(cmd.contains("claude mcp add 'claude-in-safari'"))
        // Path is wrapped in single quotes, not double quotes — see
        // shellSingleQuote() in FirstLaunch.swift.
        XCTAssertTrue(cmd.contains("'\(entry.command)'"))
    }

    func testFallbackShellCommandEscapesInternalSingleQuote() {
        // Hypothetical path containing every shell-special character we want
        // to preserve verbatim under single-quote escaping. None of `\`, `$`,
        // `` ` ``, or `"` should require additional escaping inside `'…'`.
        let nasty = McpServerEntry(
            name: "claude-in-safari",
            command: "/tmp/path with $pace 'quote' \"dq\" \\bs `bt`/binary",
            args: []
        )
        let cmd = FirstLaunchManager.shared.makeFallbackShellCommand(entry: nasty)
        // Expected single-quoted form: '/tmp/path with $pace '\''quote'\'' "dq" \bs `bt`/binary'
        let expectedPath = "'/tmp/path with $pace '\\''quote'\\'' \"dq\" \\bs `bt`/binary'"
        XCTAssertTrue(
            cmd.contains(expectedPath),
            "Expected escaped path \(expectedPath) inside cmd \(cmd)"
        )
    }

    func testShellSingleQuoteHelperEscapesQuotes() {
        // Three quote characters → three escapes.
        XCTAssertEqual(
            FirstLaunchManager.shellSingleQuote("a'b'c'd"),
            "'a'\\''b'\\''c'\\''d'"
        )
        // Empty string is still wrapped (avoids producing a bare token).
        XCTAssertEqual(FirstLaunchManager.shellSingleQuote(""), "''")
        // Path with spaces but no quotes is wrapped without escapes.
        XCTAssertEqual(
            FirstLaunchManager.shellSingleQuote("/Applications/Foo Bar.app"),
            "'/Applications/Foo Bar.app'"
        )
    }

    // MARK: - Standard installs

    func testStandardInstallsContainsBothKinds() {
        let installs = FirstLaunchManager.shared.standardInstalls()
        XCTAssertEqual(installs.count, 2)
        XCTAssertTrue(installs.contains(where: { $0.kind == .claudeCode }))
        XCTAssertTrue(installs.contains(where: { $0.kind == .claudeDesktop }))
        // Defaults are uninstalled (caller invokes detect() to fill in real state).
        XCTAssertTrue(installs.allSatisfy { !$0.installed })
    }

    func testStandardInstallsResolveUnderHome() {
        let installs = FirstLaunchManager.shared.standardInstalls()
        // Compare against the real (passwd-database) home rather than
        // `homeDirectoryForCurrentUser`, which under App Sandbox returns
        // the container path. The standard installs intentionally point
        // at the user's real home — that's the whole point of bug 1.
        let home = FirstLaunchManager.realHomeDirectory().path
        for install in installs {
            XCTAssertTrue(install.configPath.path.hasPrefix(home),
                          "Expected \(install.configPath.path) under \(home)")
        }
    }

    // MARK: - Bookmark refresh on stale

    /// `UserDefaults`-backed store with an isolated suite name so each test
    /// gets a fresh blackboard. Real `UserDefaults` (per-suite) supports
    /// every `set`/`data(forKey:)`/`removeObject` API we exercise without
    /// touching the host app's actual prefs file.
    private func makeIsolatedDefaults(file: StaticString = #file, line: UInt = #line) -> UserDefaults {
        let suite = "FirstLaunchTests.\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suite) else {
            XCTFail("Could not create isolated UserDefaults", file: file, line: line)
            return .standard
        }
        // Ensure clean state.
        for key in defaults.dictionaryRepresentation().keys {
            defaults.removeObject(forKey: key)
        }
        addTeardownBlock {
            UserDefaults().removePersistentDomain(forName: suite)
        }
        return defaults
    }

    func testResolveBookmarkRemovesBrokenData() {
        // The "drop broken bookmark so we don't keep retrying it" branch in
        // resolveSavedBookmark — exercised against the injected defaults so
        // we don't pollute UserDefaults.standard.
        let defaults = makeIsolatedDefaults()
        let manager = FirstLaunchManager(defaults: defaults)
        let key = "FirstLaunch.bookmark.claudeCode"
        // Plant garbage that cannot be decoded as a bookmark. URL's
        // resolvingBookmarkData will throw, triggering the catch + remove.
        defaults.set(Data([0xFF, 0x00, 0x42, 0xDE, 0xAD, 0xBE, 0xEF]), forKey: key)
        XCTAssertNotNil(defaults.data(forKey: key))

        let resolved = manager.resolveSavedBookmark(for: .claudeCode)
        XCTAssertNil(resolved, "Garbage bookmark should not resolve")
        XCTAssertNil(
            defaults.data(forKey: key),
            "Broken bookmark must be removed from defaults so we don't keep retrying"
        )
    }

    func testResolveBookmarkReturnsNilWhenNoData() {
        // `data(forKey:) == nil` short-circuits — no I/O, no logging, just nil.
        let defaults = makeIsolatedDefaults()
        let manager = FirstLaunchManager(defaults: defaults)
        XCTAssertNil(manager.resolveSavedBookmark(for: .claudeCode))
        XCTAssertNil(manager.resolveSavedBookmark(for: .claudeDesktop))
    }

    func testResetUserDefaultsClearsInjectedStore() {
        // Plant blobs under our keys directly, then verify resetUserDefaults
        // clears them from the *injected* defaults (not standard).
        let defaults = makeIsolatedDefaults()
        let manager = FirstLaunchManager(defaults: defaults)
        defaults.set(Data([0x01, 0x02, 0x03]), forKey: "FirstLaunch.bookmark.claudeCode")
        defaults.set(Data([0x04, 0x05, 0x06]), forKey: "FirstLaunch.bookmark.claudeDesktop")
        XCTAssertNotNil(defaults.data(forKey: "FirstLaunch.bookmark.claudeCode"))
        XCTAssertNotNil(defaults.data(forKey: "FirstLaunch.bookmark.claudeDesktop"))

        manager.resetUserDefaults()

        XCTAssertNil(defaults.data(forKey: "FirstLaunch.bookmark.claudeCode"))
        XCTAssertNil(defaults.data(forKey: "FirstLaunch.bookmark.claudeDesktop"))
    }

    /// When `resolveSavedBookmark` is called against a real (non-stale)
    /// bookmark it should NOT mutate the bookmark blob. This regression-tests
    /// the refresh logic added in fix-up #9: a non-stale resolve must not
    /// trigger an unconditional re-save (which would churn disk on every
    /// launch).
    ///
    /// Note: forging a *stale* bookmark in pure XCTest is impractical —
    /// `bookmarkDataIsStale` is set by the OS based on filesystem state we
    /// can't synthesize from a unit test. The stale-refresh branch is a
    /// straight-line `saveBookmark(for: kind, url: url)` that has no
    /// behaviour beyond "calls saveBookmark", whose write path is exercised
    /// indirectly by `testResolveBookmarkRemovesBrokenData` (defaults
    /// mutation goes through the injected store).
    ///
    /// We create the test bookmark with `.withSecurityScope` because
    /// `resolveSavedBookmark` resolves with `.withSecurityScope` — options
    /// mismatch causes resolution to fail and tip into the "broken data"
    /// branch, which would then incorrectly clear the blob. This is fine
    /// outside the sandbox; inside the sandbox the host app's entitlement
    /// `com.apple.security.files.user-selected.read-write` allows this for
    /// our own tmp directory.
    func testResolveBookmarkDoesNotChurnNonStaleBlob() throws {
        let defaults = makeIsolatedDefaults()
        let manager = FirstLaunchManager(defaults: defaults)
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("FirstLaunchTests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        addTeardownBlock {
            try? FileManager.default.removeItem(at: tempDir)
        }

        // Try to build a security-scoped bookmark. Inside the sandbox this may
        // refuse (URL wasn't granted via NSOpenPanel) — if so, skip. The
        // garbage-bookmark and reset tests above cover the rest of the API
        // surface; this one is specifically about the no-churn invariant.
        let bookmarkData: Data
        do {
            bookmarkData = try tempDir.bookmarkData(
                options: [.withSecurityScope],
                includingResourceValuesForKeys: nil,
                relativeTo: nil
            )
        } catch {
            throw XCTSkip("Cannot create security-scoped bookmark in this sandbox: \(error)")
        }
        let key = "FirstLaunch.bookmark.claudeCode"
        defaults.set(bookmarkData, forKey: key)

        // Resolve once — non-stale path. Should not mutate the stored blob.
        let resolved1 = manager.resolveSavedBookmark(for: .claudeCode)
        XCTAssertNotNil(resolved1)
        XCTAssertEqual(
            resolved1?.standardizedFileURL.path,
            tempDir.standardizedFileURL.path
        )
        let afterFirst = defaults.data(forKey: key)
        XCTAssertEqual(
            afterFirst, bookmarkData,
            "Non-stale resolve must not rewrite the bookmark blob"
        )

        // Resolve again — same expectation. Idempotent.
        let resolved2 = manager.resolveSavedBookmark(for: .claudeCode)
        XCTAssertNotNil(resolved2)
        let afterSecond = defaults.data(forKey: key)
        XCTAssertEqual(afterSecond, bookmarkData)
    }
}
