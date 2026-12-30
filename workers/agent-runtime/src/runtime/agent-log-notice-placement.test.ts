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
import type { RuntimeErrorCause } from '@bickr/shared/runtime-errors';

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
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function append(content = 'Reply', origin: 'provider_response' | 'compaction' | 'runtime_error' = 'provider_response') {
	return messages.appendLoopMessage(testResultContext, 'run', { role: origin === 'runtime_error' ? 'user' : 'assistant', content }, origin);
}

function compactionRig(split = false, failure: 'always' | 'second' | null = null) {
	const text = botText('en');
	const bot = { id: 'reader', handle: 'reader', text, tickSettings: {}, toolSettings: {}, inferenceSettings: {} };
	const settings = { text, model: 'fixture', apiKey: 'fixture', baseUrl: 'https://provider.test' };
	const events = new RuntimeEventsStore(storage);
	let calls = 0;
	const runtime = Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage }, agentLogs: store, env: {},
		...(split ? { compactionPromptTokenLimit: () => 2000, compactionRowsLeaveOutputBudget: () => true } : {}),
		renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(),
		appendEvent: events.appendEvent.bind(events), recordInferenceAttribution: vi.fn(), providerProgressCallback: vi.fn(),
		fetchProviderCompactionResponse: vi.fn(async () => {
			calls++;
			if (failure === 'always' || (failure === 'second' && calls > 1)) throw new DOMException('Stopped', 'AbortError');
			return { content: `I summarized batch ${calls}.` };
		}),
		textTokenCalibration: () => ({ tokensPerCharacter: 0.25, sampleCount: 0 }),
	});
	return async (run: string, manual = true) => {
		const args = [testResultContext, bot, settings, run, new AbortController().signal, messages.activeLoopMessageRows()] as const;
		if (manual) await runtime.compactLoopMessageRowsInBatches(...args, 'manual', {});
		else await runtime.compactLoopMessageRows(...args, 'auto', { allowedPromptTokens: 1000 });
	};
}

const limitCause = { kind: 'prompt_context_compaction_limit' as const, promptTokens: 200, allowedPromptTokens: 100, attempts: 3 };

function failVisit(run: string, cause: RuntimeErrorCause | string = limitCause): void {
	const events = new RuntimeEventsStore(storage);
	Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage }, agentLogs: store, broadcast: vi.fn(), broadcastControl: vi.fn(), appendEvent: events.appendEvent.bind(events),
	}).recordTickFailure(testResultContext, run, { message: 'The visit failed.' }, [], { cause });
}

function errorSessions(source: number | null = null): Array<string | null> {
	const page = messages.loopMessagePageIndex().descriptors.find(item => item.sourceCompactionSeq === source)!.page;
	return store.entries(messages.loopMessagesPage(testResultContext, { page }).messages, source)
		.flatMap(entry => entry.kind === 'notice' && entry.notice.kind === 'runtime_error' ? [entry.notice.sessionId] : []);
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

function failedNotices(runId: string, withAttempt = false): { requestId: string; sessionId: string } {
	const requestId = store.begin({ runId: `${runId}-request`, eventSeq: 9000, purpose: 'loop' });
	if (withAttempt) store.settle(store.startAttempt(requestId, JSON.stringify({ messages: [{ role: 'user', content: 'old history' }] })), { kind: 'timeout' });
	store.finish(requestId, 'failed');
	const sessionId = store.startSession(runId, { kind: 'manual' });
	store.settleSession(sessionId, { kind: 'failed', error: { kind: 'timeout' } });
	return { requestId, sessionId };
}

function sweep() {
	store.prune(messages, new Date());
	return messages.pruneExpiredLoopMessages({ now: new Date(), limit: 1000 });
}

function artifactCounts(): { requests: number; attempts: number; chunks: number } {
	return storage.sql.exec<{ requests: number; attempts: number; chunks: number }>(`SELECT
		(SELECT COUNT(*) FROM inference_requests) AS requests,
		(SELECT COUNT(*) FROM inference_attempts) AS attempts,
		(SELECT COUNT(*) FROM inference_body_chunks) AS chunks`).one();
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
		for (let pass = 0; pass < 40 && store.migrationStatus().anchorsPending; pass++) {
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

	it('follows restored history into the next compaction and after the deleted summary expires', async () => {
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
		expect(sessionIdsOn(secondSummary).sort()).toEqual([firstSession, secondSession].sort());
		expect(store.session(firstSession).id).toBe(firstSession);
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

	it('removes an interrupted compaction request and all of its artifacts when no page survives', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime('2026-01-01T00:00:00.000Z');
		const row = append();
		vi.setSystemTime('2026-01-16T00:00:00.000Z');
		await expect(compactionRig(false, 'always')('stopped')).rejects.toThrow();
		messages.softDeleteLoopMessage(row.seq);
		sweep();
		expect(artifactCounts()).toEqual({ requests: 0, attempts: 0, chunks: 0 });
	});

	it('deletes a failed loop request through the shared delta-materializing path', () => {
		const row = append();
		const body = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(200) }] });
		const failedId = store.begin({ runId: 'failed-loop', eventSeq: 1, purpose: 'loop' });
		store.settle(store.startAttempt(failedId, body), { kind: 'timeout' });
		store.finish(failedId, 'failed');
		const survivingId = store.begin({ runId: 'surviving-loop', eventSeq: 1, purpose: 'loop' });
		const dependentBody = `${body} `;
		const dependentAttempt = store.startAttempt(survivingId, dependentBody);
		messages.softDeleteLoopMessage(row.seq);
		vi.setSystemTime(new Date(Date.now() + 15 * 86400000));
		sweep();

		expect(artifactCounts()).toEqual({ requests: 1, attempts: 1, chunks: 1 });
		expect(store.body(dependentAttempt)).toBe(dependentBody);
		expect(storage.sql.exec<{ base_id: number | null }>('SELECT base_id FROM inference_attempts WHERE id = ?', dependentAttempt).one().base_id).toBeNull();
		expect(storage.sql.exec('SELECT attempt_id FROM inference_body_chunks WHERE attempt_id NOT IN (SELECT id FROM inference_attempts)').toArray()).toEqual([]);
	});

	it.each([99, 100, 199, 200])('excludes the whole deletion batch at the %i-row boundary', async size => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime('2026-01-01T00:00:00.000Z');
		const compact = compactionRig();
		append('Sibling');
		await compact('sibling');
		for (let index = 0; index < size; index++) append();
		vi.setSystemTime('2026-01-16T00:00:00.000Z');
		const { requestId, sessionId } = failedNotices('boundary', true);
		await compact('archive');
		const archive = messages.activeLoopMessageRows()[0]!.seq;
		append();
		await compact('outer');
		append();
		await compact('outer-two');
		expect(sweep().deletedMessages).toBe(size + 1);

		expect(storage.sql.exec('SELECT id FROM compaction_sessions WHERE anchor_seq NOT IN (SELECT seq FROM loop_messages)').toArray()).toEqual([]);
		expect(storage.sql.exec('SELECT id FROM inference_requests WHERE anchor_seq NOT IN (SELECT seq FROM loop_messages)').toArray()).toEqual([]);
		expect(anchor(sessionId)).not.toBeNull();
		expect(storage.sql.exec<{ compacted_by: number }>('SELECT compacted_by FROM loop_messages WHERE seq = ?', anchor(sessionId)).one().compacted_by).toBe(archive);
		expect(sessionIdsOn(archive)).toContain(sessionId);
		expect(store.entries([], archive).some(entry => entry.kind === 'notice' && entry.notice.kind === 'request_failed' && entry.notice.requestId === requestId)).toBe(true);
	});

	it('keeps restored history with its earliest surviving row after a second owner deletion', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime('2026-01-01T00:00:00.000Z');
		const compact = compactionRig();
		const sibling = append('First restored row');
		const deletedChild = append('Second restored row');
		vi.setSystemTime('2026-01-16T00:00:00.000Z');
		await compact('restored');
		const summary = messages.activeLoopMessageRows()[0]!.seq;
		const sessionId = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions').one().id;
		messages.softDeleteLoopMessage(summary);
		messages.softDeleteLoopMessage(deletedChild.seq);
		sweep();
		expect(sessionIdsOn(null)).toEqual([sessionId]);
		expect(anchor(sessionId)).toBe(sibling.seq);

		append('Later row');
		await compact('next');
		const nextSummary = messages.activeLoopMessageRows()[0]!.seq;
		expect(sessionIdsOn(nextSummary)).toContain(sessionId);
		expect(store.session(sessionId).id).toBe(sessionId);
	});

	it.each(['sweep-first', 'compact-first'] as const)('keeps failed notices with surviving history when sweeping %s', async order => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime('2026-01-01T00:00:00.000Z');
		const compact = compactionRig();
		append('Surviving history');
		const victim = append('Deleted anchor');
		vi.setSystemTime('2026-01-16T00:00:00.000Z');
		const { requestId, sessionId } = failedNotices(`order-${order}`);
		messages.softDeleteLoopMessage(victim.seq);
		if (order === 'sweep-first') sweep();
		append('New input');
		await compact('retry');
		const archive = messages.activeLoopMessageRows()[0]!.seq;
		sweep();

		expect(sessionIdsOn(archive)).toContain(sessionId);
		expect(sessionIdsOn(null)).toEqual([]);
		expect(store.entries([], archive).some(entry => entry.kind === 'notice' && entry.notice.kind === 'request_failed' && entry.notice.requestId === requestId)).toBe(true);
		expect(store.entries([], null).some(entry => entry.kind === 'notice' && entry.notice.kind === 'request_failed' && entry.notice.requestId === requestId)).toBe(false);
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

describe('session link of a context budget error', () => {
	const sessionsOf = (run: string) => storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions WHERE run_id = ? ORDER BY rowid', run).toArray().map(row => row.id);

	it.each([limitCause, { kind: 'prompt_context_budget_exceeded' as const, promptTokens: 200, allowedPromptTokens: 100 }])('names the last compaction of the visit for $kind', async cause => {
		const compact = compactionRig();
		append('Older visit');
		await compact('older', false);
		for (const content of ['First', 'Second']) {
			append(content);
			await compact('visit', false);
		}
		store.settleSession(store.startSession('visit', { kind: 'admission' }), { kind: 'skipped' });
		failVisit('visit', cause);
		const sessions = sessionsOf('visit');
		expect(sessions).toHaveLength(3);
		expect(errorSessions()).toEqual([sessions[1]]);
	});

	it('has no link without a compaction in the visit or for another failure', async () => {
		const compact = compactionRig();
		append('Older visit');
		await compact('older', false);
		failVisit('visit');
		// The next compaction moves this error to an older page.
		expect(errorSessions()).toEqual([null]);
		append('New reply');
		await compact('visit', false);
		failVisit('visit', { kind: 'service_busy' });
		failVisit('visit', 'Unexpected failure.');
		expect(errorSessions()).toEqual([null, null]);
	});

	it('drops the link when the session is no longer retained', async () => {
		append('Old reply');
		await compactionRig()('visit', false);
		failVisit('visit');
		store.settleDeletedLoopMessages(storage.sql.exec<{ seq: number }>("SELECT seq FROM loop_messages WHERE origin != 'runtime_error'").toArray().map(row => row.seq));
		expect(sessionsOf('visit')).toEqual([]);
		expect(errorSessions()).toEqual([null]);
	});

	it.each(['never', 'at once', 'later'])('does not change where notices appear or how long they stay when summaries are restored %s', async restored => {
		const latestSummary = () => storage.sql.exec<{ seq: number }>("SELECT seq FROM loop_messages WHERE origin = 'compaction' AND deleted_at IS NULL ORDER BY seq DESC LIMIT 1").one().seq;
		const outcome = async (linked: boolean) => {
			const compact = compactionRig();
			append('First');
			await compact('visit', false);
			failVisit('visit');
			if (!linked) storage.sql.exec("UPDATE loop_messages SET session_id = NULL WHERE origin = 'runtime_error'");
			if (restored === 'at once') messages.softDeleteLoopMessage(latestSummary());
			const placed: string[][] = [];
			const record = () => {
				const order = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions ORDER BY rowid').toArray().map(row => row.id);
				placed.push(messages.loopMessagePageIndex().descriptors.map(page => sessionIdsOn(page.sourceCompactionSeq).map(id => order.indexOf(id)).join()));
			};
			record();
			for (let index = 0; index < 5; index++) {
				append(`Later ${index}`);
				await compact(`later-${index}`, false);
				record();
				if (index === 0 && restored === 'later') {
					messages.softDeleteLoopMessage(latestSummary());
					record();
					// Leave the error row as the only restored history of the later session.
					// Deleting a summary restores its rows, so read the active rows again.
					for (let seq; (seq = messages.activeLoopMessageRows().find(row => row.origin !== 'runtime_error')?.seq) !== undefined;) messages.softDeleteLoopMessage(seq);
					expect(messages.activeLoopMessageRows().map(row => row.origin)).toEqual(['runtime_error']);
					record();
				}
			}
			for (const days of [30, 400]) {
				store.prune(messages, new Date(Date.now() + days * 86_400_000));
				record();
			}
			return placed;
		};
		const linked = await outcome(true);
		storage.database.close();
		storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		store = new AgentLogStore(storage);
		messages = new RuntimeMessageStore(storage);
		expect(linked).toEqual(await outcome(false));
	});
});
