import { runtimeOwnerNoticeEventKey, type RuntimeOwnerNotice } from '@bickr/shared/social';

/**
 * The first retry waits longer than D1's 10-second overload window, so it does
 * not land in the same window that refused the first attempts.
 */
export const ownerNoticeRetryBaseMs = 30_000;
export const ownerNoticeRetryCapMs = 15 * 60 * 1000;
/** A notice that D1 has not taken after this long is dropped with a log. */
export const ownerNoticeMaxAgeMs = 24 * 60 * 60 * 1000;
/** While maintenance is on, delivery waits this long before it reads the maintenance state again. */
export const ownerNoticeMaintenanceRetryMs = 60_000;
/** Notices one delivery pass sends at most. */
const deliveryBatchLimit = 10;

export const pendingOwnerNoticeSchema = `
-- Retention: a row lives until D1 takes its notice, or for at most 24 hours,
-- after which delivery drops it with a log. A visit saves two end notices at
-- most, plus one per spotlighted tool result, which the tool round limit bounds.
CREATE TABLE IF NOT EXISTS pending_owner_notices (
	event_key TEXT PRIMARY KEY,
	notice_json TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	attempts INTEGER NOT NULL,
	next_attempt_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_owner_notices_due ON pending_owner_notices (next_attempt_at);
`;

const noticeKinds = new Set<RuntimeOwnerNotice['kind']>(['runtime_failure', 'spotlight_failure', 'spotlight_no_reaction', 'routing_pause', 'spotlight_reaction']);

export type PendingOwnerNotice = { eventKey: string; notice: RuntimeOwnerNotice; createdAt: number; attempts: number };
type StoredRow = { event_key: string; notice_json: string; created_at: number; attempts: number };

/**
 * Owner notices about finished visits that D1 has not taken yet. The runtime
 * saves a notice in the same storage transaction that finishes the visit, so
 * a D1 overload after the visit is released cannot lose it. An alarm retries
 * each notice after the overload window. The insert is keyed by the stable
 * event key, so a retry after a lost acknowledgement adds nothing.
 */
export class PendingOwnerNotices {
	private readonly storage: Pick<DurableObjectStorage, 'sql'>;

	constructor(storage: Pick<DurableObjectStorage, 'sql'>) {
		this.storage = storage;
	}

	/**
	 * Save notices and return their keys. The caller sends them at once with
	 * `saved`. The saved retry time is for the alarm, in case that first
	 * attempt never finishes. A notice already saved keeps its row.
	 */
	save(notices: readonly RuntimeOwnerNotice[], now: number): string[] {
		return notices.map((notice) => {
			const eventKey = runtimeOwnerNoticeEventKey(notice);
			this.storage.sql.exec(
				'INSERT OR IGNORE INTO pending_owner_notices (event_key, notice_json, created_at, attempts, next_attempt_at) VALUES (?, ?, ?, 0, ?)',
				eventKey, JSON.stringify(notice), now, now + ownerNoticeRetryBaseMs,
			);
			return eventKey;
		});
	}

	/**
	 * The saved notices with these keys, whatever their retry time. An expired
	 * notice is dropped instead.
	 */
	saved(eventKeys: readonly string[], now: number): PendingOwnerNotice[] {
		return this.parse(eventKeys.flatMap((eventKey) => this.storage.sql.exec<StoredRow>(
			'SELECT event_key, notice_json, created_at, attempts FROM pending_owner_notices WHERE event_key = ?', eventKey,
		).toArray()), now);
	}

	/**
	 * Notices due at `now`, oldest first. An expired notice is due, because no
	 * retry time is later than its expiry, and it is dropped instead.
	 */
	due(now: number): PendingOwnerNotice[] {
		return this.parse(this.storage.sql.exec<StoredRow>(
			'SELECT event_key, notice_json, created_at, attempts FROM pending_owner_notices WHERE next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?',
			now, deliveryBatchLimit,
		).toArray(), now);
	}

	/**
	 * The rows that can still be sent. An unreadable row, and a row past its
	 * maximum age, are dropped with a log before any attempt, so neither a late
	 * alarm nor a healthy retry sends an expired notice.
	 */
	private parse(rows: readonly StoredRow[], now: number): PendingOwnerNotice[] {
		const due: PendingOwnerNotice[] = [];
		for (const row of rows) {
			if (now - row.created_at >= ownerNoticeMaxAgeMs) {
				console.error(JSON.stringify({ event: 'owner_notice_dropped', reason: 'max_age', eventKey: row.event_key, attempts: row.attempts }));
				this.delivered(row.event_key);
				continue;
			}
			const notice = JSON.parse(row.notice_json) as RuntimeOwnerNotice;
			// The writer above stores only these kinds. A row of another kind
			// cannot be sent, so it is dropped rather than retried forever.
			if (!noticeKinds.has(notice.kind)) {
				console.error(JSON.stringify({ event: 'owner_notice_dropped', reason: 'unknown_kind', eventKey: row.event_key }));
				this.delivered(row.event_key);
				continue;
			}
			due.push({ eventKey: row.event_key, notice, createdAt: row.created_at, attempts: row.attempts });
		}
		return due;
	}

	delivered(eventKey: string): void {
		this.storage.sql.exec('DELETE FROM pending_owner_notices WHERE event_key = ?', eventKey);
	}

	/**
	 * Record a failed attempt and schedule the next one with exponential
	 * backoff. A notice older than `ownerNoticeMaxAgeMs` is dropped with a log.
	 */
	failed(pending: PendingOwnerNotice, now: number): void {
		if (now - pending.createdAt >= ownerNoticeMaxAgeMs) {
			console.error(JSON.stringify({ event: 'owner_notice_dropped', reason: 'max_age', eventKey: pending.eventKey, attempts: pending.attempts + 1 }));
			this.delivered(pending.eventKey);
			return;
		}
		const delay = Math.min(ownerNoticeRetryCapMs, ownerNoticeRetryBaseMs * 2 ** pending.attempts);
		// The next attempt is never later than the expiry, so the alarm wakes in
		// time to drop the notice.
		this.storage.sql.exec(
			'UPDATE pending_owner_notices SET attempts = attempts + 1, next_attempt_at = min(?, created_at + ?) WHERE event_key = ?',
			now + delay, ownerNoticeMaxAgeMs, pending.eventKey,
		);
	}

	/**
	 * Move notices to a later attempt without counting a failed attempt, for
	 * example while maintenance is on. The time is capped at each expiry.
	 */
	defer(eventKeys: readonly string[], at: number): void {
		for (const eventKey of eventKeys) {
			this.storage.sql.exec(
				'UPDATE pending_owner_notices SET next_attempt_at = min(?, created_at + ?) WHERE event_key = ?',
				at, ownerNoticeMaxAgeMs, eventKey,
			);
		}
	}

	/** When the earliest saved notice is due, or null when none is saved. */
	nextAttemptAt(): number | null {
		const row = this.storage.sql.exec<{ next: number | null }>('SELECT MIN(next_attempt_at) AS next FROM pending_owner_notices').toArray()[0];
		return row?.next ?? null;
	}
}
