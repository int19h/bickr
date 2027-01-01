import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { recordVisit, visitFixture } from './helpers/visit-recorder';
import { testEnv } from './helpers/index-harness';
import { markOwnedBotNotificationsRead } from '@bickr/shared/social';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each([
	{ stage: 'before deletion', afterCommit: false },
	{ stage: 'after deletion but before its acknowledgement', afterCommit: true },
])('does not deliver a stored notification twice after failure $stage', async ({ stage, afterCommit }) => {
	const fixture = await visitFixture(afterCommit ? 'stored-lost-ack' : 'stored-refused', 0);
	const botId = fixture.participant.id;
	const first = await recordVisit(botId, [], { faults: [{ sql: 'DELETE FROM notifications INDEXED BY sqlite_autoindex_notifications_1', times: 100, afterCommit, error: () => new Error(`injected failure ${stage}`) }] });
	const saved = first.outcome.runtimeState.stored_notification_delivery_v1 as { ids: string[] };
	expect(saved.ids).toHaveLength(1);
	const id = saved.ids[0]!;
	const rowAfterFirst = await testEnv.BICKR_D1.prepare('SELECT notification_id FROM notifications WHERE notification_id = ?').bind(id).first();
	if (afterCommit) expect(rowAfterFirst).toBeNull(); else expect(rowAfterFirst).not.toBeNull();
	const second = await recordVisit(botId, []);
	expect(second.outcome.runtimeState.stored_notification_delivery_v1).toBeUndefined();
	expect(await testEnv.BICKR_D1.prepare('SELECT notification_id FROM notifications WHERE notification_id = ?').bind(id).first()).toBeNull();
	const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;
	await runInDurableObject(namespace.get(namespace.idFromName(botId)), async (_instance, state) => {
		const rows = state.storage.sql.exec<{ tool_result_view_json: string | null }>('SELECT tool_result_view_json FROM loop_messages').toArray();
		expect(rows.filter(row => row.tool_result_view_json?.includes(id))).toHaveLength(1);
	});
});

it.each(['busy on next visit', 'owner marks read'] as const)('settles an outstanding receipt after %s', async scenario => {
	const fixture = await visitFixture(scenario === 'busy on next visit' ? 'stored-retry-busy' : 'stored-owner-read', 0);
	const botId = fixture.participant.id;
	const refusal = { sql: 'DELETE FROM notifications INDEXED BY sqlite_autoindex_notifications_1', times: 100, error: () => new Error('injected D1 refusal') };
	const first = await recordVisit(botId, [], { faults: [refusal] });
	const saved = first.outcome.runtimeState.stored_notification_delivery_v1 as { ids: string[] };
	const id = saved.ids[0]!;
	if (scenario === 'busy on next visit') {
		const second = await recordVisit(botId, [], { faults: [refusal] });
		expect(second.outcome.runtimeState.stored_notification_delivery_v1).toEqual(saved);
	} else {
		const outcome = await markOwnedBotNotificationsRead(testEnv.BICKR_KV, testEnv.BICKR_D1, { ownerUserId: fixture.ownerId, botId, notificationIds: [id] });
		expect(outcome).toMatchObject({ kind: 'marked', result: { markedReadCount: 1 } });
	}
	const final = await recordVisit(botId, []);
	expect(final.outcome.runtimeState.stored_notification_delivery_v1).toBeUndefined();
	expect(await testEnv.BICKR_D1.prepare('SELECT notification_id FROM notifications WHERE notification_id = ?').bind(id).first()).toBeNull();
	const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;
	await runInDurableObject(namespace.get(namespace.idFromName(botId)), async (_instance, state) => {
		const rows = state.storage.sql.exec<{ tool_result_view_json: string | null }>('SELECT tool_result_view_json FROM loop_messages').toArray();
		expect(rows.filter(row => row.tool_result_view_json?.includes(id))).toHaveLength(1);
	});
});
