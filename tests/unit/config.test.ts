import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { loadConfig } from '@/config';

const ENV_KEYS = [
    'CLAUDE_SAFARI_HOST',
    'CLAUDE_SAFARI_REQUEST_TIMEOUT',
    'CLAUDE_SAFARI_HEARTBEAT',
    'CLAUDE_SAFARI_BACKOFF',
    'CLAUDE_SAFARI_LOG_LEVEL',
] as const;

describe('loadConfig', () => {
    let snapshot: Record<string, string | undefined>;

    beforeEach(() => {
        snapshot = {};
        for(const k of ENV_KEYS) {
            snapshot[k] = process.env[k];
            delete process.env[k];
        }
    });

    afterEach(() => {
        for(const k of ENV_KEYS) {
            const v = snapshot[k];
            if(v === undefined) {
                delete process.env[k];
            } else {
                process.env[k] = v;
            }
        }
    });

    it('returns sensible defaults with no env overrides', () => {
        const cfg = loadConfig();
        expect(cfg.nativeMessagingHostName).toBe('com.rungie.claude-in-safari');
        expect(cfg.requestTimeoutMs).toBe(30_000);
        // Default is now 60_000 ms (1 min) to match the alarms API granularity
        // (periodInMinutes: 1). The 15_000 ms default was for the old
        // setTimeout-based heartbeat chain which no longer runs.
        expect(cfg.heartbeatIntervalMs).toBe(60_000);
        expect(cfg.reconnectBackoffMs).toEqual([500, 1000, 2000, 5000, 10_000]);
        expect(cfg.logLevel).toBe('info');
        expect(cfg.warnings).toEqual([]);
    });

    it('honors a valid CLAUDE_SAFARI_HOST', () => {
        process.env.CLAUDE_SAFARI_HOST = 'com.example.Other';
        const cfg = loadConfig();
        expect(cfg.nativeMessagingHostName).toBe('com.example.Other');
        expect(cfg.warnings).toEqual([]);
    });

    it('falls back when CLAUDE_SAFARI_REQUEST_TIMEOUT is invalid', () => {
        process.env.CLAUDE_SAFARI_REQUEST_TIMEOUT = 'banana';
        const cfg = loadConfig();
        expect(cfg.requestTimeoutMs).toBe(30_000);
        expect(cfg.warnings.length).toBeGreaterThan(0);
        expect(cfg.warnings.join('\n')).toContain('CLAUDE_SAFARI_REQUEST_TIMEOUT');
    });

    it('accepts a valid positive integer for CLAUDE_SAFARI_HEARTBEAT', () => {
        process.env.CLAUDE_SAFARI_HEARTBEAT = '5000';
        const cfg = loadConfig();
        expect(cfg.heartbeatIntervalMs).toBe(5000);
    });

    it('rejects zero or negative integers for timing fields', () => {
        process.env.CLAUDE_SAFARI_HEARTBEAT = '0';
        process.env.CLAUDE_SAFARI_REQUEST_TIMEOUT = '-1';
        const cfg = loadConfig();
        expect(cfg.heartbeatIntervalMs).toBe(60_000); // falls back to new default
        expect(cfg.requestTimeoutMs).toBe(30_000);
        expect(cfg.warnings.length).toBe(2);
    });

    it('parses CLAUDE_SAFARI_BACKOFF as a comma-separated list', () => {
        process.env.CLAUDE_SAFARI_BACKOFF = '100, 200,400';
        const cfg = loadConfig();
        expect(cfg.reconnectBackoffMs).toEqual([100, 200, 400]);
        expect(cfg.warnings).toEqual([]);
    });

    it('falls back when any backoff entry is non-numeric or negative', () => {
        process.env.CLAUDE_SAFARI_BACKOFF = '100,bad,400';
        const cfg = loadConfig();
        expect(cfg.reconnectBackoffMs).toEqual([500, 1000, 2000, 5000, 10_000]);
        expect(cfg.warnings.length).toBe(1);
    });

    it('falls back when CLAUDE_SAFARI_BACKOFF is empty/whitespace', () => {
        process.env.CLAUDE_SAFARI_BACKOFF = '  ,  ';
        const cfg = loadConfig();
        expect(cfg.reconnectBackoffMs).toEqual([500, 1000, 2000, 5000, 10_000]);
    });

    it('falls back when a backoff entry is negative', () => {
        process.env.CLAUDE_SAFARI_BACKOFF = '100,-1,400';
        const cfg = loadConfig();
        expect(cfg.reconnectBackoffMs).toEqual([500, 1000, 2000, 5000, 10_000]);
        expect(cfg.warnings.length).toBe(1);
    });

    it('honors a valid CLAUDE_SAFARI_LOG_LEVEL (case-insensitive)', () => {
        process.env.CLAUDE_SAFARI_LOG_LEVEL = 'WARN';
        const cfg = loadConfig();
        expect(cfg.logLevel).toBe('warn');
    });

    it('falls back on unknown CLAUDE_SAFARI_LOG_LEVEL', () => {
        process.env.CLAUDE_SAFARI_LOG_LEVEL = 'shout';
        const cfg = loadConfig();
        expect(cfg.logLevel).toBe('info');
        expect(cfg.warnings.length).toBe(1);
    });

    it('treats an empty-string env var as unset', () => {
        process.env.CLAUDE_SAFARI_HOST = '';
        process.env.CLAUDE_SAFARI_LOG_LEVEL = '';
        const cfg = loadConfig();
        expect(cfg.nativeMessagingHostName).toBe('com.rungie.claude-in-safari');
        expect(cfg.logLevel).toBe('info');
        expect(cfg.warnings).toEqual([]);
    });
});
