import XCTest
import Darwin
@testable import ClaudeSafariConnector

/// F7(a): a response over the fragment layer's 256 MiB safety ceiling fails
/// THAT request with a JSON-RPC error; the worker↔shim session goes on.
final class TransportCeilingTests: XCTestCase {

    /// Scripted transport: hands out `lines`, then EOF; the first write of a
    /// line containing `refuseMarker` throws `messageTooLarge`.
    private final class ScriptedTransport: MCPTransport {
        private let lock = NSLock()
        private var lines: [Data]
        private let refuseMarker: Data
        private var refused = false
        private(set) var written: [Data] = []
        let wroteTwo: XCTestExpectation

        init(lines: [String], refuseMarker: String, wroteTwo: XCTestExpectation) {
            self.lines = lines.map { Data(($0 + "\n").utf8) }
            self.refuseMarker = Data(refuseMarker.utf8)
            self.wroteTwo = wroteTwo
        }

        func read() throws -> Data {
            lock.withLock { lines.isEmpty ? Data() : lines.removeFirst() }
        }

        func write(_ data: Data) throws {
            let refuse = lock.withLock { () -> Bool in
                guard !refused, data.range(of: refuseMarker) != nil else { return false }
                refused = true
                return true
            }
            if refuse { throw TransportError.messageTooLarge(bytes: 300 * 1024 * 1024) }
            let count = lock.withLock { () -> Int in
                written.append(data)
                return written.count
            }
            if count == 2 { wroteTwo.fulfill() }
        }
    }

    func testOverCeilingResponseBecomesAnErrorForThatIdAndTheSessionContinues() throws {
        let wroteTwo = expectation(description: "two lines written")
        let transport = ScriptedTransport(
            lines: [
                #"{"jsonrpc":"2.0","id":"big","method":"ping"}"#,
                #"{"jsonrpc":"2.0","id":2,"method":"ping"}"#
            ],
            refuseMarker: #""id":"big""#,
            wroteTwo: wroteTwo
        )
        let mailbox = IPCMailbox(socketURL: FileManager.default.temporaryDirectory.appendingPathComponent("csc-tc-unused.sock"))
        let registry = try ToolRegistry(bundle: .main)
        let server = MCPServer(
            registry: registry,
            dispatcher: ToolDispatcher(mailbox: mailbox, registry: registry, mcpUuid: "A1B2C3D4E5F6"),
            transport: transport
        )
        server.onWriteFault = { fault in XCTFail("no write fault expected, got \(fault)") }
        server.run()
        wait(for: [wroteTwo], timeout: 30)   // hang guard only

        let replies = try transport.written.map { try XCTUnwrap(JSONSerialization.jsonObject(with: $0) as? [String: Any]) }
        XCTAssertEqual(replies[0]["id"] as? String, "big")
        let error = try XCTUnwrap(replies[0]["error"] as? [String: Any])
        XCTAssertEqual(error["code"] as? Int, -32603)
        XCTAssertTrue((error["message"] as? String)?.contains("safety ceiling") == true)
        XCTAssertEqual(replies[1]["id"] as? Int, 2)
        XCTAssertNotNil(replies[1]["result"], "the next request is still answered")
    }

    /// `MailboxTransport` refuses an over-ceiling message BEFORE writing any
    /// byte, so the stream stays usable for the next message.
    func testMailboxTransportRefusesOverCeilingWithoutCorruptingTheStream() throws {
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds), 0)
        defer { close(fds[1]) }
        let transport = MailboxTransport(connection: MCPSocketConnection(fd: fds[0]))
        let tooBig = Data(count: FragmentLimits.messageCeilingBytes + 1)
        XCTAssertThrowsError(try transport.write(tooBig)) { error in
            XCTAssertEqual(error as? TransportError, .messageTooLarge(bytes: FragmentLimits.messageCeilingBytes + 1))
        }
        let next = Data("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n".utf8)
        try transport.write(next)
        let received = try MCPSocketFrameIO.readMessage(fd: fds[1], reassembler: FragmentReassembler(channel: .local))
        XCTAssertEqual(received, next)
    }
}
