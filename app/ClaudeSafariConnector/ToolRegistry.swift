import Foundation
import os.log

/// Registry of MCP tools, loaded from the `tool-schemas.snapshot.json` file
/// the .app's project.yml copies into the bundle Resources. That file is the
/// one source of every served tool: `tools/list` serves each entry's
/// `description` and `inputSchema` exactly as they are in it, and the TS
/// extension reads the same file (`src/shared/protocol.ts`).
///
/// Each tool definition carries:
/// - `name`: bare tool name (e.g. `"navigate"`). MCP clients construct the
///   prefixed display name from the server name themselves.
/// - `description`: the tool's description.
/// - `inputSchema`: the raw JSON-Schema dictionary, served as it is and used
///   by `argumentProblem` to check every call's arguments.
final class ToolRegistry {

    /// One MCP tool entry. Mirrors the `Tool` shape MCP serializes for
    /// `tools/list`: `{ name, description, inputSchema }`.
    struct ToolDefinition: Sendable {
        let name: String
        let description: String
        /// The raw JSON-Schema fragment as a JSONValue (so it round-trips
        /// through `JSONSerialization` without us having to model every
        /// keyword).
        let inputSchema: JSONValue
    }

    /// All tools, in snapshot order.
    let tools: [ToolDefinition]

    private let lookup: [String: ToolDefinition]
    private let logger = Logger(subsystem: "com.rungie.claude-in-safari",
                                category: "ToolRegistry")

    /// Load and decode the snapshot from the .app bundle. Throws if the
    /// resource is missing or malformed — this is fatal for the MCP server
    /// (no tools means an empty `tools/list`).
    init(bundle: Bundle = .main, resourceName: String = AppConstants.toolSchemasResourceName) throws {
        let url = bundle.url(forResource: resourceName, withExtension: "json")
        guard let url else {
            throw RegistryError.snapshotMissing(resourceName: resourceName)
        }
        let data = try Data(contentsOf: url)
        let decoded = try JSONDecoder().decode(Snapshot.self, from: data)
        let defs = decoded.tools.map { t in
            ToolDefinition(name: t.name, description: t.description, inputSchema: t.inputSchema)
        }
        tools = defs
        lookup = Dictionary(uniqueKeysWithValues: defs.map { ($0.name, $0) })
        logger.info("Loaded \(defs.count, privacy: .public) tools from \(resourceName, privacy: .public)")
    }

    /// Bare-name lookup. Returns `nil` for unknown tools; the dispatcher
    /// translates that into the wire `unknown_tool` error.
    func getTool(name: String) -> ToolDefinition? {
        lookup[name]
    }

    /// The one argument check of a tool call, for a top-level call
    /// (`MCPServer`, a JSON-RPC -32602 error) and for every `browser_batch`
    /// step (`ToolDispatcher.runBatch`, an `invalid_params` step error):
    /// `arguments` validated against the tool's schema, the same schema
    /// `tools/list` serves. Returns `nil` when they are valid (or the tool is
    /// unknown), else the message naming the failing path.
    func argumentProblem(name: String, arguments: JSONValue) -> String? {
        guard let def = getTool(name: name) else { return nil }
        guard case let .invalid(path, message) = SchemaValidator.validate(arguments, against: def.inputSchema) else {
            return nil
        }
        return "Invalid params for tool '\(name)': \(path): \(message)"
    }

    // MARK: - Errors

    enum RegistryError: Error, CustomStringConvertible {
        case snapshotMissing(resourceName: String)

        var description: String {
            switch self {
            case .snapshotMissing(let n):
                return "Tool schemas resource \(n).json not found in app bundle"
            }
        }
    }

    // MARK: - Snapshot decoding

    private struct Snapshot: Decodable {
        let tools: [SnapshotTool]
    }

    private struct SnapshotTool: Decodable {
        let name: String
        let description: String
        let inputSchema: JSONValue
    }
}
