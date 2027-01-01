import { afterEach, beforeEach, expect, it } from 'vitest';
import { RuntimeMessageStore } from './message-store';
import { RuntimeStoredNotificationDelivery, type StoredNotificationReceipt } from './stored-notification-delivery';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';
import { testResultContext } from './result-render-context.test-support';

let storage: RuntimeTestStorage;
beforeEach(() => { storage = createRuntimeTestStorage(); });
afterEach(() => storage.database.close());
const receipt: StoredNotificationReceipt = { version: 1, botId: 'bot', runId: 'run', seenAt: '2026-01-01T00:00:00.000Z', ids: ['a', 'b'], seenItems: [{ type: 'thread', id: 'thread' }] };

it('commits and rolls back the receipt with the input group', () => {
	const delivery = new RuntimeStoredNotificationDelivery(storage);
	const append = (fail: boolean) => new RuntimeMessageStore(storage).appendLoopMessageGroup(testResultContext,
		[{ runId: 'run', origin: 'input', message: { role: 'user', content: 'input' } }], () => {
			delivery.commit(receipt);
			if (fail) throw new Error('injected failure');
		});
	expect(() => append(true)).toThrow('injected failure');
	expect(delivery.hasPending()).toBe(false);
	expect(storage.sql.exec('SELECT seq FROM loop_messages').toArray()).toHaveLength(0);
	append(false);
	expect(delivery.hasPending()).toBe(true);
	expect(() => append(false)).toThrow('must settle');
});

it('retains failed receipts and does not clear a replacement after an await', async () => {
	const delivery = new RuntimeStoredNotificationDelivery(storage);
	delivery.commit(receipt);
	await expect(delivery.settle(async () => { throw new Error('busy'); })).rejects.toThrow('busy');
	expect(delivery.hasPending()).toBe(true);
	await delivery.settle(async () => {
		storage.sql.exec('UPDATE runtime_state SET value_json = ? WHERE key = ?', JSON.stringify({ ...receipt, runId: 'new' }), 'stored_notification_delivery_v1');
	});
	expect(delivery.hasPending()).toBe(true);
	await delivery.settle(async () => {});
	expect(delivery.hasPending()).toBe(false);
});
