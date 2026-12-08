import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addInternalServiceAuthHeader, internalServiceUrl } from '@bickr/shared/internal-service';
import { withD1OverloadBoundary } from '@bickr/shared/d1-boundary';
import { D1OverloadError } from '@bickr/shared/d1-errors';
import { RunLiveness } from '../workers/agent-runtime/src/runtime/run-liveness';
import { d1OverloadMessage, interceptD1, visitFixture } from './helpers/visit-recorder';
import { authCookie, contextFor, jsonRequest, spotlightSend, sseStream, testEnv } from './helpers/index-harness';
import { buildSpotlightPlan } from '@bickr/shared/social';
import { kvKeys } from '@bickr/shared/storage';
import type { ForumDocument, SpotlightSendResult } from '@bickr/shared/model';

/**
 * A Spotlight stays owed until a visit reads its injection. The stored queue
 * entry is the one record of that. A D1 overload, a failure or a restart
 * before the read must leave the entry for the next completed visit.
 */

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;

function internalPost(path: string, body: unknown): Request {
	return internalRequest('POST', path, body);
}

function internalRequest(method: string, path: string, body?: unknown): Request {
	const headers = new Headers({ 'content-type': 'application/json', 'x-bickr-scheduler': '1' });
	addInternalServiceAuthHeader(headers, 'test-internal-service-secret');
	return new Request(internalServiceUrl(path), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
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

async function spotlightFixture(name: string, text: 'minimal' | 'planned' = 'minimal') {
	const fixture = await visitFixture(name);
	const botId = fixture.participant.id;
	const stub = namespace.get(namespace.idFromName(botId));
	const spotlightId = `spt_${name}_${botId}`;
	const context = {
		kind: 'spotlight_context', world: { id: fixture.forum.worldId, handle: 'w/queue' },
		forum: { id: fixture.forum.id, handle: fixture.forum.handle }, targetType: 'threads',
		threads: [{ id: fixture.thread.id, threadId: fixture.thread.id, title: 'Queued', rootCommentId: fixture.thread.rootCommentId }], content: [],
	};
	// A planned Spotlight carries real forum content, so its setup looks up the
	// authors' profiles in D1 before it reads the injection.
	const injectedText = text === 'minimal' ? JSON.stringify(context) : await (async () => {
		const forum = await testEnv.BICKR_KV.get<ForumDocument>(kvKeys.forum(fixture.forum.id), { type: 'json' });
		const plan = await buildSpotlightPlan(testEnv.BICKR_KV, testEnv.BICKR_D1, fixture.ownerId, forum!, { botIds: [botId], targetType: 'threads', threadIds: [fixture.thread.id] });
		expect(plan.drafts[0]?.content.length).toBeGreaterThan(0);
		return plan.drafts[0]!.injectedText;
	})();
	const injected = await (await stub.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/inject`, {
		text: injectedText, kind: 'spotlight', sourceId: spotlightId, spotlightId,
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

	it('keeps a queued Spotlight when D1 refuses a real profile lookup during its setup', async () => {
		const { botId, stub, spotlightId, injectionId } = await spotlightFixture('setup-real', 'planned');
		await stub.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId, deferred: true }));
		const provider = stubProvider({ current: 'log_off' });
		// After the claim, D1 refuses the first read while the injection is unread,
		// on every retry. That read is the profile lookup for the forum content.
		let claimed = false;
		let refused: string | undefined;
		let attempts = 0;
		await runInDurableObject(stub, async (instance, stored) => {
			const runtime = instance as unknown as LocalRuntime & { env: { BICKR_D1: D1Database } & Record<string, unknown> };
			const original = runtime.env;
			const intercepted = interceptD1(original.BICKR_D1, sqls => {
				if (isClaim(sqls)) { claimed = true; return; }
				if (!claimed || storedVisitState(stored, injectionId).consumedAt !== null) return;
				const read = sqls.find(sql => /^\s*SELECT\b/i.test(sql));
				if (!read || (refused !== undefined && read !== refused)) return;
				refused = read;
				attempts += 1;
				throw new Error(d1OverloadMessage);
			});
			runtime.env = { ...original, BICKR_D1: withD1OverloadBoundary(intercepted, { sleep: async () => {}, random: () => 0 }) };
			try {
				runtime.startQueuedSpotlightTick(botId);
				await vi.waitFor(() => {
					const state = storedVisitState(stored, injectionId);
					expect(state.journal).toBeNull();
					expect(state.visits.at(-1)).toEqual({ trigger: 'spotlight', end: 'tick_failed' });
				}, { timeout: 10_000 });
			} finally {
				runtime.env = original;
			}
		});
		expect(refused).toMatch(/bots_index|profile/i);
		expect(attempts).toBeGreaterThan(1);
		expect(provider).not.toHaveBeenCalled();
		const failed = await visitState(stub, injectionId);
		expect(failed.consumedAt).toBeNull();
		expect(failed.queued).toContain(injectionId);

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

/** Restart the object: flush storage, then abort the instance as a deploy or the transition deadline does. */
async function restart(stub: DurableObjectStub): Promise<void> {
	await runInDurableObject(stub, async (_instance, state) => {
		await state.storage.sync();
		state.abort('test restart');
	}).catch(() => {});
}

describe('a Spotlight across a restart', () => {
	it('keeps a queued Spotlight when the object restarts during admission', async () => {
		const { botId, stub, spotlightId, injectionId } = await spotlightFixture('rs-queued');
		await stub.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId, deferred: true }));
		const entered = Promise.withResolvers<void>();
		const held = runInDurableObject(stub, async (instance, state) => {
			// Admission waits on the participant's settings, as on a slow D1 read.
			const runtime = instance as unknown as LocalRuntime & { botWithEffectivePostingSettings(bot: unknown): Promise<unknown> };
			runtime.botWithEffectivePostingSettings = async () => { entered.resolve(); return new Promise(resolve => setTimeout(resolve, 120_000)); };
			runtime.startQueuedSpotlightTick(botId);
			await entered.promise;
			expect(storedVisitState(state, injectionId).queued).toContain(injectionId);
		});
		await held;
		await restart(stub);
		// The old stub belongs to the aborted instance.
		const fresh = namespace.get(namespace.idFromName(botId));

		const restarted = await visitState(fresh, injectionId);
		expect(restarted.queued).toContain(injectionId);
		expect(restarted.journal).toBeNull();
		expect(restarted.consumedAt).toBeNull();
		stubProvider({ current: 'log_off' });
		const after = await completeOrdinaryVisit(botId, fresh, injectionId);
		expect(after.queued).toBeNull();
		expect(after.visits.filter(visit => visit.trigger === 'spotlight')).toEqual([{ trigger: 'spotlight', end: 'tick_completed' }]);
	}, 60_000);

	it('keeps a direct Spotlight when the object restarts after the route answered started', async () => {
		const { botId, stub, spotlightId, injectionId } = await spotlightFixture('rs-direct');
		stubProvider({ current: 'log_off' });
		const entered = Promise.withResolvers<void>();
		const held = runInDurableObject(stub, async (instance, state) => {
			// Setup waits before it reads the injection into history.
			const runtime = instance as unknown as LocalRuntime & { readCommentTreeTokenBudget(bot: unknown): Promise<number> };
			runtime.readCommentTreeTokenBudget = async () => { entered.resolve(); return new Promise(resolve => setTimeout(resolve, 120_000)); };
			const response = await runtime.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId, background: true }));
			expect(((await response.json()) as { data: { run: { status: string } } }).data.run.status).toBe('started');
			await entered.promise;
			expect(storedVisitState(state, injectionId).queued).toContain(injectionId);
		});
		await held;
		await restart(stub);
		// The old stub belongs to the aborted instance.
		const fresh = namespace.get(namespace.idFromName(botId));

		const restarted = await visitState(fresh, injectionId);
		expect(restarted.journal).toMatchObject({ kind: 'active', trigger: 'spotlight' });
		expect(restarted.queued).toContain(injectionId);
		const stopped = await fresh.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/stop`, {}));
		expect(stopped.status).toBe(200);
		expect((await visitState(fresh, injectionId)).journal).toBeNull();

		const after = await completeOrdinaryVisit(botId, fresh, injectionId);
		expect(after.queued).toBeNull();
		expect(after.visits.filter(visit => visit.trigger === 'spotlight' && visit.end === 'tick_completed')).toHaveLength(1);
	}, 60_000);

	it('runs one Spotlight when the owner sends it again during its setup', async () => {
		const { botId, stub, spotlightId, injectionId } = await spotlightFixture('repeat');
		stubProvider({ current: 'log_off' });
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as LocalRuntime & { readCommentTreeTokenBudget(bot: unknown): Promise<number> };
			const budget = runtime.readCommentTreeTokenBudget.bind(runtime);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			runtime.readCommentTreeTokenBudget = async (bot) => { entered.resolve(); await release.promise; return budget(bot); };
			const send = () => runtime.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId, background: true }))
				.then(async response => ((await response.json()) as { data: { run: { status: string } } }).data.run.status);
			expect(await send()).toBe('started');
			await entered.promise;
			expect(await send()).toBe('queued');
			release.resolve();
			await vi.waitFor(() => {
				const current = storedVisitState(state, injectionId);
				expect(current.journal).toBeNull();
				expect(current.consumedAt).not.toBeNull();
			}, { timeout: 10_000 });
			// Let a drain after the visit run, if one started.
			await new Promise(resolve => setTimeout(resolve, 200));
			const current = storedVisitState(state, injectionId);
			expect(current.queued).toBeNull();
			expect(current.journal).toBeNull();
			expect(current.visits.filter(visit => visit.trigger === 'spotlight')).toEqual([{ trigger: 'spotlight', end: 'tick_completed' }]);
		});
	}, 30_000);

	it.each(['history erase', 'storage clear'] as const)('leaves no queued Spotlight after %s', async (operation) => {
		const { botId, stub, spotlightId, injectionId } = await spotlightFixture(operation === 'history erase' ? 'erase' : 'clear');
		await stub.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId, deferred: true }));
		expect((await visitState(stub, injectionId)).queued).toContain(injectionId);
		const response = await stub.fetch(internalRequest('DELETE', `/bots/${encodeURIComponent(botId)}/${operation === 'history erase' ? 'events' : 'storage'}`));
		expect(response.status).toBe(200);
		await runInDurableObject(stub, async (instance, state) => {
			expect(state.storage.sql.exec("SELECT COUNT(*) AS count FROM runtime_state WHERE key = 'pending_spotlight_ticks'").one()).toEqual({ count: 0 });
			// A later drain has nothing to start.
			(instance as unknown as LocalRuntime).startQueuedSpotlightTick(botId);
			expect(state.storage.sql.exec("SELECT COUNT(*) AS count FROM events WHERE type = 'tick_started'").one()).toEqual({ count: 0 });
		});
	});
});

/**
 * The owner sends a Spotlight through the production send route. The route
 * reaches this participant's real runtime object through `answer`, which can
 * change how one tick request is served.
 */
async function sendThroughRoute(
	fixture: { cookie: string; forumHandle: string; threadId: string; botId: string; spotlightId: string },
	answer: (request: Request) => Promise<Response>,
): Promise<SpotlightSendResult> {
	const runtime = { fetch: async (request: Request) => new URL(request.url).pathname.endsWith('/tick') ? answer(request) : namespace.get(namespace.idFromName(fixture.botId)).fetch(request) } as unknown as Fetcher;
	const response = await spotlightSend(contextFor<typeof spotlightSend>(
		jsonRequest(`http://example.com/api/worlds/patch-notes/forums/${fixture.forumHandle}/spotlight/send`, 'POST',
			{ targetType: 'threads', threadIds: [fixture.threadId], botIds: [fixture.botId], spotlightId: fixture.spotlightId }, fixture.cookie),
		{ worldHandle: 'patch-notes', forumHandle: fixture.forumHandle },
		{ AGENT_RUNTIME: runtime },
	));
	expect(response.status).toBe(200);
	return ((await response.json()) as { data: SpotlightSendResult }).data;
}

async function routeFixture(name: string) {
	// The sign-in comes first: the fixture then moves the owner to the
	// inference graph, and a later sign-in in this test cannot update it.
	const cookie = await authCookie();
	const fixture = await visitFixture(name);
	const botId = fixture.participant.id;
	return {
		botId,
		stub: namespace.get(namespace.idFromName(botId)),
		route: { cookie, forumHandle: fixture.forum.handle, threadId: fixture.thread.id, botId, spotlightId: `spt_${crypto.randomUUID()}` },
	};
}

/**
 * A request body is an I/O object of the context that made it, so a request
 * served inside the object is built again there from plain values.
 */
async function portable(request: Request): Promise<() => Request> {
	const body = await request.text();
	const headers = [...request.headers.entries()];
	return () => new Request(request.url, { method: request.method, headers, body });
}

/** Serve one tick request with a D1 binding that counts the run claims. */
async function countingClaims(stub: DurableObjectStub, request: Request, claims: { count: number }): Promise<Response> {
	const local = await portable(request);
	return runInDurableObject(stub, async (instance) => {
		const runtime = instance as unknown as LocalRuntime & { env: { BICKR_D1: D1Database } & Record<string, unknown> };
		const original = runtime.env;
		runtime.env = { ...original, BICKR_D1: interceptD1(original.BICKR_D1, sqls => { if (isClaim(sqls)) claims.count += 1; }) };
		try { return await runtime.fetch(local()); } finally { runtime.env = original; }
	});
}

async function deliveryStatus(spotlightId: string, botId: string) {
	return (await testEnv.BICKR_D1.prepare('SELECT status FROM spotlight_deliveries WHERE spotlight_id = ? AND bot_id = ?')
		.bind(spotlightId, botId).first<{ status: string }>())?.status;
}

describe('a Spotlight that a visit already read', () => {
	it('answers an owner retry after the queue delivered it, with no claim and no second visit', async () => {
		const { botId, stub, route } = await routeFixture('retry-drained');
		stubProvider({ current: 'log_off' });

		// The first send: D1 refuses the claim, so the route reports a failure
		// and the stored queue entry keeps the Spotlight owed.
		const first = await sendThroughRoute(route, async (request) => {
			const local = await portable(request);
			let answer: { status: number; body: string } | undefined;
			await withRefusals(stub, isClaim, async (runtime) => {
				const response = await runtime.fetch(local());
				answer = { status: response.status, body: await response.text() };
			});
			return new Response(answer!.body, { status: answer!.status, headers: { 'content-type': 'application/json' } });
		});
		expect(first.deliveries).toEqual([expect.objectContaining({ status: 'injected_tick_failed', botId })]);
		const injectionId = (first.deliveries[0] as { injectionId: string }).injectionId;
		expect((await visitState(stub, injectionId)).queued).toContain(injectionId);

		// A scheduled visit completes and drains the Spotlight.
		const drained = await completeOrdinaryVisit(botId, stub, injectionId);
		expect(drained.queued).toBeNull();

		// The owner retries the same Spotlight. The runtime answers from the
		// stored injection: no claim, no queue entry, no visit.
		const claims = { count: 0 };
		const retry = await sendThroughRoute(route, request => countingClaims(stub, request, claims));
		expect(retry.deliveries).toEqual([{ status: 'already_read', botId, injectionId }]);
		expect(claims.count).toBe(0);
		await expect(deliveryStatus(route.spotlightId, botId)).resolves.toBe('already_read');
		const after = await visitState(stub, injectionId);
		expect(after.queued).toBeNull();
		expect(after.journal).toBeNull();
		expect(after.visits.filter(visit => visit.trigger === 'spotlight')).toEqual([{ trigger: 'spotlight', end: 'tick_completed' }]);

		// The deferred route gives the same answer and writes no entry either.
		const deferred = await stub.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId: route.spotlightId, deferred: true }));
		expect(((await deferred.json()) as { data: { run: unknown } }).data.run).toEqual({ runId: 'already_read', status: 'already_read' });
		expect((await visitState(stub, injectionId)).queued).toBeNull();

		// Admission and the busy path decide the same way when they are reached
		// directly, as a retry that passed the route's decision just before a
		// visit read the injection would reach them.
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as LocalRuntime & {
				env: { BICKR_D1: D1Database } & Record<string, unknown>;
				admitTick(botId: string, trigger: string, options: Record<string, unknown>): Promise<unknown>;
				busyTickResult(current: { activeRunId?: string }, trigger: string, options: Record<string, unknown>): unknown;
			};
			const options = { mode: 'spotlight', injectionIds: [injectionId], spotlightId: route.spotlightId };
			const original = runtime.env;
			const sqls: string[] = [];
			runtime.env = { ...original, BICKR_D1: interceptD1(original.BICKR_D1, batch => { sqls.push(...batch); }) };
			try {
				await expect(runtime.admitTick(botId, 'spotlight', options)).resolves.toEqual({ admitted: false, result: { runId: 'already_read', status: 'already_read' } });
			} finally { runtime.env = original; }
			// No D1 statement at all, and so no claim.
			expect(sqls).toEqual([]);
			expect(runtime.busyTickResult({ activeRunId: 'run-busy' }, 'spotlight', options)).toEqual({ runId: 'already_read', status: 'already_read' });
			expect(storedVisitState(state, injectionId).queued).toBeNull();
		});

		// A later send of the same Spotlight skips the participant as delivered.
		const again = await sendThroughRoute(route, async () => { throw new Error('A delivered Spotlight must not reach the runtime.'); });
		expect(again.deliveries).toEqual([{ status: 'already_delivered', botId }]);
	}, 30_000);

	it('answers a retry after a lost answer to a start that succeeded, with no second visit', async () => {
		const { botId, stub, route } = await routeFixture('retry-lost');
		stubProvider({ current: 'log_off' });

		// The visit starts and completes, but its answer never reaches the sender.
		let injectionId = '';
		const first = await sendThroughRoute(route, async (request) => {
			const body = (await request.clone().json()) as { injectionIds: string[] };
			injectionId = body.injectionIds[0]!;
			const response = await stub.fetch(request);
			expect(((await response.json()) as { data: { run: { status: string } } }).data.run.status).toBe('started');
			await vi.waitFor(async () => {
				const state = await visitState(stub, injectionId);
				expect(state.consumedAt).not.toBeNull();
				expect(state.journal).toBeNull();
			}, { timeout: 10_000 });
			throw new Error('The answer was lost.');
		});
		expect(first.deliveries).toEqual([expect.objectContaining({ status: 'injected_tick_failed', botId, injectionId })]);

		const claims = { count: 0 };
		const retry = await sendThroughRoute(route, request => countingClaims(stub, request, claims));
		expect(retry.deliveries).toEqual([{ status: 'already_read', botId, injectionId }]);
		expect(claims.count).toBe(0);
		const after = await visitState(stub, injectionId);
		expect(after.queued).toBeNull();
		expect(after.visits.filter(visit => visit.trigger === 'spotlight')).toEqual([{ trigger: 'spotlight', end: 'tick_completed' }]);
	}, 30_000);
});
