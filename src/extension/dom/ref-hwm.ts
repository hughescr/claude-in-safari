/**
 * The global high-water mark of issued ref numbers (the background half of
 * the ref system; see `src/shared/refs.ts`).
 *
 * The page registry gives each element a permanent number; this store makes
 * sure a number is never handed out twice anywhere: across tabs, documents (a
 * navigation replaces the ISOLATED world and its registry), tab closes, tab-id
 * reuse and background-page restarts. It holds ONE number, the highest ref
 * number any injected function has reported in any tab. Allocating injected
 * functions receive it and number above it. There is no per-tab state.
 *
 * - Updates are max-wins, so a late load can never lower the mark.
 * - Allocating calls ({@link RefHwmStore.allocate}) run one at a time through
 *   a single promise chain, so two calls are never handed the same mark, and
 *   each waits for the new mark to be written before its result is returned.
 *   If that write fails, the call fails (`internal_error`) instead of
 *   returning refs, so a ref the caller has seen is never above the persisted
 *   mark. The in-memory mark stays raised and the page keeps its numbers: the
 *   next call that writes the mark returns them.
 * - Every wait is bounded, so one hung tab or storage call cannot block
 *   `find` / `read_page` in every tab: the injected call
 *   ({@link REF_HWM_RUN_WAIT_MS}), each mark write
 *   ({@link REF_HWM_WRITE_WAIT_MS}) and each load attempt
 *   ({@link REF_HWM_LOAD_WAIT_MS}). A call also has an overall budget
 *   ({@link REF_HWM_CALL_BUDGET_MS}) from when it was queued: if, once its
 *   turn comes and the mark is loaded, less than the longest its injected
 *   call and mark write can take ({@link REF_HWM_TURN_MAX_MS}) is left, it
 *   fails at once (`internal_error`, `nothingNumbered`) without running.
 *   A call can pass shorter limits of its own (`RefHwmCallLimits`): the
 *   page-diff snapshot hop does, so its turn never starts after the app has
 *   stopped waiting for it.
 * - An allocating call given `hwm` and reserve `R` never issues a new
 *   number above `hwm + R`, whatever the page's counter (the registry's
 *   `refNumberFor` takes that ceiling). When the injected call times out or
 *   fails, the page may still have numbered elements (or may yet number
 *   them: a late call still runs), all at or below `hwm + R`. The mark is
 *   then raised to `hwm + R` in memory at once, so the next call numbers
 *   above anything the failed one could have issued; writing it is
 *   attempted with a bounded wait, and if that write fails, no ref is
 *   returned until a later write stores a mark covering it (each call's
 *   commit, above). A late result is still folded in (max wins). The
 *   exception is a failure the handler marked `nothingNumbered` (see
 *   `src/shared/refs.ts`): the page provably numbered nothing, so there is
 *   nothing to reserve. Other failures are not told apart: Safari's
 *   `executeScript` rejection messages are not a reliable sign that the
 *   function never ran.
 * - A rise seen by a consumer tool ({@link RefHwmStore.observe}) is written
 *   without waiting.
 * - Nothing is written before the persisted mark has been loaded: writing a
 *   lower mark over it would let numbers be reused after a restart. An
 *   allocating call on an unloaded store first waits for the load in flight,
 *   then re-reads storage directly (each bounded), and fails with
 *   `internal_error` rather than number from a mark that may be too low.
 *
 * Storage is attached by the background composition root
 * ({@link RefHwmStore.attachStorage}); without it (tests) the mark lives in
 * memory only. The store is a module-level singleton; tests call
 * {@link resetRefHwmForTesting} between cases.
 */

import { InternalError } from '../../errors';
import { isNothingNumbered, nothingNumbered, type RefHwm, type RefHwmCallLimits } from '../../shared';

/** What storage holds: the mark under its own key, and the retired ref maps' highest number. */
export interface PersistedRefHwm {
    /** The mark stored under `csc:refhwm:v1` (any of its shapes); 0 when absent. */
    persisted: number
    /** Highest ref number or counter in the retired ref-map values; 0 when absent. */
    seed:      number
}

/** Storage access for the mark (built by `makeRefHwmStorage` in the background). */
export interface RefHwmStorage {
    /** The persisted values, or `undefined` when storage cannot be read. */
    read(): Promise<PersistedRefHwm | undefined>
    /**
     * Write `{ mark }`; `true` when written. Only called once the stored
     * values have been read, with a mark at or above both of them.
     */
    write(mark: number): Promise<boolean>
}

/** Calls `fire` after `ms` milliseconds; the returned function cancels it. */
export type RefHwmTimer = (ms: number, fire: () => void) => () => void;

/** Milliseconds on a monotonic clock. */
export type RefHwmClock = () => number;

interface RefHwmStorageOptions {
    /** Where a failed write is reported (the background page console). */
    warn:   (message: string) => void
    /** Bounds every wait (load, injected call, write). Test seam. */
    timer?: RefHwmTimer
    /** Measures how long a call waited for its turn. Test seam. */
    now?:   RefHwmClock
}

/** {@link RefHwm} plus the persistence operations. */
export interface RefHwmStore extends RefHwm {
    /** Persist the mark through `storage`; the mark counts as unloaded until {@link load} succeeds. */
    attachStorage(storage: RefHwmStorage, options: RefHwmStorageOptions): void
    /**
     * Read the persisted mark and merge it in (max-wins, together with the
     * retired ref maps' seed). `true` when storage was read (or none is
     * attached). Concurrent calls share one read.
     */
    load(): Promise<boolean>
    /**
     * Write the mark if it is above what storage holds. `true` when storage
     * now holds the current mark (or none is attached); `false` when the
     * write failed or timed out, or the mark has not been loaded yet.
     */
    flush(): Promise<boolean>
    /** Test helper: forget the mark, storage and queued work. */
    clearAll(): void
}

/** How long an allocating call waits for each attempt to load the mark. */
export const REF_HWM_LOAD_WAIT_MS = 3000;

/**
 * How long an allocating call waits for its injected call. Above the
 * `read_page` walk's own 3 s limit (plus injection and transfer of its
 * result); below the app's 30 s per-request timeout, so the caller gets this
 * error rather than a bare timeout. Calls queued behind it are kept within
 * that timeout by {@link REF_HWM_CALL_BUDGET_MS}.
 */
export const REF_HWM_RUN_WAIT_MS = 10_000;

/**
 * How long a write of the mark may take before it counts as failed. A write
 * normally takes milliseconds; a callback that never fires must not block
 * later writes or the allocating call waiting for it.
 */
export const REF_HWM_WRITE_WAIT_MS = 4000;

/**
 * The longest a turn can take from the start of its injected call: the call
 * ({@link REF_HWM_RUN_WAIT_MS}), then one write of the mark (the commit, or
 * the reserve after a failure), which may first wait for a write already in
 * flight (each {@link REF_HWM_WRITE_WAIT_MS}). 18 s.
 */
export const REF_HWM_TURN_MAX_MS = REF_HWM_RUN_WAIT_MS + 2 * REF_HWM_WRITE_WAIT_MS;

/**
 * Most time an allocating call may take from when it is queued to its
 * reply. The app's 30 s request timeout also covers transport and the
 * background's wait for hydration before it dispatches the request (at most
 * 5 s), so this leaves about 1 s for transport. A call whose wait for its
 * turn and for the mark's load leaves less than {@link REF_HWM_TURN_MAX_MS}
 * of this (it waited more than 6 s) fails at once without running, so no
 * call replies more than 24 s after it was queued.
 */
export const REF_HWM_CALL_BUDGET_MS = 24_000;

/** The time limits of an allocating call that passes none of its own. */
export const REF_HWM_DEFAULT_LIMITS: RefHwmCallLimits = {
    budgetMs:  REF_HWM_CALL_BUDGET_MS,
    runWaitMs: REF_HWM_RUN_WAIT_MS,
    turnMaxMs: REF_HWM_TURN_MAX_MS,
};

const TIMED_OUT = Symbol('timed-out');

function realTimer(ms: number, fire: () => void): () => void {
    const id = setTimeout(fire, ms);
    return () => {
        clearTimeout(id);
    };
}

function realClock(): number {
    return globalThis.performance.now();
}

function noop(): void { /* nothing */ }

/** `run(hwm)` as a promise; a synchronous throw becomes a rejection. */
async function invoke<T>(run: (hwm: number) => Promise<T>, hwm: number): Promise<T> {
    return run(hwm);
}

/** `storage.write(mark)`, `false` when it throws (synchronously or not) or rejects; never rejects. */
async function writeMark(storage: RefHwmStorage, mark: number): Promise<boolean> {
    try {
        return await storage.write(mark);
    } catch{
        return false;
    }
}

class RefHwmImpl implements RefHwmStore {
    private mark = 0;

    /** What storage is believed to hold. */
    private persisted = 0;

    /** False from `attachStorage` until a load succeeds. */
    private loaded = true;

    private storage: RefHwmStorage | undefined;

    private warn: (message: string) => void = noop;

    private timer: RefHwmTimer = realTimer;

    private now: RefHwmClock = realClock;

    /** Bumped by {@link clearAll}, so late callbacks from before it do nothing. */
    private epoch = 0;

    /** The load in flight, shared by concurrent callers. */
    private loading: Promise<boolean> | undefined;

    /** Tail of the allocation chain; never rejects. */
    private allocations: Promise<void> = Promise.resolve();

    /** Tail of the write chain; never rejects. */
    private writes: Promise<boolean> = Promise.resolve(true);

    /** A queued write that has not started yet; later flushes share it (it writes the mark current when it starts). */
    private queuedWrite: Promise<boolean> | undefined;

    public get(): number {
        return this.mark;
    }

    public observe(counter: number): void {
        if(this.raise(counter)) {
            void this.flush();
        }
    }

    public allocate<T extends { counter: number }>(
        location: string,
        reserve: number,
        run: (hwm: number) => Promise<T>,
        limits: RefHwmCallLimits = REF_HWM_DEFAULT_LIMITS
    ): Promise<T> {
        const queuedAt = this.now();
        const turn = this.allocations.then(() => this.allocateNow(location, reserve, run, queuedAt, limits));
        // The next call waits for this one to settle either way: a rejected
        // call must not wedge the chain. Every wait inside a turn is bounded.
        this.allocations = turn.then(noop).catch(noop);
        return turn;
    }

    public attachStorage(storage: RefHwmStorage, options: RefHwmStorageOptions): void {
        this.storage = storage;
        this.loaded = false;
        this.warn = options.warn;
        this.timer = options.timer ?? realTimer;
        this.now = options.now ?? realClock;
    }

    public load(): Promise<boolean> {
        this.loading ??= this.loadNow().finally(() => {
            this.loading = undefined;
        });
        return this.loading;
    }

    public flush(): Promise<boolean> {
        if(this.queuedWrite !== undefined) {
            return this.queuedWrite;
        }
        // `catch`: the chain's tail must never reject, or every later write
        // would fail with it.
        const next = this.writes.then(() => {
            this.queuedWrite = undefined;
            return this.writeNow();
        }).catch(() => false);
        this.queuedWrite = next;
        this.writes = next;
        return next;
    }

    public clearAll(): void {
        this.mark = 0;
        this.persisted = 0;
        this.loaded = true;
        this.storage = undefined;
        this.warn = noop;
        this.timer = realTimer;
        this.now = realClock;
        this.epoch += 1;
        this.loading = undefined;
        this.allocations = Promise.resolve();
        this.writes = Promise.resolve(true);
        this.queuedWrite = undefined;
    }

    private async allocateNow<T extends { counter: number }>(
        location: string,
        reserve: number,
        run: (hwm: number) => Promise<T>,
        queuedAt: number,
        limits: RefHwmCallLimits
    ): Promise<T> {
        await this.ensureLoaded(location);
        this.ensureTimeLeft(location, queuedAt, limits);
        const result = await this.runBounded(location, reserve, run, limits.runWaitMs);
        this.raise(result.counter);
        await this.commit(location);
        return result;
    }

    /**
     * Fail the call, before anything runs, when what is left of its budget
     * (`limits.budgetMs`, by default {@link REF_HWM_CALL_BUDGET_MS}, counted
     * from `queuedAt`) is less than the turn can take (`limits.turnMaxMs`, by
     * default {@link REF_HWM_TURN_MAX_MS}).
     */
    private ensureTimeLeft(location: string, queuedAt: number, limits: RefHwmCallLimits): void {
        const waitedMs = this.now() - queuedAt;
        if(waitedMs + limits.turnMaxMs <= limits.budgetMs) {
            return;
        }
        throw nothingNumbered(new InternalError(
            `${location}: earlier find / read_page calls kept this call waiting too long for it to finish in time, so it did not run; try again`,
            { reason: 'queue-timeout', waitedMs: Math.round(waitedMs), budgetMs: limits.budgetMs }
        ));
    }

    /**
     * `run(mark)`, bounded by `runWaitMs`. On a timeout or a
     * rejection the mark is first raised to `mark + reserve` and a write of it
     * is attempted (see the module comment), then the call fails. A rejection marked
     * `nothingNumbered` (the page provably numbered nothing) fails the call
     * without raising the mark.
     */
    private async runBounded<T extends { counter: number }>(
        location: string,
        reserve: number,
        run: (hwm: number) => Promise<T>,
        runWaitMs: number
    ): Promise<T> {
        const hwm = this.mark;
        const pending = invoke(run, hwm);
        let outcome: T | typeof TIMED_OUT;
        try {
            outcome = await this.bounded(pending, runWaitMs);
        } catch (err) {
            if(!isNothingNumbered(err)) {
                await this.reserveAbove(hwm, reserve);
            }
            throw err;
        }
        if(outcome !== TIMED_OUT) {
            return outcome;
        }
        const epoch = this.epoch;
        void pending.then(late => this.foldLate(epoch, late.counter)).catch(noop);
        await this.reserveAbove(hwm, reserve);
        throw new InternalError(
            `${location}: the page did not respond in time; try again`,
            { reason: 'page-timeout', timeoutMs: runWaitMs }
        );
    }

    /** A timed-out call's late result: folded in (max wins) unless the store was reset since. */
    private foldLate(epoch: number, counter: number): void {
        if(epoch === this.epoch) {
            this.observe(counter);
        }
    }

    /**
     * Raise the mark to `hwm + reserve` (the next call numbers above it) and
     * attempt to write it, waiting a bounded time for the write.
     */
    private async reserveAbove(hwm: number, reserve: number): Promise<void> {
        this.raise(hwm + reserve);
        // A failed write is logged by `writeNow`; the next call's own commit
        // covers the raised mark before it returns any ref.
        await this.flush();
    }

    /** Make sure storage holds the current mark; fail the call otherwise. */
    private async commit(location: string): Promise<void> {
        const needed = this.mark;
        if(this.storage === undefined || needed <= this.persisted) {
            return;
        }
        await this.flush();
        if(this.persisted >= needed) {
            return;
        }
        throw new InternalError(
            `${location}: refs cannot be issued because extension storage did not save the ref counter; try again`,
            { reason: 'ref-mark-unwritten' }
        );
    }

    /**
     * Make sure the persisted mark has been merged in: wait for the load in
     * flight (hydration), then read storage directly; each wait is bounded.
     */
    private async ensureLoaded(location: string): Promise<void> {
        if(this.loaded) {
            return;
        }
        const inFlight = this.loading;
        if(inFlight !== undefined && await this.loadedWithin(inFlight)) {
            return;
        }
        if(await this.loadedWithin(this.loadNow())) {
            return;
        }
        throw new InternalError(
            `${location}: refs cannot be issued because extension storage is unreadable; try again`,
            { reason: 'ref-mark-unreadable' }
        );
    }

    /** `load`'s value, or `false` once {@link REF_HWM_LOAD_WAIT_MS} pass first. */
    private async loadedWithin(load: Promise<boolean>): Promise<boolean> {
        return await this.bounded(load, REF_HWM_LOAD_WAIT_MS) === true;
    }

    /** `promise`'s outcome, or {@link TIMED_OUT} once `ms` pass first. The timer is cancelled when `promise` settles. */
    private async bounded<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
        let cancel = noop;
        const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
            cancel = this.timer(ms, () => {
                resolve(TIMED_OUT);
            });
        });
        try {
            return await Promise.race([promise, timeout]);
        } finally {
            cancel();
        }
    }

    private async loadNow(): Promise<boolean> {
        const storage = this.storage;
        if(storage === undefined) {
            return true;
        }
        let stored: PersistedRefHwm | undefined;
        try {
            stored = await storage.read();
        } catch{
            stored = undefined;
        }
        if(stored === undefined) {
            return false;
        }
        this.raise(stored.persisted);
        this.raise(stored.seed);
        this.persisted = Math.max(this.persisted, stored.persisted);
        this.loaded = true;
        return true;
    }

    private async writeNow(): Promise<boolean> {
        const storage = this.storage;
        if(storage === undefined) {
            return true;
        }
        if(!this.loaded) {
            return false;
        }
        const mark = this.mark;
        if(mark <= this.persisted) {
            return true;
        }
        const pending = writeMark(storage, mark);
        const written = await this.bounded(pending, REF_HWM_WRITE_WAIT_MS);
        if(written === TIMED_OUT) {
            const epoch = this.epoch;
            void pending.then(ok => this.lateWrite(epoch, mark, ok));
            this.warn(`ref high-water mark ${mark.toString()} was not written to storage.local within ${REF_HWM_WRITE_WAIT_MS.toString()} ms; refs are not issued until it is`);
            return false;
        }
        if(written) {
            this.persisted = Math.max(this.persisted, mark);
        } else {
            this.warn(`ref high-water mark ${mark.toString()} could not be written to storage.local; refs are not issued until it is`);
        }
        return written;
    }

    /**
     * A write that timed out settled after all (`ok`: it landed). Later
     * writes did not wait for it, so it may have landed after a higher one
     * and lowered what storage holds: storage now holds `mark`. Rewrite the
     * current mark if it is higher. (Until that rewrite lands, storage is
     * below numbers already returned; only an unload in that moment could
     * lose them.) Nothing to do when it failed or the store was reset since.
     */
    private lateWrite(epoch: number, mark: number, ok: boolean): void {
        if(!ok || epoch !== this.epoch) {
            return;
        }
        this.persisted = mark;
        if(this.mark > mark) {
            void this.flush();
        }
    }

    /** Max-wins update; true when the mark rose. Ignores non-finite values. */
    private raise(counter: number): boolean {
        if(!Number.isFinite(counter) || counter <= this.mark) {
            return false;
        }
        this.mark = counter;
        return true;
    }
}

const singleton = new RefHwmImpl();

/** Module-level singleton shared by every ref-handling tool handler. */
export const refHwm: RefHwmStore = singleton;

/** Test helper: forget the mark, any attached storage and queued work. */
export function resetRefHwmForTesting(): void {
    singleton.clearAll();
}
