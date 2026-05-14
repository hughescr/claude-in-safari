import Darwin
import Foundation
import os.log

/// Weak binding to the `responsibility_spawnattrs_setdisclaim` symbol from
/// `libSystem` / `libquarantine`. This is a private-but-stable API that
/// multiple App Store apps rely on to disclaim the TCC responsibility chain.
/// Using `@_silgen_name` binds to the exported C symbol without a header;
/// `@_silgen_name` does NOT generate a linker-weak reference on its own —
/// the symbol is resolved at load time from the default flat namespace
/// (`libSystem.B.dylib` re-exports it). If the symbol ever disappears on a
/// future OS, `posix_spawnattr_init` would still succeed but
/// `responsibility_spawnattrs_setdisclaim` would crash at the call-site.
/// The `guard rc == 0 else { return }` in `disclaimAndRelaunchIfNeeded()`
/// provides a safe fallback: on failure we skip the re-exec and run
/// non-disclaimed (TCC still works; the user just sees iTerm/Terminal
/// credited for Apple Events instead of ClaudeSafariConnector).
@_silgen_name("responsibility_spawnattrs_setdisclaim")
private func responsibility_spawnattrs_setdisclaim(
    _ attrs: UnsafeMutablePointer<posix_spawnattr_t?>,
    _ disclaim: Int32
) -> Int32

/// Re-exec self with the `responsibility_spawnattrs_setdisclaim` spawn
/// attribute so that macOS TCC attributes our Apple Events to
/// **this app's bundle** rather than to the upstream terminal that launched
/// us (e.g. iTerm, Claude Code's Node.js host, etc.).
///
/// ## Why this is needed
///
/// When `ClaudeSafariConnector` is launched as a stdio MCP server (as a child
/// process of Claude Code or a terminal), macOS walks the parent process chain
/// to find the "responsible" process for TCC permission prompts. Without
/// disclaiming, the responsible process is the terminal app — the user sees a
/// prompt for "iTerm would like to control Safari", and
/// `ClaudeSafariConnector` never appears in System Settings → Privacy &
/// Security → Automation.
///
/// Calling `responsibility_spawnattrs_setdisclaim(attr, 1)` on a
/// `posix_spawnattr_t` before `posix_spawn` marks the new process as its own
/// responsible process. TCC then prompts for our bundle identifier
/// (`com.rungie.claude-in-safari`) and we appear correctly in the Automation
/// list.
///
/// ## How it works
///
/// 1. **Parent** (the non-disclaimed MCP server invocation):
///    - Detects no `CSC_DISCLAIMED=1` env var → we are the parent.
///    - Builds `posix_spawnattr_t` with disclaim bit set.
///    - `posix_spawn`s a copy of our own executable with the same arguments
///      and a new env containing `CSC_DISCLAIMED=1`.
///    - Inherits stdin/stdout/stderr automatically (no `posix_spawn_file_actions_t`
///      needed — POSIX default is to inherit all open fds).
///    - Calls `exit(0)` so the parent vanishes and the disclaimed child
///      inherits the stdio pipes that Claude Code is listening on.
///
/// 2. **Child** (the disclaimed MCP server):
///    - Sees `CSC_DISCLAIMED=1` → returns immediately, runs as normal.
///    - TCC requests are attributed to `com.rungie.claude-in-safari`.
///
/// On any error (init failure, disclaim failure, spawn failure), the function
/// returns without re-execing. The non-disclaimed process continues normally —
/// TCC attribution falls back to the upstream terminal, which is better than
/// a hard crash.
enum DisclaimRelaunch {

    // MARK: - Sentinel

    /// Environment variable key used as the "already disclaimed" sentinel.
    static let sentinelEnvKey = "CSC_DISCLAIMED"
    /// Value that, when present under `sentinelEnvKey`, means we are the
    /// disclaimed child.
    static let sentinelEnvVal = "1"

    // MARK: - Public entry point

    /// Call this as the **first statement** of `runMCPServerMode()`, before
    /// any IPC setup or TCC-relevant system call.
    ///
    /// If `CSC_DISCLAIMED=1` is already in the environment this function
    /// returns immediately (no-op). Otherwise it performs the
    /// fork+exec-with-disclaim dance described in the file-level comment
    /// and exits the parent on success.
    static func disclaimAndRelaunchIfNeeded() {
        // Already the disclaimed child — nothing to do.
        if ProcessInfo.processInfo.environment[sentinelEnvKey] == sentinelEnvVal {
            return
        }

        let logger = Logger(subsystem: "com.rungie.claude-in-safari", category: "DisclaimRelaunch")

        // ── Build the child environment (inherit ours, add sentinel) ──────────
        var env = ProcessInfo.processInfo.environment
        env[sentinelEnvKey] = sentinelEnvVal
        // Flatten to "KEY=VALUE" C strings. Each element must be freed on the
        // failure path; on success we call exit(0) so leaks are harmless.
        let envFlat: [String] = env.map { "\($0.key)=\($0.value)" }
        var envCStrings: [UnsafeMutablePointer<CChar>?] = envFlat.map { Darwin.strdup($0) }
        envCStrings.append(nil) // POSIX requires null terminator

        // ── Build argv (preserve our own arguments; argv[0] = exec path) ─────
        let executablePath: String
        if let ep = Bundle.main.executablePath, !ep.isEmpty {
            executablePath = ep
        } else {
            executablePath = CommandLine.arguments[0]
        }

        // CommandLine.arguments[0] is our process's argv[0] (the exec path as
        // passed by our parent). We keep it verbatim — the child should see
        // the same argv[0] we saw. If our argv[0] diverges from executablePath
        // (e.g. we were launched via a symlink) the exec still uses
        // executablePath for the actual binary to run, which is correct.
        var argvCStrings: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments
            .map { Darwin.strdup($0) }
        argvCStrings.append(nil) // POSIX requires null terminator

        // ── posix_spawnattr_t with disclaim ───────────────────────────────────
        var attr: posix_spawnattr_t? = nil
        guard posix_spawnattr_init(&attr) == 0 else {
            logger.warning("DisclaimRelaunch: posix_spawnattr_init failed — running without disclaim")
            freeAll(envCStrings, argvCStrings)
            return
        }

        guard responsibility_spawnattrs_setdisclaim(&attr, 1) == 0 else {
            logger.warning("DisclaimRelaunch: responsibility_spawnattrs_setdisclaim failed — running without disclaim")
            posix_spawnattr_destroy(&attr)
            freeAll(envCStrings, argvCStrings)
            return
        }

        // ── Spawn the disclaimed child ────────────────────────────────────────
        // No file_actions: child inherits all open fds (including stdin, stdout,
        // stderr). Claude Code is connected to those pipes and will seamlessly
        // continue talking to the child once we exit.
        var childPid: pid_t = 0
        let rc = argvCStrings.withUnsafeMutableBufferPointer { argvBuf in
            envCStrings.withUnsafeMutableBufferPointer { envBuf in
                posix_spawn(
                    &childPid,
                    executablePath,
                    nil,     // no file_actions — inherit all fds
                    &attr,
                    argvBuf.baseAddress,
                    envBuf.baseAddress
                )
            }
        }

        posix_spawnattr_destroy(&attr)

        if rc == 0 {
            // Parent: the disclaimed child is running and will inherit our
            // stdio pipes. Exit cleanly so Claude Code's read end doesn't
            // see an unexpected close (the child's fd copy keeps the pipe
            // open). Use _exit(0) to skip atexit handlers — nothing needs
            // cleanup at this very early stage.
            logger.info("DisclaimRelaunch: spawned disclaimed child pid=\(childPid, privacy: .public) — parent exiting")
            // Free before _exit for cleanliness (though the OS reclaims all
            // memory anyway on _exit).
            freeAll(envCStrings, argvCStrings)
            Darwin._exit(0)
        }

        // Spawn failed — fall through and run without disclaiming.
        logger.warning("DisclaimRelaunch: posix_spawn failed rc=\(rc, privacy: .public) — running without disclaim")
        freeAll(envCStrings, argvCStrings)
    }

    // MARK: - Helpers

    /// Free all non-nil C strings in the given arrays.
    private static func freeAll(
        _ arrays: [UnsafeMutablePointer<CChar>?]...
    ) {
        for array in arrays {
            for ptr in array {
                if let p = ptr { Darwin.free(p) }
            }
        }
    }
}
