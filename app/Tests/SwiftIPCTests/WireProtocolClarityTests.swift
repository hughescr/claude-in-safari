import XCTest
import CoreGraphics
@testable import ClaudeSafariConnector

/// Tests for the two wire-protocol clarity fixes:
///
/// 1. `ToolRegistry.applyAddendum` (and the `safariDescriptionAddenda`
///    map) — the serving-layer description-override mechanism that lets
///    the model see Safari-correct descriptions while keeping the
///    snapshot resource (the upstream-pin source of truth) untouched.
///    See `app/ClaudeSafariConnector/ToolRegistry.swift`.
///
/// 2. `ToolDispatcher.mapBridgeError` — the dispatcher emits the
///    machine-readable `requires` field on `permission_denied` responses
///    so callers can distinguish Accessibility denials from Apple Events
///    denials without parsing the human-readable `hint` string.
///    See `app/ClaudeSafariConnector/ToolDispatcher.swift`.
final class WireProtocolClarityTests: XCTestCase {

    override func setUp() {
        super.setUp()
        // Stub Safari PID so the dispatcher's native path doesn't need a
        // real Safari process. The denial tests use a `DenyingInputBridge`
        // that throws before the bridge call, but the dispatcher's
        // `requireSafariPid` runs BEFORE the bridge — it'd surface a
        // misleading `safariNotRunning` error if Safari weren't found,
        // masking the permission-denial path we're trying to test.
        // Accessibility is also pre-checked by the dispatcher before
        // dispatching CGEvents — keep it granted so the denial paths we
        // DO want to test (Accessibility throwing from the input bridge,
        // Apple Events denial from the window bridge) are reachable.
        PermissionsHelper.accessibilityOverride = true
        SafariUIQueries.safariPidOverride = 12345
    }

    override func tearDown() {
        PermissionsHelper.accessibilityOverride = nil
        SafariUIQueries.safariPidOverride = nil
        super.tearDown()
    }

    // MARK: - Fix 1: description addendum

    /// The `tabs_context` upstream description claims tab-group-scoped
    /// behavior ("Returns all tab IDs inside the group"); Safari's
    /// implementation returns ALL tabs in the profile (intentional UX
    /// win — see `docs/PROTOCOL.md` "Known information leaks"). The
    /// addendum must be appended so the model has the right mental model.
    func testTabsContextAddendumIsAppended() throws {
        let registry = try ToolRegistry(bundle: .main)
        guard let resolved = registry.displayDescription(for: "tabs_context") else {
            XCTFail("tabs_context not found in registry")
            return
        }
        guard let original = registry.getTool(name: "tabs_context")?.description else {
            XCTFail("tabs_context definition missing")
            return
        }
        // The original (upstream) description must remain the prefix —
        // we append, never replace.
        XCTAssertTrue(
            resolved.hasPrefix(original),
            "addendum must preserve the upstream description as prefix"
        )
        // The addendum body must be present so the model sees the
        // Safari-specific clarification.
        XCTAssertTrue(
            resolved.contains("ALL open tabs"),
            "Safari note about returning all profile tabs must be appended"
        )
        XCTAssertTrue(
            resolved.contains("Safari note"),
            "addendum must be visibly labelled as a Safari-specific note"
        )
        // Resolved description must be strictly longer than the upstream
        // one (proves something was appended, not e.g. a no-op).
        XCTAssertGreaterThan(resolved.count, original.count)
    }

    /// `switch_browser` is unsupported on Safari (single-instance — no
    /// concept of multiple browser windows hosting the extension). The
    /// addendum tells the model the tool will always return
    /// `NotSupportedError`.
    func testSwitchBrowserAddendumIsAppended() throws {
        let registry = try ToolRegistry(bundle: .main)
        guard let resolved = registry.displayDescription(for: "switch_browser") else {
            XCTFail("switch_browser not found in registry")
            return
        }
        XCTAssertTrue(resolved.contains("not supported on Safari"))
        XCTAssertTrue(resolved.contains("NotSupportedError"))
    }

    /// Tools without a registered addendum keep the upstream description
    /// verbatim and get a Safari note holding only the shared inline-limit
    /// sentence. Picking `tabs_create` because it's a stable always-present
    /// tool that we have no other Safari-specific note for.
    func testToolWithoutAddendumGetsOnlyTheSharedInlineLimitNote() throws {
        let registry = try ToolRegistry(bundle: .main)
        XCTAssertNil(ToolRegistry.safariDescriptionAddenda["tabs_create"])
        guard let original = registry.getTool(name: "tabs_create")?.description else {
            XCTFail("tabs_create definition missing")
            return
        }
        guard let resolved = registry.displayDescription(for: "tabs_create") else {
            XCTFail("tabs_create not resolved")
            return
        }
        XCTAssertEqual(resolved, original + "\n\n**Safari note**: " + ToolRegistry.inlineLimitNote)
    }

    /// Every tool's served description states the inline text limit, once,
    /// at the end of its Safari note (one code path, not per-tool copies).
    func testEveryToolStatesTheInlineLimitOnce() throws {
        let registry = try ToolRegistry(bundle: .main)
        XCTAssertEqual(registry.tools.count, 20)
        XCTAssertTrue(ToolRegistry.inlineLimitNote.contains("\(ToolDispatcher.maxInlineTextBytes) bytes"))
        XCTAssertTrue(ToolRegistry.inlineLimitNote.contains("fullOutputPath"))
        XCTAssertTrue(ToolRegistry.inlineLimitNote.contains("saveError"))
        for tool in registry.tools {
            let resolved = try XCTUnwrap(registry.displayDescription(for: tool.name))
            XCTAssertTrue(resolved.hasSuffix(ToolRegistry.inlineLimitNote), tool.name)
            XCTAssertEqual(resolved.components(separatedBy: ToolRegistry.inlineLimitNote).count, 2, tool.name)
            XCTAssertEqual(resolved.components(separatedBy: "**Safari note**").count, 2, tool.name)
            XCTAssertFalse(resolved.contains("preview"), "\(tool.name): no tool returns a preview any more")
            XCTAssertFalse(resolved.contains("262,144"), tool.name)
            XCTAssertFalse(resolved.contains("100,000 bytes"), tool.name)
            XCTAssertFalse(resolved.contains("valid only until"), "\(tool.name): refs are permanent")
            XCTAssertFalse(resolved.contains("no element refs"), "\(tool.name): saved trees keep their refs")
        }
    }

    /// `find` and `read_page` state the permanent-ref contract; `read_page`
    /// says an over-limit tree is saved with valid refs.
    func testFindAndReadPageStateThePermanentRefContract() throws {
        let registry = try ToolRegistry(bundle: .main)
        for name in ["find", "read_page"] {
            let resolved = try XCTUnwrap(registry.displayDescription(for: name))
            XCTAssertTrue(resolved.contains(ToolRegistry.refLifetimeNote), name)
        }
        XCTAssertTrue(ToolRegistry.refLifetimeNote.contains("[ref_stale]"))
        XCTAssertTrue(ToolRegistry.refLifetimeNote.contains("[ref_unknown]"))
        // Back/forward restores the old document with its registry.
        XCTAssertTrue(ToolRegistry.refLifetimeNote.contains("unless back/forward restores that page"))
        let uploadImage = try XCTUnwrap(registry.displayDescription(for: "upload_image"))
        XCTAssertTrue(uploadImage.contains("unless back/forward restores that page"))
        let readPage = try XCTUnwrap(registry.displayDescription(for: "read_page"))
        XCTAssertTrue(readPage.contains("The saved `refId`s are valid"))
    }

    /// `displayDescription(for:)` returns nil for unknown tools so the
    /// caller can route to the wire `unknown_tool` error rather than
    /// silently emitting an empty description.
    func testUnknownToolReturnsNil() throws {
        let registry = try ToolRegistry(bundle: .main)
        XCTAssertNil(registry.displayDescription(for: "this_tool_does_not_exist"))
    }

    /// `applyAddendum` is a pure function — same inputs always produce
    /// the same output, and a tool not in the map gets only the shared note.
    func testApplyAddendumIsPure() {
        let base = "An imaginary tool description."
        let unknown = ToolRegistry.applyAddendum(name: "imaginary_tool", base: base)
        XCTAssertEqual(unknown, base + "\n\n**Safari note**: " + ToolRegistry.inlineLimitNote)

        let mapped = ToolRegistry.applyAddendum(name: "tabs_context", base: base)
        XCTAssertTrue(mapped.hasPrefix(base))
        XCTAssertTrue(mapped.contains("Safari note"))
        // Idempotent under same inputs.
        XCTAssertEqual(
            ToolRegistry.applyAddendum(name: "tabs_context", base: base),
            mapped
        )
    }

    // MARK: - Fix 3: Safari-specific schema overlays (review pass #14)

    /// The upstream-pin source of truth (`tool-schemas.snapshot.json`)
    /// declares `form_input.value.oneOf` with three arms (string, boolean,
    /// number). The Safari connector additionally accepts `string[]` so
    /// the `<select multiple>` REPLACE-semantics path is reachable from
    /// the wire. Past iterations of this fix mutated the snapshot itself,
    /// which violated the pin and would have either drifted from upstream
    /// or broken `tests/schemas/upstream-pin.test.ts`. The current design
    /// applies a runtime overlay at `tools/list` time so the bytes on
    /// disk stay upstream-pinned.
    func testFormInputValueOverlayAddsArrayArm() throws {
        let registry = try ToolRegistry(bundle: .main)

        // Upstream snapshot: 3-arm oneOf, no array.
        guard let upstream = registry.getTool(name: "form_input")?.inputSchema,
              case let .object(upstreamSchema) = upstream,
              case let .object(upstreamProps)? = upstreamSchema["properties"],
              case let .object(upstreamValue)? = upstreamProps["value"],
              case let .array(upstreamOneOf)? = upstreamValue["oneOf"]
        else {
            XCTFail("upstream form_input schema missing or malformed")
            return
        }
        XCTAssertEqual(upstreamOneOf.count, 3,
                       "upstream pin must keep form_input.value.oneOf to 3 arms (string, boolean, number)")

        // Overlaid: 4-arm oneOf, last arm is the string[] form.
        guard let overlaid = registry.displayInputSchema(for: "form_input"),
              case let .object(overlaidSchema) = overlaid,
              case let .object(overlaidProps)? = overlaidSchema["properties"],
              case let .object(overlaidValue)? = overlaidProps["value"],
              case let .array(overlaidOneOf)? = overlaidValue["oneOf"]
        else {
            XCTFail("overlaid form_input schema missing or malformed")
            return
        }
        XCTAssertEqual(overlaidOneOf.count, 4,
                       "overlay must append exactly one arm onto upstream's three")

        // The appended arm is the `{type: "array", items: {type: "string"}}`
        // shape that lets the model pass `value: ["a", "b"]` for
        // <select multiple> REPLACE semantics.
        guard case let .object(arrayArm) = overlaidOneOf.last,
              case let .string(arrayType)? = arrayArm["type"],
              case let .object(items)? = arrayArm["items"],
              case let .string(itemType)? = items["type"]
        else {
            XCTFail("appended arm must be a string-array schema; got \(String(describing: overlaidOneOf.last))")
            return
        }
        XCTAssertEqual(arrayType, "array")
        XCTAssertEqual(itemType, "string")

        // The overlay also revises `value.description` so the model has
        // prose explaining the new arm. The first three arms stay at the
        // same indices so existing schemas don't shift.
        guard case let .string(overlaidDesc)? = overlaidValue["description"] else {
            XCTFail("overlaid value description missing")
            return
        }
        XCTAssertTrue(overlaidDesc.contains("<select multiple>"),
                      "overlay description must mention <select multiple>; got: \(overlaidDesc)")
        XCTAssertTrue(overlaidDesc.contains("Safari-only"),
                      "overlay description must flag the Safari-only extension; got: \(overlaidDesc)")
    }

    /// The `computer.coordinate` and `computer.start_coordinate` overlay
    /// revises the upstream description prose to make the viewport
    /// coordinate system explicit. The upstream wording ("pixels from the
    /// left edge") is ambiguous — it could mean screen, window, or
    /// viewport. The Safari native bridge translates viewport coordinates
    /// through the WebArea screen rect, so callers must use viewport
    /// (NOT screen/window) semantics. The overlay nails that down without
    /// touching the upstream-pinned snapshot.
    func testComputerCoordinateOverlayClarifiesViewportSemantics() throws {
        let registry = try ToolRegistry(bundle: .main)

        // Upstream pin: the snapshot description must remain the verbatim
        // Chrome-connector text, unchanged by the overlay.
        guard let original = registry.getTool(name: "computer")?.inputSchema,
              case let .object(origSchema) = original,
              case let .object(origProps)? = origSchema["properties"],
              case let .object(origCoord)? = origProps["coordinate"],
              case let .string(origDesc)? = origCoord["description"]
        else {
            XCTFail("upstream computer.coordinate missing or malformed")
            return
        }
        XCTAssertFalse(origDesc.contains("viewport"),
                       "upstream pin must NOT mention viewport (that's the overlay's job)")

        // Overlaid: the displayed description must mention viewport AND
        // event.clientX so the model has a concrete coordinate-system
        // reference.
        guard let overlaid = registry.displayInputSchema(for: "computer"),
              case let .object(overlaidSchema) = overlaid,
              case let .object(overlaidProps)? = overlaidSchema["properties"],
              case let .object(overlaidCoord)? = overlaidProps["coordinate"],
              case let .string(overlaidDesc)? = overlaidCoord["description"]
        else {
            XCTFail("overlaid computer.coordinate missing or malformed")
            return
        }
        XCTAssertTrue(overlaidDesc.contains("viewport"),
                      "overlay must mention viewport; got: \(overlaidDesc)")
        XCTAssertTrue(overlaidDesc.contains("event.clientX"),
                      "overlay must reference event.clientX for coordinate-system clarity; got: \(overlaidDesc)")

        // start_coordinate carries the same clarification.
        guard case let .object(overlaidStart)? = overlaidProps["start_coordinate"],
              case let .string(startDesc)? = overlaidStart["description"]
        else {
            XCTFail("overlaid computer.start_coordinate missing or malformed")
            return
        }
        XCTAssertTrue(startDesc.contains("viewport"),
                      "start_coordinate overlay must also mention viewport; got: \(startDesc)")
    }

    /// The snapshot-on-disk MUST stay upstream-pinned: applying the
    /// overlay does not mutate the stored definition. This guards
    /// against an accidental in-place mutation slipping in.
    func testApplyOverlayDoesNotMutateRegistryDefinition() throws {
        let registry = try ToolRegistry(bundle: .main)
        guard let snapshotBefore = registry.getTool(name: "form_input")?.inputSchema else {
            XCTFail("form_input missing")
            return
        }
        _ = registry.displayInputSchema(for: "form_input")
        guard let snapshotAfter = registry.getTool(name: "form_input")?.inputSchema else {
            XCTFail("form_input missing after overlay call")
            return
        }
        XCTAssertEqual(snapshotBefore, snapshotAfter,
                       "applying the overlay must not mutate the stored upstream definition")
    }

    /// Tools without a registered overlay must round-trip their upstream
    /// `inputSchema` verbatim. Picking `navigate` because it's stable and
    /// has no Safari-specific divergence.
    func testToolWithoutOverlayPassesSchemaThrough() throws {
        let registry = try ToolRegistry(bundle: .main)
        guard let original = registry.getTool(name: "navigate")?.inputSchema,
              let resolved = registry.displayInputSchema(for: "navigate")
        else {
            XCTFail("navigate definition missing")
            return
        }
        XCTAssertEqual(resolved, original,
                       "tools with no overlay must pass through unchanged")
    }

    // MARK: - read_network_requests overlay (details + limit)

    /// Extract `properties` and `required` from an `inputSchema`.
    private func propertiesAndRequired(
        _ schema: JSONValue?
    ) -> (properties: [String: JSONValue], required: [JSONValue])? {
        guard case let .object(dict)? = schema,
              case let .object(props)? = dict["properties"]
        else { return nil }
        var required: [JSONValue] = []
        if case let .array(r)? = dict["required"] { required = r }
        return (props, required)
    }

    /// The served `read_network_requests` schema declares the optional
    /// Safari-only `details` enum and states the true Safari default for
    /// `limit`, while the raw snapshot (upstream pin) stays untouched.
    func testReadNetworkRequestsOverlayDeclaresDetailsAndLimitDefault() throws {
        let registry = try ToolRegistry(bundle: .main)

        // Upstream pin: no `details`, `limit` still says 100.
        guard let raw = propertiesAndRequired(registry.getTool(name: "read_network_requests")?.inputSchema) else {
            XCTFail("upstream read_network_requests schema missing or malformed")
            return
        }
        XCTAssertNil(raw.properties["details"],
                     "upstream pin must NOT declare `details` (that's the overlay's job)")
        if case let .object(rawLimit)? = raw.properties["limit"],
           case let .string(rawDesc)? = rawLimit["description"] {
            XCTAssertTrue(rawDesc.contains("100"),
                          "upstream pin keeps the Chrome default of 100; got: \(rawDesc)")
        } else {
            XCTFail("upstream limit property missing")
        }

        // Overlaid view.
        guard let served = propertiesAndRequired(registry.displayInputSchema(for: "read_network_requests")) else {
            XCTFail("overlaid read_network_requests schema missing or malformed")
            return
        }
        guard case let .object(details)? = served.properties["details"],
              case let .array(allowed)? = details["enum"]
        else {
            XCTFail("overlaid schema must declare properties.details with an enum")
            return
        }
        XCTAssertEqual(details["type"], .string("string"))
        XCTAssertEqual(allowed, [.string("none"), .string("headers"), .string("all")])
        guard case let .string(detailsDesc)? = details["description"] else {
            XCTFail("details must carry a description")
            return
        }
        XCTAssertTrue(detailsDesc.contains("default"),
                      "details description must state the default; got: \(detailsDesc)")
        XCTAssertFalse(served.required.contains(.string("details")),
                       "details must stay optional")
        XCTAssertEqual(served.required, raw.required,
                       "overlay must not alter `required`")

        guard case let .object(limit)? = served.properties["limit"],
              case let .string(limitDesc)? = limit["description"]
        else {
            XCTFail("overlaid limit property missing description")
            return
        }
        XCTAssertTrue(limitDesc.contains("250"),
                      "limit description must state the Safari default of 250; got: \(limitDesc)")
        XCTAssertFalse(limitDesc.contains("100"),
                       "limit description must not repeat the upstream default of 100; got: \(limitDesc)")
        XCTAssertEqual(limit["type"], .string("number"),
                       "overlay revises limit's prose only, not its shape")

        // Stored definition not mutated by serving the overlay.
        XCTAssertNil(propertiesAndRequired(registry.getTool(name: "read_network_requests")?.inputSchema)?
            .properties["details"])
    }

    /// `addProperties` only inserts a property the base schema does not
    /// already declare: an upstream-declared `details` wins untouched.
    func testAddPropertiesDoesNotOverwriteExistingProperty() {
        let upstreamDetails: JSONValue = .object([
            "type": .string("boolean"),
            "description": .string("upstream-declared details")
        ])
        let base: JSONValue = .object([
            "type": .string("object"),
            "properties": .object([
                "tabId": .object(["type": .string("number")]),
                "details": upstreamDetails
            ]),
            "required": .array([.string("tabId")])
        ])
        let result = ToolRegistry.applyOverlay(name: "read_network_requests", base: base)
        guard let parts = propertiesAndRequired(result) else {
            XCTFail("overlay output malformed")
            return
        }
        XCTAssertEqual(parts.properties["details"], upstreamDetails,
                       "an existing property must not be overwritten by addProperties")
        XCTAssertEqual(parts.required, [.string("tabId")],
                       "addProperties must not touch `required`")
    }

    /// Pre-IPC validation uses the overlaid schema: `details` absent and
    /// valid enum values pass, an out-of-enum value is rejected.
    func testReadNetworkRequestsDetailsValidation() throws {
        let registry = try ToolRegistry(bundle: .main)
        guard let schema = registry.displayInputSchema(for: "read_network_requests") else {
            XCTFail("read_network_requests schema missing")
            return
        }
        XCTAssertEqual(
            SchemaValidator.validate(.object(["tabId": .int(1)]), against: schema),
            .valid
        )
        for value in ["none", "headers", "all"] {
            XCTAssertEqual(
                SchemaValidator.validate(
                    .object(["tabId": .int(1), "details": .string(value)]),
                    against: schema
                ),
                .valid,
                "details: \(value) must validate"
            )
        }
        let bogus = SchemaValidator.validate(
            .object(["tabId": .int(1), "details": .string("bogus")]),
            against: schema
        )
        guard case let .invalid(path, _) = bogus else {
            XCTFail("details: \"bogus\" must be rejected; got \(bogus)")
            return
        }
        XCTAssertEqual(path, "details")
    }

    /// `displayInputSchema(for:)` returns nil for unknown tools so the
    /// caller can route to the wire `unknown_tool` error rather than
    /// silently emitting an empty schema.
    func testUnknownToolReturnsNilSchema() throws {
        let registry = try ToolRegistry(bundle: .main)
        XCTAssertNil(registry.displayInputSchema(for: "this_tool_does_not_exist"))
    }

    /// `applyOverlay` is a pure function. It mirrors `applyAddendum`'s
    /// design: same inputs always produce the same output. A tool not in
    /// the map round-trips its base unchanged.
    func testApplyOverlayIsPure() {
        // Synthetic upstream schema — the overlay is data-driven and
        // doesn't need the real snapshot for this test.
        let upstream: JSONValue = .object([
            "type": .string("object"),
            "properties": .object([
                "value": .object([
                    "description": .string("a value"),
                    "oneOf": .array([
                        .object(["type": .string("string")]),
                        .object(["type": .string("number")])
                    ])
                ])
            ]),
            "required": .array([.string("value")])
        ])
        // No overlay registered for this synthetic name → identity.
        let unchanged = ToolRegistry.applyOverlay(name: "imaginary_tool", base: upstream)
        XCTAssertEqual(unchanged, upstream)

        // The real `form_input` overlay applied to the synthetic schema:
        // appends the array arm and revises the description.
        let mutated = ToolRegistry.applyOverlay(name: "form_input", base: upstream)
        guard case let .object(mutatedSchema) = mutated,
              case let .object(mutatedProps)? = mutatedSchema["properties"],
              case let .object(mutatedValue)? = mutatedProps["value"],
              case let .array(oneOf)? = mutatedValue["oneOf"]
        else {
            XCTFail("synthetic overlay output missing properties.value.oneOf")
            return
        }
        XCTAssertEqual(oneOf.count, 3, "two upstream arms + one appended array arm")

        // Idempotent under same inputs.
        XCTAssertEqual(
            ToolRegistry.applyOverlay(name: "form_input", base: upstream),
            mutated
        )
    }

    /// Defensive: if the upstream snapshot ever drops `properties.value.oneOf`
    /// (e.g. the upstream connector replaces the disjunction with a single
    /// `type: "string"`), the overlay's `appendOneOf` must NOT fabricate a
    /// new `oneOf` from scratch. Doing so would silently invert the schema
    /// shape on a future snapshot refresh. Fail-soft: leave the property
    /// alone and let the snapshot-refresh review pick up the divergence.
    func testApplyOverlaySkipsAppendWhenOneOfMissing() {
        let upstreamWithoutOneOf: JSONValue = .object([
            "type": .string("object"),
            "properties": .object([
                "value": .object([
                    "description": .string("a value"),
                    "type": .string("string")
                ])
            ])
        ])
        let result = ToolRegistry.applyOverlay(name: "form_input", base: upstreamWithoutOneOf)
        guard case let .object(resultSchema) = result,
              case let .object(props)? = resultSchema["properties"],
              case let .object(valueProp)? = props["value"]
        else {
            XCTFail("missing properties.value")
            return
        }
        // The overlay's description still applies (description is a
        // separate, additive concern), but no `oneOf` is invented.
        XCTAssertNil(valueProp["oneOf"],
                     "overlay must not fabricate a oneOf when upstream has none")
    }

    // MARK: - Fix 4: overlay arm-dedupe (review pass #15)

    /// The overlay's `appendOneOf` arms are deep-equality checked against
    /// the existing `oneOf` before being appended. If a future upstream
    /// snapshot refresh pulls in an upstream that already declares the
    /// `string[]` arm we contribute, an unconditional append would
    /// produce a `oneOf` with two equal `{type:"array",items:{type:"string"}}`
    /// arms — JSON-Schema `oneOf` is XOR (exactly-one match), so two
    /// equal arms make every value matching that arm fail validation at
    /// every conforming client. The dedupe makes the overlay degrade to
    /// a no-op for the duplicated arm rather than producing the broken
    /// 5-arm result.
    func testApplyOverlaySkipsAppendWhenArmAlreadyPresent() {
        // Synthetic upstream that already includes the array arm the
        // form_input overlay would append (matching what a future
        // upstream snapshot refresh might pull in).
        let upstreamWithArrayArm: JSONValue = .object([
            "type": .string("object"),
            "properties": .object([
                "value": .object([
                    "description": .string("a value"),
                    "oneOf": .array([
                        .object(["type": .string("string")]),
                        .object(["type": .string("boolean")]),
                        .object(["type": .string("number")]),
                        .object([
                            "type": .string("array"),
                            "items": .object(["type": .string("string")])
                        ])
                    ])
                ])
            ])
        ])
        let result = ToolRegistry.applyOverlay(
            name: "form_input",
            base: upstreamWithArrayArm
        )
        guard case let .object(resultSchema) = result,
              case let .object(props)? = resultSchema["properties"],
              case let .object(valueProp)? = props["value"],
              case let .array(oneOf)? = valueProp["oneOf"]
        else {
            XCTFail("missing properties.value.oneOf")
            return
        }
        // Pre-fix this would have been 5 arms (4 upstream + 1 duplicate).
        // Post-fix: 4 arms — the overlay's append was a no-op because
        // the array arm was already present.
        XCTAssertEqual(oneOf.count, 4,
                       "overlay must not duplicate an arm that's already present in upstream's oneOf")
        // Sanity: the array arm appears exactly once.
        let arrayArm: JSONValue = .object([
            "type": .string("array"),
            "items": .object(["type": .string("string")])
        ])
        let arrayArmCount = oneOf.filter { $0 == arrayArm }.count
        XCTAssertEqual(arrayArmCount, 1,
                       "the array arm must appear exactly once after dedupe")
    }

    /// Partial deduplication: the overlay's `appendOneOf` may carry
    /// multiple arms (today only one, but the overlay model permits
    /// more), and dedupe MUST evaluate per-arm so the non-duplicates
    /// still flow through. This guards against a future change adding a
    /// second arm to the overlay only to discover the dedupe accidentally
    /// dropped both when one matched.
    func testApplyOverlayPartialDeduplication() {
        // Build a custom registry-shaped overlay (not using the
        // production `safariSchemaOverlays` map) so we can exercise the
        // multi-arm path. The function under test is `apply(overlay:to:)`
        // which is private, but `applyOverlay(name:base:)` routes
        // through it via the static map. To test multi-arm dedupe
        // directly we drive the overlay through a synthetic schema
        // where the production overlay still applies — but with a
        // hypothetical second arm we can't add to the production map
        // without a code change. Instead we verify the principle: the
        // form_input overlay's single arm dedupes correctly when the
        // upstream has a SUPERSET of the overlay's arms (some match,
        // some don't), and verify the surviving arms include both the
        // pre-existing non-overlay arm and the overlay's contribution.
        let upstream: JSONValue = .object([
            "type": .string("object"),
            "properties": .object([
                "value": .object([
                    "description": .string("a value"),
                    "oneOf": .array([
                        // Pre-existing arms NOT contributed by the overlay.
                        .object(["type": .string("string")]),
                        .object(["type": .string("boolean")]),
                        // Hypothetical arm not in the overlay's append set
                        // — must survive untouched alongside the appended one.
                        .object([
                            "type": .string("integer"),
                            "minimum": .int(0)
                        ])
                    ])
                ])
            ])
        ])
        let result = ToolRegistry.applyOverlay(name: "form_input", base: upstream)
        guard case let .object(resultSchema) = result,
              case let .object(props)? = resultSchema["properties"],
              case let .object(valueProp)? = props["value"],
              case let .array(oneOf)? = valueProp["oneOf"]
        else {
            XCTFail("missing properties.value.oneOf")
            return
        }
        // 3 upstream arms (string, boolean, integer) + 1 appended array
        // arm = 4. The integer arm is preserved because it's not the
        // same shape as anything in the overlay's append set.
        XCTAssertEqual(oneOf.count, 4,
                       "non-matching upstream arms must survive alongside the appended overlay arm")
        // The integer arm must still be present.
        let integerArm: JSONValue = .object([
            "type": .string("integer"),
            "minimum": .int(0)
        ])
        XCTAssertTrue(oneOf.contains(integerArm),
                      "non-overlay upstream arm must survive the overlay")
        // The array arm must be present (overlay applied normally because
        // it wasn't a duplicate of any pre-existing arm).
        let arrayArm: JSONValue = .object([
            "type": .string("array"),
            "items": .object(["type": .string("string")])
        ])
        XCTAssertTrue(oneOf.contains(arrayArm),
                      "non-duplicate overlay arm must be appended")
    }

    /// Append order is stable: the overlay's arms are appended AFTER all
    /// upstream arms, in declaration order. Stable order matters so
    /// schema-aware client tooling (e.g. UI that lists arms in order)
    /// renders consistently across server restarts and across upstream
    /// snapshot refreshes that don't change arm content.
    func testApplyOverlayPreservesArmOrdering() {
        let upstream: JSONValue = .object([
            "type": .string("object"),
            "properties": .object([
                "value": .object([
                    "description": .string("a value"),
                    "oneOf": .array([
                        .object(["type": .string("string")]),
                        .object(["type": .string("boolean")]),
                        .object(["type": .string("number")])
                    ])
                ])
            ])
        ])
        let result = ToolRegistry.applyOverlay(name: "form_input", base: upstream)
        guard case let .object(resultSchema) = result,
              case let .object(props)? = resultSchema["properties"],
              case let .object(valueProp)? = props["value"],
              case let .array(oneOf)? = valueProp["oneOf"]
        else {
            XCTFail("missing properties.value.oneOf")
            return
        }
        // Upstream arms first, in declaration order.
        XCTAssertEqual(oneOf[0], .object(["type": .string("string")]))
        XCTAssertEqual(oneOf[1], .object(["type": .string("boolean")]))
        XCTAssertEqual(oneOf[2], .object(["type": .string("number")]))
        // Overlay arm appended last.
        XCTAssertEqual(oneOf[3], .object([
            "type": .string("array"),
            "items": .object(["type": .string("string")])
        ]))
    }

    // MARK: - Fix 2: requires taxonomy on permission_denied

    /// Bridge that fails every native call with a fixed `BridgeError`.
    /// Used to drive the dispatcher into `mapBridgeError` for both
    /// permission-denial branches without touching real Accessibility or
    /// AppleScript.
    final class DenyingInputBridge: InputEventBridge {
        let error: BridgeError
        init(error: BridgeError) { self.error = error }
        func leftClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws { throw error }
        func rightClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws { throw error }
        func doubleClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws { throw error }
        func tripleClick(at point: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws { throw error }
        func mouseMove(to point: CGPoint, targetPid: pid_t) throws { throw error }
        func scroll(at point: CGPoint, deltaX: Int, deltaY: Int, targetPid: pid_t) throws { throw error }
        func mouseDrag(from start: CGPoint, to end: CGPoint, modifiers: CGEventFlags, targetPid: pid_t) throws { throw error }
        func type(text: String, targetPid: pid_t) throws { throw error }
        func pressKey(_ keyCode: CGKeyCode, modifiers: CGEventFlags, times: Int, targetPid: pid_t) throws { throw error }
        func keyCode(forName name: String) throws -> CGKeyCode {
            // Only thrown on the *call* path; key-name lookup uses a
            // canonical small map so tests can drive any modifier+key
            // combination through to the throwing call.
            switch name.lowercased() {
            case "return", "enter": return 0x24
            case "tab": return 0x30
            case "space": return 0x31
            case "a": return 0x00
            default:
                throw BridgeError.unsupportedKey(name)
            }
        }
        func decodeKeyName(_ name: String) throws -> (CGKeyCode, CGEventFlags) {
            // Reuse the existing keycode map. Tests covering implicit-shift
            // decoding live elsewhere; this bridge exists only to deny
            // post calls, not to exercise key-name decoding.
            return (try keyCode(forName: name), [])
        }
    }

    final class DenyingWindowBridge: WindowControlBridge {
        let error: BridgeError
        init(error: BridgeError) { self.error = error }
        func resizeSafariWindow(width: Int, height: Int) throws { throw error }
        func setSafariWindowBounds(x: Int, y: Int, width: Int, height: Int) throws { throw error }
        func setSafariWindowFront(matchingTabURL: String) throws { throw error }
        func frontWindowCurrentTabURL() throws -> String { throw error }
    }

    /// Build a dispatcher with the supplied bridges.
    ///
    /// The native input fast-path now ALWAYS performs a JS
    /// `_resolveOnly` hop to fetch the target tab's viewport screen
    /// rect (tab-window affinity fix). For tests that don't supply a
    /// real Safari, we install a default `dispatchViaSafariOverride`
    /// that returns the stub frame — otherwise the resolve hop tries
    /// real IPC and the test times out at ~30s before reaching the
    /// bridge.
    private func makeDispatcher(
        input: InputEventBridge? = nil,
        window: WindowControlBridge? = nil
    ) throws -> ToolDispatcher {
        let registry = try ToolRegistry(bundle: .main)
        let socketURL = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("WireProtocolClarityTests-\(UUID().uuidString).sock")
        let mailbox = IPCMailbox(socketURL: socketURL)
        let dispatcher = ToolDispatcher(
            mailbox: mailbox,
            registry: registry,
            inputBridge: input,
            windowBridge: window
        )
        // Default resolve-only response for type/key window-focus hop.
        // Mouse clicks (left_click, etc.) no longer use the native bridge;
        // they go to JS via dispatchViaSafari and don't hit DenyingInputBridge.
        // The keyboard denial tests (type/key) need a windowMatchURL so
        // focusTargetWindow can resolve without hanging on real IPC. The
        // pre-/post-delivery verify hop (`_skipActivate: true`) is answered
        // with a matching `activeTabIdInWindow` so verify doesn't surface
        // `tab_mismatch` ahead of the underlying bridge denial we're
        // testing for.
        dispatcher.dispatchViaSafariOverride = { _, params in
            if case let .object(obj) = params,
               case .bool(true)? = obj["_skipActivate"] {
                var resp: [String: JSONValue] = [
                    "ok":             .bool(true),
                    "windowMatchURL": .string("https://stub.test/")
                ]
                if let tabId = obj["tabId"] {
                    resp["activeTabIdInWindow"] = tabId
                }
                resp["activeUrlInWindow"] = .string("https://stub.test/")
                return .object(resp)
            }
            return .object([
                "ok":             .bool(true),
                "windowMatchURL": .string("https://stub.test/")
            ])
        }
        return dispatcher
    }

    /// Accessibility denial via the `computer` tool (`type`) must
    /// surface as `permission_denied` with the `requires = accessibility_grant`
    /// capability token carried in the DispatchError's dedicated `requires`
    /// slot (promoted to a top-level `_meta.requires` at the MCP boundary, NOT
    /// nested inside `data`) and a non-empty `data.hint`. Without `requires`,
    /// callers can't tell an OS-permission denial from any other
    /// `permission_denied`.
    ///
    /// Note: mouse actions (left_click etc.) no longer go through the native
    /// bridge — they're synthetic DOM events injected by JS. Only keyboard
    /// actions (type, key) still use CGEvent and require accessibility.
    func testAccessibilityDenialEmitsRequiresField() async throws {
        let dispatcher = try makeDispatcher(
            input: DenyingInputBridge(error: .accessibilityDenied)
        )
        do {
            _ = try await dispatcher.call(name: "computer", params: .object([
                "action": .string("type"),
                "text":   .string("hello"),
                "tabId":  .int(1)
            ]))
            XCTFail("expected accessibility denial to throw")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.permissionDenied, _, let requires, let data) = err else {
                XCTFail("expected permission_denied, got \(err)")
                return
            }
            // The disambiguator: callers route off the top-level requires slot
            // (→ _meta.requires), NOT a nested data field.
            XCTAssertEqual(requires, "accessibility_grant")
            guard case let .object(payload)? = data else {
                XCTFail("expected non-nil object data, got \(String(describing: data))")
                return
            }
            // `requires` must NOT linger in `data` — single source of truth.
            XCTAssertNil(payload["requires"],
                         "requires must be lifted out of data, got payload \(payload)")
            // Hint is preserved so existing UI surfacing it still works.
            guard case let .string(hint)? = payload["hint"] else {
                XCTFail("data.hint missing or not a string: \(payload)")
                return
            }
            XCTAssertFalse(hint.isEmpty)
            XCTAssertTrue(hint.contains("Accessibility"),
                          "hint should still mention Accessibility, got: \(hint)")
        }
    }

    /// Apple Events denial via `resize_window` must surface as
    /// `permission_denied` with `requires = apple_events_grant` (top-level
    /// requires slot → `_meta.requires`), `data.bundleId = com.apple.Safari`,
    /// and a non-empty hint.
    func testAppleEventsDenialEmitsRequiresField() async throws {
        let bundleId = "com.apple.Safari"
        let dispatcher = try makeDispatcher(
            window: DenyingWindowBridge(
                error: .appleEventsDenied(bundleId: bundleId)
            )
        )
        do {
            _ = try await dispatcher.call(name: "resize_window", params: .object([
                "width": .int(1024),
                "height": .int(768),
                "tabId": .int(1)
            ]))
            XCTFail("expected apple events denial to throw")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.permissionDenied, _, let requires, let data) = err else {
                XCTFail("expected permission_denied, got \(err)")
                return
            }
            XCTAssertEqual(requires, "apple_events_grant")
            guard case let .object(payload)? = data else {
                XCTFail("expected non-nil object data, got \(String(describing: data))")
                return
            }
            XCTAssertNil(payload["requires"],
                         "requires must be lifted out of data, got payload \(payload)")
            // Apple Events denials uniquely carry the target bundle id so
            // the UI can build a "let X control Safari" prompt.
            guard case let .string(seen)? = payload["bundleId"] else {
                XCTFail("data.bundleId missing or not a string: \(payload)")
                return
            }
            XCTAssertEqual(seen, bundleId)
            guard case let .string(hint)? = payload["hint"] else {
                XCTFail("data.hint missing or not a string: \(payload)")
                return
            }
            XCTAssertFalse(hint.isEmpty)
            XCTAssertTrue(hint.contains("Automation") || hint.contains("Apple Events"),
                          "hint should still mention Automation/Apple Events, got: \(hint)")
        }
    }

    /// Pass #9 addition: `appleEventsDenied` carries an optional `hint`
    /// override. When set (the `1002` Safari Develop-menu case), the
    /// dispatcher must surface THAT hint as `data.hint` rather than the
    /// default System-Settings boilerplate. Wire code stays
    /// `permission_denied` and `requires` stays `apple_events_grant`.
    func testAppleEventsDenialHintOverrideIsPropagated() async throws {
        let bundleId = "com.apple.Safari"
        let customHint = "Open Safari > Develop > Allow JavaScript from Apple Events."
        let dispatcher = try makeDispatcher(
            window: DenyingWindowBridge(
                error: .appleEventsDenied(bundleId: bundleId, hint: customHint)
            )
        )
        do {
            _ = try await dispatcher.call(name: "resize_window", params: .object([
                "width": .int(1024),
                "height": .int(768),
                "tabId": .int(1)
            ]))
            XCTFail("expected apple events denial to throw")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.permissionDenied, _, let requires, let data) = err else {
                XCTFail("expected permission_denied, got \(err)")
                return
            }
            // Wire code stays unchanged — only the hint differs.
            XCTAssertEqual(requires, "apple_events_grant")
            guard case let .object(payload)? = data else {
                XCTFail("expected non-nil object data, got \(String(describing: data))")
                return
            }
            XCTAssertNil(payload["requires"],
                         "requires must be lifted out of data, got payload \(payload)")
            // The custom hint takes priority over the default
            // System-Settings nudge so callers see Safari-specific
            // remediation when the failure was 1002.
            guard case let .string(hint)? = payload["hint"] else {
                XCTFail("data.hint missing: \(payload)")
                return
            }
            XCTAssertEqual(hint, customHint)
            XCTAssertFalse(hint.contains("System Settings"),
                           "custom-hint path must NOT include the default System-Settings string")
        }
    }

    /// Negative control: a non-permission `BridgeError` (e.g.
    /// `invalidInput`) must NOT carry a `requires` field — `requires` is
    /// scoped to OS-permission denials by design. Adding it elsewhere
    /// would silently broaden the taxonomy.
    ///
    /// Note: mouse actions no longer use the native bridge; use `type` to
    /// exercise the invalidInput path via the CGEvent keyboard path.
    func testInvalidInputDoesNotEmitRequires() async throws {
        let dispatcher = try makeDispatcher(
            input: DenyingInputBridge(
                error: .invalidInput("synthesized invalid input for test")
            )
        )
        do {
            _ = try await dispatcher.call(name: "computer", params: .object([
                "action": .string("type"),
                "text":   .string("hello"),
                "tabId":  .int(1)
            ]))
            XCTFail("expected invalid input to throw")
        } catch let err as ToolDispatcher.DispatchError {
            guard case .toolError(.invalidParams, _, let requires, let data) = err else {
                XCTFail("expected invalid_params, got \(err)")
                return
            }
            // The top-level requires slot must be nil for a non-permission error.
            XCTAssertNil(requires,
                         "non-permission errors must not emit requires; got \(String(describing: requires))")
            // `data`, if present, must not carry a stray `requires` key either.
            if case let .object(payload)? = data {
                XCTAssertNil(payload["requires"],
                             "non-permission errors must not emit requires; got payload \(payload)")
            }
        }
    }

    /// The `DispatchError.toolError` carrier exposes its `requires` slot via
    /// the `requires` accessor, distinct from `code`/`message`/`data`. This is
    /// the channel that `dispatchViaSafari` populates from the decoded
    /// `ToolResponseError.requires` (line 825) and that `MCPServer` reads to
    /// emit `_meta.requires` for the JS-served path (stubs / computer type+key
    /// / gif export). Without a dedicated slot the token would be structurally
    /// undeliverable.
    func testDispatchErrorRequiresAccessorIsThreaded() {
        let withRequires = ToolDispatcher.DispatchError.toolError(
            .notSupported,
            "file_upload requires the native bridge",
            "native_bridge",
            .object(["tool": .string("file_upload")])
        )
        XCTAssertEqual(withRequires.requires, "native_bridge")
        XCTAssertEqual(withRequires.code, .notSupported)
        // The token is NOT duplicated into `data` — single source of truth.
        if case let .object(payload)? = withRequires.data {
            XCTAssertNil(payload["requires"],
                         "requires must live in the slot, not in data; got \(payload)")
            XCTAssertEqual(payload["tool"], .string("file_upload"),
                           "non-requires data fields must survive")
        } else {
            XCTFail("expected object data payload")
        }

        // Non-toolError cases have no requires.
        XCTAssertNil(ToolDispatcher.DispatchError.internalError("boom").requires)
        // A toolError without a requires token reports nil.
        let withoutRequires = ToolDispatcher.DispatchError.toolError(
            .invalidParams, "bad params", nil, nil
        )
        XCTAssertNil(withoutRequires.requires)
    }
}
