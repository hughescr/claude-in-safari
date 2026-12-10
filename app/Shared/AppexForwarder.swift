import Foundation
import Darwin
import os.log

// MARK: - AppexForwarder
//
// What the appex does with each fragment the extension posts (hop 2 → hop 3),
// factored out of `SafariWebExtensionHandler` so it is unit-tested in the
// wired suite against a real `IPCMailbox`.
//
// The appex never opens the payload and never reassembles: it routes each
// fragment by its `mcpUuid` and writes it UNCHANGED (one transient
// connection per fragment) to `<mcpUuid>.sock`, or — for the undirected
// sentinel carried by the extension's startup hello and heartbeats — to
// every MCP session's mailbox.

public enum AppexForwarder {

    /// Outcome of forwarding one directed fragment.
    public enum Result: Equatable {
        /// Written to the session's mailbox.
        case delivered
        /// The session is gone (its socket file is missing): dropped. The
        /// extension is still acked OK, exactly as before fragments — no one
        /// is waiting for that session's traffic.
        case peerGone
        /// A real failure the extension must hear about.
        case failed(code: MailboxErrorCode, message: String)
    }

    /// Pauses between connect attempts while the session's socket file exists
    /// but refuses (`ECONNREFUSED`). XNU also refuses when the listen queue
    /// is full, and every fragment is its own connection, so a burst can
    /// briefly fill it: retry for about 0.3 s before reporting the fragment
    /// undeliverable.
    public static let refusedRetryDelays: [TimeInterval] = [0.01, 0.02, 0.04, 0.08, 0.16]

    /// Whether a fragment is undirected (broadcast to every session).
    public static func isUndirected(_ fragment: Fragment) -> Bool {
        fragment.mcpUuid == FragmentLimits.undirectedMcpUuid
    }

    /// True iff a socket file is present at `url` (never follows a link).
    static func socketFileExists(_ url: URL) -> Bool {
        var st = stat()
        return lstat(url.path, &st) == 0 && (st.st_mode & S_IFMT) == S_IFSOCK
    }

    /// Connect a client to `socketURL`. A missing socket file is `.peerGone`;
    /// a socket that exists but refuses is retried after each of
    /// `retryDelays` (via `sleep`), and is an error if it still refuses while
    /// the file is there (a full listen queue or a session that stopped
    /// accepting): the extension must not believe such a fragment arrived.
    private static func connectRetryingRefusal(
        _ client: MailboxClient,
        socketURL: URL,
        fragment: Fragment,
        retryDelays: [TimeInterval],
        sleep: (TimeInterval) -> Void,
        logger: Logger
    ) -> Result? {
        var delays = retryDelays[...]
        while true {
            do {
                try client.connect()
                return nil
            } catch MailboxClientError.connectFailed(let e) where e == ENOENT {
                logger.error("Mailbox gone for mcpUuid=\(fragment.mcpUuid, privacy: .public) (no socket file); dropping")
                return .peerGone
            } catch MailboxClientError.connectFailed(let e) where e == ECONNREFUSED {
                guard socketFileExists(socketURL) else {
                    logger.error("Mailbox gone for mcpUuid=\(fragment.mcpUuid, privacy: .public) (socket removed); dropping")
                    return .peerGone
                }
                guard let delay = delays.popFirst() else {
                    logger.error("Mailbox for mcpUuid=\(fragment.mcpUuid, privacy: .public) still refusing after \(retryDelays.count, privacy: .public) retries")
                    return .failed(
                        code: .internalError,
                        message: "The MCP session's mailbox refused the connection (its queue is full or it stopped accepting); the fragment was not delivered."
                    )
                }
                sleep(delay)
            } catch {
                logger.error(
                    "Mailbox connect failed for mcpUuid=\(fragment.mcpUuid, privacy: .public): \(String(describing: error), privacy: .public)"
                )
                return .failed(
                    code: .browserUnavailable,
                    message: "MCP Connector.app is not running. Start the app or the MCP server, then try again."
                )
            }
        }
    }

    /// Write one fragment to the session mailbox at `socketURL`.
    /// `retryDelays` / `sleep` are injectable so tests drive the refusal
    /// retry without waiting.
    public static func forward(
        _ fragment: Fragment,
        to socketURL: URL,
        logger: Logger,
        retryDelays: [TimeInterval] = refusedRetryDelays,
        sleep: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) }
    ) -> Result {
        let client = MailboxClient(socketURL: socketURL)
        defer { client.disconnect() }
        if let early = connectRetryingRefusal(
            client, socketURL: socketURL, fragment: fragment, retryDelays: retryDelays, sleep: sleep, logger: logger
        ) {
            return early
        }
        do {
            try client.send(fragment)
        } catch {
            logger.error(
                "Mailbox send failed for mcpUuid=\(fragment.mcpUuid, privacy: .public): \(String(describing: error), privacy: .public)"
            )
            return .failed(code: .browserUnavailable, message: "Failed to send to mailbox: \(error)")
        }
        return .delivered
    }

    /// The per-session mailboxes in `mailboxesDir`: bare `<uuid>.sock` files.
    /// Excludes `worker.accept.sock` (the worker's control rendezvous — a
    /// lifecycle fragment there would make `WorkerSessionManager` log a
    /// malformed session request on every heartbeat) and `*.mcp.sock`
    /// (shim↔worker JSON-RPC channels).
    public static func sessionMailboxes(in mailboxesDir: URL) throws -> [URL] {
        try FileManager.default.contentsOfDirectory(
            at: mailboxesDir,
            includingPropertiesForKeys: nil,
            options: .skipsHiddenFiles
        ).filter {
            $0.pathExtension == "sock"
                && $0.lastPathComponent != MailboxLocation.acceptSocketFileName
                && !$0.lastPathComponent.hasSuffix(".mcp.sock")
        }
    }

    /// Broadcast an undirected fragment to every session mailbox in
    /// `mailboxesDir`. Per-socket failures (a session that exited, leaving a
    /// stale socket file) are logged at debug level and skipped. Returns the
    /// number of mailboxes written.
    ///
    /// This is how the extension's proactive startup hello reaches every MCP
    /// session: each `IPCMailbox` that reassembles it advances its
    /// startup-hello generation and wakes its `waitForStartupHello` waiters.
    @discardableResult
    public static func broadcast(_ fragment: Fragment, mailboxesDir: URL, logger: Logger) -> Int {
        let sockets: [URL]
        do {
            sockets = try sessionMailboxes(in: mailboxesDir)
        } catch {
            logger.debug("broadcast: could not list mailboxes dir: \(String(describing: error), privacy: .public)")
            return 0
        }
        if sockets.isEmpty {
            logger.debug("broadcast: no MCP servers listening — dropping undirected fragment")
            return 0
        }
        var delivered = 0
        for socketURL in sockets {
            let mcpUuid = socketURL.deletingPathExtension().lastPathComponent
            let client = MailboxClient(socketURL: socketURL)
            do {
                try client.connect()
                try client.send(fragment)
                delivered += 1
            } catch {
                logger.debug(
                    "broadcast: skipped \(mcpUuid, privacy: .public): \(String(describing: error), privacy: .public)"
                )
            }
            client.disconnect()
        }
        return delivered
    }
}
