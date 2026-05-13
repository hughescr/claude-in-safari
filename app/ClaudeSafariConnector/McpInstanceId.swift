import Foundation
import Security

/// Generates a unique per-process MCP instance identifier.
///
/// The identifier is a 12-character Crockford base-32 string derived from
/// 60 bits of cryptographically random data (`SecRandomCopyBytes`). Crockford
/// base-32 uses the alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ` (no I, L, O,
/// or U to avoid ambiguous glyphs). The output matches the regex:
///
///   `^[0-9A-HJKMNPQRSTVWXYZ]{12}$`
///
/// Phase 2 uses this UUID to stamp every `ToolRequest` envelope so the
/// extension can route responses back to the correct MCP server process.
/// Phase 3 will reuse the same UUID as a component of the per-server Unix
/// socket path.
public enum McpInstanceId {

    /// Crockford base-32 alphabet (32 symbols, no I/L/O/U).
    private static let alphabet: [Character] =
        Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    /// Generate a fresh 12-character Crockford base-32 identifier from
    /// 60 bits of `SecRandomCopyBytes`. Returns a fixed fallback string on
    /// the (extremely unlikely) event that the OS fails to provide entropy
    /// — in that case the single-server flow still works but two processes
    /// might share the same UUID (acceptable for Phase 2's single-server
    /// scenario; Phase 3 adds uniqueness validation).
    public static func generate() -> String {
        // We need 60 bits of entropy, packed into 8 bytes (64 bits).
        var bytes = [UInt8](repeating: 0, count: 8)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            // Fallback: a deterministic but obviously-placeholder value.
            return "000000000000"
        }

        // Interpret the 8 bytes as a big-endian UInt64, then extract the
        // low 60 bits (indices 0–59) into 12 Crockford base-32 digits.
        // Each digit is 5 bits wide (2^5 = 32 symbols).
        let raw = bytes.withUnsafeBytes { $0.load(as: UInt64.self).bigEndian }
        // Mask off the top 4 bits so we work with exactly 60 bits.
        let value = raw & 0x0FFF_FFFF_FFFF_FFFF

        var chars = [Character]()
        chars.reserveCapacity(12)
        for i in (0..<12).reversed() {
            let index = Int((value >> (i * 5)) & 0x1F)
            chars.append(alphabet[index])
        }
        return String(chars)
    }
}
