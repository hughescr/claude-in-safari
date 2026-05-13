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
/// Phase 3 reuses the same UUID as a component of the per-server Unix
/// socket path (`<App Group>/mailboxes/<mcpUuid>.sock`).
public enum McpInstanceId {

    /// Crockford base-32 alphabet (32 symbols, no I/L/O/U).
    private static let alphabet: [Character] =
        Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    /// Generate a fresh 12-character Crockford base-32 identifier from
    /// 60 bits of `SecRandomCopyBytes`.
    ///
    /// `SecRandomCopyBytes` failing is not recoverable: it would mean the OS
    /// kernel has lost the ability to produce entropy, which makes any
    /// per-process uniqueness guarantee impossible. Continuing with a sentinel
    /// value would silently route multiple concurrent server processes to the
    /// same socket, causing data corruption. We therefore call `_exit(1)` with
    /// a stderr diagnostic rather than return a placeholder.
    public static func generate() -> String {
        // We need 60 bits of entropy, packed into 8 bytes (64 bits).
        var bytes = [UInt8](repeating: 0, count: 8)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            // SecRandomCopyBytes failed — the OS cannot produce entropy.
            // Continuing is unsafe (two processes might share a socket path).
            fputs("ClaudeSafariConnector: SecRandomCopyBytes failed — cannot generate a unique MCP instance ID. Aborting.\n", stderr)
            Darwin._exit(1)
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
