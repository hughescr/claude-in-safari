import Foundation
import AppKit
import os.log

/// Best-effort launcher that opens Safari (which causes the .appex to be
/// loaded by `safaridriver`/`com.apple.WebKit.WebContent`) and then waits
/// up to `timeout` for the mailbox to report a connected peer.
///
/// We don't try to verify the extension is *enabled* here — that's a UX
/// concern handled by the SwiftUI first-launch flow (P12). If the extension
/// is disabled the wait will simply time out and the dispatcher will surface
/// `BrowserUnavailable` to the MCP client.
final class BrowserLauncher {
    private let mailbox: IPCMailbox
    private let logger = Logger(subsystem: "com.hughescr.ClaudeSafariConnector",
                                category: "BrowserLauncher")

    init(mailbox: IPCMailbox) {
        self.mailbox = mailbox
    }

    /// Launch Safari (if not already running) and poll the mailbox for a
    /// connected peer. Polling cadence is 100 ms, default timeout 5 s.
    func openSafariAndWait(timeout: TimeInterval = 5.0) async throws {
        if mailbox.isConnected {
            return
        }

        let safariURL = URL(fileURLWithPath: "/Applications/Safari.app")
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false  // don't steal focus
        config.addsToRecentItems = false

        let _: NSRunningApplication = try await withCheckedThrowingContinuation { cont in
            NSWorkspace.shared.openApplication(at: safariURL, configuration: config) { app, error in
                if let error {
                    cont.resume(throwing: error)
                } else if let app {
                    cont.resume(returning: app)
                } else {
                    cont.resume(throwing: LauncherError.didNotLaunch)
                }
            }
        }

        // Poll mailbox.isConnected every 100 ms, up to `timeout`.
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if mailbox.isConnected {
                logger.info("Safari connected to mailbox")
                return
            }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        throw LauncherError.timedOutWaitingForExtension
    }

    enum LauncherError: Error, CustomStringConvertible {
        case didNotLaunch
        case timedOutWaitingForExtension

        var description: String {
            switch self {
            case .didNotLaunch:
                return "Safari did not launch"
            case .timedOutWaitingForExtension:
                return "Timed out waiting for Safari extension to connect"
            }
        }
    }
}
