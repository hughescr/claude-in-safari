/**
 * Public barrel for the extension's native-messaging bridge.
 *
 * Per the boundaries config, only `index.ts` is publicly importable from
 * `src/extension/bridge`. Background composition imports the
 * {@link ReconnectingBridge}; tests import the lower-level {@link NativePort}
 * to drive specific edge cases.
 */

export {
    BRIDGE_HEARTBEAT_ALARM,
    BRIDGE_RECOVER_ALARM,
    installBridgeAlarms,
    makeRecoverAlarmTrigger
} from './alarms';
export type { AlarmsLike, BridgeLike  } from './alarms';

export { ACK_TIMEOUT_MS, FragmentDeliveryError, NativePort } from './native-port';
export type {
    ConnectNativeFn,
    DisconnectHandler,
    MessageHandler,
    NativePortOptions,
    NativePortState,
    ParseErrorHandler,
    PortLike
} from './native-port';

export { MAX_QUEUED_REPLACEMENTS, ReconnectingBridge } from './reconnect';
export type {
    BridgeStatus,
    EnvelopeListener,
    ReconnectingBridgeOptions,
    StatusListener
} from './reconnect';
