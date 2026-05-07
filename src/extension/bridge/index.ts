/**
 * Public barrel for the extension's native-messaging bridge.
 *
 * Per the boundaries config, only `index.ts` is publicly importable from
 * `src/extension/bridge`. Background composition imports the
 * {@link ReconnectingBridge}; tests import the lower-level {@link NativePort}
 * to drive specific edge cases.
 */

export { NativePort } from './native-port';
export type {
    ConnectNativeFn,
    DisconnectHandler,
    MessageHandler,
    NativePortOptions,
    NativePortState,
    ParseErrorHandler,
    PortLike
} from './native-port';

export { ReconnectingBridge } from './reconnect';
export type {
    BridgeStatus,
    EnvelopeListener,
    ReconnectingBridgeOptions,
    StatusListener
} from './reconnect';
