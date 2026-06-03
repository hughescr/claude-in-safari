import Foundation
import Darwin
import os.log

// MARK: - MCPTransport — the read/write seam under MCPServer
//
// `MCPServer` historically read newline-delimited JSON-RPC straight off
// `FileHandle.standardInput` and wrote responses straight to fd 1 via
// `Darwin.write(1,…)`. The SMAppService-worker / stdio-shim refactor
// (docs/TCC_RESPONSIBILITY.md §4, plan §6) needs the SAME `MCPServer` to run
// over an App-Group socket inside the demand-launched worker. We introduce this
// transport seam so `MCPServer` is agnostic to whether its bytes come from
// real stdio (the hermetic `--mcp-stdio` smoke seam) or a per-session
// `<mcpUuid>.mcp.sock` channel (the worker).
//
// ## Byte-chunk contract (NOT line framing)
//
// `MCPServer.run()` owns the newline-splitting buffer (`extractLines` /
// `flushResidualBuffer`). The transport is therefore a raw byte-chunk source:
//
//   - `read()` blocks and returns the next chunk of bytes. An EMPTY `Data`
//     means EOF (mirroring `FileHandle.availableData`), which drives
//     `MCPServer`'s existing EOF teardown path. The framing/overflow guards
//     in `MCPServer` are untouched.
//   - `write(_:)` takes already-serialized, already-`\n`-terminated line
//     bytes (exactly what `emit()` produced). `MCPServer`'s `writeQueue`
//     serializes callers, so implementations need not re-serialize.
//
// ## Fatal vs. per-session fault (plan §6 / G5)
//
// The old `emit()` called `MCPServerCleanup.cleanupNow()` + `Darwin.exit(1)`
// on a stdout write fault — correct for a process that IS the single MCP
// session, fatal for the worker multiplexing N sessions. The transport
// carries that decision: `StdioTransport.write` throws `.writeFailed`/`.closed`
// and the single-session host (the `--mcp-stdio` seam) translates that to
// cleanup+exit; `MailboxTransport.write` throws `.closed` and the worker
// translates that to PER-SESSION teardown only (close that session's sockets,
// end its `MCPServer.run()` loop), leaving the worker process alive.

/// Byte-chunk transport under `MCPServer`. Implementations block in `read()`
/// and serialize their own writes are NOT required to (the server's
/// `writeQueue` already serializes callers of `write`).
protocol MCPTransport: AnyObject {
    /// Block until at least one byte is readable; return that chunk. An empty
    /// `Data` signals EOF (clean teardown). Throws on a hard transport fault.
    func read() throws -> Data

    /// Write already-framed (newline-terminated) line bytes. Throws on a
    /// transport fault; the host decides fatal-vs-per-session from the error.
    func write(_ data: Data) throws
}

/// Transport-level faults. The host maps these to either process exit
/// (single-session stdio) or per-session teardown (the worker).
enum TransportError: Error, Equatable {
    /// A write failed with the carried `errno` (stdio path: fatal).
    case writeFailed(errno: Int32)
    /// The peer closed mid-stream (socket path: per-session teardown).
    case closed
}

// MARK: - StdioTransport (real stdin/stdout — preserves prior behavior)

/// Reads from `FileHandle.standardInput`, writes to fd 1. Byte-for-byte the
/// prior `MCPServer` I/O behavior, EXCEPT it THROWS `TransportError` on a
/// write fault instead of calling `MCPServerCleanup.cleanupNow()` + `exit(1)`
/// directly — the single-session host now owns that translation so the
/// fatal-vs-per-session policy lives in one place.
final class StdioTransport: MCPTransport {
    private let stdin = FileHandle.standardInput

    func read() throws -> Data {
        // `availableData` blocks until ≥1 byte is readable, or returns empty
        // on EOF — exactly the contract `MCPServer.run()` already expects.
        stdin.availableData
    }

    func write(_ data: Data) throws {
        try data.withUnsafeBytes { (ptr: UnsafeRawBufferPointer) in
            guard let base = ptr.baseAddress else { return }
            var written = 0
            while written < data.count {
                let n = Darwin.write(1, base.advanced(by: written), data.count - written)
                if n < 0 {
                    if errno == EINTR { continue }
                    throw TransportError.writeFailed(errno: errno)
                }
                if n == 0 {
                    throw TransportError.closed
                }
                written += n
            }
        }
    }
}

// MARK: - MailboxTransport (per-session <mcpUuid>.mcp.sock)

/// Wraps a per-session `MCPSocketConnection` (the worker side of a
/// `<mcpUuid>.mcp.sock` channel) so `MCPServer` can run inside the
/// demand-launched worker. Each accepted shim session gets ONE `MailboxTransport` + one
/// `MCPServer`.
///
/// Framing: the shim forwards each MCP JSON-RPC line as one length-prefixed
/// frame body; the worker forwards each response line back the same way.
/// `read()` therefore returns one frame body per call, with a trailing `\n`
/// appended so `MCPServer`'s `extractLines` peels it as a complete line. On a
/// clean peer EOF (`MCPSocketChannelError.closed`) `read()` returns empty
/// `Data`, driving `MCPServer`'s EOF teardown (which ends this session's
/// `run()` loop). `write()` sends the response line bytes verbatim as one
/// frame (the trailing `\n` rides along; the shim writes it to fd 1, which is
/// correct MCP stdio).
final class MailboxTransport: MCPTransport {
    private let connection: MCPSocketConnection
    private let logger: Logger

    init(connection: MCPSocketConnection,
         logger: Logger = Logger(subsystem: "com.rungie.claude-in-safari",
                                 category: "MailboxTransport")) {
        self.connection = connection
        self.logger = logger
    }

    func read() throws -> Data {
        do {
            var body = try connection.receive()
            // Re-add the line delimiter the shim stripped/never added so
            // MCPServer's extractLines sees a complete line. A bare frame
            // body with no newline would otherwise sit in the residual
            // buffer until the next frame.
            if body.last != 0x0A {
                body.append(0x0A)
            }
            return body
        } catch MCPSocketChannelError.closed {
            // Clean EOF → empty Data drives MCPServer's EOF teardown.
            return Data()
        } catch MCPSocketChannelError.frameTooLarge {
            // Treat an oversized frame like a stdin overflow on this session:
            // surface as EOF so the session's run() loop unwinds cleanly
            // rather than killing the worker.
            logger.error("MailboxTransport: oversized frame; ending session")
            return Data()
        }
    }

    func write(_ data: Data) throws {
        do {
            try connection.send(data)
        } catch MCPSocketChannelError.closed {
            // Per-session teardown signal — the worker translates this to
            // closing THIS session only, never a process exit.
            throw TransportError.closed
        } catch let MCPSocketChannelError.io(e) {
            throw TransportError.writeFailed(errno: e)
        }
    }
}
