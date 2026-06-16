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
///     `NSRegularExpression`. A pattern ICU can't compile fails CLOSED
///     (rejects the value) — the safer default for a shape/security
///     constraint; see `evaluatePattern`.
///   - `oneOf`: array of subschemas; the instance must validate against
///     exactly one. Recurses through `validate`. Used by the snapshot's
///     `form_input.value` overlay (string|number|boolean|string[]).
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

        // oneOf ---------------------------------------------------------
        // The instance must validate against EXACTLY ONE subschema. Used by
        // the snapshot's `form_input.value` overlay (string|number|boolean|
        // string[]). Each subschema is validated recursively via `validate`
        // (so nested `type`/`items`/bounds inside an arm are honored), with
        // the depth incremented to share the same stack-exhaustion guard.
        if case let .array(subschemas)? = s["oneOf"], !subschemas.isEmpty {
            // An EMPTY `oneOf: []` can never have exactly one match, so a
            // strict reading would reject every value. That contradicts this
            // file's lenient-on-malformed-schema posture (`default: return
            // true`): an empty oneOf is a degenerate/malformed schema, not a
            // real constraint, so we skip it (lenient) rather than reject.
            var matchCount = 0
            for sub in subschemas
            where validate(instance, against: sub, atPath: path, depth: depth + 1).isValid {
                matchCount += 1
                if matchCount > 1 { break }
            }
            if matchCount != 1 {
                return .invalid(
                    path: path.isEmpty ? "<root>" : path,
                    message: matchCount == 0
                        ? "value does not match any oneOf subschema"
                        : "value matches more than one oneOf subschema"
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
                switch evaluatePattern(pattern, against: str) {
                case .match:
                    break
                case .noMatch:
                    return .invalid(
                        path: path.isEmpty ? "<root>" : path,
                        message: "string does not match pattern"
                    )
                case .uncompilable:
                    // Fail-closed (reject), but with a DISTINCT message so an
                    // ICU-uncompilable-but-valid-ECMA-262 pattern is
                    // diagnosable rather than looking like a genuine
                    // non-match. See `evaluatePattern`'s doc for rationale.
                    return .invalid(
                        path: path.isEmpty ? "<root>" : path,
                        message: "pattern unsupported (uncompilable)"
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
    /// Edge case: a pattern ICU can't compile. JSON-Schema mandates ECMA-262
    /// regex support; `NSRegularExpression` is ICU, so a pattern in a dialect
    /// ICU rejects (e.g. `\p{InCJK_Unified_Ideographs}`) can't be honored
    /// here. We **fail closed** in that case — return `false` (treat the
    /// constraint as unsatisfiable) rather than fail-open. Rationale: a
    /// `pattern` is a security/shape constraint; silently dropping it could
    /// admit input the schema author meant to reject. Failing closed is the
    /// safer default — and the snapshot has ZERO `pattern` constraints today,
    /// so this is a no-op for live behavior; it only changes the contract for
    /// a hypothetical future ICU-incompatible pattern. We do NOT attempt full
    /// ECMA-262 fidelity (out of scope) — the TS Zod layer remains the
    /// authoritative validator on the round trip. Documented in the test
    /// suite as `testInvalidPatternFailsClosed`.
    private static func evaluatePattern(_ pattern: String, against str: String) -> PatternResult {
        guard let regex = try? NSRegularExpression(pattern: pattern) else {
            // fail-closed: an un-honorable (ICU-uncompilable) pattern rejects
            // rather than silently dropping the constraint, but is reported
            // DISTINCTLY from a genuine non-match so the two are diagnosable.
            return .uncompilable
        }
        let range = NSRange(str.startIndex..<str.endIndex, in: str)
        return regex.firstMatch(in: str, range: range) != nil ? .match : .noMatch
    }

    /// Outcome of evaluating a JSON-Schema `pattern` against a string.
    /// `.uncompilable` is distinct from `.noMatch` so a valid-ECMA-262 /
    /// invalid-ICU pattern (still fail-closed) produces a diagnosable error
    /// message rather than masquerading as a genuine non-match.
    private enum PatternResult {
        case match
        case noMatch
        case uncompilable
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
