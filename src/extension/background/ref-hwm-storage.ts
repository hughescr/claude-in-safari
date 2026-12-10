/**
 * Storage access for the global ref high-water mark (`refHwm` in
 * `src/extension/dom/ref-hwm.ts`).
 *
 * The mark is stored as `{ mark: number }` under `csc:refhwm:v1`. A read also
 * accepts the two earlier shapes of that key (`{ tabs: [[tabId, mark], ...] }`,
 * with or without `floor`) by taking the largest mark (and `floor`) in them,
 * and scans the retired ref-map values (`csc:refmap:v2` / `v1`) for the
 * highest ref number or counter they hold, so the mark starts above every
 * number ever handed out. Anything unparseable contributes 0.
 *
 * Unlike `BackgroundStorage.get`, a read here tells a failed read (the store
 * must not number from 0 then) from an absent key (a fresh install).
 */

import type { PersistedRefHwm, RefHwmStorage } from '../dom';
import { isQuotaExceeded, RETIRED_REFMAP_STORAGE_KEYS, STORAGE_KEY_REF_HWM, type StorageLocalLike } from './storage';

/** `value` as a ref number: a positive safe integer, else 0. */
function asRefNumber(value: unknown): number {
    return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The mark in a stored `csc:refhwm:v1` value of any shape; 0 when none:
 * `mark`, `floor`, and the mark (second element) of each `[tabId, mark]` pair
 * of the earlier `tabs` shape, whichever is largest. Tab ids are not marks.
 */
export function parseStoredRefHwm(raw: unknown): number {
    if(!isRecord(raw)) {
        return 0;
    }
    let max = Math.max(asRefNumber(raw.mark), asRefNumber(raw.floor));
    if(Array.isArray(raw.tabs)) {
        for(const pair of raw.tabs as unknown[]) {
            if(Array.isArray(pair)) {
                max = Math.max(max, asRefNumber((pair as unknown[])[1]));
            }
        }
    }
    return max;
}

/** A `ref_<digits>` string anywhere in a retired ref map. */
const RETIRED_REF_PATTERN = /^ref_(\d{1,15})$/;
/** Fields of a retired ref map that held a ref counter (`nextSeq` is the next number). */
const RETIRED_COUNTER_KEYS: ReadonlySet<string> = new Set(['nextSeq', 'counter']);
/** Most values visited in one retired ref map (bounds the scan of a corrupt value). */
const RETIRED_SCAN_LIMIT = 1_000_000;

function refNumberInString(value: string): number {
    const match = RETIRED_REF_PATTERN.exec(value);
    return match === null ? 0 : asRefNumber(Number(match[1]));
}

/**
 * The highest ref number (`ref_N` string, as a value or a key) or ref counter
 * (`nextSeq` / `counter` field) anywhere in a retired ref-map value; 0 when
 * none. Iterative and bounded, so a corrupt or huge value cannot overflow the
 * stack or run unbounded.
 */
export function highestRefInRetiredMap(raw: unknown): number {
    let max = 0;
    const stack: { value: unknown, key: string | undefined }[] = [{ value: raw, key: undefined }];
    for(let visited = 0; visited < RETIRED_SCAN_LIMIT; visited += 1) {
        const item = stack.pop();
        if(item === undefined) {
            break;
        }
        const { value, key } = item;
        if(typeof value === 'string') {
            max = Math.max(max, refNumberInString(value));
        } else if(typeof value === 'number' && key !== undefined && RETIRED_COUNTER_KEYS.has(key)) {
            max = Math.max(max, asRefNumber(value));
        } else if(Array.isArray(value)) {
            for(const child of value as unknown[]) {
                stack.push({ value: child, key: undefined });
            }
        } else if(isRecord(value)) {
            for(const [childKey, child] of Object.entries(value)) {
                max = Math.max(max, refNumberInString(childKey));
                stack.push({ value: child, key: childKey });
            }
        }
    }
    return max;
}

/** Write `{ mark }`; `'quota'` when the write was refused for quota. */
async function setMark(local: StorageLocalLike, mark: number): Promise<'written' | 'quota' | 'failed'> {
    try {
        await local.set({ [STORAGE_KEY_REF_HWM]: { mark } });
        return 'written';
    } catch (err) {
        return isQuotaExceeded(err) ? 'quota' : 'failed';
    }
}

/**
 * Build the {@link RefHwmStorage} the ref store persists through. Reads and
 * writes go to `local` directly: a failed read must be told from an absent
 * key, and a quota rejection of the mark from other failures.
 *
 * The mark key itself is never removed or pruned. When its write is refused
 * for quota, the retired ref-map keys (which may be what fills the quota) are
 * removed and the write is retried once. The store only writes a mark at or
 * above everything it read, the retired keys' highest number included, so
 * after a successful retry nothing is lost. The order is remove, then write,
 * because the other order cannot succeed while those keys fill the quota.
 * Until the retried write lands, storage holds no record of the retired
 * keys' numbers; an unload in that moment could let a number from before
 * the upgrade (one the old ref map handed out) be issued again. No number
 * this version issued is exposed: an allocating tool returns refs only after
 * a mark covering them is stored, and the mark key is never removed.
 */
export function makeRefHwmStorage(local: StorageLocalLike): RefHwmStorage {
    return {
        async read(): Promise<PersistedRefHwm | undefined> {
            let raw: unknown;
            try {
                raw = await local.get([STORAGE_KEY_REF_HWM, ...RETIRED_REFMAP_STORAGE_KEYS]);
            } catch{
                return undefined;
            }
            if(!isRecord(raw)) {
                return undefined;
            }
            const values = raw;
            return {
                persisted: parseStoredRefHwm(values[STORAGE_KEY_REF_HWM]),
                seed:      Math.max(0, ...RETIRED_REFMAP_STORAGE_KEYS.map(key => highestRefInRetiredMap(values[key]))),
            };
        },
        async write(mark: number): Promise<boolean> {
            const first = await setMark(local, mark);
            if(first !== 'quota') {
                return first === 'written';
            }
            try {
                await local.remove([...RETIRED_REFMAP_STORAGE_KEYS]);
            } catch{
                return false;
            }
            return await setMark(local, mark) === 'written';
        },
    };
}
