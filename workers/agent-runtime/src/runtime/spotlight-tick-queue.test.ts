import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pendingSpotlightTicksStateKey } from '../constants';
import { RuntimeSpotlightTickQueue } from './spotlight-tick-queue';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';

describe('RuntimeSpotlightTickQueue', () => {
	const now = new Date('2026-08-17T00:00:00.000Z');
	const daysAgo = (days: number): string => new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

	let storage: RuntimeTestStorage;
	let queue: RuntimeSpotlightTickQueue;

	beforeEach(() => {
		storage = createRuntimeTestStorage();
		queue = new RuntimeSpotlightTickQueue(storage);
	});

	afterEach(() => storage.database.close());

	it('returns one spotlight at a time and keeps it stored', () => {
		insertInjection(storage, { id: 'inj-1', spotlightId: 'spot-1', createdAt: daysAgo(0) });
		insertInjection(storage, { id: 'inj-2', spotlightId: 'spot-1', createdAt: daysAgo(0) });
		queue.append('spot-1', ['inj-1', 'inj-2'], daysAgo(0));

		expect(queue.peekNext()).toMatchObject({ spotlightId: 'spot-1', injectionIds: ['inj-1', 'inj-2'] });
		// The entries stay until the read retires them.
		expect(queueEntries(storage).map((entry) => entry.injectionId)).toEqual(['inj-1', 'inj-2']);
		expect(queue.peekNext()).toMatchObject({ spotlightId: 'spot-1' });
	});

	it('writes no entry for an injection that a visit already read or that does not exist', () => {
		insertInjection(storage, { id: 'read', spotlightId: 'spot-1', createdAt: daysAgo(0), consumedAt: daysAgo(0) });
		insertInjection(storage, { id: 'unread', spotlightId: 'spot-2', createdAt: daysAgo(0) });

		expect(queue.append('spot-1', ['read'], daysAgo(0))).toEqual({ kind: 'already_read' });
		expect(queue.append('spot-1', ['read', 'gone'], daysAgo(0))).toEqual({ kind: 'already_read' });
		expect(queue.append('spot-3', ['gone'], daysAgo(0))).toEqual({ kind: 'missing' });
		expect(queueEntries(storage)).toEqual([]);
		// A request that names read and unread injections queues only the unread one.
		expect(queue.append('spot-2', ['read', 'unread'], daysAgo(0))).toMatchObject({ kind: 'queued', added: [{ injectionId: 'unread' }] });
		expect(queueEntries(storage).map((entry) => entry.injectionId)).toEqual(['unread']);
	});

	it('reports the state of the named injections without writing', () => {
		insertInjection(storage, { id: 'read', spotlightId: 'spot-1', createdAt: daysAgo(0), consumedAt: daysAgo(0) });
		insertInjection(storage, { id: 'unread', spotlightId: 'spot-1', createdAt: daysAgo(0) });

		expect(queue.injectionState(['read', 'unread', 'unread'])).toEqual({ kind: 'unread', injectionIds: ['unread'] });
		expect(queue.injectionState(['read'])).toEqual({ kind: 'already_read' });
		expect(queue.injectionState(['gone'])).toEqual({ kind: 'missing' });
		expect(queueEntries(storage)).toEqual([]);
	});

	it('does not queue a replayed batch twice', () => {
		insertInjection(storage, { id: 'inj-1', spotlightId: 'spot-1', createdAt: daysAgo(0) });

		expect(queue.append('spot-1', ['inj-1'], daysAgo(0))).toMatchObject({ kind: 'queued', added: [{ injectionId: 'inj-1' }] });
		expect(queue.append('spot-1', ['inj-1'], daysAgo(0))).toEqual({ kind: 'queued', added: [] });
		expect(queueEntries(storage)).toHaveLength(1);
	});

	it('retires only the entries of the injections that were read, and drops read or deleted ones on the next look', () => {
		for (const id of ['removed', 'consumed', 'pending', 'read']) {
			insertInjection(storage, { id, spotlightId: 'spot-1', createdAt: daysAgo(0) });
		}
		queue.append('spot-1', ['removed', 'consumed', 'pending', 'read'], daysAgo(0));
		queue.remove(['read']);
		expect(queueEntries(storage).map((entry) => entry.injectionId)).toEqual(['removed', 'consumed', 'pending']);
		storage.database.exec("DELETE FROM injections WHERE id = 'removed'");
		storage.database.prepare("UPDATE injections SET consumed_at = ? WHERE id = 'consumed'").run(daysAgo(0));
		expect(queue.peekNext()).toMatchObject({ injectionIds: ['pending'] });
		expect(queueEntries(storage).map((entry) => entry.injectionId)).toEqual(['pending']);
		queue.remove(['pending']);
		expect(queueEntries(storage)).toEqual([]);
		expect(queue.peekNext()).toBeNull();
	});

	it('deletes expired spotlight and consumed injections and rewrites the queue in the same pass', () => {
		insertInjection(storage, { id: 'stale-queued', spotlightId: 'spot-old', createdAt: daysAgo(20) });
		insertInjection(storage, { id: 'stale-unqueued', spotlightId: 'spot-crashed', createdAt: daysAgo(20) });
		insertInjection(storage, { id: 'fresh-spotlight', spotlightId: 'spot-new', createdAt: daysAgo(2) });
		insertInjection(storage, { id: 'old-consumed', kind: 'manual', createdAt: daysAgo(30), consumedAt: daysAgo(29) });
		insertInjection(storage, { id: 'old-manual', kind: 'manual', createdAt: daysAgo(30) });
		queue.append('spot-old', ['stale-queued'], daysAgo(20));
		queue.append('spot-new', ['fresh-spotlight'], daysAgo(2));
		// An entry with no row at all, from data written before the queue
		// refused entries for missing injections. `append` cannot write it now.
		writeQueueEntries(storage, [
			...queueEntries(storage),
			{ injectionId: 'never-existed', spotlightId: 'spot-lost', createdAt: daysAgo(1) },
		]);

		const result = queue.pruneExpiredInjections({ now });

		expect(result).toEqual({ deletedInjections: 3, droppedQueueEntries: 2 });
		expect(injectionIds(storage)).toEqual(['fresh-spotlight', 'old-manual']);
		// Unconsumed manual input survives; the queue keeps only live pairings.
		expect(queueEntries(storage).map((entry) => entry.injectionId)).toEqual(['fresh-spotlight']);
	});

	it('clears the queue row entirely when nothing survives', () => {
		insertInjection(storage, { id: 'stale', spotlightId: 'spot-old', createdAt: daysAgo(20) });
		queue.append('spot-old', ['stale'], daysAgo(20));

		queue.pruneExpiredInjections({ now });

		expect(storage.database.prepare(`SELECT COUNT(*) AS count FROM runtime_state WHERE key = ?`)
			.get(pendingSpotlightTicksStateKey)?.count).toBe(0);
	});

	it('resolves one Spotlight by its ID, with the seen keys of an unqueued snapshot only', () => {
		const keys = (text: string) => [{ type: 'comment' as const, id: `key of ${text}` }];
		insertInjection(storage, { id: 'injected', spotlightId: 'spot-injected', createdAt: daysAgo(0) });
		insertInjection(storage, { id: 'queued', spotlightId: 'spot-queued', createdAt: daysAgo(0) });
		insertInjection(storage, { id: 'read', spotlightId: 'spot-read', createdAt: daysAgo(0), consumedAt: daysAgo(0) });
		queue.append('spot-queued', ['queued'], daysAgo(0), now);

		expect(queue.receipt('spot-injected', keys, now)).toEqual({ kind: 'injected', injectionId: 'injected', seenKeys: [{ type: 'comment', id: 'key of thought injected' }] });
		expect(queue.receipt('spot-queued', keys, now)).toEqual({ kind: 'queued', injectionId: 'queued' });
		expect(queue.receipt('spot-read', keys, now)).toEqual({ kind: 'read', injectionId: 'read' });
		expect(queue.receipt('spot-unknown', keys, now)).toEqual({ kind: 'absent' });
	});

	it('keeps erased identities as read or cancelled, without extending them, until they expire', () => {
		insertInjection(storage, { id: 'read', spotlightId: 'spot-read', createdAt: daysAgo(2), consumedAt: daysAgo(1) });
		insertInjection(storage, { id: 'unread', spotlightId: 'spot-unread', createdAt: daysAgo(3) });
		insertInjection(storage, { id: 'old', spotlightId: 'spot-old', createdAt: daysAgo(20) });
		insertInjection(storage, { id: 'manual', createdAt: daysAgo(0) });
		const erase = (at: Date) => storage.transactionSync(() => {
			queue.recordErasedSpotlights(at);
			storage.database.exec('DELETE FROM injections');
		});
		erase(now);

		expect(erasedRows(storage)).toEqual([
			{ spotlight_id: 'spot-read', injection_id: 'read', created_at: daysAgo(2), disposition: 'read' },
			{ spotlight_id: 'spot-unread', injection_id: 'unread', created_at: daysAgo(3), disposition: 'cancelled' },
		]);
		const none = () => [];
		expect(queue.receipt('spot-read', none, now)).toEqual({ kind: 'read', injectionId: 'read' });
		expect(queue.receipt('spot-unread', none, now)).toEqual({ kind: 'cancelled', injectionId: 'unread' });
		expect(queue.receipt('spot-old', none, now)).toEqual({ kind: 'absent' });
		// A delayed tick that names an erased injection gets the same answer.
		expect(queue.injectionState(['read'], now)).toEqual({ kind: 'already_read' });
		expect(queue.injectionState(['unread'], now)).toEqual({ kind: 'cancelled' });
		expect(queue.injectionState(['read', 'unread'], now)).toEqual({ kind: 'cancelled' });
		expect(queue.append('spot-unread', ['unread'], daysAgo(0), now)).toEqual({ kind: 'cancelled' });
		expect(queueEntries(storage)).toEqual([]);

		// A second erase keeps the first disposition and the original time.
		insertInjection(storage, { id: 'unread-again', spotlightId: 'spot-unread', createdAt: daysAgo(0), consumedAt: daysAgo(0) });
		erase(now);
		expect(erasedRows(storage)).toContainEqual({ spotlight_id: 'spot-unread', injection_id: 'unread', created_at: daysAgo(3), disposition: 'cancelled' });

		// Both sides of the 14-day cutoff: the marker answers until it expires.
		const later = (days: number) => new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
		expect(queue.receipt('spot-unread', none, later(10.9))).toEqual({ kind: 'cancelled', injectionId: 'unread' });
		expect(queue.receipt('spot-unread', none, later(11.1))).toEqual({ kind: 'absent' });
		queue.pruneExpiredInjections({ now: later(11.1) });
		expect(erasedRows(storage).map((row) => row.spotlight_id)).toEqual(['spot-read']);
		queue.pruneExpiredInjections({ now: later(12.1) });
		expect(erasedRows(storage)).toEqual([]);
	});

	it('replaces an expired marker when an erase or a new injection takes its Spotlight ID', () => {
		storage.database.prepare(`INSERT INTO erased_spotlights (spotlight_id, injection_id, created_at, disposition) VALUES ('spot', 'old', ?, 'cancelled')`).run(daysAgo(20));
		insertInjection(storage, { id: 'new', spotlightId: 'spot', createdAt: daysAgo(0), consumedAt: daysAgo(0) });
		queue.recordErasedSpotlights(now);
		expect(erasedRows(storage)).toEqual([{ spotlight_id: 'spot', injection_id: 'new', created_at: daysAgo(0), disposition: 'read' }]);

		storage.database.prepare(`UPDATE erased_spotlights SET created_at = ?`).run(daysAgo(20));
		queue.releaseExpiredErasedSpotlight('spot', now);
		expect(erasedRows(storage)).toEqual([]);
	});

	it('discards an unreadable queue value instead of failing the pass', () => {
		storage.database.prepare(`INSERT INTO runtime_state (key, value_json) VALUES (?, 'not json')`)
			.run(pendingSpotlightTicksStateKey);

		expect(queue.entries()).toEqual([]);
		expect(queue.pruneExpiredInjections({ now })).toEqual({ deletedInjections: 0, droppedQueueEntries: 0 });
	});
});

function insertInjection(
	storage: RuntimeTestStorage,
	input: { id: string; createdAt: string; kind?: string; spotlightId?: string; consumedAt?: string },
): void {
	storage.database.prepare(
		`INSERT INTO injections (id, text, kind, source_id, spotlight_id, created_at, consumed_at)
		 VALUES (?, ?, ?, NULL, ?, ?, ?)`,
	).run(
		input.id,
		`thought ${input.id}`,
		input.kind ?? (input.spotlightId ? 'spotlight' : 'manual'),
		input.spotlightId ?? null,
		input.createdAt,
		input.consumedAt ?? null,
	);
}

function injectionIds(storage: RuntimeTestStorage): string[] {
	return storage.database.prepare(`SELECT id FROM injections ORDER BY id ASC`).all().map((row) => row.id as string);
}

function writeQueueEntries(storage: RuntimeTestStorage, entries: Array<{ injectionId: string; spotlightId: string; createdAt?: string }>): void {
	storage.database.prepare(
		`INSERT INTO runtime_state (key, value_json) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
	).run(pendingSpotlightTicksStateKey, JSON.stringify({ entries }));
}

function queueEntries(storage: RuntimeTestStorage): Array<{ injectionId: string; spotlightId: string }> {
	const row = storage.database.prepare(`SELECT value_json FROM runtime_state WHERE key = ?`)
		.get(pendingSpotlightTicksStateKey) as { value_json?: string } | undefined;
	return row?.value_json ? (JSON.parse(row.value_json) as { entries: Array<{ injectionId: string; spotlightId: string }> }).entries : [];
}

function erasedRows(storage: RuntimeTestStorage): Array<{ spotlight_id: string; injection_id: string; created_at: string; disposition: string }> {
	return storage.database.prepare(`SELECT spotlight_id, injection_id, created_at, disposition FROM erased_spotlights ORDER BY spotlight_id`).all() as Array<{ spotlight_id: string; injection_id: string; created_at: string; disposition: string }>;
}
