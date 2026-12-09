import { chunks } from '@bickr/shared/storage';
import type { SeenContentItem } from '@bickr/shared/social';
import { dayMs, injectionRetentionDays, pendingSpotlightTicksStateKey } from '../constants';
import type { InjectionRetentionResult, PendingSpotlightTick, QueuedSpotlightTick } from '../types';
import { RuntimeInjectionStore } from './injections';

export type SpotlightTickQueueStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

/**
 * The durable queue of spotlight visits a participant owes, and the injections
 * those entries point at.
 *
 * It is also the one resolver of a Spotlight's delivery state, by Spotlight ID
 * (`receipt`) or by injection ID (`injectionState`). The injection rows are
 * the authority. History erase deletes them, and with them every trace of
 * the Spotlights they held. An injection under the same ID after an erase
 * is new work here. The sender's own terminal row can still answer a later
 * send without asking this object.
 *
 * The two are one unit of state: a queue entry is only meaningful while its
 * injection row is still there, and nothing outside this class may write either
 * side of that pairing. Retention in particular has to delete injections and
 * rewrite the queue in the same transaction, which is why the prune lives here
 * rather than beside the other loop-history retention.
 */
export class RuntimeSpotlightTickQueue {
	private readonly storage: SpotlightTickQueueStorage;

	constructor(storage: SpotlightTickQueueStorage) {
		this.storage = storage;
	}

	entries(): QueuedSpotlightTick[] {
		const row = this.storage.sql
			.exec<{ value_json: string }>(`SELECT value_json FROM runtime_state WHERE key = ?`, pendingSpotlightTicksStateKey)
			.toArray()[0];
		if (!row) {
			return [];
		}
		try {
			const parsed = runtimeRecord(JSON.parse(row.value_json) as unknown);
			const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
			return entries
				.map((entry) => runtimeRecord(entry))
				.map((entry) => ({
					injectionId: stringValue(entry.injectionId) ?? '',
					spotlightId: stringValue(entry.spotlightId) ?? '',
					createdAt: stringValue(entry.createdAt) ?? '',
				}))
				.filter((entry) => entry.injectionId && entry.spotlightId && entry.createdAt);
		} catch {
			this.clear();
			return [];
		}
	}

	/**
	 * Queue one spotlight's injections behind whatever is already waiting.
	 *
	 * Only an unread injection gets an entry. A read injection already had its
	 * visit, so an entry for it would owe a second, empty visit. The result
	 * says which case applies, so the caller can answer the request without a
	 * visit. A replayed batch adds no entry and still returns `queued`.
	 */
	append(spotlightId: string, injectionIds: readonly string[], now: string): SpotlightAppendResult {
		const state = this.injectionState(injectionIds);
		if (state.kind !== 'unread') return state;
		const existing = this.entries();
		const existingInjectionIds = new Set(existing.map((entry) => entry.injectionId));
		const additions = state.injectionIds
			.filter((injectionId) => !existingInjectionIds.has(injectionId))
			.map((injectionId) => ({ injectionId, spotlightId, createdAt: now }));
		if (additions.length > 0) {
			this.write([...existing, ...additions]);
		}
		return { kind: 'queued', added: additions };
	}

	/**
	 * Whether a visit still has to read any of these injections. The answer
	 * comes from the injection rows, which only the transaction that reads an
	 * injection into history changes, so it is exact at the moment of the call.
	 */
	injectionState(injectionIds: readonly string[]): SpotlightInjectionState {
		const requested = [...new Set(injectionIds)];
		const rows = chunks(requested, injectionLookupStatementWidth).flatMap((chunk) =>
			this.storage.sql
				.exec<{ id: string; unread: number }>(
					`SELECT id, consumed_at IS NULL AS unread FROM injections WHERE id IN (${chunk.map(() => '?').join(', ')})`,
					...chunk,
				)
				.toArray(),
		);
		const unread = new Set(rows.filter((row) => row.unread).map((row) => row.id));
		if (unread.size > 0) return { kind: 'unread', injectionIds: requested.filter((id) => unread.has(id)) };
		return rows.length > 0 ? { kind: 'already_read' } : { kind: 'missing' };
	}

	/**
	 * The delivery state of one Spotlight in this participant. `injected` carries
	 * the seen keys of the stored snapshot, which `seenKeysOf` reads from its
	 * text. A legacy plain-text snapshot has none.
	 */
	receipt(spotlightId: string, seenKeysOf: (text: string) => readonly SeenContentItem[]): SpotlightReceipt {
		const live = this.storage.sql
			.exec<{ id: string; consumed: number }>(
				`SELECT id, consumed_at IS NOT NULL AS consumed FROM injections WHERE spotlight_id = ? ORDER BY created_at ASC, id ASC LIMIT 1`,
				spotlightId,
			)
			.toArray()[0];
		if (live) {
			if (live.consumed) return { kind: 'read', injectionId: live.id };
			if (this.entries().some((entry) => entry.injectionId === live.id)) return { kind: 'queued', injectionId: live.id };
			const text = new RuntimeInjectionStore(this.storage).pending([live.id])[0]?.text ?? '';
			return { kind: 'injected', injectionId: live.id, seenKeys: seenKeysOf(text) };
		}
		return { kind: 'absent' };
	}

	/**
	 * The oldest queued spotlight's entries. The entries stay stored: the queue
	 * is the one durable record that the participant owes this Spotlight, so a
	 * restart during admission or setup cannot lose it. Only `remove`, in the
	 * transaction that reads the injection into history, retires an entry.
	 * Entries whose injection was read or deleted are dropped here.
	 */
	peekNext(): PendingSpotlightTick | null {
		const stored = this.entries();
		const unconsumed = stored.filter((entry) => this.hasUnconsumedInjection(entry.injectionId));
		if (unconsumed.length !== stored.length) this.write(unconsumed);
		const spotlightId = unconsumed[0]?.spotlightId;
		if (!spotlightId) return null;
		const entries = unconsumed.filter((entry) => entry.spotlightId === spotlightId);
		return { spotlightId, injectionIds: entries.map((entry) => entry.injectionId) };
	}

	/**
	 * Retire the entries of these injections. Call it in the storage transaction
	 * that marks the injections read, so the obligation ends with the read.
	 */
	remove(injectionIds: readonly string[]): void {
		if (injectionIds.length === 0) return;
		const removed = new Set(injectionIds);
		const existing = this.entries();
		const retained = existing.filter((entry) => !removed.has(entry.injectionId));
		if (retained.length !== existing.length) this.write(retained);
	}

	hasUnconsumedInjection(injectionId: string): boolean {
		const row = this.storage.sql
			.exec<{ found: number }>(
				`SELECT 1 AS found
				 FROM injections
				 WHERE id = ? AND consumed_at IS NULL
				 LIMIT 1`,
				injectionId,
			)
			.toArray()[0];
		return Boolean(row);
	}

	/**
	 * Retention for injections and, in the same transaction, the queue that points
	 * at them (design §2.4).
	 *
	 * Expired spotlight injections go whether or not a queue entry exists: a crash
	 * between injecting and queueing leaves an injection no visit will ever read,
	 * and a crash after queueing leaves an entry whose injection may be gone. The
	 * queue is rewritten from the surviving rows either way, so the pairing is
	 * restored rather than repaired later on read. Unconsumed manual injections are
	 * kept: they are owner input waiting for a paused participant to resume.
	 */
	pruneExpiredInjections(options: { now?: Date; retentionDays?: number } = {}): InjectionRetentionResult {
		const now = options.now ?? new Date();
		const retentionDays = options.retentionDays ?? injectionRetentionDays;
		const cutoff = new Date(now.getTime() - retentionDays * dayMs).toISOString();
		const prune = (): InjectionRetentionResult => {
			// Consumed rows are pruned by creation time like everything else here:
			// their only remaining reader is spotlight injection idempotency, whose
			// retries happen within one delivery attempt, not across two weeks.
			this.storage.sql.exec(
				`DELETE FROM injections
				 WHERE created_at < ?
				   AND (consumed_at IS NOT NULL OR kind = 'spotlight')`,
				cutoff,
			);
			const deletedInjections = this.storage.sql.exec<{ count: number }>(`SELECT changes() AS count`).one().count;
			const entries = this.entries();
			if (entries.length === 0) {
				return { deletedInjections, droppedQueueEntries: 0 };
			}
			const surviving = new Set(this.existingInjectionIds(entries.map((entry) => entry.injectionId)));
			const retained = entries.filter((entry) => surviving.has(entry.injectionId));
			if (retained.length !== entries.length) {
				this.write(retained);
			}
			return { deletedInjections, droppedQueueEntries: entries.length - retained.length };
		};
		return typeof this.storage.transactionSync === 'function' ? this.storage.transactionSync(prune) : prune();
	}

	private existingInjectionIds(injectionIds: readonly string[]): string[] {
		return chunks([...new Set(injectionIds)], injectionLookupStatementWidth).flatMap((chunk) =>
			this.storage.sql
				.exec<{ id: string }>(
					`SELECT id FROM injections WHERE id IN (${chunk.map(() => '?').join(', ')})`,
					...chunk,
				)
				.toArray()
				.map((row) => row.id),
		);
	}

	private write(entries: readonly QueuedSpotlightTick[]): void {
		if (entries.length === 0) {
			this.clear();
			return;
		}
		this.storage.sql.exec(
			`INSERT INTO runtime_state (key, value_json)
			 VALUES (?, ?)
			 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
			pendingSpotlightTicksStateKey,
			JSON.stringify({ entries }),
		);
	}

	private clear(): void {
		this.storage.sql.exec(`DELETE FROM runtime_state WHERE key = ?`, pendingSpotlightTicksStateKey);
	}
}

const injectionLookupStatementWidth = 100;

/**
 * What the stored injections say about a Spotlight request. `already_read`
 * means that each named injection that still exists was read, and at least one
 * exists. `missing` means that none of them exists: retention removed them, or
 * the request named an injection that this participant never held.
 */
export type SpotlightInjectionState =
	| { kind: 'unread'; injectionIds: string[] }
	| { kind: 'already_read' }
	| { kind: 'missing' };

export type SpotlightAppendResult =
	| { kind: 'queued'; added: QueuedSpotlightTick[] }
	| { kind: 'already_read' }
	| { kind: 'missing' };

/**
 * The delivery state of one Spotlight in this participant. `injected`: the
 * snapshot is stored, and no tick was accepted for it. `queued`: a visit is
 * owed, including an admitted visit up to the history transaction. `read`
 * stays read through provider failure and Stop. After history erase or
 * retention the Spotlight is `absent`.
 */
export type SpotlightReceipt =
	| { kind: 'absent' }
	| { kind: 'injected'; injectionId: string; seenKeys: readonly SeenContentItem[] }
	| { kind: 'queued'; injectionId: string }
	| { kind: 'read'; injectionId: string };

function runtimeRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringValue(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
