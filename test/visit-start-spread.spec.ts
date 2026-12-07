import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addInternalServiceAuthHeader, internalServiceUrl } from '@bickr/shared/internal-service';
import { visitFixture } from './helpers/visit-recorder';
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
	async function duringSpreadWait(prefix: string, change: (botId: string) => Promise<void>, check: (probe: Probe) => Promise<void>): Promise<void> {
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
			const runtime = instance as unknown as { fetch(request: Request): Promise<Response> };
			const started = await runtime.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { background: true, spreadStart: true }));
			expect(await started.json()).toMatchObject({ ok: true, data: { run: { status: 'started' } } });
			const types = () => state.storage.sql.exec<{ type: string }>('SELECT type FROM events ORDER BY seq').toArray().map(event => event.type);
			const bootstrap = async () => (await testEnv.BICKR_D1.prepare('SELECT bootstrap_notified_at AS value FROM bots_index WHERE bot_id = ?').bind(botId).first<{ value: string | null }>())?.value ?? null;
			expect(types()).toEqual(['tick_started']);
			expect(await bootstrap()).toBeNull();
			await change(botId);
			for (let attempt = 0; attempt < 250 && !types().some(type => ['tick_failed', 'tick_stopped', 'tick_completed'].includes(type)); attempt += 1) {
				await new Promise(resolve => setTimeout(resolve, 20));
			}
			await check({ types, bootstrap, providerCalls: () => streams + provider.mock.calls.length });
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

function logOffStream(): Response {
	return new Response(sseStream([
		{ id: 'gen-log-off', model: 'test/model', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-log-off', type: 'function', function: { name: 'log_off', arguments: JSON.stringify({ reason: 'Done for now.' }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
		'[DONE]',
	]), { headers: { 'content-type': 'text/event-stream' } });
}
