import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addInternalServiceAuthHeader, internalServiceUrl } from '@bickr/shared/internal-service';
import { visitFixture } from './helpers/visit-recorder';
import { testEnv } from './helpers/index-harness';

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
});
