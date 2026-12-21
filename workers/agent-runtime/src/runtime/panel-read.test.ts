import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentLogStore } from './agent-log-store';
import { BotRuntime } from './bot-runtime';
import { RuntimeEventsStore } from './events';
import { RuntimeMessageStore } from './message-store';
import { testResultContext } from './result-render-context.test-support';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';

class SocketPair {
	0 = { readyState: 1 };
	1 = { readyState: 1, sent: [] as string[], send(data: string) { this.sent.push(data); } };
}

let storage: RuntimeTestStorage;

beforeEach(() => {
	storage = createRuntimeTestStorage();
	vi.stubGlobal('WebSocketPair', SocketPair);
});

afterEach(() => {
	storage.database.close();
	vi.unstubAllGlobals();
});

describe('panel message read', () => {
	it('returns the page, a narrow status, and the event window after the status read', async () => {
		const events = new RuntimeEventsStore(storage);
		storage.database.prepare(
			`INSERT INTO events (seq, run_id, type, payload_json, token_estimate, compacted_by, created_at)
			 VALUES (?, ?, 'tool_result', ?, 1, NULL, ?)`,
		).run(1, 'run-old', JSON.stringify({ blob: 'x'.repeat(20_000) }), '2026-07-10T00:00:00.000Z');
		const queries: string[] = [];
		const exec = storage.sql.exec.bind(storage.sql);
		storage.sql.exec = ((query: string, ...bindings: unknown[]) => {
			queries.push(query);
			return exec(query, ...bindings);
		}) as typeof storage.sql.exec;
		const runtime = runtimeFor(storage, events, async () => {
			events.appendEvent('run-live', 'tick_started', { hidden: 'payload-secret' });
			return {
				botId: 'participant',
				enabled: true,
				status: 'running' as const,
				activeRunId: 'run-live',
				lastError: 'status-secret',
				nextDueAt: '2026-12-21T00:00:00.000Z',
			};
		});
		const url = new URL('https://internal/bots/participant/messages?panel=1&page=1');
		const response = await runtime.handleRuntimeReadRequest(new Request(url), url, 'participant');
		const body = (await response.json()).data;

		expect(body.kind).toBe('panel');
		expect(body.status).toEqual({
			botId: 'participant',
			enabled: true,
			status: 'running',
			activeRunId: 'run-live',
			nextDueAt: '2026-12-21T00:00:00.000Z',
		});
		expect(body.events).toEqual([expect.objectContaining({ runId: 'run-live', type: 'tick_started' })]);
		expect(Object.keys(body.events[0]).sort()).toEqual(['createdAt', 'runId', 'seq', 'type']);
		expect(body.through).toBe(body.events[0].seq);
		expect(body.page.currentPage).toBe(1);
		expect(Array.isArray(body.messages)).toBe(true);
		expect(Array.isArray(body.entries)).toBe(true);
		expect(JSON.stringify(body)).not.toContain('status-secret');
		expect(JSON.stringify(body)).not.toContain('payload-secret');
		expect(JSON.stringify(body)).not.toContain('blob');
		expect(JSON.stringify(body)).not.toContain('legacyToolRows');
		const logQuery = queries.find((query) => query.includes('LIMIT 240'));
		expect(logQuery).toBeTruthy();
		expect(logQuery).not.toContain('payload_json');
		expect(logQuery).toContain("type != 'provider_delta'");
	});

	it('keeps the unflagged messages response and treats a non-digit cursor as the first load', async () => {
		const events = new RuntimeEventsStore(storage);
		events.appendEvent('run-old', 'tick_completed', { secret: 'event-body' });
		const runtime = runtimeFor(storage, events, async () => ({ botId: 'participant', enabled: true, status: 'idle' as const, lastError: 'status-secret' }));
		const legacyUrl = new URL('https://internal/bots/participant/messages?page=1');
		const legacy = (await (await runtime.handleRuntimeReadRequest(new Request(legacyUrl), legacyUrl, 'participant')).json()).data;
		expect(Object.keys(legacy).sort()).toEqual(['entries', 'messages', 'page']);
		expect(JSON.stringify(legacy)).not.toContain('event-body');

		const queries: string[] = [];
		const exec = storage.sql.exec.bind(storage.sql);
		storage.sql.exec = ((query: string, ...bindings: unknown[]) => {
			queries.push(query);
			return exec(query, ...bindings);
		}) as typeof storage.sql.exec;
		const firstUrl = new URL('https://internal/bots/participant/messages?panel=1&afterEvent=nope');
		const first = (await (await runtime.handleRuntimeReadRequest(new Request(firstUrl), firstUrl, 'participant')).json()).data;
		expect(first.kind).toBe('panel');
		expect(first.events).toHaveLength(1);
		expect(queries.filter((query) => query.includes('LIMIT 240')).every((query) => !query.includes('seq >'))).toBe(true);

		queries.length = 0;
		const zeroUrl = new URL('https://internal/bots/participant/messages?panel=1&afterEvent=0');
		const zero = (await (await runtime.handleRuntimeReadRequest(new Request(zeroUrl), zeroUrl, 'participant')).json()).data;
		expect(zero.events).toHaveLength(1);
		expect(zero.through).toBe(first.through);
		expect(queries.find((query) => query.includes('LIMIT 240'))).toContain('seq > ?');
	});
});

describe('monitor replay', () => {
	it('skips both backfills only when replay=0', async () => {
		const events = new RuntimeEventsStore(storage);
		events.appendEvent('run-live', 'tick_started', { secret: 'backfill-body' });
		const runtime = runtimeFor(storage, events, async () => ({ botId: 'participant', enabled: true, status: 'idle' as const }));
		const queries: string[] = [];
		const exec = storage.sql.exec.bind(storage.sql);
		storage.sql.exec = ((query: string, ...bindings: unknown[]) => {
			queries.push(query);
			return exec(query, ...bindings);
		}) as typeof storage.sql.exec;

		const replayUrl = new URL('https://internal/bots/participant/monitor?replay=0');
		// Node's Response rejects status 101. The handler reaches that response only after accept.
		await expect(runtime.handleRuntimeMonitorRequest(replayRequest(replayUrl), replayUrl, 'participant')).rejects.toThrow(/200 to 599/);
		expect(queries.some((query) => query.includes('FROM events') || query.includes('loop_messages'))).toBe(false);
		expect(runtime.state.acceptWebSocket).toHaveBeenCalledTimes(1);

		const backfillUrl = new URL('https://internal/bots/participant/monitor');
		await expect(runtime.handleRuntimeMonitorRequest(replayRequest(backfillUrl), backfillUrl, 'participant')).rejects.toThrow(/200 to 599/);
		expect(queries.some((query) => query.includes('payload_json'))).toBe(true);
		expect(queries.some((query) => query.includes('loop_messages'))).toBe(true);
		expect(runtime.state.acceptWebSocket).toHaveBeenCalledTimes(2);
	});
});

function replayRequest(url: URL): Request {
	return new Request(url, { headers: { Upgrade: 'websocket' } });
}

function runtimeFor(
	storage: RuntimeTestStorage,
	events: RuntimeEventsStore,
	readStatus: () => Promise<{ botId: string; enabled: boolean; status: 'idle' | 'running' | 'failed'; activeRunId?: string; lastError?: string; nextDueAt?: string }>,
) {
	const messages = new RuntimeMessageStore(storage);
	const logs = new AgentLogStore(storage);
	return Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage, acceptWebSocket: vi.fn() },
		agentLogs: logs,
		requireOwnerOrInternal: async () => {},
		resultRenderContextForRows: async () => testResultContext,
		runtimeMessageStore: () => messages,
		runtimeEventsStore: () => events,
		readStatus,
		legacyToolRowCount: () => { throw new Error('census'); },
	});
}
