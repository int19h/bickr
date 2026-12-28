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

	it('sends message text once on panel reads and keeps the unflagged copy', async () => {
		const messages = new RuntimeMessageStore(storage);
		const logs = new AgentLogStore(storage);
		const visible = messages.appendLoopMessage(testResultContext, 'run-live', { role: 'assistant', content: 'SENTINEL-panel-once' }, 'provider_response');
		const diagnostic = messages.appendLoopMessage(testResultContext, 'run-live', { role: 'assistant', content: 'diagnostic-row-text' }, 'runtime_error');
		const hidden = messages.appendLoopMessage(testResultContext, 'run-live', { role: 'assistant', content: '' }, 'provider_response');
		const liveId = logs.begin({ runId: 'run-live', eventSeq: 20, purpose: 'loop' });
		logs.startAttempt(liveId, 'SECRET-LIVE-BODY');
		logs.partial('run-live', 20, { kind: 'content', text: 'LIVE-PARTIAL-TEXT' });
		const failedId = logs.begin({ runId: 'run-live', eventSeq: 21, purpose: 'loop' });
		const failedAttempt = logs.startAttempt(failedId, 'SECRET-FAILED-BODY');
		logs.settle(failedAttempt, { kind: 'timeout' });
		logs.finish(failedId, 'failed');
		const sessionId = logs.startSession('run-live', { kind: 'manual' });
		const compactionId = logs.begin({ runId: 'run-live', eventSeq: 22, purpose: 'compaction', sessionId });
		logs.startAttempt(compactionId, 'SECRET-COMPACTION-BODY');
		logs.linkErrorToLastCompaction(diagnostic.seq, 'run-live');
		const runtime = runtimeFor(storage, new RuntimeEventsStore(storage), async () => ({ botId: 'participant', enabled: true, status: 'idle' as const }));
		runtime.agentLogs = logs;
		runtime.runtimeMessageStore = () => messages;

		const load = async (query: string) => {
			const url = new URL(`https://internal/bots/participant/messages?${query}`);
			return (await (await runtime.handleRuntimeReadRequest(new Request(url), url, 'participant')).json()).data;
		};
		const legacy = await load('page=1');
		const panel = await load('panel=1&page=1');
		const archive = await load('panel=page&page=1');
		const times = (body: unknown) => JSON.stringify(body).split('SENTINEL-panel-once').length - 1;

		expect(Object.keys(legacy).sort()).toEqual(['entries', 'messages', 'page']);
		expect(times(legacy)).toBe(2);
		expect(times(panel)).toBe(1);
		expect(times(archive)).toBe(1);
		expect(Object.keys(archive).sort()).toEqual(['entries', 'kind', 'messages', 'page']);
		expect(archive.kind).toBe('page');
		expect(archive.status).toBeUndefined();
		expect(archive.events).toBeUndefined();
		expect(archive.through).toBeUndefined();

		for (const body of [panel, archive]) {
			const text = JSON.stringify(body);
			expect(text).not.toContain('SECRET-LIVE-BODY');
			expect(text).not.toContain('SECRET-FAILED-BODY');
			expect(text).not.toContain('SECRET-COMPACTION-BODY');
			expect(text).toContain('LIVE-PARTIAL-TEXT');
			expect(text).toContain('diagnostic-row-text');
			expect(body.messages.map((message: { seq: number }) => message.seq)).toEqual(expect.arrayContaining([visible.seq, diagnostic.seq, hidden.seq]));
			const messageEntries = body.entries.filter((entry: { kind: string }) => entry.kind === 'message');
			expect(messageEntries.map((entry: { messageSeq: number }) => entry.messageSeq)).toContain(visible.seq);
			expect(messageEntries.map((entry: { messageSeq: number }) => entry.messageSeq)).not.toContain(hidden.seq);
			expect(Object.keys(messageEntries[0]).sort()).toEqual(['attempts', 'author', 'kind', 'messageSeq', 'position', 'requestId', 'sessionId']);
			const live = body.entries.find((entry: { kind: string }) => entry.kind === 'live');
			expect(live.partialResponse).toContain('LIVE-PARTIAL-TEXT');
			expect(live.response).toBeNull();
			const failed = body.entries.find((entry: { kind: string; notice?: { kind: string } }) => entry.kind === 'notice' && entry.notice?.kind === 'request_failed');
			expect(failed.notice.attempts.failures[0].outcome).toEqual({ kind: 'timeout' });
			const compaction = body.entries.find((entry: { kind: string; notice?: { kind: string } }) => entry.kind === 'notice' && entry.notice?.kind === 'compaction_started');
			expect(compaction.notice).toMatchObject({ sessionId, requestCount: 1, attemptCount: 1, outcome: { kind: 'pending' } });
			expect(typeof compaction.notice.createdAt).toBe('string');
			const diagnosticNotice = body.entries.find((entry: { kind: string; notice?: { messageSeq?: number } }) => entry.kind === 'notice' && entry.notice?.messageSeq === diagnostic.seq);
			expect(diagnosticNotice.notice).toMatchObject({ kind: 'runtime_error', message: 'diagnostic-row-text', messageSeq: diagnostic.seq, sessionId });
		}
		expect(legacy.entries.some((entry: { kind: string; message?: { seq: number } }) => entry.kind === 'message' && entry.message?.seq === visible.seq)).toBe(true);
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
