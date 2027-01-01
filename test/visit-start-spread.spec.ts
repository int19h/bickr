import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addInternalServiceAuthHeader, internalServiceUrl } from '@bickr/shared/internal-service';
import { d1OverloadReadRetry, withD1OverloadBoundary } from '@bickr/shared/d1-boundary';
import { d1OverloadMessage, interceptD1, recordVisit, visitFixture } from './helpers/visit-recorder';
import { duringMaintenance } from './helpers/maintenance';
import { MaintenanceModeEnabledError } from '@bickr/shared/maintenance';
import { sseStream, testEnv } from './helpers/index-harness';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;

function internalPost(path: string, body: unknown): Request {
	const headers = new Headers({ 'content-type': 'application/json', 'x-bickr-scheduler': '1' });
	addInternalServiceAuthHeader(headers, 'test-internal-service-secret');
	return new Request(internalServiceUrl(path), { method: 'POST', headers, body: JSON.stringify(body) });
}

describe('spread start of visits started together', () => {
	it('admits the visit at once, waits before setup, and ends the wait on Stop', async () => {
		const fixture = await visitFixture('spread');
		const botId = fixture.participant.id;
		const providerCalls = vi.fn(async () => Response.json({}));
		vi.stubGlobal('fetch', providerCalls);
		// The largest wait in the window.
		vi.spyOn(Math, 'random').mockReturnValue(0.999);
		const stub = namespace.get(namespace.idFromName(botId));
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as { fetch(request: Request): Promise<Response> };
			const started = await runtime.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { background: true, spreadStart: true }));
			expect(await started.json()).toMatchObject({ ok: true, data: { run: { status: 'started' } } });
			// The owner sees a running visit with its start in the loop log.
			const row = await testEnv.BICKR_D1.prepare('SELECT status FROM bot_runtime_index WHERE bot_id = ?').bind(botId).first<{ status: string }>();
			expect(row?.status).toBe('running');
			const types = () => state.storage.sql.exec<{ type: string }>('SELECT type FROM events ORDER BY seq').toArray().map(event => event.type);
			expect(types()).toContain('tick_started');
			// Setup has not begun after a while: no notification delivery and no
			// provider call. Without the wait, setup finishes well within this time.
			await new Promise(resolve => setTimeout(resolve, 500));
			expect(types()).not.toContain('input');
			expect(providerCalls).not.toHaveBeenCalled();

			const stopped = await runtime.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/stop`, {}));
			expect(stopped.status).toBe(200);
			for (let attempt = 0; attempt < 50 && !types().includes('tick_stopped'); attempt += 1) {
				await new Promise(resolve => setTimeout(resolve, 20));
			}
			expect(types()).toContain('tick_stopped');
			expect(types()).not.toContain('input');
			expect(providerCalls).not.toHaveBeenCalled();
		});
	});

	// Admission checked the lease and maintenance before the wait. These cases
	// change one of them during the wait. A wait of 2 s leaves time to do that.
	type Probe = { types: () => string[]; bootstrap: () => Promise<string | null>; providerCalls: () => number };
	type SpreadRuntime = { fetch(request: Request): Promise<Response>; env: { BICKR_D1: D1Database } & Record<string, unknown> };
	async function duringSpreadWait(prefix: string, change: (botId: string, runtime: SpreadRuntime) => Promise<void>, check: (probe: Probe, state: DurableObjectState) => Promise<void>, before?: (botId: string, state: DurableObjectState, runtime: SpreadRuntime) => Promise<void>): Promise<void> {
		const fixture = await visitFixture(prefix);
		const botId = fixture.participant.id;
		let streams = 0;
		const provider = vi.fn(async (_url: unknown, init?: RequestInit) => {
			const request = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean };
			if (request.stream === true) { streams += 1; return logOffStream(); }
			return Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
		});
		vi.stubGlobal('fetch', provider);
		vi.spyOn(Math, 'random').mockReturnValue(0.1);
		const stub = namespace.get(namespace.idFromName(botId));
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as SpreadRuntime;
			await before?.(botId, state, runtime);
			const started = await runtime.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { background: true, spreadStart: true }));
			expect(await started.json()).toMatchObject({ ok: true, data: { run: { status: 'started' } } });
			const types = () => state.storage.sql.exec<{ type: string }>('SELECT type FROM events ORDER BY seq').toArray().map(event => event.type);
			const bootstrap = async () => (await testEnv.BICKR_D1.prepare('SELECT bootstrap_notified_at AS value FROM bots_index WHERE bot_id = ?').bind(botId).first<{ value: string | null }>())?.value ?? null;
			expect(types()).toEqual(['tick_started']);
			expect(await bootstrap()).toBeNull();
			await change(botId, runtime);
			for (let attempt = 0; attempt < 250 && !types().some(type => ['tick_failed', 'tick_stopped', 'tick_completed'].includes(type)); attempt += 1) {
				await new Promise(resolve => setTimeout(resolve, 20));
			}
			await check({ types, bootstrap, providerCalls: () => streams + provider.mock.calls.length }, state);
		});
	}

	async function expectNoSetup(probe: Probe): Promise<void> {
		expect(probe.types()).toContain('tick_stopped');
		expect(probe.types()).not.toContain('input');
		expect(await probe.bootstrap()).toBeNull();
		expect(probe.providerCalls()).toBe(0);
	}

	it('stops without setup when deletion revokes the lease during the wait', async () => {
		await duringSpreadWait('spread-del', async (botId) => {
			// The D1 half of deletion, which runs before the runtime object hears of it.
			const now = new Date().toISOString();
			await testEnv.BICKR_D1.batch([
				testEnv.BICKR_D1.prepare("UPDATE bots_index SET deleted_at = ?, lifecycle_state = 'deleting' WHERE bot_id = ?").bind(now, botId),
				testEnv.BICKR_D1.prepare("UPDATE bot_runtime_index SET enabled = 0, status = 'idle', active_run_id = NULL, active_run_trigger = NULL, lease_expires_at = NULL, next_due_at = NULL, updated_at = ? WHERE bot_id = ?").bind(now, botId),
			]);
		}, expectNoSetup);
	});

	it('stops without setup when maintenance starts during the wait', async () => {
		const db = testEnv.BICKR_D1;
		const prior = await db.prepare('SELECT enabled, activated_at, updated_at FROM maintenance_control WHERE id = 1')
			.first<{ enabled: number; activated_at: string | null; updated_at: string }>();
		try {
			await duringSpreadWait('spread-mnt', async () => {
				const now = new Date().toISOString();
				await db.prepare('UPDATE maintenance_control SET enabled = 1, activated_at = ?, updated_at = ? WHERE id = 1').bind(now, now).run();
			}, expectNoSetup);
		} finally {
			await db.prepare('UPDATE maintenance_control SET enabled = ?, activated_at = ?, updated_at = ? WHERE id = 1')
				.bind(prior!.enabled, prior!.activated_at, prior!.updated_at).run();
		}
	});

	// Each way a delayed visit can end before its maintenance-aware lease check
	// succeeds. None of them gives the visit authority for optional cleanup,
	// so the earlier visit's receipt and usage stay saved, and no cleanup
	// statement reaches D1 at all.
	it.each([
		{ exit: 'the check finds no matching row', stop: false, refuseCheck: false, terminal: 'tick_stopped' },
		{ exit: 'Stop ends the wait', stop: true, refuseCheck: false, terminal: 'tick_stopped' },
		{ exit: 'D1 refuses the check', stop: false, refuseCheck: true, terminal: 'tick_failed' },
	] as const)('keeps an earlier follower receipt and pending usage when maintenance starts during the wait and $exit', async ({ stop, refuseCheck, terminal }) => {
		const db = testEnv.BICKR_D1;
		const prior = await db.prepare('SELECT enabled, activated_at, updated_at FROM maintenance_control WHERE id = 1')
			.first<{ enabled: number; activated_at: string | null; updated_at: string }>();
		let followedBotId = '';
		let followerOf = '';
		let followedAt = -1;
		const cursor = async (botId: string) => (await db.prepare('SELECT activity_delivered_sequence AS value FROM follows WHERE follower_bot_id = ? AND followed_bot_id = ?')
			.bind(botId, followedBotId).first<{ value: number }>())?.value;
		const dispatched: string[] = [];
		let checkRefusals = refuseCheck ? 1 + d1OverloadReadRetry.retries : 0;
		let restore = () => {};
		try {
			await duringSpreadWait('spread-keep', async (botId, runtime) => {
				const now = new Date().toISOString();
				await db.prepare('UPDATE maintenance_control SET enabled = 1, activated_at = ?, updated_at = ? WHERE id = 1').bind(now, now).run();
				if (stop) expect((await runtime.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/stop`, {}))).status).toBe(200);
			}, async (probe, state) => {
				const botId = followerOf;
				expect(probe.types()).toContain(terminal);
				expect(probe.types()).not.toContain('input');
				expect(probe.providerCalls()).toBe(0);
				expect(await probe.bootstrap()).toBeNull();
				// The run is released, as the maintenance drain needs.
				expect(await db.prepare('SELECT active_run_id AS run FROM bot_runtime_index WHERE bot_id = ?').bind(botId).first()).toEqual({ run: null });
				// No follower acknowledgement and no usage export reached D1.
				expect(dispatched.filter(sql => sql.includes('UPDATE follows SET activity_delivered_sequence') || sql.includes('INSERT INTO bot_inference_usage'))).toEqual([]);
				// The receipt that an earlier visit could not acknowledge stays saved,
				// and its relationship cursor does not move.
				expect(state.storage.sql.exec("SELECT key FROM runtime_state WHERE key = 'follower_activity_receipts_v1'").toArray()).toHaveLength(1);
				expect(await cursor(botId)).toBe(followedAt);
				// Usage export did not start: no export cursor and no D1 usage rows.
				expect(state.storage.sql.exec("SELECT key FROM runtime_state WHERE key = 'central_provider_usage_export_cursor'").toArray()).toEqual([]);
				const exported = await db.prepare('SELECT COUNT(*) AS count FROM bot_inference_usage WHERE bot_id = ?').bind(botId).first<{ count: number }>();
				expect(exported?.count).toBe(0);
			}, async (botId, state, runtime) => {
				followerOf = botId;
				// Every D1 call of the visit is recorded, and the first lease check
				// can be refused below the overload boundary, as in production.
				const original = runtime.env;
				const intercepted = interceptD1(original.BICKR_D1, (sqls) => {
					dispatched.push(...sqls);
					if (checkRefusals > 0 && sqls.some(sql => sql.includes('SELECT 1 AS owned FROM bot_runtime_index'))) {
						checkRefusals -= 1;
						throw new Error(d1OverloadMessage);
					}
				});
				runtime.env = { ...original, BICKR_D1: withD1OverloadBoundary(intercepted, { sleep: async () => {} }) };
				restore = () => { runtime.env = original; };
				// A follow whose activity an earlier visit delivered but could not
				// acknowledge, and one provider usage row that it did not export.
				const author = await db.prepare("SELECT bot_id AS id FROM bots_index WHERE bot_id != ? AND deleted_at IS NULL ORDER BY bot_id LIMIT 1").bind(botId).first<{ id: string }>();
				followedBotId = author!.id;
				await db.prepare(`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at)
					SELECT home_world_id, bot_id, ?, ? FROM bots_index WHERE bot_id = ?`).bind(followedBotId, new Date().toISOString(), botId).run();
				// A follow starts at the published sequence. One later action by the
				// followed participant is the activity the earlier visit delivered.
				followedAt = (await cursor(botId))!;
				await db.prepare(`INSERT INTO follower_activity_events (source_ref, actor_bot_id, world_id, created_at, direct_recipient_ids_json)
					SELECT 't/spread-keep', bot_id, home_world_id, ?, '[]' FROM bots_index WHERE bot_id = ?`).bind(new Date().toISOString(), followedBotId).run();
				const sequence = (await db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'follower_activity_events'").first<{ seq: number }>())!.seq;
				expect(sequence).toBeGreaterThan(followedAt);
				state.storage.sql.exec("INSERT INTO runtime_state (key, value_json) VALUES ('follower_activity_receipts_v1', ?)", JSON.stringify([
					{ kind: 'follower_activity', version: 1, followerBotId: botId, followedBotId, fromSequence: 0, throughSequence: sequence },
				]));
				state.storage.sql.exec(`INSERT INTO provider_usage (run_id, request_seq, requested_model, model, context_window_tokens, provider_base_url,
					prompt_tokens, completion_tokens, total_tokens, usage_json, created_at) VALUES ('earlier', 1, 'model', 'model', 1000, 'https://provider.invalid', 1, 1, 2, '{}', ?)`,
					new Date().toISOString());
			});
			if (refuseCheck) expect(checkRefusals).toBe(0);
		} finally {
			restore();
			await db.prepare('UPDATE maintenance_control SET enabled = ?, activated_at = ?, updated_at = ? WHERE id = 1')
				.bind(prior!.enabled, prior!.activated_at, prior!.updated_at).run();
		}
	});

	it('still finishes the admitted visit when the owner pauses during the wait', async () => {
		await duringSpreadWait('spread-pause', async (botId) => {
			// What an owner pause writes: the visit under way keeps its lease.
			await testEnv.BICKR_D1.prepare('UPDATE bot_runtime_index SET enabled = 0, next_due_at = NULL WHERE bot_id = ?').bind(botId).run();
		}, async (probe) => {
			expect(probe.types()).toContain('input');
			// The scripted provider repeats log_off until the visit ends. How it ends
			// does not matter here: the visit ran its setup and its provider loop.
			expect(probe.types()).not.toContain('tick_stopped');
			expect(await probe.bootstrap()).not.toBeNull();
			expect(probe.providerCalls()).toBeGreaterThan(0);
		});
	});
});

describe('cleanup after a visit released its run', () => {
	it('exports no usage while maintenance is on, even for a visit admitted before it', async () => {
		const fixture = await visitFixture('cleanup-mnt');
		const botId = fixture.participant.id;
		const db = testEnv.BICKR_D1;
		const prior = await db.prepare('SELECT enabled, activated_at, updated_at FROM maintenance_control WHERE id = 1')
			.first<{ enabled: number; activated_at: string | null; updated_at: string }>();
		expect(prior?.enabled).toBe(0);
		let outcome: Awaited<ReturnType<typeof recordVisit>>['outcome'] | undefined;
		try {
			// Maintenance is off at admission and starts during the first round.
			let calls: Awaited<ReturnType<typeof recordVisit>>['calls'];
			({ outcome, calls } = await recordVisit(botId, [], {
				beforeRound: async () => {
					const now = new Date().toISOString();
					await db.prepare('UPDATE maintenance_control SET enabled = 1, activated_at = ?, updated_at = ? WHERE id = 1').bind(now, now).run();
				},
			}));
			// The usage export after the release reached D1, and maintenance held it.
			expect(calls.filter(call => call.phase !== 'start' && call.sql.includes('INSERT INTO bot_inference_usage')).length).toBeGreaterThan(0);
			expect(await db.prepare('SELECT COUNT(*) AS count FROM bot_inference_usage WHERE bot_id = ?').bind(botId).first()).toEqual({ count: 0 });
		} finally {
			await db.prepare('UPDATE maintenance_control SET enabled = ?, activated_at = ?, updated_at = ? WHERE id = 1')
				.bind(prior!.enabled, prior!.activated_at, prior!.updated_at).run();
		}
		expect(outcome?.runtimeState.central_provider_usage_export_cursor).toBeUndefined();
		expect(await db.prepare('SELECT active_run_id AS run FROM bot_runtime_index WHERE bot_id = ?').bind(botId).first()).toEqual({ run: null });
		// The local usage rows stay for a later export.
		await runInDurableObject(namespace.get(namespace.idFromName(botId)), async (_instance, state) => {
			expect(state.storage.sql.exec('SELECT COUNT(*) AS count FROM provider_usage').one()).not.toEqual({ count: 0 });
		});
	}, 30_000);

	// Cleanup after a release starts the next queued Spotlight. The drain query
	// below is the runbook's, so a claim here would break the write freeze.
	it('keeps a queued Spotlight and its injection when maintenance holds the claim', async () => {
		const fixture = await visitFixture('queued-mnt');
		const botId = fixture.participant.id;
		const db = testEnv.BICKR_D1;
		const stub = namespace.get(namespace.idFromName(botId));
		const spotlightId = `spt_queued_mnt_${botId}`;
		const context = {
			kind: 'spotlight_context', world: { id: fixture.forum.worldId, handle: 'w/queued' },
			forum: { id: fixture.forum.id, handle: fixture.forum.handle }, targetType: 'threads',
			threads: [{ id: fixture.thread.id, threadId: fixture.thread.id, title: 'Queued', rootCommentId: fixture.thread.rootCommentId }], content: [],
		};
		const injected = await (await stub.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/inject`, {
			text: JSON.stringify(context), kind: 'spotlight', sourceId: spotlightId, spotlightId,
		}))).json() as { data: { injectionId: string } };
		const injectionId = injected.data.injectionId;
		const deferred = await stub.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, {
			mode: 'spotlight', injectionIds: [injectionId], spotlightId, deferred: true,
		}));
		expect(deferred.status).toBe(200);
		const provider = vi.fn(async (_url: unknown, init?: RequestInit) => {
			const request = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean };
			return request.stream ? logOffStream() : Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
		});
		vi.stubGlobal('fetch', provider);
		const log = vi.spyOn(console, 'log');
		const drainCount = async () => (await db.prepare(
			"SELECT COUNT(*) AS count FROM bot_runtime_index WHERE active_run_id IS NOT NULL OR status = 'running' OR (lease_expires_at IS NOT NULL AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
		).first<{ count: number }>())?.count;
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as { startQueuedSpotlightTick(botId: string): void };
			const queued = () => state.storage.sql.exec<{ value_json: string }>("SELECT value_json FROM runtime_state WHERE key = 'pending_spotlight_ticks'").toArray()[0]?.value_json ?? null;
			const consumedAt = () => state.storage.sql.exec<{ consumed_at: string | null }>('SELECT consumed_at FROM injections WHERE id = ?', injectionId).one().consumed_at;
			const queueBefore = queued();
			expect(queueBefore).toContain(injectionId);
			await duringMaintenance(db, async () => {
				expect(await drainCount()).toBe(0);
				runtime.startQueuedSpotlightTick(botId);
				await vi.waitFor(() => {
					expect(log.mock.calls.some(([line]) => String(line).includes('queued_spotlight_held_by_maintenance'))).toBe(true);
				}, { timeout: 10_000 });
				expect(await drainCount()).toBe(0);
				expect(await db.prepare('SELECT status, active_run_id AS run FROM bot_runtime_index WHERE bot_id = ?').bind(botId).first())
					.toEqual({ status: 'idle', run: null });
				expect(provider).not.toHaveBeenCalled();
				expect(queued()).toBe(queueBefore);
				expect(consumedAt()).toBeNull();
			});
			// A later drain that maintenance allows runs the kept Spotlight.
			runtime.startQueuedSpotlightTick(botId);
			await vi.waitFor(async () => {
				expect(consumedAt()).not.toBeNull();
				expect(await drainCount()).toBe(0);
			}, { timeout: 10_000 });
			expect(queued()).toBeNull();
		});
	}, 30_000);

	it('refuses to erase history while maintenance holds the follower receipts it would delete', async () => {
		const fixture = await visitFixture('cleanup-erase');
		const botId = fixture.participant.id;
		const receipts = JSON.stringify([{ kind: 'follower_activity', version: 1, followerBotId: botId, followedBotId: fixture.participant.id, fromSequence: 0, throughSequence: 1 }]);
		await runInDurableObject(namespace.get(namespace.idFromName(botId)), async (instance, state) => {
			state.storage.sql.exec("INSERT INTO runtime_state (key, value_json) VALUES ('follower_activity_receipts_v1', ?)", receipts);
			const runtime = instance as unknown as { clearHistory(botId: string): Promise<unknown> };
			const outcome = await duringMaintenance(testEnv.BICKR_D1, () => runtime.clearHistory(botId).then(() => 'erased', (error: unknown) => error));
			expect(outcome).toBeInstanceOf(MaintenanceModeEnabledError);
			expect(state.storage.sql.exec("SELECT value_json FROM runtime_state WHERE key = 'follower_activity_receipts_v1'").toArray()).toEqual([{ value_json: receipts }]);
		});
	});
});

function logOffStream(): Response {
	return new Response(sseStream([
		{ id: 'gen-log-off', model: 'test/model', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-log-off', type: 'function', function: { name: 'log_off', arguments: JSON.stringify({ reason: 'Done for now.' }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
		'[DONE]',
	]), { headers: { 'content-type': 'text/event-stream' } });
}
