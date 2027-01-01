import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { recordVisit, visitFixture } from './helpers/visit-recorder';
import { botById, kvKeys, testEnv } from './helpers/index-harness';
import { ensureBootstrapNotification, markOwnedBotNotificationsRead } from '@bickr/shared/social';
import { buildRuntimeLoopInput } from '../workers/agent-runtime/src/runtime/bot-runtime';
import type { NotificationDocument } from '@bickr/shared/model';
import { addInternalServiceAuthHeader, internalServiceUrl } from '@bickr/shared/internal-service';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('honors Stop while settling a committed notification', async () => {
	const fixture = await visitFixture('receipt-stop', 0);
	const botId = fixture.participant.id;
	let stopped = false;
	const visit = await recordVisit(botId, [], { onDispatch: async (sqls, runtime) => {
		if (stopped || !sqls.some(sql => sql.startsWith('DELETE FROM notifications WHERE notification_id IN'))) return;
		stopped = true;
		const headers = new Headers({ 'content-type': 'application/json', 'x-bickr-scheduler': '1' });
		addInternalServiceAuthHeader(headers, 'test-internal-service-secret');
		await runtime.fetch(new Request(internalServiceUrl(`/bots/${botId}/stop`), { method: 'POST', headers, body: '{}' }));
	} });
	expect(stopped).toBe(true);
	expect(visit.outcome.run.status).toBe('stopped');
	const input = visit.outcome.events.find(event => event.type === 'input')!.payload;
	const id = (input.notifications as { id: string }[])[0]!.id;
	const next = await recordVisit(botId, []);
	expect(next.outcome.runtimeState.stored_notification_delivery_v1).toBeUndefined();
	const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;
	await runInDurableObject(namespace.get(namespace.idFromName(botId)), async (_instance, state) => {
		const views = state.storage.sql.exec<{ tool_result_view_json: string | null }>('SELECT tool_result_view_json FROM loop_messages').toArray();
		expect(views.filter(view => view.tool_result_view_json?.includes(id))).toHaveLength(1);
	});
});

it('delivers once on a later visit when the input transaction fails', async () => {
	const fixture = await visitFixture('receipt-commit-fail', 0);
	const botId = fixture.participant.id;
	const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;
	const stub = namespace.get(namespace.idFromName(botId));
	await runInDurableObject(stub, async (_instance, state) => {
		state.storage.sql.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON runtime_state WHEN NEW.key = 'stored_notification_delivery_v1' BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END`);
	});
	const first = await recordVisit(botId, []);
	expect(first.outcome.runtimeState.stored_notification_delivery_v1).toBeUndefined();
	const row = await testEnv.BICKR_D1.prepare('SELECT notification_id AS id FROM notifications WHERE bot_id = ?').bind(botId).first<{ id: string }>();
	expect(row).not.toBeNull();
	await runInDurableObject(stub, async (_instance, state) => { state.storage.sql.exec('DROP TRIGGER reject_receipt'); });
	const second = await recordVisit(botId, []);
	expect(second.outcome.runtimeState.stored_notification_delivery_v1).toBeUndefined();
	expect(await testEnv.BICKR_D1.prepare('SELECT notification_id FROM notifications WHERE notification_id = ?').bind(row!.id).first()).toBeNull();
	await runInDurableObject(stub, async (_instance, state) => {
		const views = state.storage.sql.exec<{ tool_result_view_json: string | null }>('SELECT tool_result_view_json FROM loop_messages').toArray();
		expect(views.filter(view => view.tool_result_view_json?.includes(row!.id))).toHaveLength(1);
	});
});

it('delivers a legacy bootstrap event without an ID using its document ID', async () => {
	const notification = { id: 'legacy-bootstrap', botId: 'bot', worldId: 'world', type: 'notification', notificationType: 'bootstrap', status: 'pending',
		createdAt: '2026-01-01T00:00:00.000Z', message: { text: 'Welcome', lang: null }, event: { type: 'bootstrap', message: 'Welcome' } } as unknown as NotificationDocument;
	const built = await buildRuntimeLoopInput(testEnv.BICKR_KV, testEnv.BICKR_D1, 'bot', [notification], []);
	expect(built.input.notifications).toHaveLength(1);
	expect(built.input.notifications[0]).toMatchObject({ id: 'legacy-bootstrap', kind: 'bootstrap', bootstrapVersion: 1 });
});

it.each(['before seen', 'after seen'] as const)('recovers grouped notification IDs after failure %s', async stage => {
	const fixture = await visitFixture(stage === 'before seen' ? 'receipt-group-before' : 'receipt-group-after', 0);
	const botId = fixture.participant.id;
	await ensureBootstrapNotification(testEnv.BICKR_KV, testEnv.BICKR_D1, await botById(testEnv.BICKR_KV, testEnv.BICKR_D1, botId));
	const bootstrap = (await testEnv.BICKR_D1.prepare("SELECT notification_id AS id FROM notifications WHERE bot_id = ? AND type = 'bootstrap'").bind(botId).first<{ id: string }>())!;
	const document = await testEnv.BICKR_KV.get(kvKeys.notification(botId, bootstrap.id), 'json') as Record<string, unknown>;
	const actor = { id: 'other-participant', username: 'u/other-participant', displayName: { text: 'Other', lang: null } };
	const source = `t/${fixture.thread.id}`;
	const ids = ['ntf_group_a', 'ntf_group_b'];
	for (const id of ids) {
		await testEnv.BICKR_D1.prepare(`INSERT INTO notifications (notification_id, world_id, bot_id, type, source_object_id, status, message, message_lang, created_at, delivered_at, read_at)
			SELECT ?, world_id, bot_id, 'personal_forum_post', ?, status, message, message_lang, created_at, delivered_at, read_at FROM notifications WHERE notification_id = ?`).bind(id, source, bootstrap.id).run();
		await testEnv.BICKR_KV.put(kvKeys.notification(botId, id), JSON.stringify({ ...document, id, notificationType: 'personal_forum_post', sourceObjectId: source,
			event: { kind: 'thread_post', type: 'thread_created', id, createdAt: document.createdAt, sourceObjectId: source, deliveryReasons: ['personal_forum_post'], actor,
				thread: { id: fixture.thread.id, title: { text: 'A thread to read', lang: null }, author: actor, text: { text: 'The visitor reads and replies.', lang: null } } } }));
	}
	await markOwnedBotNotificationsRead(testEnv.BICKR_KV, testEnv.BICKR_D1, { ownerUserId: fixture.ownerId, botId, notificationIds: [bootstrap.id] });
	const first = await recordVisit(botId, [], { faults: [{ sql: stage === 'before seen' ? 'INSERT INTO bot_seen_content' : 'DELETE FROM notifications WHERE notification_id IN', times: 100, error: () => new Error('injected refusal') }] });
	const saved = first.outcome.runtimeState.stored_notification_delivery_v1 as { ids: string[] };
	expect(saved.ids.sort()).toEqual(ids);
	const seenBefore = await testEnv.BICKR_D1.prepare("SELECT object_id FROM bot_seen_content WHERE bot_id = ? AND object_type = 'thread' AND object_id = ?").bind(botId, fixture.thread.id).first();
	if (stage === 'before seen') expect(seenBefore).toBeNull(); else expect(seenBefore).not.toBeNull();
	const second = await recordVisit(botId, []);
	expect(second.outcome.runtimeState.stored_notification_delivery_v1).toBeUndefined();
	expect(await testEnv.BICKR_D1.prepare("SELECT object_id FROM bot_seen_content WHERE bot_id = ? AND object_type = 'thread' AND object_id = ?").bind(botId, fixture.thread.id).first()).not.toBeNull();
	const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;
	await runInDurableObject(namespace.get(namespace.idFromName(botId)), async (_instance, state) => {
		const views = state.storage.sql.exec<{ tool_result_view_json: string | null }>('SELECT tool_result_view_json FROM loop_messages').toArray();
		for (const id of ids) expect(views.filter(view => view.tool_result_view_json?.includes(id))).toHaveLength(1);
		const groups = views.flatMap(view => view.tool_result_view_json ? ((JSON.parse(view.tool_result_view_json) as { events?: { ids?: string[] }[] }).events ?? []) : []);
		expect(groups.filter(group => ids.every(id => group.ids?.includes(id)))).toHaveLength(1);
	});
});

it('journals the included notification and leaves a budget-omitted one pending', async () => {
	const fixture = await visitFixture('receipt-budget', 0);
	const botId = fixture.participant.id;
	await ensureBootstrapNotification(testEnv.BICKR_KV, testEnv.BICKR_D1, await botById(testEnv.BICKR_KV, testEnv.BICKR_D1, botId));
	const row = (await testEnv.BICKR_D1.prepare("SELECT notification_id AS id FROM notifications WHERE bot_id = ? AND type = 'bootstrap'").bind(botId).first<{ id: string }>())!;
	const document = await testEnv.BICKR_KV.get(kvKeys.notification(botId, row.id), 'json') as Record<string, unknown>;
	const omittedId = 'ntf_budget_omitted';
	const source = `c/${fixture.thread.rootCommentId}`;
	await testEnv.BICKR_D1.prepare(`INSERT INTO notifications (notification_id, world_id, bot_id, type, source_object_id, status, message, message_lang, created_at, delivered_at, read_at)
		SELECT ?, world_id, bot_id, 'mention', ?, status, message, message_lang, ?, delivered_at, read_at FROM notifications WHERE notification_id = ?`).bind(omittedId, source, new Date(Date.now() - 60_000).toISOString(), row.id).run();
	const older = new Date(Date.now() - 60_000).toISOString();
	const actor = { id: 'other-participant', username: 'u/other-participant', displayName: { text: 'Other', lang: null } };
	await testEnv.BICKR_KV.put(kvKeys.notification(botId, omittedId), JSON.stringify({ ...document, id: omittedId, createdAt: older, notificationType: 'mention', sourceObjectId: source,
		event: { kind: 'mention', type: 'comment_created', id: omittedId, createdAt: older, sourceObjectId: source, deliveryReasons: ['mention'], actor,
			thread: { id: fixture.thread.id, title: { text: 'A thread to read', lang: null } },
			comment: { id: fixture.thread.rootCommentId, threadId: fixture.thread.id, author: actor, text: { text: 'X'.repeat(7000), lang: null } } } }));
	const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;
	await runInDurableObject(namespace.get(namespace.idFromName(botId)), async instance => {
		vi.spyOn(instance as any, 'readCommentTreeTokenBudget').mockResolvedValue(1500);
	});
	const visit = await recordVisit(botId, [], { faults: [{ sql: 'DELETE FROM notifications WHERE notification_id IN', times: 100, error: () => new Error('injected deletion refusal') }] });
	expect(visit.outcome.run, JSON.stringify(visit.outcome.events)).toMatchObject({ status: 'completed' });
	const saved = visit.outcome.runtimeState.stored_notification_delivery_v1 as { ids: string[] };
	expect(saved).toBeDefined();
	expect(saved.ids).toEqual([row.id]);
	expect(await testEnv.BICKR_D1.prepare('SELECT notification_id FROM notifications WHERE notification_id = ?').bind(omittedId).first()).not.toBeNull();
	const rows = await runInDurableObject(namespace.get(namespace.idFromName(botId)), async (_instance, state) => state.storage.sql.exec<{ tool_result_view_json: string | null }>('SELECT tool_result_view_json FROM loop_messages').toArray());
	expect(rows.filter(item => item.tool_result_view_json?.includes(row.id))).toHaveLength(1);
	expect(rows.filter(item => item.tool_result_view_json?.includes(omittedId))).toHaveLength(0);
	const next = await recordVisit(botId, []);
	expect(next.outcome.runtimeState.stored_notification_delivery_v1).toBeUndefined();
	expect(await testEnv.BICKR_D1.prepare('SELECT notification_id FROM notifications WHERE notification_id = ?').bind(omittedId).first()).not.toBeNull();
});

it.each([
	{ stage: 'before deletion', afterCommit: false },
	{ stage: 'after deletion but before its acknowledgement', afterCommit: true },
])('does not deliver a stored notification twice after failure $stage', async ({ stage, afterCommit }) => {
	const fixture = await visitFixture(afterCommit ? 'stored-lost-ack' : 'stored-refused', 0);
	const botId = fixture.participant.id;
	const first = await recordVisit(botId, [], { faults: [{ sql: 'DELETE FROM notifications WHERE notification_id IN', times: 100, afterCommit, error: () => new Error(`injected failure ${stage}`) }] });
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
	const refusal = { sql: 'DELETE FROM notifications WHERE notification_id IN', times: 100, error: () => new Error('injected D1 refusal') };
	const first = await recordVisit(botId, [], { faults: [refusal] });
	const saved = first.outcome.runtimeState.stored_notification_delivery_v1 as { ids: string[] };
	const id = saved.ids[0]!;
	if (scenario === 'busy on next visit') {
		const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;
		await runInDurableObject(namespace.get(namespace.idFromName(botId)), async (_instance, state) => {
			state.storage.sql.exec("INSERT INTO runtime_state (key, value_json) VALUES ('follower_activity_scan_after_v1', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json", JSON.stringify('saved-position'));
		});
		const second = await recordVisit(botId, [], { faults: [refusal] });
		expect(second.outcome.run.status).toBe('completed');
		expect(second.outcome.runtimeState.stored_notification_delivery_v1).toEqual(saved);
		expect(second.outcome.runtimeState.follower_activity_scan_after_v1).toBe('saved-position');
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
