import { describe, it, expect } from 'bun:test';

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

interface SnapshotInputSchema {
    type?:       string
    properties?: Record<string, unknown>
    required?:   readonly string[]
}

interface SnapshotTool {
    name:        string
    description: string
    inputSchema: SnapshotInputSchema
}

interface Snapshot {
    capturedAt: string
    namespace:  string
    tools:      SnapshotTool[]
}

const snapshotPath = new URL('../fixtures/tool-schemas.snapshot.json', import.meta.url);
const snapshot = await Bun.file(snapshotPath).json() as Snapshot;

describe('upstream tool-schemas snapshot', () => {
    it('contains exactly 20 tools', () => {
        expect(snapshot.tools).toHaveLength(20);
    });

    it('contains all expected bare tool names', () => {
        const actual = new Set(snapshot.tools.map(t => t.name));
        for(const expected of EXPECTED_NAMES) {
            expect(actual.has(expected)).toBe(true);
        }
        expect(actual.size).toBe(EXPECTED_NAMES.length);
    });

    it('every tool has a non-empty description and a well-formed object inputSchema', () => {
        for(const tool of snapshot.tools) {
            expect(tool.description.length > 0).toBe(true);
            expect(tool.inputSchema.type).toBe('object');
            expect(typeof tool.inputSchema.properties).toBe('object');
            expect(tool.inputSchema.properties).not.toBeNull();
        }
    });

    it('declares the claude-in-chrome namespace and a captured-at date', () => {
        expect(snapshot.namespace).toBe('claude-in-chrome');
        expect(snapshot.capturedAt.length > 0).toBe(true);
    });
});
