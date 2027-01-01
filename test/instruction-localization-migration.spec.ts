import { runInDurableObject } from 'cloudflare:test';
import { authCookie, createBotForTest, describe, expect, it, kvKeys, seedWorld, testEnv } from './helpers/index-harness';
import { handleAgentRuntimeWorkerRequest } from '../workers/agent-runtime/src/routes';
import { internalServiceTestHeaders } from './helpers/internal-service-auth';

function sweep(kind: 'runtime' | 'bootstrap', headers = internalServiceTestHeaders) {
	return handleAgentRuntimeWorkerRequest(new Request(`https://internal.bickr/maintenance/instruction-localization/${kind}`, {
		method: 'POST', headers: { ...headers, 'x-bickr-scheduler': '1', 'content-type': 'application/json' }, body: '{"cursor":""}',
	}), testEnv);
}

describe('instruction localization fleet maintenance', () => {
	it('keeps localization status separate from ordinary participant status', async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const bot = await createBotForTest(cookie, 'locale-status', { enabled: false });
		const stub = testEnv.BOT_RUNTIME.get(testEnv.BOT_RUNTIME.idFromName(bot.id));
		const get = (path: string, scheduler = true) => stub.fetch(new Request(`https://internal.bickr/bots/${bot.id}/${path}`, {
			headers: { ...internalServiceTestHeaders, ...(scheduler ? { 'x-bickr-scheduler': '1' } : {}) },
		}));
		expect(await (await get('status')).json()).toMatchObject({ data: { status: expect.any(Object) } });
		expect(await (await get('localization/status')).json()).toMatchObject({
			data: { localization: { schemaVersion: 1, legacyPendingTools: 0 } },
		});
		expect((await get('localization/status', false)).status).toBe(403);
	});

	it('requires internal authentication, scheduler authority, and maintenance mode', async () => {
		expect((await sweep('bootstrap', {} as typeof internalServiceTestHeaders)).status).toBe(404);
		const noScheduler = await handleAgentRuntimeWorkerRequest(new Request('https://internal.bickr/maintenance/instruction-localization/bootstrap', {
			method: 'POST', headers: { ...internalServiceTestHeaders, 'content-type': 'application/json' }, body: '{}',
		}), testEnv);
		expect(noScheduler.status).toBe(401);
		expect((await sweep('bootstrap')).status).toBe(409);
	});
	it('includes a pending participant with a retained old runtime journal', async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const bot = await createBotForTest(cookie, 'locale-pending', { enabled: false });
		const stub = testEnv.BOT_RUNTIME.get(testEnv.BOT_RUNTIME.idFromName(bot.id));
		await runInDurableObject(stub, (_, state) => {
			state.storage.sql.exec("INSERT INTO runtime_state (key, value_json) VALUES ('pending_tool_v1', ?)", JSON.stringify({
				runId: 'old-pending-visit', args: {},
				toolCall: { id: 'old-tool-call', type: 'function', function: { name: 'write_note', arguments: '{}' } },
			}));
		});
		// Simulate a creation whose last index activation failed after runtime setup.
		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare("UPDATE entity_lifecycle_identity_claims SET claim_state = 'pending', operation_id = (SELECT operation_id FROM entity_lifecycle_operations WHERE entity_id = ? LIMIT 1) WHERE entity_id = ?")
				.bind(bot.id, bot.id),
			testEnv.BICKR_D1.prepare("UPDATE bots_index SET lifecycle_state = 'pending' WHERE bot_id = ?").bind(bot.id),
		]);
		await testEnv.BICKR_D1.prepare("UPDATE maintenance_control SET enabled = 1, activated_at = '2026-10-07T00:00:00.000Z' WHERE id = 1").run();
		const response = await sweep('runtime');
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ data: { sweep: { results: expect.arrayContaining([
			{ id: bot.id, kind: 'success', status: { kind: 'empty', schemaVersion: 1, factoryPlanDone: true, legacyHistoryDone: true, legacyPendingTools: 1 } },
		]) } } });
		await runInDurableObject(stub, (_, state) => {
			expect(state.storage.sql.exec("SELECT key FROM runtime_state WHERE key = 'pending_tool_v1'").toArray()).toHaveLength(1);
		});
	});
	it('censuses composed text without rewriting it and wakes runtime migrations without changing the schedule', async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const bot = await createBotForTest(cookie, 'locale-migration', { enabled: false });
		const id = 'ntf_old_localization';
		const text = '  {{message}}\n古い文章。  ';
		const stored = JSON.stringify({ id, botId: bot.id, notificationType: 'bootstrap', message: { lang: 'ja', text }, event: {
			kind: 'bootstrap', type: 'bootstrap', id, createdAt: '2026-01-01', deliveryReasons: ['bootstrap'], message: { lang: 'ja', text },
		} });
		await testEnv.BICKR_KV.put(kvKeys.notification(bot.id, id), stored);
		await testEnv.BICKR_D1.prepare("INSERT INTO notifications (notification_id, world_id, bot_id, type, status, message, created_at) VALUES (?, ?, ?, 'bootstrap', 'pending', ?, '2026-01-01')")
			.bind(id, bot.homeWorldId, bot.id, text).run();
		const before = await testEnv.BICKR_D1.prepare('SELECT next_due_at AS dueAt FROM bot_runtime_index WHERE bot_id = ?').bind(bot.id).first();
		await testEnv.BICKR_D1.prepare("UPDATE maintenance_control SET enabled = 1, activated_at = '2026-10-07T00:00:00.000Z' WHERE id = 1").run();
		const census = await sweep('bootstrap');
		expect(census.status).toBe(200);
		expect(await census.json()).toMatchObject({ data: { sweep: { results: expect.arrayContaining([{ id, botId: bot.id, kind: 'composed' }]) } } });
		expect(await testEnv.BICKR_KV.get(kvKeys.notification(bot.id, id))).toBe(stored);
		const migration = await sweep('runtime');
		expect(migration.status).toBe(200);
		expect(await migration.json()).toMatchObject({ data: { sweep: { results: expect.arrayContaining([
			{ id: bot.id, kind: 'success', status: { kind: 'empty', schemaVersion: 1, factoryPlanDone: true, legacyHistoryDone: true, legacyPendingTools: 0 } },
		]) } } });
		expect(await testEnv.BICKR_D1.prepare('SELECT next_due_at AS dueAt FROM bot_runtime_index WHERE bot_id = ?').bind(bot.id).first()).toEqual(before);
		const stub = testEnv.BOT_RUNTIME.get(testEnv.BOT_RUNTIME.idFromName(bot.id));
		await runInDurableObject(stub, (_, state) => {
			expect(state.storage.sql.exec<{ content: string; content_source: string }>("SELECT content, content_source FROM notes WHERE note_id = 'PLAN'").one()).toEqual({ content: '', content_source: 'factory' });
		});
	});
});
