import { afterEach, describe, expect, it, vi } from 'vitest';
import { RepositoryError } from '@bickr/shared/repository';
import { AgentLogStore } from './agent-log-store';
import { BotRuntime, runtimeSchema } from './bot-runtime';
import { RuntimeEventsStore } from './events';
import { RuntimeMessageStore } from './message-store';
import { testResultContext } from './result-render-context.test-support';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';
import { botText } from '../localization';

const dayMs = 86_400_000;

function randomGenerator(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state += 0x6d2b79f5;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

type RuntimeFixture = {
	compact: (kind: 'automatic' | 'manual' | 'multi' | 'failed' | 'interrupted') => Promise<void>;
	clear: () => Promise<void>;
	setStore: (store: AgentLogStore) => void;
};

function runtimeFixture(storage: RuntimeTestStorage, initialStore: AgentLogStore, messages: RuntimeMessageStore): RuntimeFixture {
	const text = botText('en');
	const bot = { id: 'model', handle: 'model', text, tickSettings: {}, toolSettings: {}, inferenceSettings: {} };
	const settings = { text, model: 'fixture', apiKey: 'fixture', baseUrl: 'https://provider.test' };
	const events = new RuntimeEventsStore(storage);
	let store = initialStore;
	let split = false;
	let summaries = 0;
	let providerMode: 'success' | 'failed' | 'interrupted' = 'success';
	const runtime = Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage }, agentLogs: store, env: {},
		renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(),
		appendEvent: events.appendEvent.bind(events), recordInferenceAttribution: vi.fn(), providerProgressCallback: vi.fn(),
		fetchProviderCompactionResponse: vi.fn(async () => {
			if (providerMode === 'failed') throw new Error('Provider failed.');
			if (providerMode === 'interrupted') throw new DOMException('Stopped', 'AbortError');
			return { content: `Deterministic summary ${++summaries}.` };
		}),
		textTokenCalibration: () => ({ tokensPerCharacter: 0.25, sampleCount: 0 }),
		compactionPromptTokenLimit: () => split ? 2000 : 100000,
		compactionRowsLeaveOutputBudget: () => true,
		beginMaintenanceOperation: vi.fn(), finishMaintenanceOperation: vi.fn(),
		followerActivityDelivery: () => ({ acknowledge: vi.fn(async () => 'complete') }),
	});
	return {
		setStore: next => { store = next; runtime.agentLogs = store; },
		compact: async kind => {
			split = kind === 'multi';
			providerMode = kind === 'failed' || kind === 'interrupted' ? kind : 'success';
			const args = [testResultContext, bot, settings, `run-${crypto.randomUUID()}`, new AbortController().signal, messages.activeLoopMessageRows()] as const;
			const pending = kind === 'automatic'
				? runtime.compactLoopMessageRows(...args, 'auto', { allowedPromptTokens: 1000 })
				: runtime.compactLoopMessageRowsInBatches(...args, 'manual', {});
			try { await pending; }
			catch (error) { if (kind !== 'failed' && kind !== 'interrupted') throw error; }
		},
		clear: () => runtime.clearHistory('model'),
	};
}

type SessionHistory = { summaries: number[]; restored: Set<number> };
type MessageSnapshot = { seq: number; position: number; compacted_by: number | null; deleted_at: string | null; origin: string; session_id: string | null };

describe('agent-log notice model', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	// 100 seeds × 60 steps keeps the operation mix and per-step checks near 10 s;
	// fixed regressions cover the deep batch and migration boundaries.
	it('preserves placement, lifetime, anchors, and request ownership across 100 seeded histories', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		for (let seed = 1; seed <= 100; seed++) {
			const storage = createRuntimeTestStorage();
			storage.database.exec(runtimeSchema);
			let store = new AgentLogStore(storage);
			let messages = new RuntimeMessageStore(storage);
			const runtime = runtimeFixture(storage, store, messages);
			const random = randomGenerator(seed);
			const histories = new Map<string, SessionHistory>();
			const trace: string[] = [];
			let now = Date.parse('2026-01-01T00:00:00.000Z');
			let step = 0;
			let operation = 'setup';
			const readViolations: string[] = [];
			let checkingReads = false;
			const exec = storage.sql.exec.bind(storage.sql);
			vi.spyOn(storage.sql, 'exec').mockImplementation(((query: string, ...bindings: unknown[]) => {
				if (checkingReads && !/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query)) readViolations.push(query);
				return exec(query, ...bindings);
			}) as typeof storage.sql.exec);
			try {
				vi.setSystemTime(now);
				for (let index = 0; index < 3; index++) messages.appendLoopMessage(testResultContext, 'model', { role: 'assistant', content: `Initial ${index}${'x'.repeat(index === 0 ? 4000 : 0)}` }, 'provider_response');
				for (step = 1; step <= 60; step++) {
					const choice = random();
					if (choice < 0.32) {
						operation = 'append';
						const large = random() < 0.25 ? 'x'.repeat(4000) : '';
						messages.appendLoopMessage(testResultContext, 'model', { role: 'assistant', content: `Message ${step} ${large}` }, 'provider_response');
					} else if (choice < 0.46) {
						const kind = random() < 0.34 ? 'automatic' : random() < 0.5 ? 'multi' : 'manual';
						operation = `compaction-${kind}`;
						await runtime.compact(kind);
					} else if (choice < 0.52) {
						const kind = random() < 0.5 ? 'failed' : 'interrupted';
						operation = `compaction-${kind}`;
						await runtime.compact(kind);
					} else if (choice < 0.61) {
						operation = 'owner-delete';
						const rows = storage.sql.exec<MessageSnapshot>('SELECT seq, position, compacted_by, deleted_at, origin, session_id FROM loop_messages ORDER BY seq').toArray();
						const visible = rows.filter(row => !row.deleted_at);
						if (visible.length) {
							const row = visible[Math.floor(random() * visible.length)]!;
							const restored = row.origin === 'compaction' ? rows.filter(child => child.compacted_by === row.seq && !child.deleted_at).map(child => child.seq) : [];
							try {
								operation = `owner-delete-${row.seq}`;
								messages.softDeleteLoopMessage(row.seq);
								if (restored.length) {
									for (const history of histories.values()) {
										if (history.summaries.includes(row.seq) || history.restored.has(row.seq)) for (const child of restored) history.restored.add(child);
									}
								}
							} catch (error) {
								if (!(error instanceof RepositoryError && error.status === 409)) throw error;
								operation = `owner-delete-${row.seq}-conflict`;
							}
						}
					} else if (choice < 0.69) {
						const days = [1, 15, 181][Math.floor(random() * 3)]!;
						operation = `advance-${days}-days`;
						now += days * dayMs;
						vi.setSystemTime(now);
					} else if (choice < 0.79) {
						operation = 'retention';
						store.prune(messages, new Date(now));
						messages.pruneExpiredLoopMessages({ now: new Date(now), limit: 250 });
					} else if (choice < 0.84) {
						operation = 'restart-migration';
						const sessions = storage.sql.exec<{ id: string; anchor_seq: number | null }>("SELECT id, anchor_seq FROM compaction_sessions WHERE json_extract(outcome_json, '$.kind') IN ('succeeded', 'partial')").toArray();
						for (const session of sessions) {
							const summary = storage.sql.exec<{ seq: number }>("SELECT seq FROM loop_messages WHERE session_id = ? AND origin = 'compaction' AND deleted_at IS NULL ORDER BY seq LIMIT 1", session.id).toArray()[0];
							const child = summary ? storage.sql.exec<{ seq: number }>('SELECT seq FROM loop_messages WHERE compacted_by = ? AND deleted_at IS NULL ORDER BY seq DESC LIMIT 1', summary.seq).toArray()[0] : undefined;
							if (child) storage.sql.exec('UPDATE compaction_sessions SET anchor_seq = ? WHERE id = ?', child.seq, session.id);
						}
						// Summary-backed anchors become base-shaped. Keep all restored links:
						// migration supports mixed shapes, and deleted lineage cannot be reconstructed.
						storage.sql.exec("DELETE FROM runtime_state WHERE key = 'agent_log_notice_anchors_v1'");
						store = new AgentLogStore(storage);
						messages = new RuntimeMessageStore(storage);
						runtime.setStore(store);
						for (let pass = 0; pass < 20 && store.migrationStatus().anchorsPending; pass += 1) store.migrate(messages);
						store.recoverInterrupted();
					} else if (choice < 0.88) {
						operation = 'history-clear';
						await runtime.clear();
						histories.clear();
					} else {
						operation = 'failed-request';
						const requestId = store.begin({ runId: `failed-${seed}-${step}`, eventSeq: step, purpose: 'loop' });
						store.settle(store.startAttempt(requestId, JSON.stringify({ messages: [{ role: 'user', content: `Failure ${step}` }] })), { kind: 'timeout' });
						store.finish(requestId, 'failed');
					}

					trace.push(`${step}:${operation}`);
					checkingReads = true;
					const descriptors = messages.loopMessagePageIndex().descriptors;
					const pages = descriptors.map(descriptor => ({ source: descriptor.sourceCompactionSeq, entries: store.entries([], descriptor.sourceCompactionSeq) }));
					const seen = new Map<string, number | null>();
					const sessionPages = new Map<string, Array<number | null>>();
					for (const page of pages) {
						for (const entry of page.entries) {
							if (entry.kind !== 'notice') continue;
							const key = entry.notice.kind === 'compaction_started' ? `session:${entry.notice.sessionId}` : entry.notice.kind === 'request_failed' ? `request:${entry.notice.requestId}` : `${entry.notice.kind}:${entry.notice.messageSeq}`;
							expect(seen.has(key), `notice ${key} is on ${seen.get(key)} and ${page.source}`).toBe(false);
							seen.set(key, page.source);
							if (entry.notice.kind === 'compaction_started') {
								const sources = sessionPages.get(entry.notice.sessionId) ?? [];
								sources.push(page.source);
								sessionPages.set(entry.notice.sessionId, sources);
							}
						}
					}
					const artifacts = storage.sql.exec<{ sessions: number; requests: number; attempts: number; chunks: number }>(`SELECT
						(SELECT COUNT(*) FROM compaction_sessions WHERE anchor_seq IS NOT NULL AND anchor_seq NOT IN (SELECT seq FROM loop_messages)) AS sessions,
						(SELECT COUNT(*) FROM inference_requests WHERE anchor_seq IS NOT NULL AND anchor_seq NOT IN (SELECT seq FROM loop_messages)) AS requests,
						(SELECT COUNT(*) FROM inference_attempts WHERE request_id NOT IN (SELECT id FROM inference_requests)) AS attempts,
						(SELECT COUNT(*) FROM inference_body_chunks WHERE attempt_id NOT IN (SELECT id FROM inference_attempts)) AS chunks`).one();
					expect(artifacts, 'dangling anchors and orphan request artifacts').toEqual({ sessions: 0, requests: 0, attempts: 0, chunks: 0 });
					const rows = storage.sql.exec<MessageSnapshot>('SELECT seq, position, compacted_by, deleted_at, origin, session_id FROM loop_messages ORDER BY seq').toArray();
					const rowBySeq = new Map(rows.map(row => [row.seq, row]));
					const sessions = storage.sql.exec<{ id: string; anchor_seq: number | null; kind: string }>("SELECT id, anchor_seq, json_extract(outcome_json, '$.kind') AS kind FROM compaction_sessions").toArray();
					const completed = new Map(sessions.filter(session => session.kind === 'succeeded' || session.kind === 'partial').map(session => [session.id, session]));
					for (const row of rows) {
						if (row.origin !== 'compaction' || !row.session_id || !completed.has(row.session_id)) continue;
						const history = histories.get(row.session_id) ?? { summaries: [], restored: new Set<number>() };
						if (!history.summaries.includes(row.seq)) history.summaries.push(row.seq);
						history.summaries.sort((left, right) => left - right);
						histories.set(row.session_id, history);
					}
					for (const row of rows) {
						if (row.origin !== 'compaction') continue;
						const ledger = rows.filter(child => child.compacted_by === row.seq).map(child => child.seq);
						for (const history of histories.values()) {
							if (ledger.some(seq => history.restored.has(seq))) history.restored.add(row.seq);
						}
					}
					for (const [id, history] of histories) {
						const visibleSummary = history.summaries.some(seq => rowBySeq.get(seq)?.deleted_at === null);
						const restoredRows = [...history.restored].flatMap(seq => {
							const row = rowBySeq.get(seq);
							return row && !row.deleted_at ? [row] : [];
						}).sort((left, right) => left.position - right.position || left.seq - right.seq);
						expect(completed.has(id), `session ${id} lost its summary or restored history`).toBe(visibleSummary || restoredRows.length > 0);
						const actual = sessionPages.get(id) ?? [];
						if (!completed.has(id)) {
							expect(actual, `deleted session ${id} kept a pill`).toEqual([]);
							continue;
						}
						const reachable = history.summaries.find(seq => rowBySeq.get(seq)?.deleted_at === null && rows.some(row => row.compacted_by === seq && !row.deleted_at));
						// This expectation uses only the test's ledger and restoration record:
						// first a reachable archive, otherwise the earliest restored survivor.
						const expected = reachable ?? restoredRows[0]?.compacted_by;
						expect(actual, `completed session ${id} page`).toEqual(expected === undefined ? [] : [expected]);
						if (expected === null) expect(restoredRows.length, `session ${id} is on page 1 without restored history`).toBeGreaterThan(0);
					}
					for (const session of sessions) {
						if (session.kind === 'succeeded' || session.kind === 'partial') continue;
						const anchor = session.anchor_seq === null ? null : rowBySeq.get(session.anchor_seq)?.compacted_by;
						expect(sessionPages.get(session.id) ?? [], `unfinished session ${session.id} page`).toEqual([anchor]);
					}
					checkingReads = false;
					expect(readViolations, 'page reads wrote storage').toEqual([]);
				}
			} catch (error) {
				throw new Error(`seed ${seed}, step ${step}, operation ${operation}, trace ${trace.join(',')}: ${error instanceof Error ? error.stack : String(error)}`);
			} finally {
				checkingReads = false;
				storage.database.close();
			}
		}
	}, 120_000);
});
