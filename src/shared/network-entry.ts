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
     * `<name>: <message>` (a page abort is `AbortError: …`; a request that
     * ended while its page was unloading is `AbortError: the page was
     * unloading: <its own error>`). An XHR that
     * ended with status 0: `AbortError: the request was aborted`,
     * `TimeoutError: the request timed out` or `network error`, by the event
     * that ended it.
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
 * given (`XHR_ABORT_ERROR` in the network shim); a request that ended while
 * its page was unloading is recorded under the same name. A page abort with a
 * reason of its own rejects with that reason instead, and is not recognised.
 */
export function isPageAbortError(error: string): boolean {
    return error.startsWith('AbortError');
}
