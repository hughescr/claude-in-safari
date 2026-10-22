import { afterEach, beforeEach } from 'bun:test';
import { refMap, resetRefMapForTesting } from '@/extension/dom';

function reset(): void {
    refMap.wireOnMutate(() => { /* no-op */ });
    resetRefMapForTesting();
}

/**
 * Isolate the module singleton at both boundaries of every test in this file.
 * Bun randomizes across files: afterEach alone cannot protect the first test
 * from another file's leftover entries, insertion order, or onMutate closure.
 */
export function isolateRefMap(): void {
    beforeEach(reset);
    afterEach(reset);
}
