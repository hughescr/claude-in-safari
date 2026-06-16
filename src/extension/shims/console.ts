/**
 * `console.*` + uncaught-exception capture shim.
 *
 * Overrides `window.console.{log,info,warn,error,debug,trace}` non-destructively:
 * the original methods are preserved and called with the original arguments
 * before the captured entry is dispatched. Each captured argument is run
 * through {@link safeSerialize} so the payload is structured-clone-safe across
 * the page-world → content-script → background hops.
 *
 * **Uncaught exceptions / rejections (Chrome `onlyErrors` parity):** in addition
 * to `console.*`, {@link installConsoleShim} registers
 * `window.addEventListener('error')` and a
 * `window.addEventListener('unhandledrejection')` listener. (We use the
 * additive `addEventListener('error')` lane, NOT an assignment to
 * `window.onerror`, so we never clobber a handler the page already installed —
 * the same non-destructive philosophy as the `console.*` overrides above.) An
 * uncaught throw or an unhandled promise rejection is captured as a
 * `level: 'error'`
 * {@link CapturedConsoleMessage} — matching the entries Chrome's connector
 * surfaces under `read_console_messages` with `onlyErrors: true`. These run in
 * the page world (where page exceptions actually surface), passively: the
 * listeners never `preventDefault`, so the page's own error handling is
 * untouched.
 *
 * Idempotent: the second call to {@link installConsoleShim} on the same global
 * is a no-op (guarded by a `Symbol.for` marker on the console object). This
 * matters for the page-world entry, which can be injected twice if the page
 * has multiple frames sharing a tab.
 *
 * **Size cap (data-leak mitigation):** each serialized argument is capped at
 * {@link MAX_ARG_BYTES} so a single `console.log(hugeBlob)` can't exfiltrate
 * megabytes of secrets through the capture channel. We deliberately do NOT
 * do regex-based redaction on console output — too brittle and false-positive
 * prone; the body cap is the only mitigation, identical philosophy to the
 * network-shim body cap.
 */

import { dispatchCaptured } from './dispatch';
import { safeSerialize } from './safe-serialize';

/**
 * Per-argument size cap (in UTF-8 bytes of the JSON serialization). Anything
 * larger is truncated with a trailing marker so the model can see the value
 * was clipped rather than silently dropped. We measure *bytes* (not JS string
 * `.length`, which counts UTF-16 code units) so a payload of mostly multi-byte
 * characters can't smuggle 2× to 4× the apparent size through the cap.
 */
export const MAX_ARG_BYTES = 2 * 1024;

/**
 * Per-entry size cap (sum of all serialized arg lengths). Defends against
 * arg-multiplication: a single `console.log(a, b, c, ..., z)` with many
 * just-under-{@link MAX_ARG_BYTES} arguments could otherwise leak
 * unboundedly even though no single arg trips the per-arg cap. When the
 * total exceeds this cap we truncate the args list at the boundary and
 * append a sentinel marker so the consumer sees what happened.
 *
 * 16KB chosen as 8× the per-arg cap: enough to fit a healthy multi-arg log
 * line (8 ~2KB args), small enough that arg-multiplication is bounded.
 */
export const MAX_ENTRY_BYTES = 16 * 1024;

const TRUNCATED_SUFFIX = '…[truncated]';
const ENTRY_TRUNCATED_MARKER = `[entry truncated: total exceeded ${MAX_ENTRY_BYTES / 1024}KB]`;

/**
 * Shared encoder/decoder used to measure UTF-8 byte length and to truncate
 * strings on a character boundary. Both are stateless, so a single module-level
 * instance is fine.
 */
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

/** UTF-8 byte length of a string. */
function byteLength(str: string): number {
    return utf8Encoder.encode(str).length;
}

/**
 * Truncate `str` so its UTF-8 encoding fits within `maxBytes`, never breaking
 * mid-character. The returned string's {@link byteLength} is guaranteed
 * `<= maxBytes`.
 *
 * Strategy: encode once, then walk the byte buffer back from `maxBytes` past
 * any trailing UTF-8 continuation bytes (`10xxxxxx`, range 0x80-0xBF). The
 * resulting prefix ends on a complete character boundary. We deliberately do
 * NOT use the `TextDecoder` "drop invalid sequence" trick: a non-fatal decoder
 * substitutes U+FFFD (3 bytes) for the partial sequence, which can push the
 * decoded byte count *back over* `maxBytes`.
 */
function truncateToBytes(str: string, maxBytes: number): string {
    const encoded = utf8Encoder.encode(str);
    if(encoded.length <= maxBytes) {
        return str;
    }
    let cut = maxBytes;
    // Continuation bytes: 0b10xxxxxx (0x80-0xBF). Step back so long as the
    // byte at `cut` is a continuation byte — that means the cut is mid-
    // character, so we'd be excluding the trailing partial codepoint.
    // Stops when `cut` hits zero (degenerate empty-prefix case for a too-
    // tight cap) or when `cut` lands on a leading byte (range 0x00-0x7F or
    // 0xC0-0xFF, equivalently `byte & 0xC0 !== 0x80`).
    // eslint-disable-next-line no-bitwise -- bitwise is the natural way to test UTF-8 byte category; this is the precise standard formulation.
    while(cut > 0 && encoded[cut] !== undefined && (encoded[cut]! & 0xC0) === 0x80) {
        cut -= 1;
    }
    return utf8Decoder.decode(encoded.slice(0, cut));
}

/** Levels we hook. Matches the upstream `read_console_messages` schema. */
export const CONSOLE_LEVELS = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;
export type ConsoleLevel = typeof CONSOLE_LEVELS[number];

/**
 * Levels for which a capture stack trace is worth the cost. Stack capture
 * via `new Error().stack` costs 5–50 µs per call; for high-frequency levels
 * (`log`, `info`, `debug`, `trace`) that overhead adds up on debug-heavy or
 * animation-heavy pages. We only capture for `error` and `warn` where the
 * attribution context materially aids debugging.
 */
const STACK_CAPTURE_LEVELS = new Set<ConsoleLevel>(['error', 'warn']);

/**
 * Captured console entry, sent via `dispatchCaptured('console', entry)`.
 * Defined here (not in `shared/`) because no other layer constructs one.
 */
export interface CapturedConsoleMessage {
    /** `Date.now()` at capture time. */
    t:      number
    level:  ConsoleLevel
    /** Arguments after `safeSerialize`. */
    args:   unknown[]
    /** Best-effort `location.href` if available. */
    url?:   string
    /** Best-effort capture stack. Synthesized via `new Error().stack`. */
    stack?: string
}

const INSTALL_MARKER = Symbol.for('csc.shims.console.installed');

/** Minimal `console` shape we override. Avoids pulling in DOM types. */
interface ConsoleLike {
    log:   (...args: unknown[]) => void
    info:  (...args: unknown[]) => void
    warn:  (...args: unknown[]) => void
    error: (...args: unknown[]) => void
    debug: (...args: unknown[]) => void
    trace: (...args: unknown[]) => void
}

/**
 * Mutable view of a console object, used for the actual property writes.
 * Overlaps with {@link ConsoleLike} on the level methods plus a generic key
 * surface for the install marker; keeping this separate lets `ConsoleLike`
 * (the public input shape) stay clean while the override path can write
 * arbitrary keys without `as unknown as` double casts.
 */
type WritableConsole = ConsoleLike & Record<PropertyKey, unknown>;

/**
 * Install console overrides on the given target (defaults to
 * `globalThis.console`). Returns a teardown function that restores the
 * originals (mostly for tests).
 */
export function installConsoleShim(
    target: ConsoleLike | undefined = (globalThis as { console?: ConsoleLike }).console
): () => void {
    if(target === undefined) {
        return noop;
    }
    const writable = target as WritableConsole;
    if(writable[INSTALL_MARKER] === true) {
        return noop;
    }

    const originals: Partial<Record<ConsoleLevel, (...args: unknown[]) => void>> = {};

    for(const level of CONSOLE_LEVELS) {
        const original = target[level];
        if(typeof original !== 'function') {
            continue;
        }
        originals[level] = original.bind(target);
        const wrapped = makeWrapper(level, originals[level]);
        writable[level] = wrapped;
    }

    writable[INSTALL_MARKER] = true;

    // Capture uncaught exceptions / unhandled rejections as level:'error'
    // entries (Chrome onlyErrors parity). Idempotent + independently torn down.
    const teardownErrorCapture = installErrorCapture();

    return () => {
        for(const level of CONSOLE_LEVELS) {
            const orig = originals[level];
            if(orig !== undefined) {
                writable[level] = orig;
            }
        }
        delete writable[INSTALL_MARKER];
        teardownErrorCapture();
    };
}

const ERROR_CAPTURE_MARKER = Symbol.for('csc.shims.console.errorCaptureInstalled');

/**
 * Narrow slice of the global event target we attach error listeners to. The
 * generic key surface lets us stamp the idempotency marker on the target
 * itself (a per-window marker), so a fresh window — production page-world or a
 * test env — starts unmarked without a global reset.
 */
interface ErrorEventTarget {
    addEventListener:    (type: string, handler: (ev: unknown) => void) => void
    removeEventListener: (type: string, handler: (ev: unknown) => void) => void
    [key: PropertyKey]:  unknown
}

/** Resolve the page-world global that dispatches `error` / `unhandledrejection`. */
function resolveErrorEventTarget(): ErrorEventTarget | undefined {
    const root = globalThis as { window?: unknown };
    const candidate = (root.window ?? globalThis) as Partial<ErrorEventTarget>;
    const usable = typeof candidate.addEventListener === 'function'
      && typeof candidate.removeEventListener === 'function';
    // boundary cast: usable guard confirms addEventListener+removeEventListener exist; Partial<ErrorEventTarget> cannot narrow to full type without the double cast
    return usable ? candidate as unknown as ErrorEventTarget : undefined;
}

/** `addEventListener('error')` lane: dispatch a captured level:'error' entry. */
function onUncaughtError(ev: unknown): void {
    dispatchErrorEntry(makeErrorEntry(describeErrorEvent(ev)));
}

/** `unhandledrejection` lane: dispatch a captured level:'error' entry. */
function onUnhandledRejection(ev: unknown): void {
    dispatchErrorEntry(makeErrorEntry(describeRejectionEvent(ev)));
}

/** Build the level:'error' entry shared by both uncaught-error lanes. */
function makeErrorEntry(args: unknown[]): CapturedConsoleMessage {
    const entry: CapturedConsoleMessage = {
        t:     Date.now(),
        level: 'error',
        args:  capEntryTotal(args.map(arg => capArgSize(safeSerialize(arg)))),
    };
    const url = readLocationHref();
    if(url !== undefined) {
        entry.url = url;
    }
    return entry;
}

/** Best-effort message extraction from an `ErrorEvent`-shaped object. */
function describeErrorEvent(ev: unknown): unknown[] {
    if(typeof ev !== 'object' || ev === null) {
        return [String(ev)];
    }
    const e = ev as { message?: unknown, error?: unknown };
    if(e.error instanceof Error) {
        return [`Uncaught ${e.error.name}: ${e.error.message}`, e.error.stack ?? ''];
    }
    return [typeof e.message === 'string' ? `Uncaught ${e.message}` : 'Uncaught exception'];
}

/** Best-effort reason extraction from a `PromiseRejectionEvent`-shaped object. */
function describeRejectionEvent(ev: unknown): unknown[] {
    const reason = (typeof ev === 'object' && ev !== null)
        ? (ev as { reason?: unknown }).reason
        : ev;
    if(reason instanceof Error) {
        return [`Unhandled promise rejection: ${reason.name}: ${reason.message}`, reason.stack ?? ''];
    }
    return ['Unhandled promise rejection:', reason];
}

/**
 * Register passive `error` / `unhandledrejection` listeners that dispatch a
 * captured `level: 'error'` entry. Idempotent per global (guarded by
 * {@link ERROR_CAPTURE_MARKER}); returns a teardown that removes the listeners.
 */
function installErrorCapture(): () => void {
    const target = resolveErrorEventTarget();
    // Stamp the marker on the target (the window) so it resets naturally with a
    // fresh window — production page-world has one window for its lifetime, and
    // each test env builds a new fake window — without any global reset hook.
    if(target === undefined || target[ERROR_CAPTURE_MARKER] === true) {
        return noop;
    }
    target.addEventListener('error', onUncaughtError);
    target.addEventListener('unhandledrejection', onUnhandledRejection);
    target[ERROR_CAPTURE_MARKER] = true;
    return () => {
        target.removeEventListener('error', onUncaughtError);
        target.removeEventListener('unhandledrejection', onUnhandledRejection);
        delete target[ERROR_CAPTURE_MARKER];
    };
}

/** Dispatch a captured error entry, swallowing any failure (capture must never throw). */
function dispatchErrorEntry(entry: CapturedConsoleMessage): void {
    try {
        dispatchCaptured('console', entry);
    } catch{
        // Capture path must never throw upward.
    }
}

function makeWrapper(level: ConsoleLevel, original: (...args: unknown[]) => void): (...args: unknown[]) => void {
    return function wrapped(...args: unknown[]): void {
        // Always call original first so we never delay or break the page's
        // observable behavior even if our capture path throws.
        try {
            original(...args);
        } catch{
            // Original threw — re-throw is unsafe (might break the page).
            // Swallow and continue capture.
        }

        // Capture timestamp and stack synchronously. Stack is only captured for
        // error/warn (M1): it costs 5–50 µs per call via `new Error().stack`
        // and is not worth the overhead for high-frequency levels.
        const t = Date.now();
        const stack = STACK_CAPTURE_LEVELS.has(level) ? captureStack() : undefined;

        // Defer the serialize+dispatch work to a microtask (M2) so the page's
        // caller resumes immediately after `original()` returns. Serialization
        // and dispatch are pure overhead from the page's perspective and can
        // happen on the next microtask checkpoint without any visible difference
        // in capture latency.
        //
        // Trade-off: if the page mutates a logged object between the
        // `console.log(obj)` call returning and this microtask running, capture
        // will see the mutated value (no snapshot semantics). This is the same
        // behaviour as Sentry's breadcrumb capture and is generally acceptable;
        // revisit if a real mutation-sensitivity issue is reported.
        queueMicrotask(() => {
            try {
                // L2: share a single node counter across all args so the total
                // MAX_NODES budget applies to the whole call, not per argument.
                const sharedCounter = { n: 0 };
                const cappedArgs = args.map(arg => capArgSize(safeSerialize(arg, sharedCounter)));
                const entry: CapturedConsoleMessage = {
                    t,
                    level,
                    args: capEntryTotal(cappedArgs),
                };
                const url = readLocationHref();
                if(url !== undefined) {
                    entry.url = url;
                }
                if(stack !== undefined) {
                    entry.stack = stack;
                }
                dispatchCaptured('console', entry);
            } catch{
                // Capture path must never throw upward.
            }
        });
    };
}

/**
 * Per-entry cap. Walks the args left-to-right, tallying the serialized UTF-8
 * byte length of each. Once the running total would exceed
 * {@link MAX_ENTRY_BYTES}, we stop including further args and append the
 * {@link ENTRY_TRUNCATED_MARKER} string so consumers see the entry was
 * truncated. This is a separate axis from the per-arg cap: per-arg
 * protects against a single huge blob, per-entry protects against
 * arg-multiplication (`log(a, b, c, …, z)` of medium-size args).
 *
 * Byte accounting uses `JSON.stringify` for non-strings; if it returns
 * `undefined` (e.g. a function that survived `safeSerialize`) we count
 * zero — those values were already collapsed to small placeholders
 * upstream and don't meaningfully add to the entry size.
 */
function capEntryTotal(args: unknown[]): unknown[] {
    let total = 0;
    const out: unknown[] = [];
    for(const arg of args) {
        const len = approximateByteLength(arg);
        if(total + len > MAX_ENTRY_BYTES) {
            out.push(ENTRY_TRUNCATED_MARKER);
            return out;
        }
        out.push(arg);
        total += len;
    }
    return out;
}

function approximateByteLength(value: unknown): number {
    if(typeof value === 'string') {
        return byteLength(value);
    }
    try {
        const json = JSON.stringify(value);
        return typeof json === 'string' ? byteLength(json) : 0;
    } catch{
        return 0;
    }
}

/**
 * Cap the size of a serialized console argument. Strings are truncated
 * directly with a trailing marker; anything else is left alone if its JSON
 * serialization fits, otherwise replaced with a string sentinel that
 * preserves the JSON-prefix so callers can still see the rough shape.
 *
 * Size measurement is in **UTF-8 bytes**, not JS string `.length` (UTF-16
 * code units): a string of all 4-byte emoji counts ~2× by `.length` but ~4×
 * by bytes. We slice on character boundaries so the truncated output never
 * contains a half-character.
 *
 * Functions/Errors/Elements are already small placeholders by the time they
 * reach this stage (see `safe-serialize`), so the cap mostly affects bare
 * strings, large plain objects, and arrays.
 */
function capArgSize(value: unknown): unknown {
    if(typeof value === 'string') {
        return byteLength(value) <= MAX_ARG_BYTES
            ? value
            : truncateToBytes(value, MAX_ARG_BYTES) + TRUNCATED_SUFFIX;
    }
    let serialized: string | undefined;
    try {
        // JSON.stringify is typed as `=> string` but it actually returns
        // `undefined` for `undefined` and functions — the explicit fallback
        // handles that without the assignment crashing.
        serialized = JSON.stringify(value);
    } catch{
        return value;
    }
    if(typeof serialized !== 'string' || byteLength(serialized) <= MAX_ARG_BYTES) {
        return value;
    }
    return truncateToBytes(serialized, MAX_ARG_BYTES) + TRUNCATED_SUFFIX;
}

function readLocationHref(): string | undefined {
    const loc = (globalThis as { location?: { href?: unknown } }).location;
    if(loc === undefined) {
        return undefined;
    }
    return typeof loc.href === 'string' ? loc.href : undefined;
}

function captureStack(): string | undefined {
    // `new Error().stack` is cheap and widely supported; we just want enough
    // to attribute the call. Trim the leading frames that are inside the
    // wrapper itself if possible — but only as a best-effort; some engines
    // produce stacks that don't include this frame at all.
    const stack = new Error('stack').stack;
    return typeof stack === 'string' ? stack : undefined;
}

function noop(): void {
    // Intentional fallback for "nothing to install"; see installConsoleShim.
}
