import { afterEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pruneStaleOutputs } from '../../tools/prune-outputs';

const roots: string[] = [];

async function tree(files: readonly string[]): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'csc-prune-'));
    roots.push(root);
    for(const file of files) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), file);
    }
    return root;
}

async function listing(root: string): Promise<string[]> {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    return entries.filter(e => e.isFile()).map(e => path.relative(root, path.join(e.parentPath, e.name))).toSorted((a, b) => a.localeCompare(b));
}

afterEach(async () => {
    await Promise.all(roots.splice(0).map(async root => rm(root, { recursive: true, force: true })));
});

describe('pruneStaleOutputs', () => {
    it('removes files the build did not write, keeps the ones it did, and always keeps .gitkeep', async () => {
        const root = await tree(['.gitkeep', 'background.js', 'popup.html', 'gif.worker.js', 'icons/icon-16.png', 'icons/old.png']);
        const keep = new Set([path.join(root, 'background.js'), path.join(root, 'icons/icon-16.png')]);
        const removed = await pruneStaleOutputs(root, keep);
        expect(await listing(root)).toEqual(['.gitkeep', 'background.js', 'icons/icon-16.png']);
        expect(removed.map(p => path.relative(root, p))).toEqual(['gif.worker.js', 'icons/old.png', 'popup.html']);
    });

    it('removes a directory left empty, and its contents', async () => {
        const root = await tree(['.gitkeep', 'background.js', 'old/deep/a.txt', 'old/b.txt']);
        const removed = await pruneStaleOutputs(root, new Set([path.join(root, 'background.js')]));
        expect(await listing(root)).toEqual(['.gitkeep', 'background.js']);
        expect(await readdir(root)).not.toContain('old');
        expect(removed.map(p => path.relative(root, p))).toEqual(['old', 'old/b.txt', 'old/deep', 'old/deep/a.txt']);
    });

    it('does nothing when every file was written', async () => {
        const root = await tree(['.gitkeep', 'a.js', 'icons/i.png']);
        const removed = await pruneStaleOutputs(root, new Set([path.join(root, 'a.js'), path.join(root, 'icons/i.png')]));
        expect(removed).toEqual([]);
        expect(await listing(root)).toEqual(['.gitkeep', 'a.js', 'icons/i.png']);
    });

    it('keeps a .gitkeep only at the top, not in a subdirectory', async () => {
        const root = await tree(['.gitkeep', 'sub/.gitkeep']);
        await pruneStaleOutputs(root, new Set());
        expect(await listing(root)).toEqual(['.gitkeep']);
    });
});
