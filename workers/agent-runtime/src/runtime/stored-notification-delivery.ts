import type { SeenContentItem } from '@bickr/shared/social';
import type { RuntimeStorage } from './message-store';

// One bounded input receipt survives until its seen writes and deletions settle.
// History erase and participant removal delete it with the other runtime state.
const journalKey = 'stored_notification_delivery_v1';

export type StoredNotificationReceipt = {
	version: 1;
	botId: string;
	runId: string;
	seenAt: string;
	ids: string[];
	seenItems: SeenContentItem[];
};

export class RuntimeStoredNotificationDelivery {
	private readonly storage: Pick<RuntimeStorage, 'sql'>;
	private readonly isStorageAvailable: () => boolean;
	constructor(
		storage: Pick<RuntimeStorage, 'sql'>,
		isStorageAvailable: () => boolean = () => true,
	) {
		this.storage = storage;
		this.isStorageAvailable = isStorageAvailable;
	}

	private value(): string | undefined {
		return this.storage.sql.exec<{ value_json: string }>('SELECT value_json FROM runtime_state WHERE key = ?', journalKey).toArray()[0]?.value_json;
	}

	hasPending(): boolean { return this.value() !== undefined; }

	/** Call inside the transaction that saves the input message group. */
	commit(receipt: StoredNotificationReceipt): void {
		if (!receipt.ids.length) return;
		if (this.hasPending()) throw new Error('A saved notification receipt must settle before another input commits.');
		if (receipt.ids.length > 20 || new Set(receipt.ids).size !== receipt.ids.length) throw new RangeError('Invalid stored notification receipt IDs.');
		this.storage.sql.exec('INSERT INTO runtime_state (key, value_json) VALUES (?, ?)', journalKey, JSON.stringify(receipt));
	}

	async settle(apply: (receipt: StoredNotificationReceipt, signal?: AbortSignal) => Promise<void>, signal?: AbortSignal): Promise<void> {
		if (!this.isStorageAvailable()) return;
		signal?.throwIfAborted();
		const saved = this.value();
		if (saved === undefined) return;
		await apply(JSON.parse(saved) as StoredNotificationReceipt, signal);
		if (!this.isStorageAvailable()) return;
		signal?.throwIfAborted();
		// A late completion cannot clear a different receipt saved across I/O.
		this.storage.sql.exec('DELETE FROM runtime_state WHERE key = ? AND value_json = ?', journalKey, saved);
	}
}
