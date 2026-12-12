/**
 * Build step: remove what a previous build left in the extension's
 * `app/Extension/Resources/` directory and this build did not write.
 *
 * The directory is generated (`.gitignore` ignores all of it except
 * `.gitkeep`, which keeps the otherwise empty directory in git), but the build
 * only ever adds to it, so a file a source change stopped producing (an old
 * `popup.html`, the retired `gif.worker.js`) stayed there and was packaged
 * into the `.appex`. {@link pruneStaleOutputs} deletes every file under the
 * directory that is not in `keep`, then any directory left empty, and always
 * leaves `.gitkeep`.
 */

import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';

/** The one tracked file in the directory. */
export const KEEP_FILE = '.gitkeep';

/**
 * Delete everything under `dir` that is not one of the absolute paths in
 * `keep`, and the directories that empties. Returns the paths removed (files
 * and directories), sorted.
 */
export async function pruneStaleOutputs(dir: string, keep: ReadonlySet<string>): Promise<string[]> {
    const removed: string[] = [];
    await pruneDirectory(dir, keep, removed, true);
    return removed.toSorted((a, b) => a.localeCompare(b));
}

/** Prune `dir`; returns whether anything is left in it. */
async function pruneDirectory(dir: string, keep: ReadonlySet<string>, removed: string[], isRoot: boolean): Promise<boolean> {
    let remaining = 0;
    for(const entry of await readdir(dir, { withFileTypes: true })) {
        const entryPath = path.join(dir, entry.name);
        if(entry.isDirectory()) {
            // eslint-disable-next-line no-await-in-loop -- build-time tree walk; sequential is fine
            if(await pruneDirectory(entryPath, keep, removed, false)) {
                remaining += 1;
            }
        } else if(keep.has(entryPath) || (isRoot && entry.name === KEEP_FILE)) {
            remaining += 1;
        } else {
            // eslint-disable-next-line no-await-in-loop -- build-time file removal; sequential is fine
            await rm(entryPath, { force: true });
            removed.push(entryPath);
        }
    }
    if(remaining === 0 && !isRoot) {
        await rm(dir, { recursive: true, force: true });
        removed.push(dir);
        return false;
    }
    return true;
}
