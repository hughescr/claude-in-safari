import { describe, expect, it } from 'bun:test';
import { createMockBrowserApi } from '../../helpers/mock-browser';
import { ErrorCode, InvalidParamsError, TabNotFoundError } from '@/errors';
import { buildNavigateHandler, resolveUrl } from '@/extension/tabs';
import { PROTOCOL_VERSION, parseEnvelope, type ToolResponseOk } from '@/shared';

describe('navigate', () => {
    describe('resolveUrl', () => {
        it('passes through fully-qualified URLs', () => {
            expect(resolveUrl('https://example.com')).toBe('https://example.com');
            expect(resolveUrl('http://example.com')).toBe('http://example.com');
            expect(resolveUrl('chrome://settings/')).toBe('chrome://settings/');
        });
        it('prepends https:// when no protocol is present', () => {
            expect(resolveUrl('example.com')).toBe('https://example.com');
            expect(resolveUrl('example.com/path')).toBe('https://example.com/path');
        });
        it('passes relative paths through unchanged', () => {
            expect(resolveUrl('/path')).toBe('/path');
            expect(resolveUrl('./local')).toBe('./local');
            expect(resolveUrl('../up')).toBe('../up');
            expect(resolveUrl('#anchor')).toBe('#anchor');
            expect(resolveUrl('?query=1')).toBe('?query=1');
        });
    });

    describe('handler', () => {
        const baseTab = { id: 1, windowId: 1, index: 0, url: 'about:blank', title: 'x', active: true };

        it('navigates to a fully-qualified URL', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            const result = await handler({ url: 'https://example.com', tabId: 1 }, {});
            expect(result).toEqual({ tabId: 1, url: 'https://example.com' });
            expect(browser.calls.update).toEqual([{ tabId: 1, props: { url: 'https://example.com' } }]);
        });

        it('auto-prepends https:// for protocol-less URLs', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            const result = await handler({ url: 'example.com', tabId: 1 }, {});
            expect(result.url).toBe('https://example.com');
        });

        it('routes "forward" to tabs.goForward', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            const result = await handler({ url: 'forward', tabId: 1 }, {});
            expect(result).toEqual({ tabId: 1, url: 'forward' });
            expect(browser.calls.goForward).toEqual([1]);
            expect(browser.calls.update).toEqual([]);
        });

        it('routes "back" to tabs.goBack', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            const result = await handler({ url: 'back', tabId: 1 }, {});
            expect(result.url).toBe('back');
            expect(browser.calls.goBack).toEqual([1]);
        });

        it('throws TabNotFoundError when tab does not exist', async () => {
            const browser = createMockBrowserApi({ tabs: [] });
            const handler = buildNavigateHandler(browser);
            await expect(handler({ url: 'https://example.com', tabId: 99 }, {}))
                .rejects.toBeInstanceOf(TabNotFoundError);
        });

        it('throws InvalidParamsError for missing url', async () => {
            const browser = createMockBrowserApi();
            const handler = buildNavigateHandler(browser);
            await expect(handler({ tabId: 1 }, {})).rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('throws InvalidParamsError for missing tabId', async () => {
            const browser = createMockBrowserApi();
            const handler = buildNavigateHandler(browser);
            await expect(handler({ url: 'https://x.com' }, {})).rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('throws InvalidParamsError for non-object params', async () => {
            const browser = createMockBrowserApi();
            const handler = buildNavigateHandler(browser);
            await expect(handler(null, {})).rejects.toBeInstanceOf(InvalidParamsError);
            await expect(handler('string', {})).rejects.toBeInstanceOf(InvalidParamsError);
        });

        it('produces a result that round-trips through parseEnvelope as a tool_response_ok', async () => {
            const browser = createMockBrowserApi({ tabs: [baseTab] });
            const handler = buildNavigateHandler(browser);
            const result = await handler({ url: 'https://example.com', tabId: 1 }, {});
            const wire: ToolResponseOk = {
                v:       PROTOCOL_VERSION,
                id:      '00000000-0000-4000-8000-000000000000',
                kind:    'tool_response',
                mcpUuid: 'A1B2C3D4E5F6',
                ok:      true,
                result,
            };
            const round = parseEnvelope(structuredClone(wire));
            expect(round.kind).toBe('tool_response');
            const ok = round as ToolResponseOk;
            expect(ok.result).toEqual(result);
            expect(ErrorCode.TabNotFound).toBe('tab_not_found');
        });
    });
});
