/**
 * The captured network entry: the one definition shared by the shim that
 * records it (`ext-shims`, `CapturedNetworkRequest`) and the drain handler that
 * serves it (`ext-drains`, `DrainNetworkEntry`). Both consumers may import
 * only `shared`, so the shape lives here rather than being declared twice.
 *
 * The shape matches the upstream `read_network_requests` tool fairly closely
 * so the drain handler can pass it through after light filtering.
 *
 * `TType` is the request kind: the shim records only `'fetch' | 'xhr'`; the
 * drain handler accepts any string.
 */
export interface NetworkEntry<TType extends string = string> {
    /** `Date.now()` at request start. */
    t:                  number
    /** Populated on completion (success or error). */
    durationMs?:        number
    type:               TType
    method:             string
    url:                string
    requestHeaders?:    Record<string, string>
    requestBody?:       string | null
    /**
     * `true` when the captured `requestBody` was truncated to fit within the
     * MAX_BODY_BYTES cap. Mirrors {@link responseTruncated} so callers can
     * distinguish a body that legitimately ends at the cap from one that
     * was cut. Only applies to readable string bodies — `[unread body: …]`
     * placeholders are never truncated and do not set this flag.
     */
    requestTruncated?:  boolean
    status?:            number
    responseHeaders?:   Record<string, string>
    responseBody?:      string
    responseTruncated?: boolean
    /**
     * Why the request never produced a response. A fetch: its rejection,
     * `<name>: <message>` (a page abort is `AbortError: …`). An XHR that
     * ended with status 0: `AbortError: the request was aborted`,
     * `TimeoutError: the request timed out` or `network error`, by the event
     * that ended it. Either, when its page's unloading cancelled it, is
     * re-recorded as `AbortError: the page was unloading: <its own error>`
     * ({@link unloadCancelledError}).
     */
    error?:             string
    /**
     * Set when OUR capture machinery skipped or failed an observation of this
     * request (as opposed to {@link error}, which is the request's own
     * failure). Format: `<stage>: <reason>`, multiple failures joined with
     * `; `, capped at 256 characters (whole items only). Both parts come from
     * a fixed vocabulary that never carries page-supplied text. The page's
     * request/response were NOT affected; fields the failing stage would have
     * populated may be missing or partial. Request-side/diagnostic, so every
     * `details` projection keeps it.
     */
    captureError?:      string
}

/**
 * Whether a request's `error` says the page aborted it: the `AbortError`
 * DOMException name, which a fetch rejected by `AbortController.abort()`
 * carries (`AbortError: <message>`) and an XHR whose `abort` event fired is
 * given (`XHR_ABORT_ERROR` in the network shim); a request cancelled by its
 * page unloading is re-recorded under the same name ({@link unloadCancelledError}).
 * A page abort with a reason of its own rejects with that reason instead, and
 * is not recognised.
 */
export function isPageAbortError(error: string): boolean {
    return error.startsWith('AbortError');
}

/** `error` prefix of a request cancelled by its page unloading. */
const PAGE_UNLOADING_ERROR = 'AbortError: the page was unloading';

/** Cap on a request's `error`, in UTF-16 code units, as the network shim caps it. */
const MAX_ERROR_CHARS = 256;

/**
 * Whether `entry` ended the way a request its page's unloading cancelled
 * ends: with no response (no status, or an XHR's status 0) and an `error`
 * that is neither the page's own abort (`AbortError`, already not a failure)
 * nor its own timer's `TimeoutError` (a real failure), read from the error's
 * name. Whether the unloading did cancel it is decided by when it ended (the
 * background's `BufferStore.markUnloadCancelled`), never by its message.
 */
export function endedLikeUnloadCancel(entry: Pick<NetworkEntry, 'status' | 'error'>): boolean {
    const error = entry.error;
    if(error === undefined || (entry.status !== undefined && entry.status !== 0)) {
        return false;
    }
    return !isPageAbortError(error) && !error.startsWith('TimeoutError');
}

/**
 * The `error` a request cancelled by its page unloading is recorded with:
 * `AbortError: the page was unloading: <its own error>`, at most 256 UTF-16
 * code units (never ending on the high half of a surrogate pair). The
 * `AbortError` name makes {@link isPageAbortError} true, so it is not a
 * failure.
 */
export function unloadCancelledError(error: string): string {
    const text = `${PAGE_UNLOADING_ERROR}: ${error}`;
    if(text.length <= MAX_ERROR_CHARS) {
        return text;
    }
    // A code point above U+FFFF starting at the last kept unit is a pair the cut would split.
    const splitsPair = (text.codePointAt(MAX_ERROR_CHARS - 1) ?? 0) > 0xFF_FF;
    return text.slice(0, splitsPair ? MAX_ERROR_CHARS - 1 : MAX_ERROR_CHARS);
}
