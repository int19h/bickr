import { afterEach, beforeEach, expect, it } from 'vitest';
import { RuntimeMessageStore } from './message-store';
import { RuntimeStoredNotificationDelivery, type StoredNotificationReceipt } from './stored-notification-delivery';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';
import { testResultContext } from './result-render-context.test-support';
import { BotRuntime } from './bot-runtime';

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

it.each(['before seen', 'after seen', 'after delete'] as const)('retries the saved input after failure %s', async stage => {
	const delivery = new RuntimeStoredNotificationDelivery(storage);
	const history = new RuntimeMessageStore(storage);
	history.appendLoopMessageGroup(testResultContext, [{ runId: 'run', origin: 'input', message: { role: 'user', content: 'one notification group' } }], () => delivery.commit(receipt));
	let seen = false;
	const pending = new Set(receipt.ids);
	await expect(delivery.settle(async saved => {
		if (stage === 'before seen') throw new Error('injected failure');
		seen = true;
		if (stage === 'after seen') throw new Error('injected failure');
		for (const id of saved.ids) pending.delete(id);
		throw new Error('injected failure');
	})).rejects.toThrow('injected failure');
	expect(delivery.hasPending()).toBe(true);
	await delivery.settle(async saved => { seen = true; for (const id of saved.ids) pending.delete(id); });
	expect(seen).toBe(true);
	expect(pending.size).toBe(0);
	expect(delivery.hasPending()).toBe(false);
	expect(storage.sql.exec('SELECT seq FROM loop_messages').toArray()).toHaveLength(1);
});

it('retains the receipt if Stop arrives before the journal is cleared', async () => {
	const delivery = new RuntimeStoredNotificationDelivery(storage);
	delivery.commit(receipt);
	const abort = new AbortController();
	await expect(delivery.settle(async () => { abort.abort(); }, abort.signal)).rejects.toThrow();
	expect(delivery.hasPending()).toBe(true);
	await delivery.settle(async () => {});
	expect(delivery.hasPending()).toBe(false);
});

it('replays a saved input through the runtime settlement after D1 is busy', async () => {
	const delivery = new RuntimeStoredNotificationDelivery(storage);
	new RuntimeMessageStore(storage).appendLoopMessageGroup(testResultContext,
		[{ runId: 'run', origin: 'input', message: { role: 'user', content: 'one notification group' } }],
		() => delivery.commit({ ...receipt, seenItems: [] }));
	let busy = true;
	const rows = new Set(receipt.ids);
	const db = { prepare: () => ({ bind: (_bot: string, json: string) => ({ run: async () => {
		if (busy) throw new Error('D1 busy');
		for (const id of JSON.parse(json) as string[]) rows.delete(id);
		return { success: true };
	} }) }) };
	const deleted: string[] = [];
	const kv = { delete: async (key: string) => { deleted.push(key); } };
	const runtime = Object.assign(Object.create(BotRuntime.prototype), { env: { BICKR_D1: db, BICKR_KV: kv } });
	await expect(runtime.settleStoredNotificationDelivery(delivery)).rejects.toThrow('D1 busy');
	expect(delivery.hasPending()).toBe(true);
	expect(rows.size).toBe(2);
	busy = false;
	await runtime.settleStoredNotificationDelivery(delivery);
	expect(rows.size).toBe(0);
	expect(deleted).toHaveLength(2);
	expect(delivery.hasPending()).toBe(false);
	expect(storage.sql.exec('SELECT seq FROM loop_messages').toArray()).toHaveLength(1);
});
