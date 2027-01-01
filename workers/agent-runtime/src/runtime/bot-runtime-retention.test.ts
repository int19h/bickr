/// <reference types="node" />

import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addInternalServiceAuthHeader, internalServiceUrl } from '@bickr/shared/internal-service';
import type { BotDocument, UserDocument } from '@bickr/shared/model';
import { kvKeys, type KVNamespaceLike } from '@bickr/shared/storage';
import { loopMessageRetentionBatchSize, sweepRetentionTimeBudgetMs } from '../constants';
import type { RuntimeStorageRetentionResult, TickRequestResult } from '../types';
import { BotRuntime } from './bot-runtime';
import { RuntimeSpotlightTickQueue } from './spotlight-tick-queue';
import { transitionTimeoutMs } from './run-liveness';
import { activeBotIndexChainRows, isBotIndexChainQuery } from '@bickr/shared/bot-index-chain.test-support';

/**
 * The retention routes over a real Durable Object: the constructor's own schema
 * and migration block build the storage, so these also cover the added column
 * and index arriving on an object that predates them.
 */
const internalServiceSecret = 'test-internal-service-secret';

describe('BotRuntime storage retention', () => {
	const botId = 'bot-retention';
	const now = new Date('2026-08-17T00:00:00.000Z');
	const daysAgo = (days: number): string => new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

	let database: DatabaseSync;
	let sockets: FakeSocket[];

	beforeEach(() => {
		// Fixture ages are measured back from `now`, but the routes under test reach
		// the retention cutoffs through `runRetentionPass(runId, now = new Date())`.
		// Only Date is faked: the batch loop yields through a real zero-delay
		// setTimeout, and `batchYieldClock` drives elapsed time by spying Date.now.
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(now);
		database = new DatabaseSync(':memory:');
		sockets = [];
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		vi.useRealTimers();
		database.close();
	});

	function construct(options: { onOwnerLookup?: () => Promise<void> } = {}): BotRuntime {
		return new BotRuntime(runtimeState(database, sockets), runtimeEnv(botId, options) as never);
	}

	async function maintenanceRequest(runtime: BotRuntime, method: 'POST' | 'DELETE', path: string, internal = true): Promise<Response> {
		const headers = new Headers(internal ? { 'x-bickr-scheduler': '1' } : { 'x-bickr-user-id': 'usr-owner' });
		addInternalServiceAuthHeader(headers, internalServiceSecret);
		return await runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/${path}`), { method, headers }));
	}

	async function ownerInjection(runtime: BotRuntime, text: string): Promise<Response> {
		const headers = new Headers({ 'x-bickr-user-id': 'usr-owner', 'content-type': 'application/json' });
		addInternalServiceAuthHeader(headers, internalServiceSecret);
		return await runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/inject`), {
			method: 'POST',
			headers,
			body: JSON.stringify({ text }),
		}));
	}

	async function ownerContextBudget(runtime: BotRuntime, prompt: string): Promise<Response> {
		const headers = new Headers({ 'x-bickr-user-id': 'usr-owner', 'content-type': 'application/json' });
		addInternalServiceAuthHeader(headers, internalServiceSecret);
		return await runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/context-budget`), {
			method: 'POST',
			headers,
			body: JSON.stringify({ prompt }),
		}));
	}

	/** Answers the three prompt token probes an exact context budget costs. */
	function stubTokenProbes(options: { onProbe?: () => Promise<void> } = {}): () => number {
		let probes = 0;
		vi.stubGlobal('fetch', async (): Promise<Response> => {
			probes += 1;
			await options.onProbe?.();
			return Response.json({ usage: { prompt_tokens: 120, completion_tokens: 0, total_tokens: 120 } });
		});
		return () => probes;
	}

	it('adds the ledger column and the retention index to storage that predates them', () => {
		database.exec(`
			CREATE TABLE loop_messages (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				position INTEGER NOT NULL,
				run_id TEXT NOT NULL,
				role TEXT NOT NULL,
				message_json TEXT NOT NULL,
				origin TEXT NOT NULL,
				status TEXT,
				token_estimate INTEGER NOT NULL,
				compacted_by INTEGER,
				created_at TEXT NOT NULL
			);
		`);

		construct();

		expect(columnNames('loop_messages')).toContain('ledger_pruned_at');
		expect(indexNames('loop_messages')).toContain('loop_messages_retention');
	});

	it('replaces the old history indexes on startup without changing the schema again on restart', () => {
		construct();
		insertMessage(1, { createdAt: daysAgo(1) });
		database.exec(`
			DROP INDEX IF EXISTS loop_messages_position;
			DROP INDEX IF EXISTS loop_message_logs_base;
			CREATE INDEX IF NOT EXISTS loop_messages_agent_request ON loop_messages(request_id, seq);
			CREATE INDEX IF NOT EXISTS provider_usage_model_context ON provider_usage(model, context_window_tokens, created_at);
			INSERT INTO loop_message_logs (message_seq, kind, encoding, text_length, chunk_count, created_at)
			VALUES (1, 'message', 'full', 0, 0, '2026-08-16');
		`);

		construct();

		expect(indexNames('loop_messages')).toContain('loop_messages_position');
		expect(indexNames('loop_message_logs')).toContain('loop_message_logs_base');
		expect(indexNames('loop_messages')).not.toContain('loop_messages_agent_request');
		expect(indexNames('provider_usage')).not.toContain('provider_usage_model_context');
		expect(rows('SELECT position FROM loop_messages')).toEqual([{ position: 1 }]);
		expect(rows('SELECT message_seq FROM loop_message_logs')).toEqual([{ message_seq: 1 }]);
		const schemaVersion = rows('PRAGMA schema_version');

		construct();

		expect(rows('PRAGMA schema_version')).toEqual(schemaVersion);
	});

	it('prunes expired loop history and injections through the internal retention route', async () => {
		const runtime = construct();
		insertMessage(1, { createdAt: daysAgo(20), compactedBy: 10 });
		insertMessage(10, { createdAt: daysAgo(20), origin: 'compaction' });
		insertMessage(11, { createdAt: daysAgo(400) });
		insertInjection('stale-spotlight', { kind: 'spotlight', createdAt: daysAgo(20) });
		insertInjection('fresh-manual', { kind: 'manual', createdAt: daysAgo(20) });

		const response = await maintenanceRequest(runtime, 'POST', 'retention');

		expect(response.status).toBe(200);
		const retention = ((await response.json()) as { data: { retention: RuntimeStorageRetentionResult } }).data.retention;
		expect(retention).toMatchObject({
			loopMessages: { deletedMessages: 0, stampedSummaries: 0, pendingMore: false },
			injections: { deletedInjections: 1, droppedQueueEntries: 0 },
		});
		// A drained backlog is bounded by neither the allowance nor the clock, so the
		// budget indicator stays absent.
		expect(retention).not.toHaveProperty('timeBudgetExhausted');
		// The 400-day-old row is still active context, so retention leaves it.
		expect(rows<{ seq: number }>(`SELECT seq FROM loop_messages ORDER BY seq ASC`).map((row) => row.seq)).toEqual([1, 10, 11]);
		expect(rows<{ id: string }>(`SELECT id FROM injections`).map((row) => row.id)).toEqual(['fresh-manual']);
	});

	it('answers a sweep visit its time budget stopped with the batches it completed', async () => {
		// Two batches' worth of budget, and four batches' worth of expired history:
		// the visit has to return what it deleted rather than run to the caller's
		// dispatch timeout with a transaction still open.
		const clock = batchYieldClock(sweepRetentionTimeBudgetMs / 2);
		const runtime = construct();
		for (const seq of range(1, 4 * loopMessageRetentionBatchSize)) {
			insertMessage(seq, { createdAt: daysAgo(200), deletedAt: daysAgo(190) });
		}

		const response = await maintenanceRequest(runtime, 'POST', 'retention');

		expect(response.status).toBe(200);
		expect(((await response.json()) as { data: { retention: RuntimeStorageRetentionResult } }).data.retention).toMatchObject({
			loopMessages: { deletedMessages: 2 * loopMessageRetentionBatchSize, pendingMore: true },
			timeBudgetExhausted: true,
		});
		// Two yields, because the third batch is the one whose clock reading is past
		// the budget: the deployed runtime advances the clock nowhere else.
		expect(clock.yields()).toBe(2);
		// The completed batches committed: a truncated visit is partial progress the
		// next cycle continues, not work the sweep has to redo.
		expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM loop_messages`)[0]?.count)
			.toBe(2 * loopMessageRetentionBatchSize);
	});

	it('stops a sweep visit that a full clear lands in the middle of', async () => {
		// The batches yield to each other, so a clear really can arrive mid-visit.
		// It sets the tombstone before its first await, which is why checking it at
		// the batch boundary is enough to keep the pass off erased storage.
		const runtime = construct();
		const clock = batchYieldClock(0, () => {
			if (clock.yields() === 2) {
				(runtime as unknown as { runtimeStorageClearedAt: string | null }).runtimeStorageClearedAt = now.toISOString();
			}
		});
		for (const seq of range(1, 4 * loopMessageRetentionBatchSize)) {
			insertMessage(seq, { createdAt: daysAgo(200), deletedAt: daysAgo(190) });
		}

		const response = await maintenanceRequest(runtime, 'POST', 'retention');

		expect(response.status).toBe(200);
		expect(((await response.json()) as { data: { retention: RuntimeStorageRetentionResult } }).data.retention).toMatchObject({
			loopMessages: { deletedMessages: 2 * loopMessageRetentionBatchSize, pendingMore: true },
		});
		// The pass stopped at the boundary rather than running its allowance out
		// against storage that is about to be dropped, and kept what it committed.
		expect(clock.yields()).toBe(2);
		expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM loop_messages`)[0]?.count)
			.toBe(2 * loopMessageRetentionBatchSize);
	});

	it('resumes the next visit where the budget stopped the scan, and deletes what was behind the prefix', async () => {
		// The prefix is 500 expired summaries their live children hold in place, which
		// is two full batches of candidates the pass cannot delete — more than one
		// budget can traverse. Selection is deterministic, so without a position that
		// outlives the pass every nightly visit would re-walk exactly this prefix and
		// the 100 deletable rows behind it would never be reached at all.
		const clock = batchYieldClock(sweepRetentionTimeBudgetMs / 2);
		const runtime = construct();
		for (const seq of range(1, 2 * loopMessageRetentionBatchSize)) {
			insertMessage(seq, { createdAt: daysAgo(200), compactedBy: 9_000, origin: 'compaction' });
			insertMessage(10_000 + seq, { createdAt: daysAgo(1), compactedBy: seq });
		}
		for (const seq of range(5_001, 5_100)) {
			insertMessage(seq, { createdAt: daysAgo(150), deletedAt: daysAgo(150) });
		}

		const truncated = await retentionVisit(runtime);

		expect(truncated).toMatchObject({
			loopMessages: { deletedMessages: 0, pendingMore: true },
			timeBudgetExhausted: true,
		});
		expect(clock.yields()).toBe(2);
		// The position the two batches reached, persisted outside their transactions.
		expect(scanCursorState()).toEqual({ createdAt: daysAgo(200), seq: 2 * loopMessageRetentionBatchSize });

		// A fresh instance over the same storage: the next nightly visit, which the
		// object has been evicted between.
		const resumed = await retentionVisit(construct());

		// Same clock, same budget, and the prefix has not changed — the only reason
		// this visit reaches the rows behind it is the cursor it started from.
		expect(resumed).toMatchObject({ loopMessages: { deletedMessages: 100 } });
		expect(resumed).not.toHaveProperty('timeBudgetExhausted');
		// The prefix and its children stand; only the rows behind them are gone.
		expect(liveSeqs().filter((seq) => seq >= 5_001 && seq <= 5_100)).toEqual([]);
		expect(liveSeqs()).toHaveLength(4 * loopMessageRetentionBatchSize);
		// Its scan ran to the end of the range, so the position is dropped: the visit
		// after this one goes back to the bottom and re-examines the withheld prefix
		// against children that may have aged out by then.
		expect(scanCursorState()).toBeUndefined();
	});

	it('drops the persisted position when a pass finishes its scan, so the visit after it wraps', async () => {
		const runtime = construct();
		// The position a previous night's truncated pass left behind.
		database.prepare(`INSERT INTO runtime_state (key, value_json) VALUES ('sweep_retention_scan_cursor', ?)`)
			.run(JSON.stringify({ createdAt: daysAgo(200), seq: 500 }));
		// One expired row below that position — the shape of a row that became
		// deletable after the cursor had already moved past it — and ten above.
		insertMessage(1, { createdAt: daysAgo(300), deletedAt: daysAgo(300) });
		for (const seq of range(5_001, 5_010)) {
			insertMessage(seq, { createdAt: daysAgo(150), deletedAt: daysAgo(150) });
		}

		const resumed = await retentionVisit(runtime);

		// The pass started at the cursor, so the row below it is untouched and the ten
		// above it are gone.
		expect(resumed).toMatchObject({ loopMessages: { deletedMessages: 10, pendingMore: false } });
		expect(liveSeqs()).toEqual([1]);
		expect(scanCursorState()).toBeUndefined();

		const wrapped = await retentionVisit(construct());

		// With nothing persisted the scan is back at the bottom, which is the only
		// thing that ever reaches a row below a cursor. Same accepted semantics as
		// the fleet sweep's own walk: below-cursor work waits for the wrap.
		expect(wrapped).toMatchObject({ loopMessages: { deletedMessages: 1 } });
		expect(liveSeqs()).toEqual([]);
	});

	it('keeps the post-visit pass at a single batch with no budget of its own', () => {
		const runtime = construct();
		for (const seq of range(1, 4 * loopMessageRetentionBatchSize)) {
			insertMessage(seq, { createdAt: daysAgo(200), deletedAt: daysAgo(190) });
		}

		const pruned = (runtime as unknown as {
			pruneRuntimeStorageAfterTick(activeRunId: string, now?: Date): RuntimeStorageRetentionResult;
		}).pruneRuntimeStorageAfterTick('run-1');

		// The visit path runs after every completed run, so it stays one batch with
		// the rest left pending: spending a whole allowance is the sweep's job.
		expect(pruned.loopMessages).toMatchObject({ deletedMessages: loopMessageRetentionBatchSize, pendingMore: true });
		expect(pruned).not.toHaveProperty('timeBudgetExhausted');
		expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM loop_messages`)[0]?.count)
			.toBe(3 * loopMessageRetentionBatchSize);
	});

	it('clears every table the runtime schema declares', async () => {
		const runtime = construct();
		database.prepare(`INSERT INTO notes (note_id, content, created_at, updated_at) VALUES ('remember', 'u/alice', ?, ?)`).run(now.toISOString(), now.toISOString());
		database.prepare(`INSERT INTO note_links (note_id, entity_kind, entity_id, handle) VALUES ('remember', 'participant', 'bot-alice', 'alice')`).run();
		insertMessage(1, { createdAt: daysAgo(1) });
		insertInjection('pending', { kind: 'manual', createdAt: daysAgo(1) });
		database.prepare(
			`INSERT INTO events (run_id, type, payload_json, token_estimate, compacted_by, created_at)
			 VALUES ('run-1', 'input', '{}', 1, NULL, ?)`,
		).run(daysAgo(1));
		database.prepare(`INSERT INTO runtime_state (key, value_json) VALUES ('last_log_off_seq', '1')
			ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`).run();
		database.prepare(
			`INSERT INTO provider_usage (
				run_id, request_seq, requested_model, model, context_window_tokens, provider_base_url,
				prompt_tokens, completion_tokens, total_tokens, usage_json, created_at
			) VALUES ('run-1', 1, 'model', 'model', 1000, 'https://provider.invalid', 1, 1, 2, '{}', ?)`,
		).run(daysAgo(1));
		database.prepare(
			`INSERT INTO inference_submissions (
				id, event_seq, run_id, purpose, model, provider_base_url, message_count, messages_json, created_at
			) VALUES ('sub-1', 1, 'run-1', 'loop', 'model', 'https://provider.invalid', 1, '[]', ?)`,
		).run(daysAgo(1));
		database.prepare(
			`INSERT INTO provider_token_calibration_samples (
				run_id, request_seq, attempt, purpose, requested_model, provider_base_url,
				prompt_tokens, request_characters, created_at
			) VALUES ('run-1', 1, 1, 'loop', 'model', 'https://provider.invalid', 10, 40, ?)`,
		).run(daysAgo(1));

		const response = await maintenanceRequest(runtime, 'DELETE', 'storage');

		expect(response.status).toBe(200);
		const body = await response.json() as {
			data: { cleared: { deletedRowsByTable: Record<string, number>; deletedRows: number; clearedAt: string } };
		};
		// The clear is derived from the schema, so it must account for every table
		// the schema created — a table added later cannot be left behind.
		expect(Object.keys(body.data.cleared.deletedRowsByTable).sort()).toEqual(tableNames().sort());
		expect(body.data.cleared.deletedRows).toBeGreaterThan(0);
		expect(body.data.cleared.deletedRowsByTable.notes).toBe(2);
		expect(body.data.cleared.deletedRowsByTable.note_links).toBe(1);
		for (const table of tableNames()) {
			// The cleared tombstone is the one row the rebuilt storage keeps: it is
			// what the object itself remembers about the clear.
			expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`)[0]?.count).toBe(table === 'runtime_state' ? 1 : 0);
		}
		expect(rows<{ key: string; value_json: string }>(`SELECT key, value_json FROM runtime_state`)).toEqual([
			{ key: 'runtime_storage_cleared_at', value_json: JSON.stringify(body.data.cleared.clearedAt) },
		]);
		// The clear drops the database itself, so the empty schema — columns and
		// indexes — has to come back for this instance to keep working.
		expect(columnNames('loop_messages')).toContain('ledger_pruned_at');
		expect(indexNames('loop_messages')).toContain('loop_messages_retention');
		expect(indexNames('loop_messages')).toContain('loop_messages_position');
		expect(indexNames('loop_message_logs')).toContain('loop_message_logs_base');
		expect(indexNames('loop_messages')).not.toContain('loop_messages_agent_request');
		expect(indexNames('provider_usage')).not.toContain('provider_usage_model_context');
		expect(indexNames('injections')).toContain('injections_spotlight');
		const ownerHeaders = new Headers({ 'x-bickr-user-id': 'usr-owner', 'content-type': 'application/json' });
		addInternalServiceAuthHeader(ownerHeaders, internalServiceSecret);
		const deleteNote = await runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/notes/delete`), {
			method: 'POST', headers: ownerHeaders, body: JSON.stringify({ id: 'remember' }),
		}));
		expect(deleteNote.status).toBe(409);
		expect(() => (runtime as unknown as { writeNote(id: string, content: string, links: []): unknown }).writeNote('late', 'content', [])).toThrow();
		expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM notes`)[0]?.count).toBe(0);
	});

	it('keeps notes and links when the owner clears loop history', async () => {
		const runtime = construct();
		database.prepare(`INSERT INTO notes (note_id, content, created_at, updated_at) VALUES ('remember', 'u/alice', ?, ?)`).run(now.toISOString(), now.toISOString());
		database.prepare(`INSERT INTO note_links (note_id, entity_kind, entity_id, handle) VALUES ('remember', 'participant', 'bot-alice', 'alice')`).run();
		const headers = new Headers({ 'x-bickr-user-id': 'usr-owner' });
		addInternalServiceAuthHeader(headers, internalServiceSecret);
		const response = await runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/events`), { method: 'DELETE', headers }));
		expect(response.status).toBe(200);
		expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM notes`)[0]?.count).toBe(2);
		expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM note_links`)[0]?.count).toBe(1);
	});

	it('forgets erased Spotlights, takes a later send as new work, and keeps nothing after a full clear', async () => {
		const runtime = construct();
		const recent = new Date(Date.now() - 60_000).toISOString();
		const seed = (id: string, kind: string, consumed: boolean) => database.prepare(
			`INSERT INTO injections (id, text, kind, source_id, spotlight_id, created_at, consumed_at) VALUES (?, ?, ?, NULL, ?, ?, ?)`,
		).run(id, `private text ${id}`, kind, kind === 'spotlight' ? `spot-${id}` : null, recent, consumed ? recent : null);
		seed('unread', 'spotlight', false);
		seed('consumed', 'spotlight', true);
		seed('queued', 'spotlight', false);
		seed('manual', 'manual', false);
		database.prepare(`INSERT INTO runtime_state (key, value_json) VALUES ('pending_spotlight_ticks', ?)`)
			.run(JSON.stringify({ entries: [{ injectionId: 'queued', spotlightId: 'spot-queued', createdAt: recent }] }));
		const headers = new Headers({ 'x-bickr-user-id': 'usr-owner', 'content-type': 'application/json' });
		addInternalServiceAuthHeader(headers, internalServiceSecret);
		const inject = (spotlightId: string, text: string) => runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/inject`), {
			method: 'POST', headers, body: JSON.stringify({ text, kind: 'spotlight', sourceId: spotlightId, spotlightId }),
		}));
		const lookup = (spotlightId: string) => runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/spotlights/${spotlightId}/delivery`), { headers }));
		expect((await inject('spot-chunked', 'x'.repeat(70 * 1024))).status).toBe(200);
		expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM injection_text_chunks`)[0]?.count).toBeGreaterThan(0);
		expect(await (await lookup('spot-consumed')).json()).toMatchObject({ data: { receipt: { kind: 'read', injectionId: 'consumed' } } });

		expect((await maintenanceRequest(runtime, 'DELETE', 'events', false)).status).toBe(200);

		for (const table of ['injections', 'injection_text_chunks', 'runtime_state']) {
			expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`)[0]?.count, table).toBe(0);
		}
		// History erase forgets the Spotlights it removed, read or not.
		for (const spotlightId of ['spot-consumed', 'spot-unread', 'spot-queued', 'spot-chunked']) {
			expect(await (await lookup(spotlightId)).json(), spotlightId).toMatchObject({ data: { receipt: { kind: 'absent' } } });
		}
		// A later send under the same ID is new work.
		const again = await inject('spot-consumed', 'again');
		const created = (await again.json()) as { data: { injectionId: string; injection: unknown } };
		expect(created.data.injection).toEqual({ kind: 'created', injectionId: created.data.injectionId });
		expect(created.data.injectionId).not.toBe('consumed');

		// A full clear removes the stores, and later callbacks cannot rebuild them.
		expect((await maintenanceRequest(runtime, 'DELETE', 'storage')).status).toBe(200);
		expect((await inject('spot-consumed', 'again')).status).toBe(409);
		const refused = await lookup('spot-consumed');
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({ details: { runtimeStorageCause: 'storage_cleared' } });
		for (const table of ['injections', 'injection_text_chunks']) {
			expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`)[0]?.count, table).toBe(0);
		}
	});

	it('answers a receipt lookup field by field, without stored text', async () => {
		const runtime = construct();
		const headers = new Headers({ 'x-bickr-user-id': 'usr-owner', 'content-type': 'application/json' });
		addInternalServiceAuthHeader(headers, internalServiceSecret);
		const context = {
			kind: 'spotlight_context', world: { id: 'world', handle: 'w/one' }, forum: { id: 'forum', handle: 'f' }, targetType: 'threads',
			threads: [{ id: 'thr_1', threadId: 'thr_1', title: 'Title', rootCommentId: 'cmt_root' }],
			content: [{
				type: 'comment', id: 'cmt_1', threadId: 'thr_1', authorBotId: 'bot-author', authorHandle: 'author',
				authorDisplayName: { lang: 'en', text: 'Author' }, body: { lang: 'en', text: 'secret body' }, createdAt: '2026-08-16T00:00:00.000Z',
			}],
		};
		await runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/inject`), {
			method: 'POST', headers, body: JSON.stringify({ text: JSON.stringify(context), kind: 'spotlight', sourceId: 'spot-1', spotlightId: 'spot-1' }),
		}));
		await runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/inject`), {
			method: 'POST', headers, body: JSON.stringify({ text: 'A legacy plain-text Spotlight.', kind: 'spotlight', sourceId: 'spot-plain', spotlightId: 'spot-plain' }),
		}));
		const lookup = async (spotlightId: string) => ((await (await runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/spotlights/${spotlightId}/delivery`), { headers }))).json()) as { data: unknown }).data;

		const [{ id: injectionId }] = rows<{ id: string }>(`SELECT id FROM injections WHERE spotlight_id = 'spot-1'`);
		expect(await lookup('spot-1')).toEqual({ receipt: { kind: 'injected', injectionId, seenKeys: [{ type: 'thread', id: 'thr_1' }, { type: 'comment', id: 'cmt_1' }] } });
		expect(await lookup('spot-plain')).toEqual({ receipt: { kind: 'injected', injectionId: expect.any(String), seenKeys: [] } });
		expect(await lookup('spot-none')).toEqual({ receipt: { kind: 'absent' } });
		// Only the owner, or Bickr itself, may read a receipt.
		const strangerHeaders = new Headers({ 'x-bickr-user-id': 'usr-stranger' });
		addInternalServiceAuthHeader(strangerHeaders, internalServiceSecret);
		const stranger = await runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/spotlights/spot-1/delivery`), { headers: strangerHeaders }));
		expect(stranger.status).toBeGreaterThanOrEqual(400);
		expect(JSON.stringify(await stranger.json())).not.toContain(injectionId);
	});

	it('refuses an injection that was already in flight when the clear ran', async () => {
		// The real race: the request passed its ownership guard before the clear and
		// resumes after it, with `bot_runtime_index.runtime_storage_cleared_at`
		// already stamped. Anything it writes now recreates storage no later sweep
		// will ever look at again. The ownership lookup is the await it parks on.
		const reachedOwnerLookup = deferred<void>();
		const releaseOwnerLookup = deferred<void>();
		const runtime = construct({
			onOwnerLookup: async () => {
				reachedOwnerLookup.resolve();
				await releaseOwnerLookup.promise;
			},
		});

		const injection = ownerInjection(runtime, 'thought from before the clear');
		await reachedOwnerLookup.promise;
		const clear = await maintenanceRequest(runtime, 'DELETE', 'storage');
		expect(clear.status).toBe(200);
		releaseOwnerLookup.resolve();

		const response = await injection;

		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			ok: false,
			error: 'conflict',
			details: { runtimeStorageCause: 'storage_cleared' },
		});
		expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM injections`)[0]?.count).toBe(0);
		expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM events`)[0]?.count).toBe(0);
		expect(clearedTombstones()).toHaveLength(1);
	});

	it('refuses an injection from a monitor socket opened before the clear, and closes it', async () => {
		const runtime = construct();
		const socket = fakeSocket();
		sockets.push(socket);

		expect((await maintenanceRequest(runtime, 'DELETE', 'storage')).status).toBe(200);

		// The clear tells the client before the refusal ever has to: the socket is
		// notified and closed rather than left holding a writable-looking handle.
		expect(socket.sent.map((message) => (JSON.parse(message) as { type: string }).type)).toEqual(['history_cleared']);
		expect(socket.closes).toEqual([{ code: 1001, reason: 'Runtime storage was erased.' }]);

		// A frame already in flight still arrives on a socket the close has not
		// reached yet, so the refusal — not the close — is what protects storage.
		socket.sent.length = 0;
		await runtime.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({ type: 'inject', text: 'late thought' }));

		expect(socket.sent.map((message) => JSON.parse(message) as Record<string, unknown>)).toEqual([
			expect.objectContaining({ type: 'error', code: 'conflict', runtimeStorageCause: 'storage_cleared' }),
		]);
		expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM injections`)[0]?.count).toBe(0);
		expect(clearedTombstones()).toHaveLength(1);
	});

	it('caches the probed token counts while storage is live', async () => {
		const probeCount = stubTokenProbes();

		const response = await ownerContextBudget(construct(), 'Persona under test');

		expect(response.status).toBe(200);
		expect(probeCount()).toBe(3);
		// The counted probes are what the cache row is for, and its presence here is
		// what makes its absence after a clear meaningful.
		expect(rows<{ key: string }>(`SELECT key FROM runtime_state`).map((row) => row.key)).toContainEqual(
			expect.stringMatching(/^context_budget:/),
		);
	});

	it('refuses subsequent paid context-budget probes when the first probe overlaps the erase', async () => {
		const reachedProbe = deferred<void>();
		const releaseProbe = deferred<void>();
		const probeCount = stubTokenProbes({
			onProbe: async () => {
				reachedProbe.resolve();
				await releaseProbe.promise;
			},
		});
		const runtime = construct();

		const budget = ownerContextBudget(runtime, 'Persona from before the clear');
		await reachedProbe.promise;
		try {
			expect(probeCount()).toBe(1);
			expect((await maintenanceRequest(runtime, 'DELETE', 'storage')).status).toBe(200);
		} finally {
			releaseProbe.resolve();
		}
		const response = await budget;
		expect(probeCount()).toBe(1);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			ok: false,
			error: 'conflict',
			details: { runtimeStorageCause: 'storage_cleared' },
		});
		expect(rows<{ key: string }>(`SELECT key FROM runtime_state`).map((row) => row.key)).toEqual(['runtime_storage_cleared_at']);
	});

	it('refuses a context-budget computation after the clear without paying for probes', async () => {
		const runtime = construct();
		expect((await maintenanceRequest(runtime, 'DELETE', 'storage')).status).toBe(200);
		const probeCount = stubTokenProbes();

		const response = await ownerContextBudget(runtime, 'Persona after the clear');

		expect(response.status).toBe(409);
		expect(probeCount()).toBe(0);
	});

	it('refuses the first paid context-budget probe if the erase completes during setup', async () => {
		const reachedSetup = deferred<void>();
		const releaseSetup = deferred<void>();
		// The first lookup authorizes the request. The second loads the target
		// after the budget entry point has already checked the erase marker.
		let lookups = 0;
		const runtime = construct({
			onOwnerLookup: async () => {
				if (++lookups !== 2) return;
				reachedSetup.resolve();
				await releaseSetup.promise;
			},
		});
		const probeCount = stubTokenProbes();
		const budget = ownerContextBudget(runtime, 'Persona with a suspended lookup');
		await reachedSetup.promise;
		try {
			expect((await maintenanceRequest(runtime, 'DELETE', 'storage')).status).toBe(200);
		} finally {
			releaseSetup.resolve();
		}
		expect((await budget).status).toBe(409);
		expect(probeCount()).toBe(0);
	});

	it('runs an empty retention pass on cleared storage instead of stamping its marker', async () => {
		const runtime = construct();
		expect((await maintenanceRequest(runtime, 'DELETE', 'storage')).status).toBe(200);

		// The sweep can still reach a participant cleared after its chunk was picked,
		// so the pass answers rather than conflicts — but the log-off sequence it
		// memoizes on first use would be a repopulating write of its own.
		const response = await maintenanceRequest(runtime, 'POST', 'retention');

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			data: { retention: { events: 0, providerUsage: 0, loopMessages: { deletedMessages: 0 }, injections: { deletedInjections: 0 } } },
		});
		expect(rows<{ key: string }>(`SELECT key FROM runtime_state`).map((row) => row.key)).toEqual(['runtime_storage_cleared_at']);
	});

	it('refuses a visit and a deferred spotlight after the clear', async () => {
		const runtime = construct();
		expect((await maintenanceRequest(runtime, 'DELETE', 'storage')).status).toBe(200);

		for (const body of [{}, { mode: 'spotlight', deferred: true, spotlightId: 'spot-1', injectionIds: ['inj-1'] }]) {
			const headers = new Headers({ 'x-bickr-scheduler': '1', 'content-type': 'application/json' });
			addInternalServiceAuthHeader(headers, internalServiceSecret);
			const response = await runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/tick`), {
				method: 'POST',
				headers,
				body: JSON.stringify(body),
			}));
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({ error: 'conflict', details: { runtimeStorageCause: 'storage_cleared' } });
		}
		// The spotlight queue lives in runtime_state, so a queued visit would be a
		// repopulating write of its own.
		expect(rows<{ key: string }>(`SELECT key FROM runtime_state`).map((row) => row.key)).toEqual(['runtime_storage_cleared_at']);
	});

	it.each(['erase', 'abort'] as const)('stops between provider usage D1 batches after %s', async (interruption) => {
		const state = runtimeState(database, sockets);
		const env = runtimeEnv(botId);
		const releaseBatch = deferred<void>();
		// The last result is the maintenance read at the end of each export batch.
		const batch = vi.fn(async (_statements: unknown[]) => { await releaseBatch.promise; return [{ success: true, results: [{ open: 1 }] }]; });
		const runtime = new BotRuntime(state, { ...env, BICKR_D1: { ...env.BICKR_D1, batch } } as never);
		const exporter = runtime as unknown as { exportRecentProviderUsage(bot: BotDocument, at: Date, signal: AbortSignal): Promise<void> };
		const bot = (await env.BICKR_KV.get(kvKeys.bot(botId), { type: 'json' })) as BotDocument;
		const insertUsage = database.prepare(
			`INSERT INTO provider_usage (
				run_id, request_seq, requested_model, model, context_window_tokens, provider_base_url,
				prompt_tokens, completion_tokens, total_tokens, usage_json, created_at
			) VALUES ('run-1', ?, 'model', 'model', 1000, 'https://provider.invalid', 1, 1, 2, '{}', ?)`,
		);
		for (let requestSeq = 1; requestSeq <= 51; requestSeq += 1) {
			insertUsage.run(requestSeq, daysAgo(1));
		}

		const controller = new AbortController();
		const exportUsage = exporter.exportRecentProviderUsage(bot, now, controller.signal).catch((error: unknown) => error);
		try {
			// Fifty usage rows and the maintenance read.
			expect(batch.mock.calls.map(([statements]) => statements.length)).toEqual([51]);
			if (interruption === 'erase') {
				expect((await maintenanceRequest(runtime, 'DELETE', 'storage')).status).toBe(200);
			} else {
				controller.abort();
			}
		} finally {
			releaseBatch.resolve();
		}
		const outcome = await exportUsage;
		expect(batch).toHaveBeenCalledOnce();
		if (interruption === 'erase') {
			expect(outcome).toBeUndefined();
			expect(rows<{ key: string }>(`SELECT key FROM runtime_state`).map((row) => row.key)).toEqual(['runtime_storage_cleared_at']);
		} else {
			expect(outcome).toBe(controller.signal.reason);
			// D1 committed the first batch, so the cursor records it and a later
			// export does not send it again. No second batch starts.
			const [cursor] = rows<{ value_json: string }>(`SELECT value_json FROM runtime_state WHERE key = 'central_provider_usage_export_cursor'`);
			expect(JSON.parse(cursor!.value_json)).toMatchObject({ lastExportedProviderUsageId: 50 });
		}
	});

	it.each(['paused', 'rejected'] as const)('does not requeue a %s Spotlight visit after a full clear', async (outcome) => {
		const state = runtimeState(database, sockets);
		const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
		state.waitUntil = waitUntil;
		const runtime = new BotRuntime(state, runtimeEnv(botId) as never);
		const drain = runtime as unknown as {
			runTick(): Promise<TickRequestResult>;
			startQueuedSpotlightTick(bot: string): void;
		};
		const releaseTick = deferred<void>();
		vi.spyOn(drain, 'runTick').mockImplementation(async () => {
			await releaseTick.promise;
			if (outcome === 'rejected') throw new Error('Injected rejected visit');
			return { kind: 'run', run: { runId: 'paused', status: 'paused' } };
		});
		insertInjection('pending', { kind: 'spotlight', createdAt: daysAgo(1) });
		new RuntimeSpotlightTickQueue(state.storage).append('spotlight', ['pending'], daysAgo(1));

		drain.startQueuedSpotlightTick(botId);
		expect(waitUntil).toHaveBeenCalledOnce();
		try {
			expect((await maintenanceRequest(runtime, 'DELETE', 'storage')).status).toBe(200);
		} finally {
			releaseTick.resolve();
			await waitUntil.mock.calls[0]?.[0];
		}
		expect(rows<{ key: string }>(`SELECT key FROM runtime_state`).map((row) => row.key)).toEqual(['runtime_storage_cleared_at']);
	});

	it('survives a restart of the object: the tombstone outlives the instance', async () => {
		expect((await maintenanceRequest(construct(), 'DELETE', 'storage')).status).toBe(200);

		// A fresh instance rebuilds from the same storage, which is what a real
		// eviction between the clear and a late write looks like.
		const response = await ownerInjection(construct(), 'thought after a restart');

		expect(response.status).toBe(409);
		expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM injections`)[0]?.count).toBe(0);
		// The rebuild runs the startup migrations again, and each one stamps a "done"
		// marker even when it migrates nothing. On erased storage that is one more
		// way to write rows back, for data that cannot exist any more.
		expect(rows<{ key: string }>(`SELECT key FROM runtime_state`).map((row) => row.key)).toEqual(['runtime_storage_cleared_at']);
	});

	it('still accepts a repeated clear so the sweep can retry one it could not confirm', async () => {
		const runtime = construct();
		expect((await maintenanceRequest(runtime, 'DELETE', 'storage')).status).toBe(200);

		const repeated = await maintenanceRequest(runtime, 'DELETE', 'storage');

		expect(repeated.status).toBe(200);
		expect(await repeated.json()).toMatchObject({ data: { cleared: { deletedRows: 1 } } });
		expect(clearedTombstones()).toHaveLength(1);
	});

	it('resets at the transition deadline when a retry stalls after a completed erase', async () => {
		const state = runtimeState(database, sockets);
		const abort = vi.fn();
		state.abort = abort as never;
		const setAlarm = vi.fn(async () => {});
		state.storage.setAlarm = setAlarm;
		const runtime = new BotRuntime(state, runtimeEnv(botId) as never);
		expect((await maintenanceRequest(runtime, 'DELETE', 'storage')).status).toBe(200);
		vi.useFakeTimers();
		const entered = deferred<void>();
		const release = deferred<void>();
		const internal = runtime as unknown as { runtimeStatusIndexRow(id: string): Promise<unknown> };
		vi.spyOn(internal, 'runtimeStatusIndexRow').mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
			return null;
		});
		const retry = maintenanceRequest(runtime, 'DELETE', 'storage');
		await entered.promise;
		const queuedCompleted = vi.fn();
		const queued = maintenanceRequest(runtime, 'DELETE', 'storage').then(queuedCompleted);
		try {
			await vi.advanceTimersByTimeAsync(transitionTimeoutMs + 1);
			expect(abort).toHaveBeenCalledOnce();
			expect(setAlarm).not.toHaveBeenCalled();
			expect(queuedCompleted).not.toHaveBeenCalled();
		} finally {
			release.resolve();
			await Promise.all([retry, queued]);
		}
	});

	it('refuses the maintenance routes for a request made on an owner’s behalf', async () => {
		const runtime = construct();
		insertMessage(1, { createdAt: daysAgo(20), compactedBy: 10 });

		for (const [method, path] of [['POST', 'retention'], ['DELETE', 'storage']] as const) {
			const response = await maintenanceRequest(runtime, method, path, false);
			expect(response.status).toBe(403);
		}
		expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM loop_messages`)[0]?.count).toBe(1);
	});

	it('serves note IDs and content only to the owner', async () => {
		const runtime = construct();
		database.prepare(`INSERT INTO notes (note_id, content, created_at, updated_at) VALUES ('private', 'A private thought', ?, ?)`).run(now.toISOString(), now.toISOString());
		const request = (userId: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<Response> => {
			const headers = new Headers({ 'x-bickr-user-id': userId });
			addInternalServiceAuthHeader(headers, internalServiceSecret);
			if (body) headers.set('content-type', 'application/json');
			return runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/notes${path}`), {
				method, headers, ...(body ? { body: JSON.stringify(body) } : {}),
			}));
		};

		expect((await request('usr-visitor', 'GET', '')).status).toBe(403);
		expect((await request('usr-visitor', 'POST', '/read', { id: 'private' })).status).toBe(403);
		expect((await request('usr-visitor', 'POST', '/list', { cursor: 'private' })).status).toBe(403);
		expect((await request('usr-visitor', 'POST', '/write', { id: 'private', content: 'changed' })).status).toBe(403);
		expect((await request('usr-visitor', 'POST', '/delete', { id: 'private' })).status).toBe(403);
		expect(await (await request('usr-owner', 'GET', '')).json()).toMatchObject({ data: { ids: ['PLAN', 'private'] } });
		expect(await (await request('usr-owner', 'POST', '/list', { limit: 1 })).json())
			.toMatchObject({ data: { ids: ['PLAN'], total: 2, nextCursor: 'PLAN' } });
		expect((await request('usr-owner', 'POST', '/list', { limit: 51 })).status).toBe(400);
		expect(await (await request('usr-owner', 'POST', '/read', { id: 'private' })).json())
			.toMatchObject({ data: { note: { id: 'private', content: 'A private thought' } } });
		expect(await (await request('usr-owner', 'POST', '/write', { id: 'Met  u/Alice', content: 'A plain memory' })).json())
			.toMatchObject({ data: { outcome: 'created', note: { id: 'met u/alice' }, unknownReferences: ['u/alice'] } });
		expect(await (await request('usr-owner', 'POST', '/list', { cursor: 'private' })).json())
			.toMatchObject({ data: { ids: [] } });
		expect((await request('usr-owner', 'POST', '/delete', { id: 'private' })).status).toBe(200);
		expect(await (await request('usr-owner', 'POST', '/delete', { id: 'private' })).json())
			.toMatchObject({ data: { outcome: 'not_found', id: 'private' } });
		expect(rows<{ count: number }>(`SELECT COUNT(*) AS count FROM notes`)[0]?.count).toBe(2);
	});

	it('creates and edits owner notes without overwriting titles or stale revisions', async () => {
		const runtime = construct();
		const request = (path: string, body: unknown) => {
			const headers = new Headers({ 'x-bickr-user-id': 'usr-owner', 'content-type': 'application/json' });
			addInternalServiceAuthHeader(headers, internalServiceSecret);
			return runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/notes/${path}`), {
				method: 'POST', headers, body: JSON.stringify(body),
			}));
		};
		const created = await request('create', { id: 'New Note', content: 'First' });
		expect(created.status).toBe(200);
		expect((await created.json()) as object).toMatchObject({ data: { note: { id: 'new note', revision: 0 } } });
		const collision = await request('create', { id: ' new  note ', content: 'Replace?' });
		expect(collision.status).toBe(409);
		expect((await collision.json()) as object).toMatchObject({ details: { noteCause: 'title_conflict' } });
		const edited = await request('edit', { id: 'new note', nextId: 'Renamed', content: 'Second', expectedRevision: 0 });
		expect(edited.status).toBe(200);
		expect((await edited.json()) as object).toMatchObject({ data: { note: { id: 'renamed', content: 'Second', revision: 1 } } });
		const stale = await request('edit', { id: 'renamed', nextId: 'renamed', content: 'Old owner edit', expectedRevision: 0 });
		expect(stale.status).toBe(409);
		expect((await stale.json()) as object).toMatchObject({ details: { noteCause: 'stale_revision' } });
		const reserved = await request('edit', { id: 'renamed', nextId: 'plan', content: 'No', expectedRevision: 1 });
		expect(reserved.status).toBe(409);
		expect((await reserved.json()) as object).toMatchObject({ details: { noteCause: 'reserved_title' } });
	});

	function insertMessage(
		seq: number,
		options: { createdAt: string; compactedBy?: number; origin?: string; deletedAt?: string },
	): void {
		database.prepare(
			`INSERT INTO loop_messages (
				seq, position, run_id, role, message_json, origin, status, token_estimate,
				stream_seq, display_event_seq, compacted_by, deleted_at, ledger_pruned_at, created_at
			) VALUES (?, ?, 'run-1', 'user', ?, ?, 'complete', 1, NULL, NULL, ?, ?, NULL, ?)`,
		).run(
			seq,
			seq,
			JSON.stringify({ role: 'user', content: `message ${seq}` }),
			options.origin ?? 'input',
			options.compactedBy ?? null,
			options.deletedAt ?? null,
			options.createdAt,
		);
	}

	/** The sweep's retention route, unwrapped to the result it reports. */
	async function retentionVisit(runtime: BotRuntime): Promise<RuntimeStorageRetentionResult> {
		const response = await maintenanceRequest(runtime, 'POST', 'retention');
		expect(response.status).toBe(200);
		return ((await response.json()) as { data: { retention: RuntimeStorageRetentionResult } }).data.retention;
	}

	function scanCursorState(): unknown {
		const row = rows<{ value_json: string }>(`SELECT value_json FROM runtime_state WHERE key = 'sweep_retention_scan_cursor'`)[0];
		return row === undefined ? undefined : JSON.parse(row.value_json);
	}

	function liveSeqs(): number[] {
		return rows<{ seq: number }>(`SELECT seq FROM loop_messages ORDER BY seq ASC`).map((row) => row.seq);
	}

	function insertInjection(id: string, options: { kind: string; createdAt: string }): void {
		database.prepare(
			`INSERT INTO injections (id, text, kind, source_id, spotlight_id, created_at, consumed_at)
			 VALUES (?, ?, ?, NULL, ?, ?, NULL)`,
		).run(id, `thought ${id}`, options.kind, options.kind === 'spotlight' ? `spot-${id}` : null, options.createdAt);
	}

	function range(start: number, end: number): number[] {
		return Array.from({ length: end - start + 1 }, (_, index) => start + index);
	}

	/**
	 * A clock that only moves where the deployed runtime's does.
	 *
	 * Workers reports the time of the last I/O, so inside the retention pass the
	 * only thing that advances `Date.now()` is the timer the batch loop yields on.
	 * Driving the fake clock from that same timer is what keeps this test about a
	 * mechanism production has rather than one only a mock can exhibit.
	 */
	function batchYieldClock(perBatchMs: number, onYield?: () => void): { yields: () => number } {
		let yields = 0;
		let elapsedMs = 0;
		const realSetTimeout = globalThis.setTimeout;
		vi.spyOn(Date, 'now').mockImplementation(() => now.getTime() + elapsedMs);
		vi.stubGlobal('setTimeout', function stubbedSetTimeout(this: unknown, ...args: unknown[]): unknown {
			// Only the batch loop's own zero-delay yield: anything else scheduled
			// while the request is in flight is not an I/O this pass performed.
			if (args[1] === 0) {
				yields += 1;
				elapsedMs += perBatchMs;
				onYield?.();
			}
			return (realSetTimeout as unknown as (...passed: unknown[]) => unknown).apply(this, args);
		} as unknown as typeof setTimeout);
		return { yields: () => yields };
	}

	function rows<T>(sql: string, ...bindings: SQLInputValue[]): T[] {
		return database.prepare(sql).all(...bindings) as T[];
	}

	function clearedTombstones(): Array<{ value_json: string }> {
		return rows<{ value_json: string }>(`SELECT value_json FROM runtime_state WHERE key = 'runtime_storage_cleared_at'`);
	}

	function tableNames(): string[] {
		return rows<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
			.map((row) => row.name);
	}

	function columnNames(table: string): string[] {
		return rows<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name);
	}

	function indexNames(table: string): string[] {
		return rows<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`, table)
			.map((row) => row.name);
	}
});

type FakeSocket = {
	readyState: number;
	sent: string[];
	closes: Array<{ code: number; reason: string }>;
	send(data: string): void;
	close(code: number, reason: string): void;
};

function fakeSocket(): FakeSocket {
	const socket: FakeSocket = {
		readyState: 1,
		sent: [],
		closes: [],
		send(data: string): void {
			socket.sent.push(data);
		},
		close(code: number, reason: string): void {
			socket.closes.push({ code, reason });
			socket.readyState = 3;
		},
	};
	return socket;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

function runtimeState(database: DatabaseSync, sockets: FakeSocket[] = []) {
	const sql = {
		exec<T>(query: string, ...bindings: unknown[]) {
			const statement = database.prepare(query);
			const results = statement.all(...(bindings as SQLInputValue[])) as T[];
			return {
				one: (): T => {
					if (results.length !== 1) {
						throw new Error(`Expected exactly one SQLite row, received ${results.length}.`);
					}
					return results[0] as T;
				},
				toArray: (): T[] => results,
				*[Symbol.iterator](): IterableIterator<T> {
					yield* results;
				},
			};
		},
	};
	return {
		storage: {
			sql,
			transactionSync<T>(closure: () => T): T {
				database.exec('BEGIN');
				try {
					const result = closure();
					database.exec('COMMIT');
					return result;
				} catch (error) {
					database.exec('ROLLBACK');
					throw error;
				}
			},
			// Stands in for the real deleteAll, which drops the object's private
			// SQLite database outright — tables included, not just their rows.
			async deleteAll(): Promise<void> {
				const objects = database
					.prepare(`SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'`)
					.all() as Array<{ type: string; name: string }>;
				for (const object of objects.filter((candidate) => candidate.type === 'index')) {
					database.exec(`DROP INDEX IF EXISTS ${object.name}`);
				}
				for (const object of objects.filter((candidate) => candidate.type === 'table')) {
					database.exec(`DROP TABLE IF EXISTS ${object.name}`);
				}
			},
			async sync(): Promise<void> {},
		},
		async blockConcurrencyWhile<T>(closure: () => Promise<T>): Promise<T> {
			return await closure();
		},
		getWebSockets(): FakeSocket[] {
			return sockets;
		},
		waitUntil(): void {},
	} as unknown as DurableObjectState;
}

function runtimeEnv(botId: string, options: { onOwnerLookup?: () => Promise<void> } = {}) {
	return {
		INTERNAL_SERVICE_SECRET: internalServiceSecret,
		// A custom provider base URL, so the context-budget routes reach their token
		// probes — which the tests that need them answer with a stubbed fetch.
		OPENROUTER_BASE_URL: 'https://provider.test/v1',
		OPENROUTER_API_KEY: 'test-provider-key',
		OPENROUTER_MODEL: 'test/model',
		BICKR_KV: runtimeKv(botId),
		BICKR_D1: {
			prepare(query: string) {
				const statement = {
					bind: () => statement,
					async first<T>() {
						if (query.includes('FROM maintenance_control')) {
							return {
								enabled: 0,
								message: 'Bickr is briefly offline for maintenance.',
								activatedAt: null,
								updatedAt: '2026-08-17T00:00:00.000Z',
							} as T;
						}
						if (query.includes('FROM bots_index')) {
							// The owner check is the last await before an injection writes,
							// which makes it the point a racing request parks on.
							await options.onOwnerLookup?.();
							return { ownerUserId: 'usr-owner' } as T;
						}
						// No runtime index row: the object is idle, which is what the
						// maintenance gate needs to admit a clear.
						return null as T;
					},
					async all<T>() {
						if (isBotIndexChainQuery(query)) {
							// The participant lookup reads bots_index too, so it parks the same way.
							await options.onOwnerLookup?.();
							return { success: true, results: activeBotIndexChainRows(botId, 'usr-owner') as T[] };
						}
						return { success: true, results: [] as T[] };
					},
					async run() {
						return { success: true };
					},
				};
				return statement;
			},
		},
	};
}

/** The participant and its owner, which the context-budget routes load per call. */
function runtimeKv(botId: string): KVNamespaceLike {
	const owner: UserDocument = {
		id: 'usr-owner',
		type: 'user',
		schemaVersion: 1,
		revision: 1,
		createdAt: '2026-08-01T00:00:00.000Z',
		updatedAt: '2026-08-01T00:00:00.000Z',
		handle: 'owner',
		language: null,
		displayName: { lang: null, text: 'Owner' },
		inferenceSettings: {},
	};
	const bot: BotDocument = {
		id: botId,
		type: 'bot',
		schemaVersion: 1,
		revision: 1,
		createdAt: '2026-08-01T00:00:00.000Z',
		updatedAt: '2026-08-01T00:00:00.000Z',
		homeWorldId: 'wld-retention',
		homeWorldHandle: 'retention-world',
		ownerUserId: owner.id,
		handle: 'participant',
		language: null,
		includeLanguageInSystemPrompt: false,
		displayName: { lang: null, text: 'Participant' },
		shortBio: { lang: null, text: 'Short bio' },
		prompt: { lang: null, text: 'Persona' },
		inferenceSettings: {},
		toolSettings: {},
		tickSettings: { enabled: true, intervalSeconds: 60, allowEarlyLogOff: true, compactionThreshold: 0.75 },
	};
	const documents = new Map<string, unknown>([
		[kvKeys.bot(bot.id), bot],
		[kvKeys.user(owner.id), owner],
	]);
	return {
		async get(key: string): Promise<unknown> {
			return documents.get(key) ?? null;
		},
		async put(): Promise<void> {},
		async delete(): Promise<void> {},
	};
}
