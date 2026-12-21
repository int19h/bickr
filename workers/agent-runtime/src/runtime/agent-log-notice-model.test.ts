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
	let providerMode: 'success' | 'failed' | 'interrupted' = 'success';
	const runtime = Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage }, agentLogs: store, env: {},
		renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(),
		appendEvent: events.appendEvent.bind(events), recordInferenceAttribution: vi.fn(), providerProgressCallback: vi.fn(),
		fetchProviderCompactionResponse: vi.fn(async () => {
			if (providerMode === 'failed') throw new Error('Provider failed.');
			if (providerMode === 'interrupted') throw new DOMException('Stopped', 'AbortError');
			return { content: 'A deterministic summary.' };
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

describe('agent-log notice model', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('preserves placement, lifetime, anchors, and request ownership across 200 seeded histories', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		for (let seed = 1; seed <= 200; seed++) {
			const storage = createRuntimeTestStorage();
			storage.database.exec(runtimeSchema);
			let store = new AgentLogStore(storage);
			let messages = new RuntimeMessageStore(storage);
			const runtime = runtimeFixture(storage, store, messages);
			const random = randomGenerator(seed);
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
						const rows = storage.sql.exec<{ seq: number }>('SELECT seq FROM loop_messages WHERE deleted_at IS NULL ORDER BY seq').toArray();
						if (rows.length) {
							const row = rows[Math.floor(random() * rows.length)]!;
							try { messages.softDeleteLoopMessage(row.seq); }
							catch (error) { if (!(error instanceof RepositoryError && error.status === 409)) throw error; }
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
						storage.sql.exec('DELETE FROM compaction_history_links');
						storage.sql.exec("DELETE FROM runtime_state WHERE key = 'agent_log_notice_anchors_v1'");
						store = new AgentLogStore(storage);
						messages = new RuntimeMessageStore(storage);
						runtime.setStore(store);
						store.migrate(messages);
						store.recoverInterrupted();
					} else if (choice < 0.88) {
						operation = 'history-clear';
						await runtime.clear();
					} else {
						operation = 'failed-request';
						const requestId = store.begin({ runId: `failed-${seed}-${step}`, eventSeq: step, purpose: 'loop' });
						store.settle(store.startAttempt(requestId, JSON.stringify({ messages: [{ role: 'user', content: `Failure ${step}` }] })), { kind: 'timeout' });
						store.finish(requestId, 'failed');
					}
					checkingReads = true;
					const descriptors = messages.loopMessagePageIndex().descriptors;
					const pages = descriptors.map(descriptor => ({ source: descriptor.sourceCompactionSeq, entries: store.entries([], descriptor.sourceCompactionSeq) }));
					const seen = new Map<string, number | null>();
					for (const page of pages) {
						for (const entry of page.entries) {
							if (entry.kind !== 'notice') continue;
							const key = entry.notice.kind === 'compaction_started' ? `session:${entry.notice.sessionId}` : entry.notice.kind === 'request_failed' ? `request:${entry.notice.requestId}` : `${entry.notice.kind}:${entry.notice.messageSeq}`;
							expect(seen.has(key), `notice ${key} is on ${seen.get(key)} and ${page.source}`).toBe(false);
							seen.set(key, page.source);
						}
					}
					expect(storage.sql.exec('SELECT id FROM compaction_sessions WHERE anchor_seq IS NOT NULL AND anchor_seq NOT IN (SELECT seq FROM loop_messages)').toArray(), 'dangling session anchors').toEqual([]);
					expect(storage.sql.exec('SELECT id FROM inference_requests WHERE anchor_seq IS NOT NULL AND anchor_seq NOT IN (SELECT seq FROM loop_messages)').toArray(), 'dangling request anchors').toEqual([]);
					expect(storage.sql.exec('SELECT id FROM inference_attempts WHERE request_id NOT IN (SELECT id FROM inference_requests)').toArray(), 'orphan attempts').toEqual([]);
					expect(storage.sql.exec('SELECT attempt_id FROM inference_body_chunks WHERE attempt_id NOT IN (SELECT id FROM inference_attempts)').toArray(), 'orphan chunks').toEqual([]);
					const lifetime = storage.sql.exec<{ id: string }>(`SELECT session_id AS id FROM loop_messages WHERE origin = 'compaction' AND deleted_at IS NULL AND session_id IS NOT NULL
						UNION SELECT link.session_id AS id FROM compaction_history_links link JOIN loop_messages history ON history.seq = link.message_seq WHERE history.deleted_at IS NULL`).toArray();
					for (const session of lifetime) expect(storage.sql.exec('SELECT id FROM compaction_sessions WHERE id = ?', session.id).toArray(), `session ${session.id} lost surviving history`).toHaveLength(1);
					const sessions = storage.sql.exec<{ id: string; anchor_seq: number | null; kind: string }>("SELECT id, anchor_seq, json_extract(outcome_json, '$.kind') AS kind FROM compaction_sessions").toArray();
					for (const session of sessions) {
						const actual = pages.filter(page => page.entries.some(entry => entry.kind === 'notice' && entry.notice.kind === 'compaction_started' && entry.notice.sessionId === session.id)).map(page => page.source);
						if (session.kind !== 'succeeded' && session.kind !== 'partial') {
							const anchor = session.anchor_seq === null ? null : storage.sql.exec<{ compacted_by: number | null }>('SELECT compacted_by FROM loop_messages WHERE seq = ?', session.anchor_seq).toArray()[0]?.compacted_by;
							expect(actual, `unfinished session ${session.id} page`).toEqual([anchor]);
							continue;
						}
						const reachable = storage.sql.exec<{ seq: number }>(`SELECT summary.seq FROM loop_messages summary WHERE summary.session_id = ? AND summary.origin = 'compaction' AND summary.deleted_at IS NULL
							AND EXISTS (SELECT 1 FROM loop_messages child WHERE child.compacted_by = summary.seq AND child.deleted_at IS NULL) ORDER BY summary.seq LIMIT 1`, session.id).toArray()[0];
						const restored = storage.sql.exec<{ compacted_by: number | null }>(`SELECT history.compacted_by FROM compaction_history_links link JOIN loop_messages history ON history.seq = link.message_seq
							WHERE link.session_id = ? AND history.deleted_at IS NULL ORDER BY history.position, history.seq LIMIT 1`, session.id).toArray()[0];
						const legacy = session.anchor_seq === null ? undefined : storage.sql.exec<{ compacted_by: number | null; session_id: string | null; deleted_at: string | null }>('SELECT compacted_by, session_id, deleted_at FROM loop_messages WHERE seq = ?', session.anchor_seq).toArray()[0];
						const expected = reachable ? reachable.seq : restored ? restored.compacted_by : legacy && !legacy.deleted_at && legacy.session_id !== session.id ? legacy.compacted_by : undefined;
						expect(actual, `completed session ${session.id} page`).toEqual(expected === undefined ? [] : [expected]);
						if (expected === null) expect(restored ?? legacy, `completed session ${session.id} on page 1 without restored history`).toBeDefined();
					}
					checkingReads = false;
					expect(readViolations, 'page reads wrote storage').toEqual([]);
				}
			} catch (error) {
				throw new Error(`seed ${seed}, step ${step}, operation ${operation}: ${error instanceof Error ? error.stack : String(error)}`);
			} finally {
				checkingReads = false;
				storage.database.close();
			}
		}
	}, 30_000);
});
