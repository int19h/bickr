import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addInternalServiceAuthHeader, internalServiceUrl } from '@bickr/shared/internal-service';
import { withD1OverloadBoundary } from '@bickr/shared/d1-boundary';
import { D1OverloadError } from '@bickr/shared/d1-errors';
import { RunLiveness } from '../workers/agent-runtime/src/runtime/run-liveness';
import { RuntimeInjectionStore } from '../workers/agent-runtime/src/runtime/injections';
import { d1OverloadMessage, interceptD1, visitFixture } from './helpers/visit-recorder';
import { authCookie, authCookieFor, contextFor, createBotForTest, createCommentForTest, deleteCommentRoute, jsonRequest, patchBot, spotlightSend, sseStream, testEnv } from './helpers/index-harness';
import { buildSpotlightPlan } from '@bickr/shared/social';
import { kvKeys } from '@bickr/shared/storage';
import { spotlightDeliverySucceeded, type ForumDocument, type SpotlightSendResult } from '@bickr/shared/model';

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

/**
 * Count the run claims that changed their row, from each D1 batch result.
 * `restore` puts the object's own binding back.
 */
function countSuccessfulClaims(runtime: { env: { BICKR_D1: D1Database } & Record<string, unknown> }) {
	const original = runtime.env;
	const counter = { count: 0, restore: () => { runtime.env = original; } };
	const db = original.BICKR_D1;
	// Each wrapped statement maps to its SQL and to the native statement that
	// the binding's batch takes.
	const sqlOf = new WeakMap<object, string>();
	const nativeOf = new WeakMap<object, D1PreparedStatement>();
	const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
		const wrapped = new Proxy(statement, {
			get(target, property) {
				if (property === 'bind') return (...values: unknown[]) => wrap(target.bind(...values), sql);
				const value = Reflect.get(target, property, target) as unknown;
				return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
			},
		});
		sqlOf.set(wrapped, sql);
		nativeOf.set(wrapped, statement);
		return wrapped;
	};
	const prepare = (sql: string) => wrap(db.prepare(sql), sql);
	const batch = async (statements: D1PreparedStatement[]) => {
		const results = await db.batch(statements.map(statement => nativeOf.get(statement) ?? statement));
		statements.forEach((statement, index) => {
			if (isClaim([sqlOf.get(statement) ?? '']) && results[index]?.meta?.changes === 1) counter.count += 1;
		});
		return results;
	};
	runtime.env = { ...original, BICKR_D1: new Proxy(db, {
		get(target, property) {
			if (property === 'prepare') return prepare;
			if (property === 'batch') return batch;
			const value = Reflect.get(target, property, target) as unknown;
			return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
		},
	}) };
	return counter;
}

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

	it('claims one Spotlight visit when a direct retry enters admission as the ordinary visit ahead of it completes', async () => {
		const { botId, stub, spotlightId, injectionId } = await spotlightFixture('overlap', 'planned');
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = false;
		// The ordinary visit's first provider call waits. Every later call logs off.
		vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
			const request = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean };
			if (request.stream !== true) return Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
			if (!held) {
				held = true;
				entered.resolve();
				await release.promise;
			}
			return logOffStream();
		}));
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as LocalRuntime;
			const tick = (body: Record<string, unknown>) => runtime.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, body))
				.then(async response => ((await response.json()) as { data: { run: { status: string; spotlightDelivery?: unknown } } }).data.run);
			const spotlight = { mode: 'spotlight', injectionIds: [injectionId], spotlightId, background: true };
			expect((await tick({ background: true })).status).toBe('started');
			await entered.promise;
			// From here on, every run claim is a Spotlight claim: the ordinary
			// visit already holds its claim.
			const claims = countSuccessfulClaims(runtime as unknown as { env: { BICKR_D1: D1Database } });
			const acknowledged = vi.spyOn(RuntimeInjectionStore.prototype, 'acknowledge');
			// The direct send waits behind the ordinary visit.
			expect((await tick(spotlight)).status).toBe('queued');
			expect(queueEntriesFor(storedVisitState(state, injectionId).queued, injectionId)).toBe(1);

			// Completion drains the queue while the owner's retry enters admission.
			release.resolve();
			const retry = await tick(spotlight);
			expect(['started', 'queued', 'completed']).toContain(retry.status);
			await vi.waitFor(() => {
				const current = storedVisitState(state, injectionId);
				expect(current.journal).toBeNull();
				expect(current.consumedAt).not.toBeNull();
				expect(current.visits.filter(visit => visit.trigger === 'spotlight').every(visit => visit.end !== '')).toBe(true);
			}, { timeout: 10_000 });
			// Let a drain after the visit run, if one started.
			await new Promise(resolve => setTimeout(resolve, 200));
			const current = storedVisitState(state, injectionId);
			expect(current.queued).toBeNull();
			expect(current.journal).toBeNull();
			// One Spotlight claim succeeded, and its visit wrote the one history input.
			const spotlightVisits = current.visits.filter(visit => visit.trigger === 'spotlight');
			expect(spotlightVisits).toEqual([{ trigger: 'spotlight', end: 'tick_completed' }]);
			// The D1 claim changed its row once, and the history transaction
			// acknowledged this injection once.
			expect(claims.count).toBe(1);
			claims.restore();
			const committed = acknowledged.mock.calls.filter((call, index) =>
				acknowledged.mock.results[index]?.type === 'return' && call[0].some(injection => injection.id === injectionId));
			expect(committed).toHaveLength(1);
			const snapshot = JSON.parse(state.storage.sql.exec<{ text: string }>('SELECT text FROM injections WHERE id = ?', injectionId).one().text) as { threads: { id: string }[] };
			const inputRuns = state.storage.sql.exec<{ runId: string }>(
				"SELECT DISTINCT run_id AS runId FROM loop_messages WHERE origin = 'synthetic_context' AND message_json LIKE '%' || ? || '%'",
				snapshot.threads[0]!.id,
			).toArray();
			expect(inputRuns).toHaveLength(1);
		});
	}, 60_000);

	it('publishes no second input when the object restarts after the history commit', async () => {
		const { botId, stub, spotlightId, injectionId } = await spotlightFixture('rs-after-read');
		const entered = Promise.withResolvers<void>();
		// The provider call comes after the transaction that reads the injection
		// into history. It never answers here.
		vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
			const request = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean };
			if (request.stream !== true) return Response.json({ usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
			entered.resolve();
			return new Promise<Response>(() => {});
		}));
		await runInDurableObject(stub, async (instance, state) => {
			const response = await (instance as unknown as LocalRuntime).fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId, background: true }));
			expect(((await response.json()) as { data: { run: { status: string } } }).data.run.status).toBe('started');
			await entered.promise;
			const current = storedVisitState(state, injectionId);
			expect(current.consumedAt).not.toBeNull();
			expect(current.queued).toBeNull();
		});
		await restart(stub);
		const fresh = namespace.get(namespace.idFromName(botId));
		expect((await fresh.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/stop`, {}))).status).toBe(200);

		// The read stays read: a retry asks for no visit, and no entry returns.
		const retry = await fresh.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId, background: true }));
		expect(((await retry.json()) as { data: { run: unknown } }).data.run).toEqual({ status: 'completed', spotlightDelivery: { kind: 'already_read' } });
		const after = await visitState(fresh, injectionId);
		expect(after.queued).toBeNull();
		expect(after.journal).toBeNull();
		expect(after.visits.filter(visit => visit.trigger === 'spotlight')).toHaveLength(1);
	}, 60_000);

	it('ends a visit whose Spotlight expired during setup, without reinjection or another drain', async () => {
		const { botId, stub, spotlightId, injectionId } = await spotlightFixture('expire-setup');
		const provider = stubProvider({ current: 'log_off' });
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as LocalRuntime & { readCommentTreeTokenBudget(bot: unknown): Promise<number> };
			const budget = runtime.readCommentTreeTokenBudget.bind(runtime);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			runtime.readCommentTreeTokenBudget = async (bot) => { entered.resolve(); await release.promise; return budget(bot); };
			const response = await runtime.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId, background: true }));
			expect(((await response.json()) as { data: { run: { status: string } } }).data.run.status).toBe('started');
			await entered.promise;
			// Retention removes the injection and its queue entry while setup waits.
			state.storage.sql.exec('DELETE FROM injections WHERE id = ?', injectionId);
			state.storage.sql.exec("DELETE FROM runtime_state WHERE key = 'pending_spotlight_ticks'");
			release.resolve();
			await vi.waitFor(() => expect(new RunLiveness(state.storage).read()).toBeNull(), { timeout: 10_000 });
			// Let a drain after the visit run, if one started.
			await new Promise(resolve => setTimeout(resolve, 200));
			expect(state.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM injections').one().count).toBe(0);
			expect(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM runtime_state WHERE key = 'pending_spotlight_ticks'").one().count).toBe(0);
			expect(state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM events WHERE type = 'tick_started'").one().count).toBe(1);
		});
		expect(provider).not.toHaveBeenCalled();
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

type SpotlightRouteFixture = { cookie: string; forumHandle: string; threadId: string; botId: string; spotlightId: string };

/**
 * The owner sends a Spotlight through the production send route. The route
 * reaches each participant's real runtime object, and `answer` can change how
 * one tick request is served. `selection` replaces the default selection: the
 * fixture thread for the fixture participant.
 */
async function sendThroughRoute(
	fixture: SpotlightRouteFixture,
	answer: (request: Request) => Promise<Response>,
	selection: Record<string, unknown> = { targetType: 'threads', threadIds: [fixture.threadId], botIds: [fixture.botId] },
): Promise<SpotlightSendResult> {
	const requests: string[] = [];
	const runtime = { fetch: async (request: Request) => {
		const path = new URL(request.url).pathname;
		requests.push(`${request.method} ${path}`);
		const botId = decodeURIComponent(path.split('/')[2] ?? '');
		return path.endsWith('/tick') ? answer(request) : namespace.get(namespace.idFromName(botId)).fetch(request);
	} } as unknown as Fetcher;
	const response = await spotlightSend(contextFor<typeof spotlightSend>(
		jsonRequest(`http://example.com/api/worlds/patch-notes/forums/${fixture.forumHandle}/spotlight/send`, 'POST',
			{ ...selection, spotlightId: fixture.spotlightId }, fixture.cookie),
		{ worldHandle: 'patch-notes', forumHandle: fixture.forumHandle },
		{ AGENT_RUNTIME: runtime },
	));
	expect(response.status).toBe(200);
	lastRouteRequests = requests;
	return ((await response.json()) as { data: SpotlightSendResult }).data;
}

/** The runtime requests of the last `sendThroughRoute`, as `METHOD path`. */
let lastRouteRequests: string[] = [];

async function routeFixture(name: string) {
	// The sign-in comes first: the fixture then moves the owner to the
	// inference graph, and a later sign-in in this test cannot update it.
	const cookie = await authCookie();
	const fixture = await visitFixture(name);
	const botId = fixture.participant.id;
	return {
		botId,
		fixture,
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
async function countingClaims(stub: DurableObjectStub, request: Request, claims: { count: number }, wire?: (answer: WireAnswer) => void): Promise<Response> {
	const local = await portable(request);
	const answer = await runInDurableObject(stub, async (instance) => {
		const runtime = instance as unknown as LocalRuntime & { env: { BICKR_D1: D1Database } & Record<string, unknown> };
		const original = runtime.env;
		runtime.env = { ...original, BICKR_D1: interceptD1(original.BICKR_D1, sqls => { if (isClaim(sqls)) claims.count += 1; }) };
		try {
			const response = await runtime.fetch(local());
			return { status: response.status, body: await response.text() };
		} finally { runtime.env = original; }
	});
	wire?.({ status: answer.status, body: JSON.parse(answer.body) });
	return new Response(answer.body, { status: answer.status, headers: { 'content-type': 'application/json' } });
}

/** Serve one tick request while D1 refuses every run claim. */
async function refusingClaims(stub: DurableObjectStub, request: Request): Promise<Response> {
	return refusing(stub, request, isClaim);
}

/** What the runtime answered to one tick request: the HTTP status and the JSON body. */
type WireAnswer = { status: number; body: unknown };

/**
 * Serve one tick request while D1 refuses the statements that `refuse`
 * selects. `wire` receives the runtime's own answer, before the sender reads it.
 */
async function refusing(stub: DurableObjectStub, request: Request, refuse: (sqls: string[]) => boolean, wire?: (answer: WireAnswer) => void): Promise<Response> {
	const local = await portable(request);
	let answer: { status: number; body: string } | undefined;
	await withRefusals(stub, refuse, async (runtime) => {
		const response = await runtime.fetch(local());
		answer = { status: response.status, body: await response.text() };
	});
	wire?.({ status: answer!.status, body: JSON.parse(answer!.body) });
	return new Response(answer!.body, { status: answer!.status, headers: { 'content-type': 'application/json' } });
}

/** The queue entries that owe a visit to `injectionId`. */
function queueEntriesFor(queued: string | null, injectionId: string): number {
	if (!queued) return 0;
	return ((JSON.parse(queued) as { entries: { injectionId: string }[] }).entries).filter(entry => entry.injectionId === injectionId).length;
}

/** Lose the answer after the runtime served the tick request. */
async function losingAnswer(serve: Promise<Response>): Promise<Response> {
	await serve;
	throw new Error('The answer was lost.');
}

const unexpectedTick = async (): Promise<Response> => { throw new Error('This retry must not ask for a visit.'); };

async function deliveryStatus(spotlightId: string, botId: string) {
	return (await testEnv.BICKR_D1.prepare('SELECT status FROM spotlight_deliveries WHERE spotlight_id = ? AND bot_id = ?')
		.bind(spotlightId, botId).first<{ status: string }>())?.status;
}

async function seenRows(botId: string) {
	return (await testEnv.BICKR_D1.prepare('SELECT object_type, object_id, first_seen_at, last_seen_at FROM bot_seen_content WHERE bot_id = ? ORDER BY object_type, object_id')
		.bind(botId).all()).results;
}

async function setPaused(cookie: string, botId: string, paused: boolean) {
	const response = await patchBot(contextFor<typeof patchBot>(
		jsonRequest(`http://example.com/api/me/bots/${botId}`, 'PATCH', { tickSettings: { enabled: !paused } }, cookie),
		{ botId },
	));
	expect(response.status).toBe(200);
}

async function botEnabled(botId: string) {
	return (await testEnv.BICKR_D1.prepare('SELECT enabled FROM bot_runtime_index WHERE bot_id = ?').bind(botId).first<{ enabled: number }>())?.enabled;
}

async function leaseOf(botId: string) {
	return testEnv.BICKR_D1.prepare('SELECT enabled, status, active_run_id AS activeRunId, lease_expires_at AS leaseExpiresAt FROM bot_runtime_index WHERE bot_id = ?')
		.bind(botId).first<{ enabled: number; status: string; activeRunId: string | null; leaseExpiresAt: string | null }>();
}

async function storedInjections(stub: DurableObjectStub) {
	return runInDurableObject(stub, async (_instance, state) => ({
		injections: state.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM injections').one().count,
		chunks: state.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM injection_text_chunks').one().count,
		queue: state.storage.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM runtime_state WHERE key = 'pending_spotlight_ticks'").one().count,
		loopMessages: state.storage.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM loop_messages').one().count,
	}));
}

async function eraseHistory(stub: DurableObjectStub, botId: string) {
	const response = await stub.fetch(internalRequest('DELETE', `/bots/${encodeURIComponent(botId)}/events`));
	expect(response.status).toBe(200);
}

describe('a Spotlight that a visit already read', () => {
	it('hands a refused direct claim to the queue, and answers a later retry as delivered', async () => {
		const { botId, stub, route } = await routeFixture('retry-drained');
		stubProvider({ current: 'log_off' });

		// The first send: D1 refuses the claim. The runtime still holds the queue
		// entry, so it owns the next attempt, and the owner has nothing to resend.
		const first = await sendThroughRoute(route, request => refusingClaims(stub, request));
		expect(first.deliveries).toEqual([expect.objectContaining({ status: 'tick_pending', botId, reason: 'retry_after_busy' })]);
		expect(first.deliveries.every(spotlightDeliverySucceeded)).toBe(true);
		await expect(deliveryStatus(route.spotlightId, botId)).resolves.toBe('tick_pending');
		const injectionId = (first.deliveries[0] as { injectionId: string }).injectionId;
		const refused = await visitState(stub, injectionId);
		expect(refused.queued).toContain(injectionId);
		// The refused claim keeps its failed event.
		expect(refused.visits.at(-1)?.end).toBe('tick_failed');

		// A scheduled visit completes and drains the Spotlight.
		const drained = await completeOrdinaryVisit(botId, stub, injectionId);
		expect(drained.queued).toBeNull();

		// The stored receipt is terminal, so a retry reaches no runtime at all.
		const again = await sendThroughRoute(route, unexpectedTick);
		expect(again.deliveries).toEqual([{ status: 'already_delivered', botId }]);
		expect(lastRouteRequests).toEqual([]);

		// The deferred route answers without a visit and writes no entry either.
		const deferred = await stub.fetch(internalPost(`/bots/${encodeURIComponent(botId)}/tick`, { mode: 'spotlight', injectionIds: [injectionId], spotlightId: route.spotlightId, deferred: true }));
		expect(((await deferred.json()) as { data: { run: unknown } }).data.run).toEqual({ status: 'completed', spotlightDelivery: { kind: 'already_read' } });
		expect((await visitState(stub, injectionId)).queued).toBeNull();

		// Admission and the busy path decide the same way when they are reached
		// directly, as a retry that passed the route's decision just before a
		// visit read the injection would reach them. The answer has no run ID.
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
				await expect(runtime.admitTick(botId, 'spotlight', options)).resolves.toEqual({ admitted: false, result: { kind: 'spotlight_no_visit', disposition: 'already_read' } });
			} finally { runtime.env = original; }
			// No D1 statement at all, and so no claim.
			expect(sqls).toEqual([]);
			expect(runtime.busyTickResult({ activeRunId: 'run-busy' }, 'spotlight', options)).toEqual({ kind: 'spotlight_no_visit', disposition: 'already_read' });
			expect(storedVisitState(state, injectionId).queued).toBeNull();
		});
		// The refused claim never started a visit, so one Spotlight visit ran.
		const after = await visitState(stub, injectionId);
		expect(after.visits.filter(visit => visit.trigger === 'spotlight')).toEqual([{ trigger: 'spotlight', end: 'tick_completed' }]);
	}, 30_000);

	it('asks the runtime after a lost handoff answer, and keeps a later pause in force', async () => {
		const { botId, stub, route } = await routeFixture('retry-handoff-lost');
		stubProvider({ current: 'log_off' });

		// D1 refuses the claim, and then the answer is lost. The sender keeps its
		// genuine `injected_tick_failed` receipt.
		let injectionId = '';
		const first = await sendThroughRoute(route, async (request) => {
			injectionId = ((await request.clone().json()) as { injectionIds: string[] }).injectionIds[0]!;
			return losingAnswer(refusingClaims(stub, request));
		});
		expect(first.deliveries).toEqual([expect.objectContaining({ status: 'injected_tick_failed', botId, injectionId })]);
		await expect(deliveryStatus(route.spotlightId, botId)).resolves.toBe('injected_tick_failed');
		const drained = await completeOrdinaryVisit(botId, stub, injectionId);
		expect(drained.queued).toBeNull();
		const seenBefore = await seenRows(botId);

		// The owner pauses the participant, then retries. The read receipt
		// answers without a visit, a seen write or a claim, and the pause stays.
		await setPaused(route.cookie, botId, true);
		const retry = await sendThroughRoute(route, unexpectedTick);
		expect(retry.deliveries).toEqual([{ status: 'already_delivered', botId }]);
		expect(lastRouteRequests).toEqual([`GET /bots/${botId}/spotlights/${route.spotlightId}/delivery`]);
		await expect(deliveryStatus(route.spotlightId, botId)).resolves.toBe('tick_started');
		await expect(seenRows(botId)).resolves.toEqual(seenBefore);
		await expect(botEnabled(botId)).resolves.toBe(0);
		const after = await visitState(stub, injectionId);
		expect(after.visits.filter(visit => visit.trigger === 'spotlight' && visit.end === 'tick_completed')).toHaveLength(1);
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

		const retry = await sendThroughRoute(route, unexpectedTick);
		expect(retry.deliveries).toEqual([{ status: 'already_delivered', botId }]);
		const after = await visitState(stub, injectionId);
		expect(after.queued).toBeNull();
		expect(after.visits.filter(visit => visit.trigger === 'spotlight')).toEqual([{ trigger: 'spotlight', end: 'tick_completed' }]);
	}, 30_000);
});

describe('a Spotlight across history erase', () => {
	// The owner decided that history erase forgets the Spotlights it removes.
	// A later send under the same Spotlight ID is new work.
	it.each(['after the read', 'before the read', 'before the read, with a restart'] as const)('delivers a retry again as new work when history erase came %s', async (when) => {
		const { botId, stub, route } = await routeFixture(`erase-${when.length}`);
		const provider = stubProvider({ current: 'log_off' });
		let injectionId = '';
		const first = await sendThroughRoute(route, async (request) => {
			injectionId = ((await request.clone().json()) as { injectionIds: string[] }).injectionIds[0]!;
			// Before the read, the answer is lost before the runtime sees the
			// request, so nothing reads the injection.
			if (when !== 'after the read') throw new Error('The answer was lost.');
			return losingAnswer(refusingClaims(stub, request));
		});
		expect(first.deliveries).toEqual([expect.objectContaining({ status: 'injected_tick_failed', botId })]);
		if (when === 'after the read') await completeOrdinaryVisit(botId, stub, injectionId);

		await eraseHistory(stub, botId);
		if (when.endsWith('restart')) await restart(stub);
		const current = namespace.get(namespace.idFromName(botId));
		// Erased chat, chunks and queue stay empty until the new send.
		await expect(storedInjections(current)).resolves.toEqual({ injections: 0, chunks: 0, queue: 0, loopMessages: 0 });
		const calls = provider.mock.calls.length;

		const claims = { count: 0 };
		const retry = await sendThroughRoute(route, request => countingClaims(current, request, claims));
		expect(retry.deliveries).toEqual([expect.objectContaining({ status: 'tick_started', botId })]);
		const renewed = (retry.deliveries[0] as { injectionId: string }).injectionId;
		expect(renewed).not.toBe(injectionId);
		expect(claims.count).toBe(1);
		await vi.waitFor(async () => {
			const state = await visitState(current, renewed);
			expect(state.consumedAt).not.toBeNull();
			expect(state.journal).toBeNull();
		}, { timeout: 10_000 });
		expect(provider.mock.calls.length).toBeGreaterThan(calls);
		await expect(deliveryStatus(route.spotlightId, botId)).resolves.toBe('tick_started');
	}, 60_000);
});

describe('a delivered Spotlight across history erase', () => {
	// The owner decided that an erase does not reopen a delivered Spotlight. A
	// terminal sender row answers a same-ID send without the runtime.
	it.each(['tick_started', 'tick_pending'] as const)('answers a %s target as delivered after history erase, with no runtime request', async (terminal) => {
		const { botId, stub, route } = await routeFixture(`erase-terminal-${terminal === 'tick_started' ? 'started' : 'pending'}`);
		stubProvider({ current: 'log_off' });
		let injectionId = '';
		const first = await sendThroughRoute(route, async (request) => {
			injectionId = ((await request.clone().json()) as { injectionIds: string[] }).injectionIds[0]!;
			return terminal === 'tick_started' ? stub.fetch(request) : refusingClaims(stub, request);
		});
		expect(first.deliveries).toEqual([expect.objectContaining({ status: terminal, botId, injectionId })]);
		await expect(deliveryStatus(route.spotlightId, botId)).resolves.toBe(terminal);
		if (terminal === 'tick_started') {
			await vi.waitFor(async () => {
				const state = await visitState(stub, injectionId);
				expect(state.consumedAt).not.toBeNull();
				expect(state.journal).toBeNull();
			}, { timeout: 10_000 });
		}

		await eraseHistory(stub, botId);
		await expect(storedInjections(stub)).resolves.toEqual({ injections: 0, chunks: 0, queue: 0, loopMessages: 0 });
		const claims = { count: 0 };
		const again = await sendThroughRoute(route, request => countingClaims(stub, request, claims));
		expect(again.deliveries).toEqual([{ status: 'already_delivered', botId }]);
		expect(lastRouteRequests).toEqual([]);
		expect(claims.count).toBe(0);
		await expect(deliveryStatus(route.spotlightId, botId)).resolves.toBe(terminal);
		await expect(storedInjections(stub)).resolves.toEqual({ injections: 0, chunks: 0, queue: 0, loopMessages: 0 });
	}, 60_000);

	it("refuses a stranger's participant whose only row under the Spotlight is terminal", async () => {
		const { botId, stub, route } = await routeFixture('terminal-stranger');
		stubProvider({ current: 'log_off' });
		await sendThroughRoute(route, request => stub.fetch(request));
		const strangerCookie = await authCookieFor({ subject: 'gh-terminal-stranger', login: 'terminal-stranger', displayName: 'Terminal Stranger' });
		const stranger = await createBotForTest(strangerCookie, 'terminal-stranger-bot', { enabled: true });
		// A terminal row for the stranger's participant under this owner's Spotlight.
		await testEnv.BICKR_D1.prepare(
			`INSERT INTO spotlight_deliveries (spotlight_id, user_id, bot_id, world_id, forum_id, thread_id, target_type, target_ids_json, focus_text, injected_text, status, error_message, created_at)
			 SELECT spotlight_id, user_id, ?, world_id, forum_id, thread_id, target_type, target_ids_json, focus_text, '', 'tick_started', NULL, created_at FROM spotlight_deliveries WHERE spotlight_id = ? AND bot_id = ?`,
		).bind(stranger.id, route.spotlightId, botId).run();

		const requests: string[] = [];
		const response = await spotlightSend(contextFor<typeof spotlightSend>(
			jsonRequest(`http://example.com/api/worlds/patch-notes/forums/${route.forumHandle}/spotlight/send`, 'POST',
				{ targetType: 'threads', threadIds: [route.threadId], botIds: [stranger.id], spotlightId: route.spotlightId }, route.cookie),
			{ worldHandle: 'patch-notes', forumHandle: route.forumHandle },
			{ AGENT_RUNTIME: { fetch: async (request: Request) => { requests.push(request.url); throw new Error('A refused request must not reach a runtime.'); } } as unknown as Fetcher },
		));
		expect(response.status).toBe(403);
		expect(requests).toEqual([]);
	}, 30_000);
});

describe('a Spotlight retry and changed forum content', () => {
	it('uses only the stored keys for an unread retry, and leaves new content unseen', async () => {
		const { botId, stub, route, fixture } = await routeFixture('content-unread');
		stubProvider({ current: 'log_off' });
		const first = await sendThroughRoute(route, async () => { throw new Error('The answer was lost.'); });
		expect(first.deliveries).toEqual([expect.objectContaining({ status: 'injected_tick_failed', botId })]);
		const writer = await createBotForTest(route.cookie, 'content-unread-writer');
		const late = await createCommentForTest(fixture.thread.id, writer.id, 'A comment after the snapshot.');

		const claims = { count: 0 };
		const retry = await sendThroughRoute(route, request => countingClaims(stub, request, claims));
		expect(retry.deliveries).toEqual([expect.objectContaining({ status: 'tick_started', botId })]);
		expect(lastRouteRequests.filter(request => request.endsWith('/inject'))).toEqual([]);
		const seen = await seenRows(botId);
		expect(seen.map(row => row.object_id)).not.toContain(late.id);

		// The later comment stays eligible: a fresh Spotlight for the same
		// participant includes it.
		const forum = await testEnv.BICKR_KV.get<ForumDocument>(kvKeys.forum(fixture.forum.id), { type: 'json' });
		const fresh = await buildSpotlightPlan(testEnv.BICKR_KV, testEnv.BICKR_D1, fixture.ownerId, forum!, { botIds: [botId], targetType: 'threads', threadIds: [fixture.thread.id] });
		expect(fresh.drafts.map(draft => draft.bot.id)).toEqual([botId]);
		expect(fresh.drafts[0]!.content.map(item => item.id)).toContain(late.id);
		expect(fresh.drafts[0]!.injectedText).toContain('A comment after the snapshot.');
	}, 30_000);

	it('keeps a read receipt when the selected comment is gone, and checks a fresh recipient as usual', async () => {
		const { botId, stub, route, fixture } = await routeFixture('content-deleted');
		stubProvider({ current: 'log_off' });
		const comment = fixture.comments[0]!;
		const selection = (botIds: string[]) => ({ targetType: 'comments', threadId: fixture.thread.id, commentIds: [comment.id], botIds });
		let injectionId = '';
		await sendThroughRoute(route, async (request) => {
			injectionId = ((await request.clone().json()) as { injectionIds: string[] }).injectionIds[0]!;
			return losingAnswer(refusingClaims(stub, request));
		}, selection([botId]));
		await completeOrdinaryVisit(botId, stub, injectionId);
		const seenBefore = await seenRows(botId);
		const recipient = await createBotForTest(route.cookie, 'content-deleted-recipient', { enabled: true });
		const removed = await deleteCommentRoute(contextFor<typeof deleteCommentRoute>(
			new Request(`http://example.com/api/worlds/patch-notes/forums/${fixture.forum.handle}/threads/${fixture.thread.id}/comments/${comment.id}`,
				{ method: 'DELETE', headers: { cookie: route.cookie } }),
			{ worldHandle: 'patch-notes', forumHandle: fixture.forum.handle, threadId: fixture.thread.id, commentId: comment.id },
		));
		expect(removed.status).toBe(200);

		const retry = await sendThroughRoute(route, unexpectedTick, selection([botId, recipient.id]));
		expect(retry.deliveries).toEqual([
			{ status: 'already_delivered', botId },
			expect.objectContaining({ status: 'not_injected', botId: recipient.id, cause: 'inject_error' }),
		]);
		expect(lastRouteRequests.filter(request => request.includes(recipient.id))).toEqual([]);
		await expect(seenRows(botId)).resolves.toEqual(seenBefore);

		// A participant the owner does not own fails the whole request, as before.
		const response = await spotlightSend(contextFor<typeof spotlightSend>(
			jsonRequest(`http://example.com/api/worlds/patch-notes/forums/${fixture.forum.handle}/spotlight/send`, 'POST',
				{ ...selection([botId, 'bot_unknown']), spotlightId: route.spotlightId }, route.cookie),
			{ worldHandle: 'patch-notes', forumHandle: fixture.forum.handle },
			{ AGENT_RUNTIME: { fetch: unexpectedTick } as unknown as Fetcher },
		));
		expect(response.status).toBe(403);
	}, 30_000);
});

describe('a Spotlight that admission could not start', () => {
	const isIndexRead = (sqls: string[]) => sqls.some(sql => sql.includes('admission_token AS admissionToken'));

	it('hands a Spotlight to the queue when D1 refuses a read before the claim', async () => {
		const { botId, stub, route } = await routeFixture('handoff-read');
		stubProvider({ current: 'log_off' });
		let injectionId = '';
		let refusals = 0;
		let claims = 0;
		let wire: WireAnswer | undefined;
		const first = await sendThroughRoute(route, async (request) => {
			injectionId = ((await request.clone().json()) as { injectionIds: string[] }).injectionIds[0]!;
			return refusing(stub, request, (sqls) => {
				if (isClaim(sqls)) claims += 1;
				if (!isIndexRead(sqls)) return false;
				refusals += 1;
				return true;
			}, answer => { wire = answer; });
		});
		// The runtime-index read failed every retry, and admission took no claim.
		expect(refusals).toBeGreaterThan(1);
		expect(claims).toBe(0);
		expect(wire).toEqual({ status: 200, body: { ok: true, data: { run: { runId: 'busy', status: 'queued', spotlightDelivery: { kind: 'queued_after_busy' } } } } });
		expect(first.deliveries).toEqual([{ status: 'tick_pending', botId, injectionId, reason: 'retry_after_busy' }]);
		expect(first.deliveries.every(spotlightDeliverySucceeded)).toBe(true);
		await expect(deliveryStatus(route.spotlightId, botId)).resolves.toBe('tick_pending');
		const refused = await visitState(stub, injectionId);
		expect(queueEntriesFor(refused.queued, injectionId)).toBe(1);
		expect(refused.consumedAt).toBeNull();
		expect(refused.journal).toBeNull();
		expect(refused.visits).toEqual([]);

		// After the refusal clears, the next completed visit reads it once.
		const after = await completeOrdinaryVisit(botId, stub, injectionId);
		expect(after.queued).toBeNull();
		expect(after.visits.filter(visit => visit.trigger === 'spotlight')).toEqual([{ trigger: 'spotlight', end: 'tick_completed' }]);
	}, 60_000);

	it('hands a Spotlight to the queue when D1 refuses the status read after a claim that lost a race with pause', async () => {
		const { botId, stub, route } = await routeFixture('handoff-postclaim');
		stubProvider({ current: 'log_off' });
		let injectionId = '';
		let claimCalls = 0;
		let refusedReads = 0;
		let wire: WireAnswer | undefined;
		const first = await sendThroughRoute(route, async (request) => {
			injectionId = ((await request.clone().json()) as { injectionIds: string[] }).injectionIds[0]!;
			const local = await portable(request);
			const answer = await runInDurableObject(stub, async (instance) => {
				const runtime = instance as unknown as LocalRuntime & { env: { BICKR_D1: D1Database } & Record<string, unknown> };
				const original = runtime.env;
				const intercepted = interceptD1(original.BICKR_D1, async (sqls) => {
					if (isClaim(sqls)) {
						// The owner pauses the participant just before the claim, so
						// the claim changes no row.
						claimCalls += 1;
						await original.BICKR_D1.prepare('UPDATE bot_runtime_index SET enabled = 0 WHERE bot_id = ?').bind(botId).run();
					} else if (claimCalls > 0 && isIndexRead(sqls)) {
						refusedReads += 1;
						throw new Error(d1OverloadMessage);
					}
				});
				runtime.env = { ...original, BICKR_D1: withD1OverloadBoundary(intercepted, { sleep: async () => {}, random: () => 0 }) };
				try {
					const response = await runtime.fetch(local());
					return { status: response.status, body: await response.text() };
				} finally { runtime.env = original; }
			});
			wire = { status: answer.status, body: JSON.parse(answer.body) };
			return new Response(answer.body, { status: answer.status, headers: { 'content-type': 'application/json' } });
		});
		expect(claimCalls).toBe(1);
		expect(refusedReads).toBeGreaterThan(1);
		expect(wire).toEqual({ status: 200, body: { ok: true, data: { run: { runId: 'busy', status: 'queued', spotlightDelivery: { kind: 'queued_after_busy' } } } } });
		expect(first.deliveries).toEqual([{ status: 'tick_pending', botId, injectionId, reason: 'retry_after_busy' }]);
		await expect(deliveryStatus(route.spotlightId, botId)).resolves.toBe('tick_pending');
		const held = await visitState(stub, injectionId);
		expect(queueEntriesFor(held.queued, injectionId)).toBe(1);
		expect(held.consumedAt).toBeNull();
		expect(held.journal).toBeNull();
		expect(held.visits).toEqual([]);
		await expect(leaseOf(botId)).resolves.toEqual({ enabled: 0, status: 'idle', activeRunId: null, leaseExpiresAt: null });

		// D1 recovers and the owner resumes the participant. The next completed
		// visit reads the Spotlight once.
		await setPaused(route.cookie, botId, false);
		const after = await completeOrdinaryVisit(botId, stub, injectionId);
		expect(after.queued).toBeNull();
		expect(after.visits.filter(visit => visit.trigger === 'spotlight')).toEqual([{ trigger: 'spotlight', end: 'tick_completed' }]);
	}, 60_000);

	// `queued`: the runtime queued the Spotlight, and its answer was lost.
	// `injected`: the tick request never reached the runtime, so the snapshot
	// is stored and unread with no entry.
	it.each(['queued', 'injected'] as const)('answers a paused participant that holds an unread %s Spotlight as awaiting resume', async (held) => {
		const { botId, stub, route } = await routeFixture(`handoff-paused-${held}`);
		stubProvider({ current: 'log_off' });
		let injectionId = '';
		const first = await sendThroughRoute(route, async (request) => {
			injectionId = ((await request.clone().json()) as { injectionIds: string[] }).injectionIds[0]!;
			if (held === 'injected') throw new Error('The request was lost.');
			return losingAnswer(refusingClaims(stub, request));
		});
		expect(first.deliveries).toEqual([expect.objectContaining({ status: 'injected_tick_failed', botId, injectionId })]);
		expect(queueEntriesFor((await visitState(stub, injectionId)).queued, injectionId)).toBe(held === 'queued' ? 1 : 0);

		await setPaused(route.cookie, botId, true);
		const claims = { count: 0 };
		let wire: WireAnswer | undefined;
		const retry = await sendThroughRoute(route, request => countingClaims(stub, request, claims, answer => { wire = answer; }));
		expect(wire).toEqual({ status: 200, body: { ok: true, data: { run: { runId: 'paused', status: 'queued', spotlightDelivery: { kind: 'queued_while_paused' } } } } });
		expect(retry.deliveries).toEqual([{ status: 'tick_pending', botId, injectionId, reason: 'awaiting_resume' }]);
		expect(retry.deliveries.every(spotlightDeliverySucceeded)).toBe(true);
		await expect(deliveryStatus(route.spotlightId, botId)).resolves.toBe('tick_pending');
		expect(claims.count).toBe(0);
		await expect(botEnabled(botId)).resolves.toBe(0);
		const paused = await visitState(stub, injectionId);
		expect(queueEntriesFor(paused.queued, injectionId)).toBe(1);
		expect(paused.consumedAt).toBeNull();
		expect(paused.journal).toBeNull();

		// Resume gives the participant its next opportunity, and it reads the
		// Spotlight once.
		await setPaused(route.cookie, botId, false);
		const after = await completeOrdinaryVisit(botId, stub, injectionId);
		expect(after.queued).toBeNull();
		expect(after.visits.filter(visit => visit.trigger === 'spotlight')).toEqual([{ trigger: 'spotlight', end: 'tick_completed' }]);
	}, 60_000);

	it('gives no pending answer when D1 refuses the authorization read before the runtime queues the Spotlight', async () => {
		const { botId, stub, route } = await routeFixture('handoff-control');
		stubProvider({ current: 'log_off' });
		let injectionId = '';
		let wire: WireAnswer | undefined;
		const first = await sendThroughRoute(route, async (request) => {
			injectionId = ((await request.clone().json()) as { injectionIds: string[] }).injectionIds[0]!;
			return refusing(stub, request, sqls => sqls.some(sql => sql.includes('owner_user_id AS ownerUserId FROM bots_index')), answer => { wire = answer; });
		});
		expect(wire?.status).toBe(503);
		expect(first.deliveries).toEqual([expect.objectContaining({ status: 'injected_tick_failed', botId, injectionId })]);
		expect(first.deliveries.every(spotlightDeliverySucceeded)).toBe(false);
		await expect(deliveryStatus(route.spotlightId, botId)).resolves.toBe('injected_tick_failed');
		const state = await visitState(stub, injectionId);
		expect(state.queued).toBeNull();
		expect(state.visits).toEqual([]);
	}, 30_000);
});
