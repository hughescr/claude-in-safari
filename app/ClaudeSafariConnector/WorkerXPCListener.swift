import Foundation
import os.log

// MARK: - WorkerXPCListener — demand-launch wakeup seam (plan §0, File 2)
//
// MachServices demand-launch rendezvous. The worker is no longer resident
// (plist RunAtLoad=false / KeepAlive=false, File 1); launchd arms the
// `WorkerService.machServiceName` Mach port at load and demand-spawns the
// worker on the FIRST XPC message to that service. This object is what the
// worker vends on that name so launchd has somewhere to hand the check-in
// connection.
//
// ## What XPC does and does NOT carry
//
// XPC here is ONLY the wakeup + "rendezvous is up" signal. NO JSON-RPC, NO
// session bytes ride XPC. The entire per-mcpUuid Unix-socket quartet
// (`worker.accept.sock` rendezvous + `<uuid>.mcp.sock` relay + `<uuid>.sock`
// appex + dispatcher/server) is preserved byte-for-byte and stays SELF-BOUND
// by the worker inside the App-Group container (never launchd-owned, never
// /tmp). The shim's flow after the XPC ack is unchanged: connect the Unix
// rendezvous, handshake `{mcpUuid}` → `{ready}`, relay over `<uuid>.mcp.sock`.
//
// ## Why the handler is thin
//
// `runWorkerMode()` calls `manager.startAcceptLoop(acceptURL:)` BEFORE resuming
// this listener, so the rendezvous socket is already bound by the time launchd
// can deliver any XPC connection. The handler therefore only has to (a) confirm
// the rendezvous bind actually succeeded (defensive — `startAcceptLoop` throws
// and aborts the worker if it didn't, so under normal startup this is always
// true) and (b) ack so the shim proceeds to the Unix-socket handshake. Idle-exit
// lives in WorkerSessionManager (File 5), not here.

// MARK: - XPC interface

/// The Mach-service interface the worker vends and the shim calls. A single
/// trivial `wake` method: its only contract is "if this reply arrives, the
/// worker is up and the rendezvous Unix socket is bound; connect to it." The
/// shim does NOT depend on the reply payload beyond its arrival (a returned
/// reply means the demand-launch + rendezvous bring-up completed).
@objc(WorkerWakeProtocol)
protocol WorkerWakeProtocol {
    /// Wake/confirm. `ready == true` iff the rendezvous listener is bound. The
    /// reply block arriving at all is the load-bearing signal; `ready` is an
    /// extra defensive bit (the worker aborts before vending this service if the
    /// bind failed, so in practice it is always true when a reply arrives).
    func wake(withReply reply: @escaping (_ ready: Bool) -> Void)
}

// MARK: - Listener

/// Owns the `NSXPCListener(machServiceName:)` the worker vends for demand-launch.
/// Retain this for the worker's process lifetime (stored in `runWorkerMode`);
/// dropping it would tear down the Mach service and break re-launch wakeups.
final class WorkerXPCListener: NSObject, NSXPCListenerDelegate, WorkerWakeProtocol {

    private let listener: NSXPCListener
    private let logger: Logger

    /// Reports whether the rendezvous Unix listener is currently bound. Injected
    /// from `runWorkerMode` so this object does not reach into WorkerSessionManager
    /// directly (keeps the wakeup seam decoupled from session ownership).
    private let rendezvousIsBound: () -> Bool

    /// - Parameters:
    ///   - machServiceName: the launchd-registered service name. Defaults to the
    ///     single-source-of-truth `WorkerService.machServiceName`; overridable in
    ///     tests (which use `.anonymous`-style injection instead — see File 10).
    ///   - rendezvousIsBound: closure reporting if `worker.accept.sock` is bound.
    ///   - logger: os.log channel (reuses the `[worker]`-prefixed logger).
    init(
        machServiceName: String = WorkerService.machServiceName,
        rendezvousIsBound: @escaping () -> Bool,
        logger: Logger
    ) {
        self.listener = NSXPCListener(machServiceName: machServiceName)
        self.rendezvousIsBound = rendezvousIsBound
        self.logger = logger
        super.init()
        self.listener.delegate = self
    }

    /// Resume the listener so launchd's MachServices check-in has a delegate to
    /// hand the demand-launch connection to. MUST be called AFTER the rendezvous
    /// `startAcceptLoop` has bound `worker.accept.sock`, so any wakeup that
    /// arrives finds the rendezvous already up.
    func resume() {
        listener.resume()
        logger.info("[worker] XPC wakeup listener resumed on \(WorkerService.machServiceName, privacy: .public)")
    }

    // MARK: NSXPCListenerDelegate

    func listener(_ listener: NSXPCListener,
                  shouldAcceptNewConnection newConnection: NSXPCConnection) -> Bool {
        newConnection.exportedInterface = NSXPCInterface(with: WorkerWakeProtocol.self)
        newConnection.exportedObject = self
        newConnection.resume()
        logger.info("[worker] accepted XPC wakeup connection")
        return true
    }

    // MARK: WorkerWakeProtocol

    func wake(withReply reply: @escaping (Bool) -> Void) {
        let bound = rendezvousIsBound()
        logger.info("[worker] XPC wake; rendezvous bound=\(bound, privacy: .public)")
        reply(bound)
    }
}
