/**
 * Public barrel for the `ext-drains` module.
 *
 * Exposes the tool handlers for `read_console_messages` and
 * `read_network_requests`, plus the {@link DrainSource} adapter type that the
 * `ext-bg` composition root implements over its `BufferStore` instance.
 */

export type {
    DrainConsoleEntry,
    DrainNetworkEntry,
    DrainSource
} from './handlers';
export {
    buildReadConsoleMessagesHandler,
    buildReadNetworkRequestsHandler
} from './handlers';
