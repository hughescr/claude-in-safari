import XCTest
@testable import ClaudeSafariConnector

/// Tests for `MCPServer` line-extraction helper. The full `run()` loop
/// is awkward to drive in a unit test (it reads stdin directly), but the
/// per-chunk line-extraction logic is split out as a static helper so
/// the framing edge-cases — CRLF tolerance, empty lines, partial-line
/// preservation — can be exercised cheaply.
final class MCPServerTests: XCTestCase {

    /// LF-terminated single line is extracted; the trailing newline is
    /// consumed and the buffer is empty after.
    func testExtractLines_singleLF() {
        var buffer = Data("hello\n".utf8)
        let lines = MCPServer.extractLines(buffer: &buffer)
        XCTAssertEqual(lines.count, 1)
        XCTAssertEqual(String(data: lines[0], encoding: .utf8), "hello")
        XCTAssertEqual(buffer.count, 0)
    }

    /// CRLF-terminated single line: the trailing `\r` is trimmed off the
    /// extracted line so JSON parsing isn't tripped by stray bytes.
    func testExtractLines_CRLFIsTrimmed() {
        var buffer = Data("hello\r\n".utf8)
        let lines = MCPServer.extractLines(buffer: &buffer)
        XCTAssertEqual(lines.count, 1)
        XCTAssertEqual(String(data: lines[0], encoding: .utf8), "hello")
        XCTAssertEqual(buffer.count, 0)
    }

    /// Mixed terminators across multiple back-to-back lines all parse
    /// cleanly with the CR trimmed where present.
    func testExtractLines_mixedTerminators() {
        var buffer = Data("alpha\nbeta\r\ngamma\n".utf8)
        let lines = MCPServer.extractLines(buffer: &buffer)
        XCTAssertEqual(lines.count, 3)
        XCTAssertEqual(String(data: lines[0], encoding: .utf8), "alpha")
        XCTAssertEqual(String(data: lines[1], encoding: .utf8), "beta")
        XCTAssertEqual(String(data: lines[2], encoding: .utf8), "gamma")
        XCTAssertEqual(buffer.count, 0)
    }

    /// Empty lines are dropped. (Notifications/heartbeats sometimes get
    /// flushed as a bare `\n` by clients; we don't want to surface those
    /// to the JSON-RPC handler.)
    func testExtractLines_emptyLinesAreSkipped() {
        var buffer = Data("\n\nhello\n".utf8)
        let lines = MCPServer.extractLines(buffer: &buffer)
        XCTAssertEqual(lines.count, 1)
        XCTAssertEqual(String(data: lines[0], encoding: .utf8), "hello")
    }

    /// A partial line (no terminator yet) stays in the buffer for the
    /// next read iteration to complete.
    func testExtractLines_partialLinePreserved() {
        var buffer = Data("hello\npartial".utf8)
        let lines = MCPServer.extractLines(buffer: &buffer)
        XCTAssertEqual(lines.count, 1)
        XCTAssertEqual(String(data: lines[0], encoding: .utf8), "hello")
        XCTAssertEqual(String(data: buffer, encoding: .utf8), "partial")
    }

    /// `maxLineBytes` is set to 16 MiB to match `MailboxFraming.maxFrameBytes`
    /// so the two transports have symmetric defenses. Re-asserting the
    /// constant here is a regression guard — if someone tightens the
    /// cap accidentally the test breaks loudly.
    func testMaxLineBytesIs16MiB() {
        XCTAssertEqual(MCPServer.maxLineBytes, 16 * 1024 * 1024)
    }

    /// A buffer that has lots of bytes but no newline yields zero lines
    /// and leaves the buffer untouched (the run loop's cap then shuts
    /// down the connection if the buffer exceeds maxLineBytes).
    func testExtractLines_noNewlineYieldsNothing() {
        var buffer = Data(repeating: UInt8(ascii: "x"), count: 1024)
        let lines = MCPServer.extractLines(buffer: &buffer)
        XCTAssertEqual(lines.count, 0)
        XCTAssertEqual(buffer.count, 1024)
    }

    // MARK: - flushResidualBuffer (EOF handling)

    /// Review pass #10 — when stdin reaches EOF and the buffer holds a
    /// trailing partial line (bytes never followed by `\n`), the server
    /// must dispatch them as a final message rather than silently dropping.
    /// JSON-RPC stdio is conventionally newline-delimited, but a robust
    /// server flushes the residual instead of losing data.
    func testFlushResidualBuffer_dispatchesTrailingPartialLine() {
        var buffer = Data("partial".utf8)
        var dispatched: [Data] = []
        MCPServer.flushResidualBuffer(&buffer, handle: { dispatched.append($0) })
        XCTAssertEqual(dispatched.count, 1)
        XCTAssertEqual(String(data: dispatched[0], encoding: .utf8), "partial")
        XCTAssertEqual(buffer.count, 0, "buffer should be drained after flush")
    }

    /// Empty buffer at EOF is a no-op — we don't want to fabricate a
    /// `handleLine` call out of zero bytes (the JSON-RPC layer would emit
    /// a spurious `-32700 Parse error`).
    func testFlushResidualBuffer_emptyIsNoOp() {
        var buffer = Data()
        var dispatched: [Data] = []
        MCPServer.flushResidualBuffer(&buffer, handle: { dispatched.append($0) })
        XCTAssertTrue(dispatched.isEmpty)
        XCTAssertEqual(buffer.count, 0)
    }

    /// CRLF tolerance applies at EOF too: a trailing `\r` (no `\n` before
    /// EOF, the producer dropped its terminator) is trimmed before
    /// dispatch so the JSON parser doesn't trip on a stray byte.
    func testFlushResidualBuffer_trimsTrailingCR() {
        var buffer = Data("hello\r".utf8)
        var dispatched: [Data] = []
        MCPServer.flushResidualBuffer(&buffer, handle: { dispatched.append($0) })
        XCTAssertEqual(dispatched.count, 1)
        XCTAssertEqual(String(data: dispatched[0], encoding: .utf8), "hello")
        XCTAssertEqual(buffer.count, 0)
    }

    /// A bare `\r` (no preceding content) trims down to empty after the
    /// CR strip and must NOT be dispatched as a zero-byte line — that
    /// would cause `handleLine` to emit a parse-error response for the
    /// JSON-RPC layer to relay back.
    func testFlushResidualBuffer_bareCRIsNoOp() {
        var buffer = Data("\r".utf8)
        var dispatched: [Data] = []
        MCPServer.flushResidualBuffer(&buffer, handle: { dispatched.append($0) })
        XCTAssertTrue(dispatched.isEmpty)
        XCTAssertEqual(buffer.count, 0)
    }

    // MARK: - buildContentBlocks (image dataUrl detection)

    // Convenience: JSON-encode a JSONValue to a string, matching the real
    // MCPServer.jsonString(from:) implementation (no escaped slashes).
    private func jsonStr(_ value: JSONValue) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        guard let data = try? encoder.encode(value),
              let s = String(data: data, encoding: .utf8) else {
            return "null"
        }
        return s
    }

    /// Happy path: a screenshot result with a `dataUrl: "data:image/png;base64,AAAA"`
    /// field should produce two content blocks — text (metadata sans dataUrl) then
    /// image (correct mimeType + raw base64).
    func testBuildContentBlocks_screenshotProducesTwoBlocks() {
        let result: JSONValue = .object([
            "action":  .string("screenshot"),
            "tabId":   .int(35),
            "imageId": .string("img_abc"),
            "format":  .string("png"),
            "dataUrl": .string("data:image/png;base64,AAAA")
        ])
        let blocks = MCPServer.buildContentBlocks(toolName: "computer", result: result, jsonString: jsonStr)
        XCTAssertEqual(blocks.count, 2,
                       "should produce exactly 2 content blocks for an image result")

        // Block 0: text with metadata (no dataUrl).
        guard case .object(let textBlock) = blocks[0] else {
            return XCTFail("block[0] must be an object")
        }
        XCTAssertEqual(textBlock["type"], .string("text"))
        guard case .string(let metaText) = textBlock["text"] else {
            return XCTFail("block[0].text must be a string")
        }
        // The metadata JSON must NOT contain "dataUrl".
        XCTAssertFalse(metaText.contains("dataUrl"), "metadata block must not contain dataUrl")
        XCTAssertTrue(metaText.contains("screenshot"),  "metadata block should contain action")
        XCTAssertTrue(metaText.contains("35"),           "metadata block should contain tabId")
        XCTAssertTrue(metaText.contains("img_abc"),      "metadata block should contain imageId")
        XCTAssertTrue(metaText.contains("png"),          "metadata block should contain format")

        // Block 1: image block.
        guard case .object(let imgBlock) = blocks[1] else {
            return XCTFail("block[1] must be an object")
        }
        XCTAssertEqual(imgBlock["type"],     .string("image"))
        XCTAssertEqual(imgBlock["data"],     .string("AAAA"))
        XCTAssertEqual(imgBlock["mimeType"], .string("image/png"))
    }

    /// Non-image result (e.g. tabs_context shape) with no dataUrl field
    /// should fall through to a single text block, unchanged.
    func testBuildContentBlocks_noDataUrlProducesSingleTextBlock() {
        let result: JSONValue = .object([
            "tabId": .int(1),
            "url":   .string("https://example.com"),
            "title": .string("Example")
        ])
        let blocks = MCPServer.buildContentBlocks(toolName: "computer", result: result, jsonString: jsonStr)
        XCTAssertEqual(blocks.count, 1)
        guard case .object(let textBlock) = blocks[0] else {
            return XCTFail("block[0] must be an object")
        }
        XCTAssertEqual(textBlock["type"], .string("text"))
        if case .string(let text) = textBlock["text"] {
            XCTAssertTrue(text.contains("example.com"))
        } else {
            XCTFail("block[0].text must be a string")
        }
    }

    /// GIF dataUrl should produce an image block with `mimeType: "image/gif"`.
    func testBuildContentBlocks_gifDataUrl() {
        let result: JSONValue = .object([
            "action":  .string("gif"),
            "dataUrl": .string("data:image/gif;base64,R0lGOD")
        ])
        let blocks = MCPServer.buildContentBlocks(toolName: "computer", result: result, jsonString: jsonStr)
        XCTAssertEqual(blocks.count, 2)
        guard case .object(let imgBlock) = blocks[1] else {
            return XCTFail("block[1] must be an object")
        }
        XCTAssertEqual(imgBlock["mimeType"], .string("image/gif"))
        XCTAssertEqual(imgBlock["data"],     .string("R0lGOD"))
    }

    /// A `dataUrl` value that doesn't match `data:image/...;base64,...` (e.g. plain
    /// text or a non-image data URI) must fall back gracefully to a single text
    /// block — no crash, no image block.
    func testBuildContentBlocks_malformedDataUrlFallsBackToText() {
        let result: JSONValue = .object([
            "dataUrl": .string("not-a-data-url")
        ])
        let blocks = MCPServer.buildContentBlocks(toolName: "computer", result: result, jsonString: jsonStr)
        XCTAssertEqual(blocks.count, 1,
                       "malformed dataUrl must fall back to single text block")
        if case .object(let b) = blocks[0] {
            XCTAssertEqual(b["type"], .string("text"))
        } else {
            XCTFail("block[0] must be an object")
        }
    }

    /// A non-image data URI like `data:application/pdf;base64,...` must NOT produce
    /// an image block — only `data:image/*` URIs are promoted.
    func testBuildContentBlocks_nonImageDataUriFallsBackToText() {
        let result: JSONValue = .object([
            "file":    .string("report"),
            "dataUrl": .string("data:application/pdf;base64,JVBERi0")
        ])
        let blocks = MCPServer.buildContentBlocks(toolName: "computer", result: result, jsonString: jsonStr)
        XCTAssertEqual(blocks.count, 1,
                       "non-image data URI must not produce an image content block")
        if case .object(let b) = blocks[0] {
            XCTAssertEqual(b["type"], .string("text"))
        } else {
            XCTFail("block[0] must be an object")
        }
    }

    // MARK: - serverInfo.version (Fix-up #12)

    /// Fix-up #12: the MCP `initialize` response previously hardcoded
    /// `serverInfo.version = "0.1.0"`. Now it reads from the bundle's
    /// `CFBundleShortVersionString`, which the `Set-Bundle-Version.zsh`
    /// build phase derives from `git describe --tags --dirty` plus a
    /// configuration suffix. Examples:
    ///   - `1.0.0`                       (clean Release at exact tag)
    ///   - `1.0.0-Debug`                 (clean Debug at exact tag)
    ///   - `1.0.0-2-g3a4b5c6-Debug`      (Debug, 2 commits past tag)
    ///   - `1.0.0-2-g3a4b5c6-dirty-Debug` (above, with dirty tree)
    ///   - `0.0.0-unknown`               (no tags AND no git history)
    ///
    /// In the test bundle context `Bundle.main` resolves to the XCTest
    /// host (the .app bundle), so the version we read here matches what
    /// the build phase wrote. The test asserts the value is non-empty
    /// and starts with a dotted-numeric prefix — a regression guard
    /// against accidentally stripping the lookup back to a hardcoded
    /// string. The exact value isn't pinned because the version is
    /// intentionally dynamic now.
    // MARK: - MCP-client argument sanitization

    /// MCP `tools/call` arguments must not be able to set
    /// dispatcher-internal sentinel keys like `_resolveOnly`. These
    /// flags are reserved for Swift-originated `dispatchViaSafari`
    /// calls; if an MCP client could set them they could short-circuit
    /// click-family actions to read-only ref resolution (bounded
    /// damage, but the commit message that introduced the sentinel
    /// promised MCP clients couldn't reach it). Defense at the MCP
    /// boundary keeps the contract honest.
    func testSanitizeMCPArguments_stripsUnderscorePrefixedKeys() {
        let dirty: JSONValue = .object([
            "action":       .string("left_click"),
            "tabId":        .int(1),
            "coordinate":   .array([.int(10), .int(20)]),
            "_resolveOnly": .bool(true),
            "_secret":      .string("nope"),
            "_internal":    .object(["x": .int(1)])
        ])
        let cleaned = MCPServer.sanitizeMCPArguments(dirty)
        guard case .object(let out) = cleaned else {
            XCTFail("expected an object")
            return
        }
        // Underscore-prefixed keys must be gone.
        XCTAssertNil(out["_resolveOnly"], "_resolveOnly must be stripped")
        XCTAssertNil(out["_secret"],      "_secret must be stripped")
        XCTAssertNil(out["_internal"],    "_internal must be stripped")
        // Public fields must survive.
        XCTAssertNotNil(out["action"])
        XCTAssertNotNil(out["tabId"])
        XCTAssertNotNil(out["coordinate"])
    }

    func testSanitizeMCPArguments_passesThroughNonObjects() {
        // Strings, numbers, null all pass through unchanged.
        XCTAssertEqual(MCPServer.sanitizeMCPArguments(.string("x")), .string("x"))
        XCTAssertEqual(MCPServer.sanitizeMCPArguments(.int(42)), .int(42))
        XCTAssertEqual(MCPServer.sanitizeMCPArguments(.null), .null)
        // Arrays of scalars pass through (no underscore keys to strip).
        XCTAssertEqual(MCPServer.sanitizeMCPArguments(.array([.int(1), .int(2)])),
                       .array([.int(1), .int(2)]))
    }

    func testSanitizeMCPArguments_emptyObjectStaysEmpty() {
        XCTAssertEqual(MCPServer.sanitizeMCPArguments(.object([:])), .object([:]))
    }

    /// Recursive descent: a sentinel one level deep MUST be stripped.
    /// Today no nested sentinel exists, but defense in depth protects
    /// against a future contributor adding a tool with nested object
    /// params + an internal sentinel.
    func testSanitizeMCPArguments_recursesIntoNestedObjects() {
        let dirty: JSONValue = .object([
            "action": .string("complex_tool"),
            "options": .object([
                "scope":         .string("page"),
                "_resolveOnly":  .bool(true),       // nested sentinel
                "_secret":       .string("nope"),
                "nested":        .object([
                    "deep":          .int(1),
                    "_evenDeeper":   .string("strip me too")
                ])
            ])
        ])
        let cleaned = MCPServer.sanitizeMCPArguments(dirty)
        guard case .object(let out) = cleaned,
              case .object(let options)? = out["options"] else {
            XCTFail("expected nested object structure to survive sanitization")
            return
        }
        XCTAssertNil(options["_resolveOnly"], "nested _resolveOnly must be stripped")
        XCTAssertNil(options["_secret"], "nested _secret must be stripped")
        XCTAssertNotNil(options["scope"], "public nested fields must survive")
        // Deeper level too.
        guard case .object(let deeper)? = options["nested"] else {
            XCTFail("doubly-nested object missing")
            return
        }
        XCTAssertNotNil(deeper["deep"])
        XCTAssertNil(deeper["_evenDeeper"], "doubly-nested sentinel must be stripped")
    }

    /// Sentinels nested inside arrays-of-objects must also be stripped.
    /// MCP allows tools to accept arrays of records (e.g. `batch`,
    /// `form_input`); a sentinel inside one of those records would
    /// otherwise slip through.
    func testSanitizeMCPArguments_recursesIntoArraysOfObjects() {
        let dirty: JSONValue = .object([
            "fields": .array([
                .object([
                    "name":         .string("email"),
                    "value":        .string("user@example.com"),
                    "_resolveOnly": .bool(true)  // sentinel inside array element
                ]),
                .object([
                    "name":   .string("password"),
                    "value":  .string("secret"),
                    "_skip":  .bool(false)
                ])
            ])
        ])
        let cleaned = MCPServer.sanitizeMCPArguments(dirty)
        guard case .object(let out) = cleaned,
              case .array(let arr)? = out["fields"],
              arr.count == 2 else {
            XCTFail("expected the fields array to survive with both elements")
            return
        }
        for (i, element) in arr.enumerated() {
            guard case .object(let dict) = element else {
                XCTFail("array element \(i) lost object identity")
                return
            }
            XCTAssertNil(dict["_resolveOnly"], "array element \(i) must have sentinels stripped")
            XCTAssertNil(dict["_skip"], "array element \(i) must have sentinels stripped")
            XCTAssertNotNil(dict["name"], "public fields must survive")
            XCTAssertNotNil(dict["value"], "public fields must survive")
        }
    }

    func testServerInfoVersionFromBundle() {
        let v = MCPServer.serverInfoVersion
        XCTAssertFalse(v.isEmpty,
                       "serverInfo.version must not be empty — even the 0.0.0 fallback is non-empty")
        // Accept the git-describe shape the build script produces:
        //   <semver>(-<commits>-g<hash>)?(-dirty)?(-<config>|-unknown)?
        // The leading dotted-numeric component is mandatory; the rest
        // are optional suffixes contributed by `git describe --dirty`
        // and the build configuration.
        let pattern = #"^[0-9]+(\.[0-9]+)*(-[0-9]+-g[0-9a-f]+)?(-dirty)?(-[A-Za-z]+)?$"#
        let range = v.range(of: pattern, options: .regularExpression)
        XCTAssertNotNil(range, "expected git-describe-shaped version, got \(v)")
    }
}
