import AppKit
import Foundation
import SafariServices

/// Captures the visible area of the front Safari page.
///
/// Conformance is provided by `LiveSafariPageBridge`, which reaches
/// `SFSafariApplication → SFSafariWindow → SFSafariTab → SFSafariPage`
/// to call `getScreenshotOfVisibleArea(completionHandler:)`.
///
/// The protocol exists so unit tests can inject a deterministic fake
/// without needing a live Safari instance.
protocol SafariPageBridge: AnyObject {
    /// Capture the visible area of the active Safari tab.
    ///
    /// - Returns: PNG data for the screenshot.
    /// - Throws: `BridgeError.browserUnavailable` if Safari has no active
    ///   window or tab; `BridgeError.internalError` if the API returns nil.
    func screenshotActivePage() async throws -> Data
}

/// Production conformance. Walks the SFSafari object graph to the active
/// page and calls `getScreenshotOfVisibleArea(completionHandler:)`.
final class LiveSafariPageBridge: SafariPageBridge {

    func screenshotActivePage() async throws -> Data {
        // Step 1: resolve the active window.
        let window: SFSafariWindow = try await withCheckedThrowingContinuation { cont in
            SFSafariApplication.getActiveWindow { window in
                if let window = window {
                    cont.resume(returning: window)
                } else {
                    cont.resume(throwing: BridgeError.browserUnavailable(
                        "Safari has no active window"
                    ))
                }
            }
        }

        // Step 2: resolve the active tab.
        let tab: SFSafariTab = try await withCheckedThrowingContinuation { cont in
            window.getActiveTab { tab in
                if let tab = tab {
                    cont.resume(returning: tab)
                } else {
                    cont.resume(throwing: BridgeError.browserUnavailable(
                        "Safari active window has no active tab"
                    ))
                }
            }
        }

        // Step 3: resolve the active page.
        let page: SFSafariPage = try await withCheckedThrowingContinuation { cont in
            tab.getActivePage { page in
                if let page = page {
                    cont.resume(returning: page)
                } else {
                    cont.resume(throwing: BridgeError.browserUnavailable(
                        "Safari active tab has no active page"
                    ))
                }
            }
        }

        // Step 4: capture the screenshot.
        let image: NSImage = try await withCheckedThrowingContinuation { cont in
            page.getScreenshotOfVisibleArea { image in
                if let image = image {
                    cont.resume(returning: image)
                } else {
                    cont.resume(throwing: BridgeError.internalError(
                        "SFSafariPage.getScreenshotOfVisibleArea returned nil"
                    ))
                }
            }
        }

        // Step 5: convert NSImage → PNG Data.
        return try pngData(from: image)
    }

    // MARK: - Helpers

    private func pngData(from image: NSImage) throws -> Data {
        // Lock focus to ensure the image is rendered at its backing resolution.
        guard let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            throw BridgeError.internalError("Failed to obtain CGImage from NSImage for PNG conversion")
        }
        let rep = NSBitmapImageRep(cgImage: cgImage)
        guard let data = rep.representation(using: .png, properties: [:]) else {
            throw BridgeError.internalError("Failed to encode screenshot as PNG")
        }
        return data
    }
}
