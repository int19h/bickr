import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runtimeMonitorInitialBackfillLimit } from '../constants';
import { RuntimeEventsStore } from './events';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';

describe('RuntimeEventsStore', () => {
	let storage: RuntimeTestStorage;
	let store: RuntimeEventsStore;

	beforeEach(() => {
		storage = createRuntimeTestStorage();
		store = new RuntimeEventsStore(storage);
	});

	afterEach(() => storage.database.close());

	it('appends and broadcasts events synchronously', () => {
		const broadcast = vi.fn();
		store = new RuntimeEventsStore(storage, broadcast);

		const event = store.appendEvent('run-append', 'input', { text: 'hello' });

		expect(event).toMatchObject({ seq: 1, runId: 'run-append', type: 'input', payload: { text: 'hello' } });
		expect(broadcast).toHaveBeenCalledWith(event);
	});

	it('can finalize an event inside a larger transaction without publishing early', () => {
		const broadcast = vi.fn();
		store = new RuntimeEventsStore(storage, broadcast);
		const event = store.appendEvent('run-transaction', 'compaction', { status: 'pending' });
		broadcast.mockClear();

		const updated = store.replaceEventPayloadWithoutBroadcast(event, { status: 'complete', summary: 'Published together.' });

		expect(updated.payload).toEqual({ status: 'complete', summary: 'Published together.' });
		expect(broadcast).not.toHaveBeenCalled();
		expect(store.eventsAfter(0)[0]?.payload).toEqual({ status: 'complete', summary: 'Published together.' });
	});

	it('keeps reconnect catch-up based on the requested sequence instead of the initial cap', () => {
		for (const seq of range(1, 150)) {
			insertEvent(storage, seq);
		}

		expect(store.eventsAfter(120).map((event) => event.seq)).toEqual(range(121, 150));
	});

	it('uses the monitor cap for initial event backfill without changing event order', () => {
		for (const seq of range(1, 150)) {
			insertEvent(storage, seq);
		}

		const events = store.eventsAfter(0, runtimeMonitorInitialBackfillLimit);

		expect(events).toHaveLength(runtimeMonitorInitialBackfillLimit);
		expect(events[0]?.seq).toBe(51);
		expect(events.at(-1)?.seq).toBe(150);
	});

	it('returns the newest usable compaction summary', () => {
		insertEvent(storage, 1, { type: 'compaction', payload: { status: 'complete', summary: 'older' } });
		insertEvent(storage, 2, { type: 'compaction', payload: { status: 'failed' } });
		insertEvent(storage, 3, { type: 'compaction', payload: { status: 'complete', summary: 'newer' } });

		expect(store.latestCompactionSummary((payload) => {
			const summary = (payload as { summary?: unknown }).summary;
			return typeof summary === 'string' ? summary : '';
		})).toBe('newer');
	});

	it('reads an empty panel log, then treats zero as a real cursor', () => {
		const queries = spyQueries(storage);

		expect(store.logEvents(undefined)).toEqual({ through: 0, events: [] });
		expect(store.logEvents(0)).toEqual({ through: 0, events: [] });

		expect(queries[0]).not.toContain('seq >');
		expect(queries[1]).toContain('seq > ?');
		expect(queries[0]).toContain('LIMIT 240');
		expect(queries[1]).not.toContain('payload_json');
	});

	it('keeps the newest 240 lifecycle rows and reports the newest examined sequence', () => {
		for (const seq of range(1, 240)) insertEvent(storage, seq, { type: 'tick_started' });
		const full = store.logEvents(undefined);
		expect(full.events.map((event) => event.seq)).toEqual(range(1, 240));
		expect(full.through).toBe(240);
		expect(full.events[0]).toEqual({
			seq: 1,
			runId: 'run-monitor',
			createdAt: '2026-07-10T00:00:00.000Z',
			type: 'tick_started',
		});

		insertEvent(storage, 241, { type: 'tick_completed' });
		const windowed = store.logEvents(undefined);
		expect(windowed.events.map((event) => event.seq)).toEqual([...range(2, 240), 241]);
		expect(windowed.through).toBe(241);
		expect(store.logEvents(241)).toEqual({ through: 241, events: [] });
		expect(store.logEvents(240).events).toEqual([{
			seq: 241,
			runId: 'run-monitor',
			createdAt: '2026-07-10T00:00:00.000Z',
			type: 'tick_completed',
		}]);
	});

	it('skips rows older than the 240-key window after a long gap', () => {
		for (const seq of range(1, 2500)) {
			if (seq === 100 || seq === 2490) continue;
			insertEvent(storage, seq, { type: 'input' });
		}
		insertEvent(storage, 100, { type: 'tick_started' });
		insertEvent(storage, 2490, { type: 'tick_failed' });

		const log = store.logEvents(0);
		expect(log.through).toBe(2500);
		expect(log.events).toEqual([{
			seq: 2490,
			runId: 'run-monitor',
			createdAt: '2026-07-10T00:00:00.000Z',
			type: 'tick_failed',
		}]);
		const queries = spyQueries(storage);
		store.logEvents(100);
		expect(queries[0]).toContain('LIMIT 240');
		expect(queries[0]).not.toContain('LIMIT 2000');
		expect(queries[0]).not.toContain('payload_json');
	});

	it('lets an ignored tail advance the cursor without returning those rows or a delta', () => {
		insertEvent(storage, 1, { type: 'tick_started' });
		insertEvent(storage, 2, { type: 'tool_result', payload: { secret: 'tool-body' } });
		insertEvent(storage, 3, { type: 'provider_delta', payload: { text: 'delta-body' } });

		expect(store.logEvents(undefined)).toEqual({
			through: 2,
			events: [{
				seq: 1,
				runId: 'run-monitor',
				createdAt: '2026-07-10T00:00:00.000Z',
				type: 'tick_started',
			}],
		});
	});

	it('does not read event bodies for the panel log', () => {
		insertEvent(storage, 1, { type: 'tool_result', payload: { blob: 'x'.repeat(50_000) } });
		insertEvent(storage, 2, { type: 'tick_stopped' });
		const queries = spyQueries(storage);

		const log = store.logEvents(undefined);

		expect(log.events.map((event) => event.type)).toEqual(['tick_stopped']);
		expect(JSON.stringify(log)).not.toContain('blob');
		expect(queries.some((query) => query.includes('payload_json'))).toBe(false);
		store.eventsAfter(0);
		expect(queries.some((query) => query.includes('payload_json'))).toBe(true);
	});

	it('prunes only expired event rows below the retained log-off boundary', () => {
		insertEvent(storage, 1, { createdAt: '2026-05-01T00:00:00.000Z' });
		insertEvent(storage, 2, { createdAt: '2026-05-01T00:00:00.000Z', runId: 'active-run' });
		insertEvent(storage, 3, { createdAt: '2026-05-01T00:00:00.000Z' });
		insertEvent(storage, 4, { createdAt: '2026-07-10T00:00:00.000Z' });

		expect(store.pruneEventsAfterTick('active-run', 3, new Date('2026-07-11T00:00:00.000Z'))).toBe(1);
		expect(store.eventsAfter(0).map((event) => event.seq)).toEqual([2, 3, 4]);
	});
});

function insertEvent(
	storage: RuntimeTestStorage,
	seq: number,
	options: { createdAt?: string; payload?: unknown; runId?: string; type?: string } = {},
): void {
	storage.database.prepare(
		`INSERT INTO events (seq, run_id, type, payload_json, token_estimate, compacted_by, created_at)
		 VALUES (?, ?, ?, ?, 1, NULL, ?)`,
	).run(
		seq,
		options.runId ?? 'run-monitor',
		options.type ?? 'input',
		JSON.stringify(options.payload ?? { text: `event ${seq}` }),
		options.createdAt ?? '2026-07-10T00:00:00.000Z',
	);
}

function range(start: number, end: number): number[] {
	return Array.from({ length: Math.max(0, end - start + 1) }, (_, index) => start + index);
}

function spyQueries(storage: RuntimeTestStorage): string[] {
	const queries: string[] = [];
	const exec = storage.sql.exec.bind(storage.sql);
	storage.sql.exec = ((query: string, ...bindings: unknown[]) => {
		queries.push(query);
		return exec(query, ...bindings);
	}) as typeof storage.sql.exec;
	return queries;
}
