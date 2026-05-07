import Foundation

/// Minimal JSON-Schema validator for the subset of schema features the
/// MCP tool snapshots actually use.
///
/// Why not pull in a full JSON-Schema library?
///   - All 20 tool schemas in `tool-schemas.snapshot.json` are
///     `type: "object"` with `required` + per-property `type` (and
///     occasional `enum`/`items`/range constraints). A few hundred
///     lines covers them.
///   - Adding a SwiftPM dependency means touching `project.yml`, which
///     is sister-agent territory.
///   - Defense in depth: the TS handlers already validate via Zod after
///     the round-trip, but rejecting obvious garbage on the Swift side
///     spares us a mailbox round-trip and gives MCP clients a JSON-RPC
///     `-32602 Invalid params` response with a clear message naming the
///     offending field.
///
/// Supported keywords:
///   - `type`: a single string or an array of strings; matches the
///     JSON-Schema basic types `"object"`, `"array"`, `"string"`,
///     `"number"`, `"integer"`, `"boolean"`, `"null"`.
///   - `required`: array of property names whose absence is an error.
///   - `properties`: object whose values are nested schemas; recurses.
///   - `items`: schema applied to each element of an array.
///   - `enum`: array of allowed JSON values.
///   - `minimum` / `maximum`: numeric bounds (inclusive). Apply to
///     `number` and `integer` instances.
///   - `minItems` / `maxItems`: array length bounds (inclusive).
///   - `minLength` / `maxLength`: string length bounds (inclusive,
///     measured in Swift `String.count` / Unicode grapheme clusters —
///     close enough for adversarial-input rejection).
///   - `pattern`: ECMA-262-ish regex, evaluated via
///     `NSRegularExpression`. Invalid patterns fail-open (treated as
///     no constraint) so a malformed snapshot can't brick the server;
///     see `evaluatePattern`.
///
/// Unsupported keywords (`anyOf`, `allOf`, `format`, `$ref`, etc.) are
/// silently ignored. The TS Zod schemas validate the full shape on the
/// round trip; the Swift side is just a fast reject of obviously-
/// malformed input before we burn IPC bandwidth.
///
/// Adversarial-input safety: validation is recursive (object
/// properties, array items). A hard depth cap (`maxDepth`) prevents
/// stack exhaustion on pathologically nested input — the validator
/// returns `.invalid` with the path that tripped the cap rather than
/// crashing.
enum SchemaValidator {

    /// Hard cap on validation recursion depth. JSON-Schema in our
    /// snapshot nests at most a handful of levels deep (e.g.
    /// `actions[].input` is a single nested object); 64 leaves a wide
    /// safety margin while preventing stack overflow on adversarial
    /// input crafted to blow the call stack.
    static let maxDepth: Int = 64

    /// Result of validating an instance against a schema.
    enum ValidationResult: Equatable {
        case valid
        /// Path is dot/bracket-joined for error messages, e.g.
        /// `"actions[0].url"`. `message` is human-readable.
        case invalid(path: String, message: String)

        var isValid: Bool {
            if case .valid = self { return true }
            return false
        }
    }

    /// Validate `instance` against `schema`. Returns `.valid` or the
    /// first failure encountered (depth-first, properties in declared
    /// iteration order).
    static func validate(_ instance: JSONValue, against schema: JSONValue) -> ValidationResult {
        validate(instance, against: schema, atPath: "", depth: 0)
    }

    // MARK: - Implementation

    private static func validate(
        _ instance: JSONValue,
        against schema: JSONValue,
        atPath path: String,
        depth: Int
    ) -> ValidationResult {
        // Depth guard ---------------------------------------------------
        if depth > maxDepth {
            return .invalid(
                path: path.isEmpty ? "<root>" : path,
                message: "schema validation depth exceeded (\(maxDepth))"
            )
        }

        guard case let .object(s) = schema else {
            // Schema isn't an object — treat as "no constraints".
            return .valid
        }

        // type ----------------------------------------------------------
        if let typeNode = s["type"] {
            if !typeMatches(instance, typeNode: typeNode) {
                let expected = describeTypeNode(typeNode)
                let actual = describeType(instance)
                return .invalid(
                    path: path.isEmpty ? "<root>" : path,
                    message: "expected type \(expected), got \(actual)"
                )
            }
        }

        // enum ----------------------------------------------------------
        if case let .array(allowed)? = s["enum"] {
            if !allowed.contains(where: { $0 == instance }) {
                return .invalid(
                    path: path.isEmpty ? "<root>" : path,
                    message: "value not in enum"
                )
            }
        }

        // number bounds: minimum / maximum ------------------------------
        if let asDouble = numericValue(instance) {
            if let minimum = numericValue(s["minimum"]), asDouble < minimum {
                return .invalid(
                    path: path.isEmpty ? "<root>" : path,
                    message: "value \(formatNumber(asDouble)) below minimum \(formatNumber(minimum)) (out of range)"
                )
            }
            if let maximum = numericValue(s["maximum"]), asDouble > maximum {
                return .invalid(
                    path: path.isEmpty ? "<root>" : path,
                    message: "value \(formatNumber(asDouble)) above maximum \(formatNumber(maximum)) (out of range)"
                )
            }
        }

        // string bounds + pattern --------------------------------------
        if case let .string(str) = instance {
            if case let .int(minLen)? = s["minLength"], str.count < Int(minLen) {
                return .invalid(
                    path: path.isEmpty ? "<root>" : path,
                    message: "string length \(str.count) below minLength \(minLen)"
                )
            }
            if case let .int(maxLen)? = s["maxLength"], str.count > Int(maxLen) {
                return .invalid(
                    path: path.isEmpty ? "<root>" : path,
                    message: "string length \(str.count) above maxLength \(maxLen)"
                )
            }
            if case let .string(pattern)? = s["pattern"] {
                if !evaluatePattern(pattern, against: str) {
                    return .invalid(
                        path: path.isEmpty ? "<root>" : path,
                        message: "string does not match pattern"
                    )
                }
            }
        }

        // object: required + properties --------------------------------
        if case let .object(props) = instance {
            if case let .array(req)? = s["required"] {
                for r in req {
                    if case let .string(key) = r {
                        if props[key] == nil {
                            return .invalid(
                                path: childPath(path, key: key),
                                message: "required property '\(key)' is missing"
                            )
                        }
                    }
                }
            }
            if case let .object(propSchemas)? = s["properties"] {
                for (key, value) in props {
                    guard let propSchema = propSchemas[key] else { continue }
                    let result = validate(
                        value,
                        against: propSchema,
                        atPath: childPath(path, key: key),
                        depth: depth + 1
                    )
                    if !result.isValid { return result }
                }
            }
        }

        // array: items + length bounds ---------------------------------
        if case let .array(items) = instance {
            if case let .int(minItems)? = s["minItems"], items.count < Int(minItems) {
                return .invalid(
                    path: path.isEmpty ? "<root>" : path,
                    message: "array length \(items.count) below minItems \(minItems)"
                )
            }
            if case let .int(maxItems)? = s["maxItems"], items.count > Int(maxItems) {
                return .invalid(
                    path: path.isEmpty ? "<root>" : path,
                    message: "array length \(items.count) above maxItems \(maxItems)"
                )
            }
            if let itemsSchema = s["items"] {
                for (i, item) in items.enumerated() {
                    let result = validate(
                        item,
                        against: itemsSchema,
                        atPath: "\(path)[\(i)]",
                        depth: depth + 1
                    )
                    if !result.isValid { return result }
                }
            }
        }

        return .valid
    }

    // MARK: - Numeric helpers

    /// Lift any numeric `JSONValue` (or `nil`) to `Double` for bound
    /// comparisons. Returns `nil` for non-numeric or absent input.
    private static func numericValue(_ v: JSONValue?) -> Double? {
        guard let v = v else { return nil }
        switch v {
        case .int(let i):    return Double(i)
        case .double(let d): return d
        default:             return nil
        }
    }

    /// Format a Double for error messages without trailing `.0` on
    /// integer-valued doubles (so `minimum: 1` shows as `1`, not `1.0`).
    private static func formatNumber(_ d: Double) -> String {
        if d == d.rounded(), abs(d) < 1e15 {
            return String(Int64(d))
        }
        return String(d)
    }

    // MARK: - Pattern matching

    /// Evaluate a JSON-Schema `pattern` against `str` using
    /// `NSRegularExpression`.
    ///
    /// Edge case: invalid regex syntax. JSON-Schema mandates ECMA-262
    /// regex support; `NSRegularExpression` is ICU. A schema author who
    /// uses an exotic pattern (e.g. `\p{InCJK_Unified_Ideographs}`) that
    /// ICU rejects would otherwise crash validation for every request.
    /// We **fail open** in that case (return `true`, treating it as no
    /// constraint) and let the TS Zod layer enforce. This keeps a
    /// malformed schema from bricking the Swift validator entirely; the
    /// log line is intentionally absent because validation runs in the
    /// hot path. Trade-off documented in the test suite as
    /// `testInvalidPatternFailsOpen`.
    private static func evaluatePattern(_ pattern: String, against str: String) -> Bool {
        guard let regex = try? NSRegularExpression(pattern: pattern) else {
            return true   // fail-open: malformed pattern is the schema's bug, not the input's.
        }
        let range = NSRange(str.startIndex..<str.endIndex, in: str)
        return regex.firstMatch(in: str, range: range) != nil
    }

    // MARK: - Type checks

    /// JSON-Schema 'type' allows either a single string or an array of
    /// strings; we accept both. Match against the canonical JSON
    /// types. `"integer"` is a subset of `"number"`.
    private static func typeMatches(_ instance: JSONValue, typeNode: JSONValue) -> Bool {
        switch typeNode {
        case .string(let t):
            return matchesPrimitive(instance, type: t)
        case .array(let arr):
            for entry in arr {
                if case let .string(t) = entry, matchesPrimitive(instance, type: t) {
                    return true
                }
            }
            return false
        default:
            // Unsupported type-keyword shape; don't reject — defense-
            // in-depth, not strict spec compliance.
            return true
        }
    }

    private static func matchesPrimitive(_ instance: JSONValue, type: String) -> Bool {
        switch type {
        case "object":  if case .object = instance { return true } else { return false }
        case "array":   if case .array = instance { return true } else { return false }
        case "string":  if case .string = instance { return true } else { return false }
        case "boolean": if case .bool = instance { return true } else { return false }
        case "null":    if case .null = instance { return true } else { return false }
        case "number":
            // Numbers in JSON are doubles; integers are also numbers.
            if case .int = instance { return true }
            if case .double = instance { return true }
            return false
        case "integer":
            if case .int = instance { return true }
            // Accept doubles that are exactly integer-valued (JSON
            // doesn't distinguish 1 from 1.0 once parsed).
            if case let .double(d) = instance,
               d == d.rounded(),
               d >= Double(Int64.min),
               d <= Double(Int64.max) {
                return true
            }
            return false
        default:
            // Unknown type keyword — be lenient.
            return true
        }
    }

    private static func describeType(_ instance: JSONValue) -> String {
        switch instance {
        case .null:    return "null"
        case .bool:    return "boolean"
        case .int:     return "integer"
        case .double:  return "number"
        case .string:  return "string"
        case .array:   return "array"
        case .object:  return "object"
        }
    }

    private static func describeTypeNode(_ node: JSONValue) -> String {
        switch node {
        case .string(let s): return s
        case .array(let arr):
            let parts = arr.compactMap { v -> String? in
                if case let .string(s) = v { return s }
                return nil
            }
            return parts.joined(separator: " | ")
        default: return "<unknown>"
        }
    }

    private static func childPath(_ path: String, key: String) -> String {
        if path.isEmpty { return key }
        return "\(path).\(key)"
    }
}
