/**
 * Production wiring: `read_console_messages` and `read_network_requests` both
 * get the live tab-URL lookup, so an empty drain on a tab parked on a
 * privileged URL is `permission_denied` for both (their capture shims cannot
 * attach there), not a silently-empty result for one of them.
 */
import { describe, expect, it } from 'bun:test';
import { isolateRefState } from '../../helpers/ref-hwm';
import { PermissionDeniedError } from '@/errors';
import { buildProductionRegistry, type ProductionBrowserApi } from '@/extension/background/dispatch';
import { refHwm } from '@/extension/dom';
import { buildActivityLog, type DrainSource } from '@/extension/drains';

isolateRefState();

const emptyDrain: DrainSource = { drainConsole: () => [], drainNetwork: () => [] };

const activityLog = buildActivityLog({ ...emptyDrain, epoch: 'e1', position: () => 4, arrivalOf: () => undefined });

/** Only `tabs.get` is reached by these two tools; the rest of the surface is never touched. */
function browserOnTab(url: string): ProductionBrowserApi {
    // boundary cast: the production registry types the whole browser surface; these two handlers read only `tabs.get`.
    return { tabs: { get: (tabId: number) => Promise.resolve({ id: tabId, url }) } } as unknown as ProductionBrowserApi;
}

describe('buildProductionRegistry — privileged-URL gate', () => {
    it.each(['read_console_messages', 'read_network_requests'] as const)('%s: an empty drain on a privileged tab is permission_denied', async (tool) => {
        const registry = buildProductionRegistry({ browser: browserOnTab('about:blank'), refHwm, drainSource: emptyDrain, activityLog });
        const err = await registry[tool]({ tabId: 7 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(PermissionDeniedError);
        expect((err as PermissionDeniedError).message).toBe(`${tool}: tab 7 is on a privileged URL where content scripts cannot attach`);
    });

    it.each(['read_console_messages', 'read_network_requests'] as const)('%s: an empty drain on an ordinary tab is an empty result', async (tool) => {
        const registry = buildProductionRegistry({ browser: browserOnTab('https://example.com/'), refHwm, drainSource: emptyDrain, activityLog });
        await expect(registry[tool]({ tabId: 7 })).resolves.toMatchObject({ cleared: false });
    });
});

describe('buildProductionRegistry — activity log', () => {
    it('read_page serves the app\'s cursor-only hop from the activity log it is given', async () => {
        const registry = buildProductionRegistry({ browser: browserOnTab('https://example.com/'), refHwm, drainSource: emptyDrain, activityLog });
        await expect(registry.read_page({ tabId: 7, _activity: true })).resolves.toEqual({ activityCursor: 'e1:4' });
    });
});
