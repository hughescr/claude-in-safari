import XCTest
@testable import ClaudeSafariConnector

/// Unit tests for the minimal JSON-Schema validator wired into
/// `MCPServer.handleToolsCall`.
final class SchemaValidatorTests: XCTestCase {

    // MARK: - Helpers

    /// Build a minimal `type: object` schema with `properties` + optional
    /// `required` from concise inline literals.
    private func objectSchema(
        properties: [String: JSONValue] = [:],
        required: [String] = []
    ) -> JSONValue {
        .object([
            "type": .string("object"),
            "properties": .object(properties),
            "required": .array(required.map { .string($0) })
        ])
    }

    // MARK: - Required

    func testRequiredFieldMissingFails() {
        let schema = objectSchema(
            properties: [
                "url": .object(["type": .string("string")]),
                "tabId": .object(["type": .string("number")])
            ],
            required: ["url", "tabId"]
        )
        let result = SchemaValidator.validate(.object([:]), against: schema)
        guard case let .invalid(path, message) = result else {
            XCTFail("expected invalid, got \(result)")
            return
        }
        // "url" is checked first because it appears first in `required`.
        XCTAssertEqual(path, "url")
        XCTAssertTrue(message.contains("required"))
        XCTAssertTrue(message.contains("'url'"))
    }

    func testRequiredFieldsPresentValidates() {
        let schema = objectSchema(
            properties: [
                "url": .object(["type": .string("string")]),
                "tabId": .object(["type": .string("number")])
            ],
            required: ["url", "tabId"]
        )
        let instance: JSONValue = .object([
            "url": .string("https://example.com"),
            "tabId": .int(42)
        ])
        XCTAssertEqual(SchemaValidator.validate(instance, against: schema), .valid)
    }

    // MARK: - Type checks

    func testWrongTypeFails() {
        let schema = objectSchema(
            properties: [
                "url": .object(["type": .string("string")]),
                "tabId": .object(["type": .string("number")])
            ],
            required: ["url", "tabId"]
        )
        let instance: JSONValue = .object([
            "url": .string("https://example.com"),
            "tabId": .string("not-a-number")
        ])
        let result = SchemaValidator.validate(instance, against: schema)
        guard case let .invalid(path, message) = result else {
            XCTFail("expected invalid, got \(result)")
            return
        }
        XCTAssertEqual(path, "tabId")
        XCTAssertTrue(message.contains("number"))
        XCTAssertTrue(message.contains("string"))
    }

    func testIntegerAcceptsIntAndIntegralDouble() {
        let schema: JSONValue = .object([
            "type": .string("object"),
            "properties": .object([
                "n": .object(["type": .string("integer")])
            ])
        ])
        XCTAssertEqual(
            SchemaValidator.validate(.object(["n": .int(7)]), against: schema),
            .valid
        )
        XCTAssertEqual(
            SchemaValidator.validate(.object(["n": .double(7.0)]), against: schema),
            .valid
        )
        if case .valid = SchemaValidator.validate(
            .object(["n": .double(7.5)]),
            against: schema
        ) {
            XCTFail("expected invalid for 7.5 against integer schema")
        }
    }

    func testTypeArrayUnion() {
        let schema: JSONValue = .object([
            "type": .string("object"),
            "properties": .object([
                "v": .object(["type": .array([.string("boolean"), .string("number")])])
            ])
        ])
        XCTAssertEqual(
            SchemaValidator.validate(.object(["v": .bool(true)]), against: schema),
            .valid
        )
        XCTAssertEqual(
            SchemaValidator.validate(.object(["v": .int(7)]), against: schema),
            .valid
        )
        if case .valid = SchemaValidator.validate(
            .object(["v": .string("nope")]),
            against: schema
        ) {
            XCTFail("expected invalid for string against (boolean|number)")
        }
    }

    // MARK: - Nested

    func testItemsRecursesIntoArray() {
        let schema: JSONValue = .object([
            "type": .string("object"),
            "properties": .object([
                "actions": .object([
                    "type": .string("array"),
                    "items": .object([
                        "type": .string("object"),
                        "required": .array([.string("name")]),
                        "properties": .object([
                            "name": .object(["type": .string("string")])
                        ])
                    ])
                ])
            ])
        ])
        let bad: JSONValue = .object([
            "actions": .array([.object(["wrongKey": .string("x")])])
        ])
        guard case let .invalid(path, _) = SchemaValidator.validate(bad, against: schema) else {
            XCTFail("expected invalid for missing nested 'name'")
            return
        }
        XCTAssertEqual(path, "actions[0].name")
    }

    func testEnumRejectsOutOfSet() {
        let schema: JSONValue = .object([
            "type": .string("object"),
            "properties": .object([
                "filter": .object([
                    "type": .string("string"),
                    "enum": .array([.string("interactive"), .string("all")])
                ])
            ])
        ])
        let result = SchemaValidator.validate(
            .object(["filter": .string("nope")]),
            against: schema
        )
        guard case .invalid = result else {
            XCTFail("expected invalid for value not in enum")
            return
        }
    }

    // MARK: - Numeric bounds: minimum / maximum

    /// Build a schema with a single number-typed property that has
    /// optional `minimum`/`maximum` bounds.
    private func numberBoundSchema(
        property: String = "n",
        type: String = "number",
        minimum: Int64? = nil,
        maximum: Int64? = nil
    ) -> JSONValue {
        var prop: [String: JSONValue] = ["type": .string(type)]
        if let m = minimum { prop["minimum"] = .int(m) }
        if let m = maximum { prop["maximum"] = .int(m) }
        return .object([
            "type": .string("object"),
            "properties": .object([property: .object(prop)])
        ])
    }

    func testMinimumRejectedBelowBound() {
        // `repeat: 0` against `minimum: 1`.
        let schema = numberBoundSchema(property: "repeat", minimum: 1, maximum: 100)
        let result = SchemaValidator.validate(
            .object(["repeat": .int(0)]),
            against: schema
        )
        guard case let .invalid(path, message) = result else {
            XCTFail("expected invalid for repeat=0 below minimum=1, got \(result)")
            return
        }
        XCTAssertEqual(path, "repeat")
        XCTAssertTrue(message.contains("minimum"))
        XCTAssertTrue(message.contains("out of range"))
    }

    func testMaximumRejectedAboveBound() {
        // `repeat: 101` against `maximum: 100`.
        let schema = numberBoundSchema(property: "repeat", minimum: 1, maximum: 100)
        let result = SchemaValidator.validate(
            .object(["repeat": .int(101)]),
            against: schema
        )
        guard case let .invalid(path, message) = result else {
            XCTFail("expected invalid for repeat=101 above maximum=100, got \(result)")
            return
        }
        XCTAssertEqual(path, "repeat")
        XCTAssertTrue(message.contains("maximum"))
        XCTAssertTrue(message.contains("out of range"))
    }

    func testMinimumAcceptedAtBoundary() {
        let schema = numberBoundSchema(property: "repeat", minimum: 1, maximum: 100)
        XCTAssertEqual(
            SchemaValidator.validate(.object(["repeat": .int(1)]), against: schema),
            .valid
        )
    }

    func testMaximumAcceptedAtBoundary() {
        let schema = numberBoundSchema(property: "repeat", minimum: 1, maximum: 100)
        XCTAssertEqual(
            SchemaValidator.validate(.object(["repeat": .int(100)]), against: schema),
            .valid
        )
    }

    func testNumericBoundsAcceptDoubleValues() {
        // `duration: 10.0` against `maximum: 10` (double-typed input).
        let schema = numberBoundSchema(property: "duration", minimum: 0, maximum: 10)
        XCTAssertEqual(
            SchemaValidator.validate(.object(["duration": .double(10.0)]), against: schema),
            .valid
        )
        // `duration: 10.5` exceeds maximum: 10 — out of range.
        if case .valid = SchemaValidator.validate(
            .object(["duration": .double(10.5)]),
            against: schema
        ) {
            XCTFail("expected invalid for duration=10.5 above maximum=10")
        }
    }

    // MARK: - Array length: minItems / maxItems

    private func arraySchema(
        minItems: Int64? = nil,
        maxItems: Int64? = nil,
        items: JSONValue? = nil
    ) -> JSONValue {
        var schema: [String: JSONValue] = ["type": .string("array")]
        if let m = minItems { schema["minItems"] = .int(m) }
        if let m = maxItems { schema["maxItems"] = .int(m) }
        if let items = items { schema["items"] = items }
        return .object([
            "type": .string("object"),
            "properties": .object(["coordinate": .object(schema)])
        ])
    }

    func testMinItemsRejectedBelowBound() {
        // Mirrors `coordinate` schema with minItems: 2.
        let schema = arraySchema(minItems: 2, maxItems: 2)
        let result = SchemaValidator.validate(
            .object(["coordinate": .array([.int(100)])]),
            against: schema
        )
        guard case let .invalid(path, message) = result else {
            XCTFail("expected invalid for 1-element array below minItems=2")
            return
        }
        XCTAssertEqual(path, "coordinate")
        XCTAssertTrue(message.contains("minItems"))
    }

    func testMaxItemsRejectedAboveBound() {
        let schema = arraySchema(minItems: 2, maxItems: 2)
        let result = SchemaValidator.validate(
            .object(["coordinate": .array([.int(1), .int(2), .int(3)])]),
            against: schema
        )
        guard case let .invalid(path, message) = result else {
            XCTFail("expected invalid for 3-element array above maxItems=2")
            return
        }
        XCTAssertEqual(path, "coordinate")
        XCTAssertTrue(message.contains("maxItems"))
    }

    func testItemBoundsAcceptedAtBoundaries() {
        let schema = arraySchema(minItems: 2, maxItems: 2)
        XCTAssertEqual(
            SchemaValidator.validate(
                .object(["coordinate": .array([.int(100), .int(200)])]),
                against: schema
            ),
            .valid
        )
        // `region` schema with minItems/maxItems: 4.
        let regionSchema = arraySchema(minItems: 4, maxItems: 4)
        XCTAssertEqual(
            SchemaValidator.validate(
                .object(["coordinate": .array([.int(0), .int(0), .int(100), .int(100)])]),
                against: regionSchema
            ),
            .valid
        )
    }

    // MARK: - String constraints: pattern / minLength / maxLength

    private func stringSchema(
        pattern: String? = nil,
        minLength: Int64? = nil,
        maxLength: Int64? = nil
    ) -> JSONValue {
        var prop: [String: JSONValue] = ["type": .string("string")]
        if let p = pattern { prop["pattern"] = .string(p) }
        if let m = minLength { prop["minLength"] = .int(m) }
        if let m = maxLength { prop["maxLength"] = .int(m) }
        return .object([
            "type": .string("object"),
            "properties": .object(["s": .object(prop)])
        ])
    }

    func testPatternRejectsNonMatching() {
        // Hex-only.
        let schema = stringSchema(pattern: "^[0-9a-f]+$")
        let result = SchemaValidator.validate(
            .object(["s": .string("HELLO")]),
            against: schema
        )
        guard case let .invalid(path, message) = result else {
            XCTFail("expected invalid for non-matching pattern")
            return
        }
        XCTAssertEqual(path, "s")
        XCTAssertTrue(message.contains("pattern"))
    }

    func testPatternAcceptsMatching() {
        let schema = stringSchema(pattern: "^[0-9a-f]+$")
        XCTAssertEqual(
            SchemaValidator.validate(.object(["s": .string("deadbeef")]), against: schema),
            .valid
        )
    }

    /// Documented behaviour: invalid regex syntax in a schema is treated
    /// as fail-open (no constraint applied). Rationale: a malformed
    /// schema is the schema's bug, not the input's; failing closed would
    /// brick every request to the affected tool. The TS Zod layer
    /// re-validates on the round trip, so any genuinely-bad input
    /// still gets rejected.
    func testInvalidPatternFailsOpen() {
        // Unbalanced bracket — invalid ECMA-262 / ICU regex.
        let schema = stringSchema(pattern: "[unclosed")
        XCTAssertEqual(
            SchemaValidator.validate(.object(["s": .string("anything")]), against: schema),
            .valid
        )
    }

    func testStringLengthBounds() {
        let schema = stringSchema(minLength: 3, maxLength: 5)
        // Below min.
        if case .valid = SchemaValidator.validate(
            .object(["s": .string("ab")]),
            against: schema
        ) {
            XCTFail("expected invalid for length 2 below minLength=3")
        }
        // Above max.
        if case .valid = SchemaValidator.validate(
            .object(["s": .string("abcdef")]),
            against: schema
        ) {
            XCTFail("expected invalid for length 6 above maxLength=5")
        }
        // At boundaries.
        XCTAssertEqual(
            SchemaValidator.validate(.object(["s": .string("abc")]), against: schema),
            .valid
        )
        XCTAssertEqual(
            SchemaValidator.validate(.object(["s": .string("abcde")]), against: schema),
            .valid
        )
    }

    // MARK: - Recursion depth cap

    /// Build deeply-nested object schema + matching instance of given
    /// depth iteratively (no recursion on the test side — we don't want
    /// to blow the test runner's stack while testing the validator's
    /// stack guard).
    private func buildNestedObject(depth: Int) -> (schema: JSONValue, instance: JSONValue) {
        // Each level: { "type": "object", "properties": { "x": <next> } }
        // Instance: { "x": { "x": ... } }
        var schema: JSONValue = .object(["type": .string("object")])
        var instance: JSONValue = .object([:])
        for _ in 0..<depth {
            schema = .object([
                "type": .string("object"),
                "properties": .object(["x": schema])
            ])
            instance = .object(["x": instance])
        }
        return (schema, instance)
    }

    func testRecursionDepthCapRejectsDeeplyNestedInput() {
        // Build well past `SchemaValidator.maxDepth`. We don't recurse
        // on the build side, so this won't crash even if the validator's
        // guard were broken.
        let (schema, instance) = buildNestedObject(depth: SchemaValidator.maxDepth + 50)
        let result = SchemaValidator.validate(instance, against: schema)
        guard case let .invalid(_, message) = result else {
            XCTFail("expected invalid for deeply-nested input, got \(result)")
            return
        }
        XCTAssertTrue(
            message.contains("depth exceeded"),
            "expected depth-exceeded message, got: \(message)"
        )
    }

    func testRecursionWithinDepthCapValidates() {
        // Stay comfortably under the cap.
        let (schema, instance) = buildNestedObject(depth: 10)
        XCTAssertEqual(
            SchemaValidator.validate(instance, against: schema),
            .valid
        )
    }

    func testRecursionDepthCapAlsoTriggersOnArrays() {
        // Arrays-of-arrays of length 1, deeper than the cap.
        var schema: JSONValue = .object(["type": .string("number")])
        var instance: JSONValue = .int(1)
        for _ in 0..<(SchemaValidator.maxDepth + 50) {
            schema = .object([
                "type": .string("array"),
                "items": schema
            ])
            instance = .array([instance])
        }
        let result = SchemaValidator.validate(instance, against: schema)
        guard case let .invalid(_, message) = result else {
            XCTFail("expected invalid for deeply-nested array, got \(result)")
            return
        }
        XCTAssertTrue(
            message.contains("depth exceeded"),
            "expected depth-exceeded message, got: \(message)"
        )
    }

    // MARK: - Lenient fallback

    func testNonObjectSchemaReturnsValid() {
        // If the schema isn't a JSON object, we have nothing to enforce.
        XCTAssertEqual(
            SchemaValidator.validate(.string("anything"), against: .null),
            .valid
        )
    }
}
