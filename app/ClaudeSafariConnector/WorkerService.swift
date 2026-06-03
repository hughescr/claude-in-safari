import Foundation
import ServiceManagement
import os.log

// MARK: - WorkerService — SMAppService registration helper (TCC re-attribution)
//
// Single source of truth for the SMAppService.agent that re-homes BOTH
// Apple-Events / Automation AND Post-Event / Accessibility TCC attribution to
// our bundle (com.rungie.claude-in-safari) when Claude controls Safari from a
// terminal-spawned shim (docs/TCC_RESPONSIBILITY.md §4, plan §3 + §10).
//
// The proven spike (branch spike/tcc-attribution, SpikeAttribution.swift)
// established that an SMAppService-registered launchd *agent* whose LaunchAgent
// plist sets AssociatedBundleIdentifiers=com.rungie.claude-in-safari, launched
// as a direct launchd child (ppid==1), causes tccd to attribute the protected
// actions to our bundle rather than the launching terminal/node host. This enum
// is the production analogue of the spike's `runSpikeRegistration()` switch.
//
// ## The three-place naming invariant
//
// `Label == plist filename == plistName`. All three are encoded below
// (`plistName` / `jobLabel`) and MUST match the on-disk plist
// `com.rungie.claude-in-safari.worker.plist` and its `<key>Label</key>`. A
// drift makes `SMAppService.agent(plistName:)` return `.notFound`.

enum WorkerService {

    /// os.log channel for registration diagnostics. Distinct category so the
    /// SMAppService lifecycle is trivially filterable
    /// (`log stream --predicate 'category == "WorkerService"'`).
    private static let log = Logger(subsystem: "com.rungie.claude-in-safari",
                                    category: "WorkerService")

    /// On-disk LaunchAgent plist filename. MUST equal the source file copied
    /// into `Contents/Library/LaunchAgents/` by the build copy phase
    /// (project.yml §5) AND the plist's `<key>Label</key>` value with `.plist`
    /// appended.
    static let plistName = "com.rungie.claude-in-safari.worker.plist"

    /// launchd job label (== plistName without `.plist`). Used by
    /// `launchctl bootout gui/<uid>/<jobLabel>` in build-and-install.sh.
    static let jobLabel = "com.rungie.claude-in-safari.worker"

    /// CLI flag that routes this same binary into worker mode when launchd
    /// spawns it via `ProgramArguments`. Mirrored in the plist and consumed by
    /// `App.main()`'s discriminator.
    static let workerArg = "--worker"

    /// Mach service name launchd registers for demand-launch (plan §0 + File 1).
    /// SINGLE SOURCE OF TRUTH for the name shared by three places that must agree:
    ///   1. the `MachServices` dict key in `com.rungie.claude-in-safari.worker.plist`
    ///      (static plist text — copied verbatim by project.yml; this literal IS
    ///      the documented match invariant, same class as `Label`),
    ///   2. the worker's `NSXPCListener(machServiceName:)` (App.runWorkerMode →
    ///      WorkerXPCListener), and
    ///   3. the shim's `NSXPCConnection(machServiceName:)` wakeup (MCPShim).
    /// It is a launchd Mach service NAME, not a filesystem path: no `sun_path`
    /// budget, no per-user path, no signed-bundle-rewrite problem — which is why
    /// MachServices is the viable demand-launch trigger where Unix `Sockets`
    /// (SockPathName) is not.
    ///
    /// IMPORTANT: the name MUST be prefixed by an app-group identifier this
    /// process belongs to (`group.com.rungie.claude-in-safari`). The macOS App
    /// Sandbox only permits a sandboxed process to `bootstrap_look_up` a custom
    /// GLOBAL Mach service when the service name lives inside the app-group
    /// namespace — WITHOUT any `temporary-exception.mach-lookup.global-name`
    /// entitlement. A non-group-prefixed name is silently lookup-denied, so the
    /// shim's `wake` never reaches launchd and the worker never demand-launches.
    /// Do NOT "simplify" this back to a bare `com.rungie.…` name. (The LaunchAgent
    /// `Label` stays `com.rungie.claude-in-safari.worker` — only the MachServices
    /// service name is group-prefixed.)
    static let machServiceName = "group.com.rungie.claude-in-safari.worker.xpc"

    /// The SMAppService handle for our agent. Constructed fresh each call; the
    /// handle is cheap and `.status` is read live from launchd.
    static func service() -> SMAppService {
        SMAppService.agent(plistName: plistName)
    }

    /// Idempotent registration. Reads `.status`; registers if not yet
    /// registered; opens System Settings → Login Items on `.requiresApproval`
    /// so the user can grant the one-time "Allow in Background" toggle (agents
    /// cannot self-enable). Returns the post-operation status. Both `runShim()`
    /// and the onboarding UI button converge here; the UI treats it as
    /// idempotent status display, never the sole registrant.
    ///
    /// Body mirrors the spike's `runSpikeRegistration()` switch.
    @discardableResult
    static func ensureRegistered() -> SMAppService.Status {
        let svc = service()
        let pre = svc.status
        log.info("ensureRegistered: pre-status=\(describe(pre), privacy: .public)")
        switch pre {
        case .enabled:
            // Already registered, approved ("Allow in Background" granted), and
            // armed for MachServices demand-launch. Nothing to do — return as-is.
            //
            // We intentionally do NOT migrate/re-register an older plist here.
            // This is a single-installer, pre-App-Store tool (Craig is the only
            // person who has ever installed it), so there is no fleet of old
            // resident-KeepAlive registrations to upgrade. Critically,
            // re-registering a Login Item DROPS its "Allow in Background"
            // approval, bouncing the agent back to `.requiresApproval` on every
            // shim startup — launchd then refuses to demand-launch the worker and
            // the shim hangs forever at "Preparing session". So `.enabled` must
            // simply succeed.
            log.info("ensureRegistered: already enabled; no action")
            return .enabled
        case .requiresApproval:
            // The user has registered but not yet toggled "Allow in Background".
            SMAppService.openSystemSettingsLoginItems()
            return .requiresApproval
        case .notRegistered, .notFound:
            do {
                try svc.register()
                log.info("ensureRegistered: register() OK; post-status=\(describe(svc.status), privacy: .public)")
            } catch {
                log.error("ensureRegistered: register() failed: \(String(describing: error), privacy: .public)")
            }
            // After a successful register, status often transitions to
            // .requiresApproval (first-ever registration on this machine).
            // Surface the Login Items pane so the user can approve.
            if svc.status == .requiresApproval {
                SMAppService.openSystemSettingsLoginItems()
            }
            return svc.status
        @unknown default:
            log.error("ensureRegistered: unknown SMAppService.Status raw=\(svc.status.rawValue, privacy: .public)")
            return svc.status
        }
    }

    /// Human-readable name for an `SMAppService.Status`, used in logs and the
    /// onboarding UI.
    static func describe(_ status: SMAppService.Status) -> String {
        switch status {
        case .notRegistered:   return "notRegistered"
        case .enabled:         return "enabled"
        case .requiresApproval: return "requiresApproval"
        case .notFound:        return "notFound"
        @unknown default:      return "unknown(\(status.rawValue))"
        }
    }
}
