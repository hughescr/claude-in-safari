import { describe, expect, it } from 'bun:test';
import { UnknownToolError } from '@/errors';
import {
    assertKnownTool,
    getInputSchema,
    loadSnapshotAtRuntime,
    TOOL_NAMES
} from '@/shared';

const EXPECTED_NAMES = [
    'navigate',
    'tabs_create_mcp',
    'tabs_close_mcp',
    'tabs_context_mcp',
    'read_page',
    'get_page_text',
    'find',
    'javascript_tool',
    'form_input',
    'file_upload',
    'read_console_messages',
    'read_network_requests',
    'gif_creator',
    'computer',
    'resize_window',
    'shortcuts_execute',
    'shortcuts_list',
    'browser_batch',
    'upload_image',
    'switch_browser',
] as const;

describe('TOOL_NAMES', () => {
    it('contains exactly the 20 expected names', () => {
        expect(TOOL_NAMES.length).toBe(EXPECTED_NAMES.length);
        for(const name of EXPECTED_NAMES) {
            expect(TOOL_NAMES).toContain(name);
        }
    });
});

describe('getInputSchema', () => {
    it('returns the navigate schema with the documented required fields', () => {
        const schema = getInputSchema('navigate');
        expect(schema).toBeDefined();
        expect(schema?.type).toBe('object');
        expect(schema?.required).toEqual(['url', 'tabId']);
        expect(schema?.properties).toMatchObject({
            url:   expect.any(Object),
            tabId: expect.any(Object),
        });
    });

    it('returns undefined for unknown tools', () => {
        expect(getInputSchema('not_a_tool')).toBeUndefined();
    });

    it('returns a schema for every tool name', () => {
        for(const name of TOOL_NAMES) {
            expect(getInputSchema(name)).toBeDefined();
        }
    });
});

describe('assertKnownTool', () => {
    it('does not throw for a known tool', () => {
        expect(() => {
            assertKnownTool('navigate');
        }).not.toThrow();
    });

    it('throws UnknownToolError for an unknown tool', () => {
        expect(() => {
            assertKnownTool('nope');
        }).toThrow(UnknownToolError);
    });

    it('thrown UnknownToolError exposes the tool name in data', () => {
        try {
            assertKnownTool('nope');
            expect.unreachable();
        } catch (err) {
            expect(err).toBeInstanceOf(UnknownToolError);
            expect((err as UnknownToolError).data).toEqual({ tool: 'nope' });
        }
    });
});

describe('loadSnapshotAtRuntime', () => {
    it('returns a snapshot whose tool names match TOOL_NAMES', async () => {
        const snap = await loadSnapshotAtRuntime();
        const names = snap.tools.map(t => t.name);
        expect(names).toEqual([...TOOL_NAMES]);
    });
});
