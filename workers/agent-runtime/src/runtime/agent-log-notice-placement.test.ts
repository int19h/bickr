import { readFileSync } from 'node:fs';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentLogStore } from './agent-log-store';
import { BotRuntime, runtimeSchema } from './bot-runtime';
import { RuntimeEventsStore } from './events';
import { RuntimeMessageStore } from './message-store';
import { testResultContext } from './result-render-context.test-support';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';
import { botText } from '../localization';

let storage: RuntimeTestStorage;
let store: AgentLogStore;
let messages: RuntimeMessageStore;

beforeEach(() => {
	storage = createRuntimeTestStorage();
	storage.database.exec(runtimeSchema);
	store = new AgentLogStore(storage);
	messages = new RuntimeMessageStore(storage);
});

afterEach(() => {
	storage.database.close();
	vi.restoreAllMocks();
});

function append(content = 'Reply', origin: 'provider_response' | 'compaction' | 'runtime_error' = 'provider_response') {
	return messages.appendLoopMessage(testResultContext, 'run', { role: origin === 'runtime_error' ? 'user' : 'assistant', content }, origin);
}

function compactionRig(split = false) {
	const text = botText('en');
	const bot = { id: 'reader', handle: 'reader', text, tickSettings: {}, toolSettings: {}, inferenceSettings: {} };
	const settings = { text, model: 'fixture', apiKey: 'fixture', baseUrl: 'https://provider.test' };
	const events = new RuntimeEventsStore(storage);
	const runtime = Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage }, agentLogs: store, env: {},
		...(split ? { compactionPromptTokenLimit: () => 2000, compactionRowsLeaveOutputBudget: () => true } : {}),
		renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(),
		appendEvent: events.appendEvent.bind(events), recordInferenceAttribution: vi.fn(), providerProgressCallback: vi.fn(),
		fetchProviderCompactionResponse: vi.fn(async () => ({ content: 'I summarized this.' })),
		textTokenCalibration: () => ({ tokensPerCharacter: 0.25, sampleCount: 0 }),
	});
	return async (run: string, manual = true) => {
		const args = [testResultContext, bot, settings, run, new AbortController().signal, messages.activeLoopMessageRows()] as const;
		if (manual) await runtime.compactLoopMessageRowsInBatches(...args, 'manual', {});
		else await runtime.compactLoopMessageRows(...args, 'auto', { allowedPromptTokens: 1000 });
	};
}

function closeActiveWithoutSession(): number {
	const summary = append('Newer summary', 'compaction');
	storage.sql.exec('UPDATE loop_messages SET compacted_by = ? WHERE compacted_by IS NULL AND seq != ?', summary.seq, summary.seq);
	return summary.seq;
}

function sessionIdsOn(source: number | null): string[] {
	return store.entries([], source).flatMap(entry => entry.kind === 'notice' && entry.notice.kind === 'compaction_started' ? [entry.notice.sessionId] : []);
}

function anchor(id: string): number | null {
	return storage.sql.exec<{ anchor_seq: number | null }>('SELECT anchor_seq FROM compaction_sessions WHERE id = ?', id).one().anchor_seq;
}

describe('agent-log notice placement and lifetime', () => {
	it('keeps every linked session and indexed archive pill through an interrupted upgrade and retention', () => {
		// These rows were generated unchanged by 245 real provider-backed compactions
		// on the base runtime. Only unrelated log, request, and event tables are omitted.
		const fixture = JSON.parse(readFileSync(fileURLToPath(new NodeURL('./agent-log-upgrade.fixture.json', import.meta.url)), 'utf8')) as Record<string, Array<Record<string, unknown>>>;
		for (const [table, rows] of Object.entries(fixture)) {
			for (const row of rows) {
				const columns = Object.keys(row);
				storage.sql.exec(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`, ...Object.values(row));
			}
		}
		const expectedSessions = new Set(storage.sql.exec<{ id: string }>("SELECT id FROM compaction_sessions WHERE EXISTS (SELECT 1 FROM loop_messages m WHERE m.session_id = compaction_sessions.id AND m.origin = 'compaction')").toArray().map(row => row.id));
		expect(expectedSessions.size).toBe(245);
		const missingArchivePills = (): number[] => messages.loopMessagePageIndex().descriptors.flatMap(descriptor => {
			if (descriptor.sourceCompactionSeq === null) return [];
			const sessionId = storage.sql.exec<{ session_id: string }>('SELECT session_id FROM loop_messages WHERE seq = ?', descriptor.sourceCompactionSeq).one().session_id;
			return sessionIdsOn(descriptor.sourceCompactionSeq).includes(sessionId) ? [] : [descriptor.sourceCompactionSeq];
		});
		const missingSessions = (): string[] => {
			const retained = new Set(storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions').toArray().map(row => row.id));
			return [...expectedSessions].filter(id => !retained.has(id));
		};

		store.migrate(messages);
		store.recoverInterrupted();
		const startupMissing = missingArchivePills();
		store.migrate(messages);
		const secondPassMissing = missingArchivePills();
		const now = new Date(Date.now() + 15 * 86400000);
		store.prune(messages, now);
		messages.pruneExpiredLoopMessages({ now, limit: 1000 });
		const prunedMissing = missingArchivePills();
		const deletedSessions = missingSessions();
		for (let pass = 0; pass < 6 && store.migrationStatus().anchorsPending; pass++) {
			store = new AgentLogStore(storage);
			store.migrate(messages);
		}
		const completedMissing = missingArchivePills();

		expect({ startupMissing, secondPassMissing, prunedMissing, deletedSessions, completedMissing, anchorsPending: store.migrationStatus().anchorsPending }).toEqual({
			startupMissing: [], secondPassMissing: [], prunedMissing: [], deletedSessions: [], completedMissing: [], anchorsPending: false,
		});
	});

	it.each(['owner-deleted', 'expired'] as const)('moves a two-batch session to its second summary when the first is %s', async reason => {
		const compact = compactionRig(true);
		for (let index = 0; index < 2; index++) append(`Independent group ${index}${'x'.repeat(4000)}`);
		await compact('multi');
		const sessionId = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions').one().id;
		const summaries = storage.sql.exec<{ seq: number }>('SELECT seq FROM loop_messages WHERE session_id = ? ORDER BY seq', sessionId).toArray().map(row => row.seq);
		expect(summaries).toHaveLength(2);
		const [first, second] = summaries as [number, number];
		expect(sessionIdsOn(first)).toEqual([sessionId]);
		const now = new Date();
		if (reason === 'owner-deleted') {
			messages.softDeleteLoopMessage(first);
			storage.sql.exec('UPDATE loop_messages SET created_at = ? WHERE seq = ?', new Date(now.getTime() - 15 * 86400000).toISOString(), first);
		} else {
			const old = new Date(now.getTime() - 181 * 86400000).toISOString();
			storage.sql.exec('UPDATE loop_messages SET created_at = ? WHERE seq = ? OR compacted_by = ?', old, first, first);
			closeActiveWithoutSession();
			closeActiveWithoutSession();
		}
		expect(anchor(sessionId)).toBe(reason === 'owner-deleted' ? second : first);
		expect(sessionIdsOn(reason === 'owner-deleted' ? second : first)).toEqual([sessionId]);
		expect(sessionIdsOn(null)).toEqual([]);

		store.prune(messages, now);
		messages.pruneExpiredLoopMessages({ now, limit: 1000 });

		expect(anchor(sessionId)).toBe(second);
		expect(sessionIdsOn(second)).toEqual([sessionId]);
		expect(store.session(sessionId).requests.length).toBeGreaterThan(0);
		expect(storage.sql.exec<{ session_id: string }>('SELECT session_id FROM loop_messages WHERE seq = ?', second).one().session_id).toBe(sessionId);
	});

	it('follows restored history into the next compaction and expires the deleted summary later', async () => {
		const compact = compactionRig();
		append();
		append();
		await compact('first');
		const firstSummary = messages.activeLoopMessageRows()[0]!.seq;
		const firstSession = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions').one().id;
		messages.softDeleteLoopMessage(firstSummary);
		append();
		await compact('second', false);
		const secondSummary = messages.activeLoopMessageRows()[0]!.seq;
		const secondSession = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions WHERE id != ?', firstSession).one().id;

		expect(sessionIdsOn(secondSummary).sort()).toEqual([firstSession, secondSession].sort());
		expect(sessionIdsOn(null)).toEqual([]);
		expect(anchor(secondSession)).toBe(secondSummary);
		expect(storage.sql.exec<{ compacted_by: number }>('SELECT compacted_by FROM loop_messages WHERE seq = ?', anchor(firstSession)).one().compacted_by).toBe(secondSummary);

		const old = new Date(Date.now() - 15 * 86400000).toISOString();
		storage.sql.exec('UPDATE loop_messages SET created_at = ? WHERE seq = ?', old, firstSummary);
		store.prune(messages, new Date());
		messages.pruneExpiredLoopMessages({ now: new Date() });
		expect(sessionIdsOn(secondSummary)).toEqual([secondSession]);
		expect(() => store.session(firstSession)).toThrow('not retained');
	});

	it('moves fresh failed notices to a surviving page row before an owner-deleted anchor expires', () => {
		const sibling = append('Surviving active row');
		const old = append('Old anchor');
		storage.sql.exec("UPDATE loop_messages SET created_at = '2026-01-01T00:00:00.000Z' WHERE seq <= ?", old.seq);
		const requestId = store.begin({ runId: 'failed-request', eventSeq: 1, purpose: 'loop' });
		store.finish(requestId, 'failed');
		const sessionId = store.startSession('failed-session', { kind: 'manual' });
		store.settleSession(sessionId, { kind: 'failed', error: { kind: 'timeout' } });
		messages.softDeleteLoopMessage(old.seq);
		const now = new Date();
		store.prune(messages, now);
		messages.pruneExpiredLoopMessages({ now });

		expect(anchor(sessionId)).toBe(sibling.seq);
		expect(storage.sql.exec<{ anchor_seq: number }>('SELECT anchor_seq FROM inference_requests WHERE id = ?', requestId).one().anchor_seq).toBe(sibling.seq);
		expect(sessionIdsOn(null)).toEqual([sessionId]);
		expect(store.entries([], null).some(entry => entry.kind === 'notice' && entry.notice.kind === 'request_failed' && entry.notice.requestId === requestId)).toBe(true);
		for (let index = 0; index < 3; index++) closeActiveWithoutSession();
		store.prune(messages, new Date(now.getTime() + 15 * 86400000));
		expect(() => store.session(sessionId)).toThrow('not retained');
		expect(() => store.request(requestId)).toThrow('not retained');
	});

	it('preserves fresh failed notices through diagnostic-count eviction', () => {
		append('Surviving active row');
		const diagnostic = append('Old diagnostic', 'runtime_error');
		const requestId = store.begin({ runId: 'diagnostic-request', eventSeq: 1, purpose: 'loop' });
		store.finish(requestId, 'failed');
		const sessionId = store.startSession('diagnostic-session', { kind: 'manual' });
		store.settleSession(sessionId, { kind: 'failed', error: { kind: 'timeout' } });
		for (let index = 0; index < 32; index++) append(`Diagnostic ${index}`, 'runtime_error');

		expect(messages.loopMessageRow(diagnostic.seq)).toBeUndefined();
		expect(anchor(sessionId)).not.toBe(diagnostic.seq);
		expect(sessionIdsOn(null)).toEqual([sessionId]);
		expect(store.entries([], null).some(entry => entry.kind === 'notice' && entry.notice.kind === 'request_failed' && entry.notice.requestId === requestId)).toBe(true);
	});

	it('anchors a provider-backed commit to its first summary before settlement', async () => {
		const compact = compactionRig();
		append();
		append();
		const settle = store.settleSession.bind(store);
		let before: { anchor_seq: number; summary_seq: number; request_count: number } | undefined;
		vi.spyOn(store, 'settleSession').mockImplementation((id, outcome) => {
			before = storage.sql.exec<{ anchor_seq: number; summary_seq: number; request_count: number }>(`SELECT s.anchor_seq, m.seq AS summary_seq,
				(SELECT COUNT(*) FROM inference_requests r WHERE r.session_id = s.id) AS request_count
				FROM compaction_sessions s JOIN loop_messages m ON m.session_id = s.id WHERE s.id = ?`, id).one();
			settle(id, outcome);
		});
		await compact('provider');
		expect(before).toMatchObject({ anchor_seq: before?.summary_seq, request_count: 1 });
	});

	it('keeps an old-shape pill on its real archive when the last child expires and an older summary sibling survives', async () => {
		const compact = compactionRig();
		const olderSummary = append('Older summary sibling', 'compaction');
		const lastChild = append('Last child');
		await compact('original');
		const summary = messages.activeLoopMessageRows()[0]!.seq;
		const sessionId = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions').one().id;
		storage.sql.exec('UPDATE compaction_sessions SET anchor_seq = ? WHERE id = ?', lastChild.seq, sessionId);
		for (let index = 0; index < 2; index++) closeActiveWithoutSession();
		expect(anchor(sessionId)).toBe(lastChild.seq);
		expect(messages.loopMessagePageIndex().descriptors).toHaveLength(4);
		storage.sql.exec("UPDATE loop_messages SET created_at = '2026-01-01T00:00:00.000Z' WHERE seq = ?", lastChild.seq);

		store.prune(messages, new Date());
		messages.pruneExpiredLoopMessages({ now: new Date() });

		expect(messages.loopMessageRow(lastChild.seq)).toBeUndefined();
		expect(messages.loopMessageRow(olderSummary.seq)).toBeDefined();
		expect(anchor(sessionId)).toBe(summary);
		for (const descriptor of messages.loopMessagePageIndex().descriptors) {
			expect(sessionIdsOn(descriptor.sourceCompactionSeq)).toEqual(descriptor.sourceCompactionSeq === summary ? [sessionId] : []);
		}
		expect(store.session(sessionId).requests).toHaveLength(1);
	});
});
