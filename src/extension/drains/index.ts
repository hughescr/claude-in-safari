/**
 * Public barrel for the `ext-drains` module.
 *
 * Exposes the tool handlers for `read_console_messages` and
 * `read_network_requests`, plus the {@link DrainSource} adapter type that the
 * `ext-bg` composition root implements over its `BufferStore` instance.
 */

export type {
    ConsoleMatcher,
    DrainConsoleEntry,
    DrainNetworkEntry,
    DrainSource,
    TabUrlLookup,
    WorkerFactory,
    WorkerLike
} from './handlers';
export type { ActivitySource } from './activity';
export { buildActivityLog } from './activity';
export {
    buildReadConsoleMessagesHandler,
    buildReadNetworkRequestsHandler,
    makeWorkerConsoleMatcher
} from './handlers';
