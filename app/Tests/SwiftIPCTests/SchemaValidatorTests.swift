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

    /// Documented behaviour: a pattern ICU can't compile fails CLOSED — the
    /// value is rejected rather than the constraint being silently dropped.
    /// Rationale: a `pattern` is a shape/security constraint; admitting input
    /// the author meant to reject is the riskier failure. The snapshot has
    /// zero `pattern` constraints today, so this only governs a hypothetical
    /// future ICU-incompatible pattern; the TS Zod layer remains
    /// authoritative on the round trip.
    func testInvalidPatternFailsClosed() {
        // Unbalanced bracket — invalid ECMA-262 / ICU regex.
        let schema = stringSchema(pattern: "[unclosed")
        let result = SchemaValidator.validate(
            .object(["s": .string("anything")]),
            against: schema
        )
        guard case let .invalid(path, message) = result else {
            XCTFail("expected invalid (fail-closed) for un-compilable pattern, got \(result)")
            return
        }
        XCTAssertEqual(path, "s")
        XCTAssertTrue(message.contains("pattern"),
                      "fail-closed message should mention the pattern, got: \(message)")
    }

    /// A pattern that is VALID ECMA-262 (JS) but UNCOMPILABLE in ICU still
    /// fails closed (rejects), but with a DISTINCT message so it is
    /// diagnosable rather than masquerading as a genuine non-match. `\u{1F600}`
    /// is the ES6 unicode code-point escape (valid JS regex matching 😀); ICU's
    /// `NSRegularExpression` does not accept the `\u{...}` brace form. The
    /// distinct message lets an operator tell "the value didn't match" apart
    /// from "we couldn't honor this pattern dialect."
    func testValidJSInvalidICUPatternEmitsDistinctMessage() {
        let schema = stringSchema(pattern: "\\u{1F600}")
        let result = SchemaValidator.validate(
            .object(["s": .string("😀")]),
            against: schema
        )
        guard case let .invalid(path, message) = result else {
            XCTFail("expected invalid (fail-closed) for ICU-uncompilable pattern, got \(result)")
            return
        }
        XCTAssertEqual(path, "s")
        XCTAssertTrue(message.contains("uncompilable"),
                      "uncompilable-pattern message must be distinct from a genuine non-match, got: \(message)")
        XCTAssertFalse(message == "string does not match pattern",
                       "must NOT reuse the genuine-non-match message for an uncompilable pattern")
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

    // MARK: - oneOf (exactly-one-subschema)
    //
    // Mirrors the snapshot's `form_input.value` overlay:
    // oneOf: [string, number, boolean, string[]]. The instance must validate
    // against EXACTLY ONE subschema — zero matches OR more than one is invalid.

    /// The `form_input.value`-shaped oneOf: string | number | boolean |
    /// string[]. Wrapped under a `value` property so the failure path is
    /// reported at `value`.
    private func valueOneOfSchema() -> JSONValue {
        let valueSchema: JSONValue = .object([
            "oneOf": .array([
                .object(["type": .string("string")]),
                .object(["type": .string("number")]),
                .object(["type": .string("boolean")]),
                .object([
                    "type":  .string("array"),
                    "items": .object(["type": .string("string")])
                ])
            ])
        ])
        return .object([
            "type": .string("object"),
            "properties": .object(["value": valueSchema])
        ])
    }

    func testOneOf_acceptsEachAlternative() {
        let schema = valueOneOfSchema()
        // string
        XCTAssertEqual(
            SchemaValidator.validate(.object(["value": .string("hi")]), against: schema),
            .valid
        )
        // number (both int and double)
        XCTAssertEqual(
            SchemaValidator.validate(.object(["value": .int(42)]), against: schema),
            .valid
        )
        XCTAssertEqual(
            SchemaValidator.validate(.object(["value": .double(3.5)]), against: schema),
            .valid
        )
        // boolean
        XCTAssertEqual(
            SchemaValidator.validate(.object(["value": .bool(true)]), against: schema),
            .valid
        )
        // string[]
        XCTAssertEqual(
            SchemaValidator.validate(
                .object(["value": .array([.string("a"), .string("b")])]),
                against: schema
            ),
            .valid
        )
    }

    /// A value matching NONE of the alternatives (here: null, and an array of
    /// numbers which fails the string-items arm) is rejected.
    func testOneOf_rejectsValueMatchingNoAlternative() {
        let schema = valueOneOfSchema()
        // null matches none of string|number|boolean|string[].
        let nullResult = SchemaValidator.validate(.object(["value": .null]), against: schema)
        guard case let .invalid(path, message) = nullResult else {
            XCTFail("expected invalid for null value, got \(nullResult)")
            return
        }
        XCTAssertEqual(path, "value")
        XCTAssertTrue(message.contains("oneOf"),
                      "message should mention oneOf, got: \(message)")

        // Array of numbers fails the string[] arm (and every other arm).
        let numArrResult = SchemaValidator.validate(
            .object(["value": .array([.int(1), .int(2)])]),
            against: schema
        )
        if case .valid = numArrResult {
            XCTFail("array-of-numbers must not match string[] oneOf arm")
        }
    }

    /// "Exactly one" semantics: a value matching MORE than one subschema is
    /// invalid. `42` matches both `number` and `integer` arms here.
    func testOneOf_rejectsValueMatchingMultipleSubschemas() {
        let schema: JSONValue = .object([
            "type": .string("object"),
            "properties": .object([
                "v": .object([
                    "oneOf": .array([
                        .object(["type": .string("number")]),
                        .object(["type": .string("integer")])
                    ])
                ])
            ])
        ])
        let result = SchemaValidator.validate(.object(["v": .int(42)]), against: schema)
        guard case let .invalid(_, message) = result else {
            XCTFail("expected invalid for value matching >1 subschema, got \(result)")
            return
        }
        XCTAssertTrue(message.contains("more than one"),
                      "message should flag multi-match, got: \(message)")
    }

    /// oneOf nests inside a subschema arm and honors the deeper constraints
    /// (here: the array arm's `items` type and the string arm's `minLength`).
    func testOneOf_honorsNestedConstraintsInsideArms() {
        let schema: JSONValue = .object([
            "type": .string("object"),
            "properties": .object([
                "v": .object([
                    "oneOf": .array([
                        .object([
                            "type":      .string("string"),
                            "minLength": .int(3)
                        ]),
                        .object([
                            "type":  .string("array"),
                            "items": .object(["type": .string("string")])
                        ])
                    ])
                ])
            ])
        ])
        // "ab" fails the string arm (minLength 3) and isn't an array → no
        // arm matches → invalid.
        if case .valid = SchemaValidator.validate(.object(["v": .string("ab")]), against: schema) {
            XCTFail("short string must fail the minLength arm and match no other arm")
        }
        // "abc" satisfies the string arm exactly.
        XCTAssertEqual(
            SchemaValidator.validate(.object(["v": .string("abc")]), against: schema),
            .valid
        )
    }

    /// An EMPTY `oneOf: []` is a degenerate/malformed schema: a strict reading
    /// (exactly one subschema must match) could never be satisfied and would
    /// reject every value. That contradicts the validator's lenient-on-
    /// malformed-schema posture (`default: return true`), so an empty oneOf is
    /// skipped (treated as no constraint) rather than rejecting. Any value —
    /// including one that would fail a populated oneOf, e.g. `null` — validates.
    func testOneOf_emptyArrayIsLenient() {
        let schema: JSONValue = .object([
            "type": .string("object"),
            "properties": .object([
                "v": .object(["oneOf": .array([])])
            ])
        ])
        // A string passes (no constraint applied).
        XCTAssertEqual(
            SchemaValidator.validate(.object(["v": .string("anything")]), against: schema),
            .valid
        )
        // null — which a populated string|number|boolean|string[] oneOf would
        // REJECT — also passes, proving the empty oneOf imposes no constraint.
        XCTAssertEqual(
            SchemaValidator.validate(.object(["v": .null]), against: schema),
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
