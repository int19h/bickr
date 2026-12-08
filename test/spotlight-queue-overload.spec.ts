import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addInternalServiceAuthHeader, internalServiceUrl } from '@bickr/shared/internal-service';
import { withD1OverloadBoundary } from '@bickr/shared/d1-boundary';
import { D1OverloadError } from '@bickr/shared/d1-errors';
import { RunLiveness } from '../workers/agent-runtime/src/runtime/run-liveness';
import { d1OverloadMessage, interceptD1, visitFixture } from './helpers/visit-recorder';
import { sseStream } from './helpers/index-harness';

/**
 * A Spotlight stays owed until a visit reads its injection. A D1 overload
 * before that read, on the claim or during setup, must leave the Spotlight in
 * the queue for the next completed visit.
 */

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

function logOffStream(): Response {
	return new Response(sseStream([
		{ id: 'gen-log-off', model: 'test/model', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-log-off', type: 'function', function: { name: 'log_off', arguments: JSON.stringify({ reason: { lang: 'en', text: 'Done for now.' } }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
		'[DONE]',
	]), { headers: { 'content-type': 'text/event-stream' } });
}

type Provider = 'log_off' | 'server_error';

function stubProvider(mode: { current: Provider }) {
	const provider = vi.fn(async (_url: unknown, init?: RequestInit) => {
		const request = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean };
		if (request.stream !== true) return Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
		return mode.current === 'log_off' ? logOffStream() : Response.json({ error: { message: 'Bad request.' } }, { status: 400 });
	});
	vi.stubGlobal('fetch', provider);
	return provider;
}

async function spotlightFixture(name: string) {
	const fixture = await visitFixture(name);
	const botId = fixture.participant.id;
	const stub = namespace.get(namespace.idFromName(botId));
	const spotlightId = `spt_${name}_${botId}`;
	const context = {
		kind: 'spotlight_context', world: { id: fixture.forum.worldId, handle: 'w/queue' },
		forum: { id: fixture.forum.id, handle: fixture.forum.handle }, targetType: 'threads',
		threads: [{ id: fixture.thread.id, threadId: fixture.thread.id, title: 'Queued', rootCommentId: fixture.thread.rootCommentId }], content: [],
	};
	const injected = await (await stub.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/inject`, {
		text: JSON.stringify(context), kind: 'spotlight', sourceId: spotlightId, spotlightId,
	}))).json() as { data: { injectionId: string } };
	return { botId, stub, spotlightId, injectionId: injected.data.injectionId };
}

type Terminal = { trigger: string; end: string };

async function visitState(stub: DurableObjectStub, injectionId: string) {
	return runInDurableObject(stub, async (_instance, state) => storedVisitState(state, injectionId));
}

function storedVisitState(state: DurableObjectState, injectionId: string) {
	{
		const queued = state.storage.sql.exec<{ value_json: string }>("SELECT value_json FROM runtime_state WHERE key = 'pending_spotlight_ticks'").toArray()[0]?.value_json ?? null;
		const consumedAt = state.storage.sql.exec<{ consumed_at: string | null }>('SELECT consumed_at FROM injections WHERE id = ?', injectionId).one().consumed_at;
		const journal = new RunLiveness(state.storage).read();
		// Pair each visit start with its end, so a test can count Spotlight visits.
		const visits: Terminal[] = [];
		for (const row of state.storage.sql.exec<{ type: string; payload_json: string }>(
			"SELECT type, payload_json FROM events WHERE type IN ('tick_started', 'tick_completed', 'tick_failed', 'tick_stopped') ORDER BY seq").toArray()) {
			if (row.type === 'tick_started') visits.push({ trigger: String((JSON.parse(row.payload_json) as { trigger?: string }).trigger), end: '' });
			else if (visits.at(-1) && !visits.at(-1)!.end) visits.at(-1)!.end = row.type;
			else visits.push({ trigger: 'admission', end: row.type });
		}
		return { queued, consumedAt, journal, visits };
	}
}

/** Run `operation` inside the object with a D1 binding that refuses what `refuse` selects. */
type LocalRuntime = { startQueuedSpotlightTick(botId: string): void; fetch(request: Request): Promise<Response> };

async function withRefusals(stub: DurableObjectStub, refuse: (sqls: string[]) => boolean, operation: (runtime: LocalRuntime, state: DurableObjectState) => Promise<void>) {
	await runInDurableObject(stub, async (instance, state) => {
		const runtime = instance as unknown as { env: { BICKR_D1: D1Database } & Record<string, unknown>; startQueuedSpotlightTick(botId: string): void; fetch(request: Request): Promise<Response> };
		const original = runtime.env;
		const intercepted = interceptD1(original.BICKR_D1, sqls => {
			if (refuse(sqls)) throw new Error(d1OverloadMessage);
		});
		runtime.env = { ...original, BICKR_D1: withD1OverloadBoundary(intercepted, { sleep: async () => {}, random: () => 0 }) };
		try {
			await operation(runtime, state);
		} finally {
			runtime.env = original;
		}
	});
}

const isClaim = (sqls: string[]) => sqls.some(sql => /UPDATE bot_runtime_index\s+SET status = 'running'/.test(sql));

/** An ordinary visit with healthy D1, then the Spotlight that its end drains. */
async function completeOrdinaryVisit(botId: string, stub: DurableObjectStub, injectionId: string) {
	const response = await stub.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, {}));
	expect(((await response.json()) as { data: { run: { status: string } } }).data.run.status).toBe('completed');
	await vi.waitFor(async () => {
		const state = await visitState(stub, injectionId);
		expect(state.consumedAt).not.toBeNull();
		expect(state.journal).toBeNull();
		expect(state.visits.at(-1)?.end).toBe('tick_completed');
	}, { timeout: 10_000 });
	return visitState(stub, injectionId);
}

describe('queued Spotlights under D1 overload', () => {
	it('keeps a queued Spotlight after D1 refuses its claim, and runs it once after the next completed visit', async () => {
		const { botId, stub, spotlightId, injectionId } = await spotlightFixture('q-claim');
		await stub.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId, deferred: true }));
		const provider = stubProvider({ current: 'log_off' });
		let refused = 0;
		await withRefusals(stub, sqls => isClaim(sqls) && refused++ === 0, async (runtime, stored) => {
			runtime.startQueuedSpotlightTick(botId);
			await vi.waitFor(() => {
				const state = storedVisitState(stored, injectionId);
				expect(state.visits.at(-1)?.end).toBe('tick_failed');
				expect(state.queued).toContain(injectionId);
			}, { timeout: 10_000 });
		});
		expect(refused).toBe(1);
		expect(provider).not.toHaveBeenCalled();
		const before = await visitState(stub, injectionId);
		expect(before.consumedAt).toBeNull();
		expect(before.visits.filter(visit => visit.trigger === 'spotlight')).toEqual([]);

		const after = await completeOrdinaryVisit(botId, stub, injectionId);
		expect(after.queued).toBeNull();
		expect(after.visits.filter(visit => visit.trigger === 'spotlight')).toEqual([{ trigger: 'spotlight', end: 'tick_completed' }]);
	}, 30_000);

	it.each(['queued', 'direct'] as const)('keeps a %s Spotlight when D1 overload fails its setup before it reads the injection', async (start) => {
		const { botId, stub, spotlightId, injectionId } = await spotlightFixture(`setup-${start}`);
		if (start === 'queued') {
			await stub.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId, deferred: true }));
		}
		stubProvider({ current: 'log_off' });
		// The Spotlight setup reads the comment budget before it reads the
		// injection. D1 refuses that read once, as in a burst.
		await runInDurableObject(stub, async (instance, stored) => {
			const runtime = instance as unknown as LocalRuntime & { readCommentTreeTokenBudget(bot: unknown): Promise<number> };
			const budget = vi.spyOn(runtime, 'readCommentTreeTokenBudget').mockRejectedValueOnce(new D1OverloadError('queue_full', new Error(d1OverloadMessage)));
			if (start === 'queued') runtime.startQueuedSpotlightTick(botId);
			else {
				const response = await runtime.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId, background: true }));
				expect(((await response.json()) as { data: { run: { status: string } } }).data.run.status).toBe('started');
			}
			await vi.waitFor(() => {
				const state = storedVisitState(stored, injectionId);
				expect(state.journal).toBeNull();
				expect(state.visits.at(-1)).toEqual({ trigger: 'spotlight', end: 'tick_failed' });
				expect(state.queued).toContain(injectionId);
			}, { timeout: 10_000 });
			expect(budget).toHaveBeenCalled();
			const failed = stored.storage.sql.exec<{ payload_json: string }>("SELECT payload_json FROM events WHERE type = 'tick_failed' ORDER BY seq DESC LIMIT 1").one();
			expect(JSON.parse(failed.payload_json)).toMatchObject({ cause: { kind: 'service_busy' } });
			budget.mockRestore();
		});
		expect((await visitState(stub, injectionId)).consumedAt).toBeNull();

		const after = await completeOrdinaryVisit(botId, stub, injectionId);
		expect(after.queued).toBeNull();
		expect(after.visits.filter(visit => visit.trigger === 'spotlight')).toEqual([
			{ trigger: 'spotlight', end: 'tick_failed' },
			{ trigger: 'spotlight', end: 'tick_completed' },
		]);
	}, 30_000);

	it('does not queue a Spotlight again after its visit read the injection and then failed', async () => {
		const { botId, stub, spotlightId, injectionId } = await spotlightFixture('read-fail');
		await stub.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId, deferred: true }));
		stubProvider({ current: 'server_error' });
		await runInDurableObject(stub, async (instance) => {
			(instance as unknown as { startQueuedSpotlightTick(botId: string): void }).startQueuedSpotlightTick(botId);
		});
		await vi.waitFor(async () => {
			const state = await visitState(stub, injectionId);
			expect(state.journal).toBeNull();
			expect(state.visits.at(-1)).toEqual({ trigger: 'spotlight', end: 'tick_failed' });
		}, { timeout: 10_000 });
		const state = await visitState(stub, injectionId);
		expect(state.consumedAt).not.toBeNull();
		expect(state.queued).toBeNull();
	}, 30_000);
});
