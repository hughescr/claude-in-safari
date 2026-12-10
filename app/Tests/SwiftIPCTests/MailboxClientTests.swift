import XCTest
import Darwin
import os.log
@testable import ClaudeSafariConnector

/// The appex's sending end (`MailboxClient`, `AppexForwarder`), now in
/// `Shared` and so testable in the wired suite: the lstat refusal of a
/// non-socket, broadcast skipping stale sockets, the `.failed` path when the
/// peer drops mid-write, and the `ECONNREFUSED` retry (F6) that tells a
/// refusing-but-present session apart from a gone one.
final class MailboxClientTests: XCTestCase {

    private let uuid = "A1B2C3D4E5F6"
    private let logger = Logger(subsystem: "com.rungie.claude-in-safari.tests", category: "MailboxClient")
    private let timeouts = ManualMailboxTimeouts()
    private var cleanup: [URL] = []

    override func tearDown() {
        for url in cleanup { try? FileManager.default.removeItem(at: url) }
        cleanup.removeAll()
        super.tearDown()
    }

    private func tempURL(_ suffix: String) -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("csc-mc-\(UUID().uuidString.prefix(8))\(suffix)")
        cleanup.append(url)
        return url
    }

    private func smallFragment() throws -> Fragment {
        try XCTUnwrap(FragmentCodec.split(Data("{\"x\":1}".utf8), id: "f-1", mcpUuid: uuid).first)
    }

    /// A unix socket bound at `url`, listening only when `listening`.
    private func boundSocket(at url: URL, listening: Bool) throws -> Int32 {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(fd, 0)
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let path = url.path
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: path.utf8.count + 1) { _ = strcpy($0, path) }
        }
        let bound = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        XCTAssertEqual(bound, 0, "bind errno \(errno)")
        if listening { XCTAssertEqual(Darwin.listen(fd, 4), 0) }
        return fd
    }

    // MARK: - lstat type guard

    func testRefusesANonSocketFileAtTheSocketPath() throws {
        let url = tempURL(".sock")
        XCTAssertTrue(FileManager.default.createFile(atPath: url.path, contents: Data("planted".utf8)))
        let client = MailboxClient(socketURL: url)
        XCTAssertThrowsError(try client.connect()) { error in
            XCTAssertEqual(error as? MailboxClientError, .connectFailed(errno: EACCES))
        }
        // Forwarding there is a failure the extension hears about, not a silent drop.
        guard case .failed = AppexForwarder.forward(try smallFragment(), to: url, logger: logger, sleep: { _ in }) else {
            return XCTFail("a planted regular file must fail the fragment")
        }
    }

    // MARK: - Broadcast

    func testBroadcastSkipsAStaleSocketAndCountsOnlyLiveMailboxes() async throws {
        let dir = tempURL("-dir")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let live = IPCMailbox(socketURL: dir.appendingPathComponent("A1B2C3D4E5F6.sock"), timeoutScheduler: timeouts.schedule)
        try live.start()
        defer { live.stop() }
        // A stale socket: bound by a session that exited without unlinking it.
        let staleFd = try boundSocket(at: dir.appendingPathComponent("B1B2C3D4E5F6.sock"), listening: false)
        Darwin.close(staleFd)

        let hello = Envelope.hello(Hello(v: 2, id: "boot", kind: "hello", extensionVersion: "1", userAgent: "UA"))
        let fragment = try XCTUnwrap(MailboxFraming.fragments(for: hello).first)
        XCTAssertEqual(AppexForwarder.broadcast(fragment, mailboxesDir: dir, logger: logger), 1)
        await live.waitForTestState { $0.deliveries == 1 }
    }

    func testBroadcastToAnEmptyOrMissingDirectoryDeliversNothing() throws {
        let dir = tempURL("-empty")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let hello = Envelope.hello(Hello(v: 2, id: "boot", kind: "hello", extensionVersion: "1", userAgent: "UA"))
        let fragment = try XCTUnwrap(MailboxFraming.fragments(for: hello).first)
        XCTAssertEqual(AppexForwarder.broadcast(fragment, mailboxesDir: dir, logger: logger), 0)
        XCTAssertEqual(AppexForwarder.broadcast(fragment, mailboxesDir: tempURL("-missing"), logger: logger), 0)
    }

    // MARK: - .failed when the peer drops mid-write

    func testPeerClosingMidWriteFailsTheFragment() throws {
        let url = tempURL(".sock")
        let listenFd = try boundSocket(at: url, listening: true)
        defer { Darwin.close(listenFd) }
        // The "mailbox" accepts and closes without reading, so a frame larger
        // than the socket buffer cannot be written: EPIPE, not a hang (the
        // SO_SNDTIMEO bound is the backstop for a peer that never closes).
        let closed = expectation(description: "peer accepted and closed")
        DispatchQueue.global().async {
            let cfd = Darwin.accept(listenFd, nil, nil)
            if cfd >= 0 { Darwin.close(cfd) }
            closed.fulfill()
        }
        let message = Data(repeating: 0x61, count: 1_000_000)
        let fragment = try XCTUnwrap(
            FragmentCodec.split(message, id: "big", mcpUuid: uuid, sliceBytes: 1_000_000).first
        )
        let result = AppexForwarder.forward(fragment, to: url, logger: logger, sleep: { _ in })
        guard case .failed(let code, _) = result else {
            return XCTFail("expected .failed, got \(result)")
        }
        XCTAssertEqual(code, .browserUnavailable)
        wait(for: [closed], timeout: 30)  // hang guard only
    }

    // MARK: - F6: ECONNREFUSED while the socket file exists

    func testRefusingSocketIsRetriedThenFailedNotAckedAsGone() throws {
        let url = tempURL(".sock")
        // Bound but not listening: connect(2) is refused while the file exists,
        // exactly what a full listen queue looks like to the appex.
        let fd = try boundSocket(at: url, listening: false)
        defer { Darwin.close(fd) }
        var slept: [TimeInterval] = []
        let result = AppexForwarder.forward(try smallFragment(), to: url, logger: logger) { slept.append($0) }
        XCTAssertEqual(slept, AppexForwarder.refusedRetryDelays)
        guard case .failed(let code, let message) = result else {
            return XCTFail("expected .failed, got \(result)")
        }
        XCTAssertEqual(code, .internalError)
        XCTAssertTrue(message.contains("refused"))
    }

    func testRefusalThatClearsWithinTheRetryWindowIsDelivered() async throws {
        let url = tempURL(".sock")
        let fd = try boundSocket(at: url, listening: false)
        defer { Darwin.close(fd) }
        var slept = 0
        let result = AppexForwarder.forward(try smallFragment(), to: url, logger: logger) { _ in
            slept += 1
            if slept == 2 { XCTAssertEqual(Darwin.listen(fd, 4), 0) }   // the queue drains
        }
        XCTAssertEqual(result, .delivered)
        XCTAssertEqual(slept, 2)
    }

    func testSocketRemovedWhileRefusingIsPeerGone() throws {
        let url = tempURL(".sock")
        let fd = try boundSocket(at: url, listening: false)
        defer { Darwin.close(fd) }
        let result = AppexForwarder.forward(try smallFragment(), to: url, logger: logger) { _ in
            try? FileManager.default.removeItem(at: url)   // the session ended
        }
        XCTAssertEqual(result, .peerGone)
    }
}
