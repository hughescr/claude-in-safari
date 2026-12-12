import Foundation
import os.log

private let gifLogger = Logger(subsystem: "com.rungie.claude-in-safari", category: "GifExport")

/// `gif_creator` `export` delivery. Safari has no `downloads` WebExtension
/// API, so the extension sends the encoded GIF's bytes to the app in the
/// reserved `_gifData` result field (base64, `src/extension/capture/gif-creator.ts`),
/// and the app saves them through `SavedOutputStore` (`recordingStore`,
/// `SavedOutputPolicy.recordings`). Called from `postProcessStep`, the one
/// per-result path, so a `gif_creator` step of a `browser_batch` is saved the
/// same way as a top-level call.
extension ToolDispatcher {
    /// Reserved result field carrying an exported GIF from the extension.
    /// Never forwarded to the MCP client.
    static let gifDataField = "_gifData"

    /// The largest GIF the app saves, in bytes. Mirrors
    /// `GIF_EXPORT_MAX_BYTES` in `src/extension/capture/gif-creator.ts`, which
    /// the extension already applies (a recording stops before its GIF would
    /// grow past it, and `export` never sends a larger GIF); re-applied here
    /// only as a defensive bound, so a forged side channel cannot make the app
    /// write more.
    static let gifExportMaxBytes = 50_000_000

    /// Longest saved-file stem taken from the caller's `filename`, in UTF-8
    /// bytes, leaving room for a `-N` collision suffix and `.gif` within the
    /// file system's 255-byte name limit.
    static let gifFilenameStemMaxBytes = 200

    /// Remove `_gifData` from one tool result. For `gif_creator`, decode it
    /// (strict base64, at most `gifExportLimit` bytes, `GIF87a` / `GIF89a`
    /// header), save it as `<stem>.gif` in `recordingStore` (the stem from
    /// the call's `filename`, `gifFileStem`; collisions get `-1`, `-2`, …), and
    /// add `path` (absolute), `filename` (the saved file's name) and `gifSize`
    /// (the saved byte count). A `_gifData` on any other tool is dropped.
    ///
    /// On failure the result keeps no `path` / `filename`, and the error is
    /// returned for the caller to report: thrown for a top-level call, the
    /// step's `saveError` in a batch. The GIF bytes are never logged or put
    /// in a message.
    func persistGifExport(toolName: String, params: JSONValue, result: JSONValue,
                          scope: SavedOutputStore.CallScope) -> (JSONValue, DispatchError?) {
        guard case var .object(obj) = result, let side = obj.removeValue(forKey: Self.gifDataField) else {
            return (result, nil)
        }
        guard toolName == "gif_creator" else {
            gifLogger.warning("\(toolName, privacy: .public): dropped an unexpected \(Self.gifDataField, privacy: .public) field")
            return (.object(obj), nil)
        }
        var requested: String?
        if case let .object(paramsObj) = params, case let .string(name)? = paramsObj["filename"] {
            requested = name
        }
        do {
            let data = try Self.decodeGifData(side, limit: gifExportLimit)
            let stem = Self.gifFileStem(requested: requested, fallbackMilliseconds: recordingStore.nowMilliseconds)
            let url = try recordingStore.save(data, stem: stem, ext: "gif", scope: scope)
            obj["path"] = .string(url.path)
            obj["filename"] = .string(url.lastPathComponent)
            obj["gifSize"] = .int(Int64(data.count))
            return (.object(obj), nil)
        } catch {
            let reason = (error as? SavedOutputStore.SaveError)?.message ?? error.localizedDescription
            let message = "gif_creator: could not save the GIF: \(reason)"
            gifLogger.error("\(message, privacy: .public)")
            return (.object(obj), .internalError(message))
        }
    }

    /// The GIF bytes of a `_gifData` value, or a `SaveError` saying why not.
    /// The size is checked from the base64 length before anything is decoded.
    static func decodeGifData(_ side: JSONValue, limit: Int) throws -> Data {
        guard case let .string(base64) = side else {
            throw SavedOutputStore.SaveError(message: "the extension sent a malformed \(gifDataField) field")
        }
        let maxDecoded = base64.utf8.count / 4 * 3
        guard maxDecoded - 2 <= limit else {
            throw SavedOutputStore.SaveError(message: "the GIF is over the \(limit)-byte export limit")
        }
        guard let data = StrictBase64.decode(base64) else {
            throw SavedOutputStore.SaveError(message: "the extension sent a malformed \(gifDataField) field")
        }
        guard data.count <= limit else {
            throw SavedOutputStore.SaveError(message: "the GIF is over the \(limit)-byte export limit")
        }
        guard data.starts(with: Data("GIF87a".utf8)) || data.starts(with: Data("GIF89a".utf8)) else {
            throw SavedOutputStore.SaveError(message: "the extension sent data that is not a GIF")
        }
        return data
    }

    /// The saved-file stem for a caller's `filename`: a trailing `.gif` (any
    /// case) removed; every character other than a letter, digit, space,
    /// `.`, `_` or `-` replaced by `_` (so a path separator never survives);
    /// leading dots and surrounding spaces removed (no hidden files); cut to
    /// `gifFilenameStemMaxBytes` UTF-8 bytes at a character boundary. An
    /// absent or empty result is `recording-<unix ms>`, the schema's
    /// `recording-[timestamp].gif`.
    static func gifFileStem(requested: String?, fallbackMilliseconds: Int) -> String {
        var name = requested ?? ""
        if name.lowercased().hasSuffix(".gif") { name = String(name.dropLast(4)) }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: " ._-"))
        var scalars = String.UnicodeScalarView()
        for scalar in name.unicodeScalars {
            scalars.append(allowed.contains(scalar) ? scalar : "_")
        }
        var stem = String(scalars).trimmingCharacters(in: .whitespaces)
        while stem.hasPrefix(".") { stem.removeFirst() }
        stem = prefix(stem, maxUnits: gifFilenameStemMaxBytes, utf16: false).0
            .trimmingCharacters(in: .whitespaces)
        return stem.isEmpty ? "recording-\(fallbackMilliseconds)" : stem
    }
}
