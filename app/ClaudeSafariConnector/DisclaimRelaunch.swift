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
///    - Closes its own copies of fd 0/1/2 so it never races with the child
///      on pipe I/O.
///    - Calls `waitpid` in a loop until the child exits, then mirrors its
///      exit status. The PID the MCP harness is tracking stays alive for
///      the full lifetime of the disclaimed child.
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
    /// fork+exec-with-disclaim dance described in the file-level comment:
    /// spawns the disclaimed child, closes its own stdio, and blocks in
    /// `waitpid` until the child exits, then mirrors the child's exit status.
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
            // Parent: the disclaimed child is running and has inherited our
            // stdio pipes. We must NOT exit here — the MCP harness (Claude
            // Code) spawned *this* PID and tracks it via SIGCHLD/waitpid.
            // If we exit now the harness sees the MCP server die and tears
            // down the connection, even though the child is still running.
            //
            // Instead:
            //   1. Free C-string memory (not needed anymore).
            //   2. Close our own copies of fd 0/1/2 so we never race with
            //      the child on reads/writes — the child's dup'd fds are the
            //      only ones pointing at those kernel pipes.
            //   3. waitpid the child in a loop (to handle EINTR).
            //   4. Mirror the child's exit status using _exit so the harness
            //      observes the child's actual termination reason.
            logger.info("DisclaimRelaunch: spawned disclaimed child pid=\(childPid, privacy: .public) — parent waiting")
            freeAll(envCStrings, argvCStrings)

            // Close parent's stdio so it never races the child on pipe I/O.
            Darwin.close(0)
            Darwin.close(1)
            Darwin.close(2)

            // waitpid loop — restart on EINTR.
            var status: Int32 = 0
            while true {
                let wpid = Darwin.waitpid(childPid, &status, 0)
                if wpid == childPid { break }
                if wpid == -1 && Darwin.errno == EINTR { continue }
                // Unexpected error from waitpid — bail with a non-zero code.
                Darwin._exit(1)
            }

            // Decode wait status using sys/wait.h formulas:
            //   WIFEXITED(s)  ↔  (s & 0x7f) == 0
            //   WEXITSTATUS(s)↔  (s >> 8) & 0xff
            //   WIFSIGNALED(s)↔  (s & 0x7f) != 0 && (s & 0x7f) != 0x7f
            //   WTERMSIG(s)   ↔  s & 0x7f
            let termSig = status & 0x7f
            let exitCode = (status >> 8) & 0xff
            let exited   = termSig == 0
            let signaled = termSig != 0 && termSig != 0x7f

            if exited {
                Darwin._exit(exitCode)
            } else if signaled {
                // Standard shell convention: signal-death → 128 + signal.
                Darwin._exit(128 + termSig)
            } else {
                Darwin._exit(1)
            }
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
