import { env, runInDurableObject } from 'cloudflare:test';
import { expect, vi } from 'vitest';
import { ExclusiveOperationQueue } from '@bickr/shared/exclusive-operation-queue';
import {
	accountDefaultConfigurationId,
	botConfigurationId,
	insertAccountDefaultConfigurationStatement,
	insertFixedConfigurationStatement,
	loadInferenceConfigurationPath,
} from '@bickr/shared/inference-configuration-repository';
import type { InferenceConfigurationOverridePatch } from '@bickr/shared/inference-configuration';
import { addInternalServiceAuthHeader, internalServiceUrl } from '@bickr/shared/internal-service';
import { withD1OverloadBoundary } from '@bickr/shared/d1-boundary';
import { handleAgentRuntimeRequest } from '../../workers/agent-runtime/src/routes';
import forumWorker, { ForumCoordinator, WorldCoordinator, type Env as ForumWorkerEnv } from '../../workers/forum-coordinator/src/index';
import { memoryDurableStorage } from './durable-storage';
import {
	authCookie,
	createBotForTest,
	createCommentForTest,
	createForumForTest,
	createThreadForTest,
	providerToolArgsForTest,
	seedWorld,
	sseStream,
	testEnv,
	userIdForHandle,
} from './index-harness';

/**
 * One D1 binding call that a visit dispatched, with the application frames
 * that sent it. A batch is one call that holds `statements` SQL statements.
 * D1 analytics counts statements, and the binding counts calls.
 */
export type RecordedStatement = { phase: string; sql: string; site: string; statements: number };
export type ScriptedToolCall = { id: string; name: string; args: Record<string, unknown> };

type LocalRuntime = {
	env: Record<string, unknown> & { BICKR_D1: D1Database };
	fetch(request: Request): Promise<Response>;
};

const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;

function normalizedSql(sql: string): string {
	return sql.replace(/\s+/g, ' ').trim();
}

/**
 * Wrap a binding so that `onDispatch` sees every statement (a batch counts
 * once) before it reaches D1. `onDispatch` may throw to refuse the call, or
 * return an error to throw after D1 ran it: a lost acknowledgement. It can be
 * async, for example to change D1 before it refuses a call.
 */
export function interceptD1(base: D1Database, onDispatch: (sqls: string[]) => Promise<Error | void> | Error | void): D1Database {
	const originals = new WeakMap<object, D1PreparedStatement>();
	const sqlOf = new WeakMap<object, string>();
	const dispatch = async <T>(sqls: string[], run: () => Promise<T>): Promise<T> => {
		const lost = await onDispatch(sqls);
		const result = await run();
		if (lost) throw lost;
		return result;
	};
	const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => {
		const wrapped = {
			bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
			first: (column?: string) => dispatch([sql], () => column === undefined ? statement.first() : statement.first(column)),
			all: () => dispatch([sql], () => statement.all()),
			run: () => dispatch([sql], () => statement.run()),
			raw: (options?: { columnNames?: boolean }) => dispatch([sql], () => statement.raw(options as { columnNames: true })),
		} as unknown as D1PreparedStatement;
		originals.set(wrapped, statement);
		sqlOf.set(wrapped, sql);
		return wrapped;
	};
	return {
		prepare: (sql: string) => wrap(base.prepare(sql), normalizedSql(sql)),
		batch: (statements: D1PreparedStatement[]) => dispatch(statements.map(statement => sqlOf.get(statement) ?? '?'),
			() => base.batch(statements.map(statement => originals.get(statement) ?? statement))),
		exec: (query: string) => base.exec(query),
		withSession: (constraint?: string) => base.withSession(constraint as D1SessionBookmark),
		dump: () => base.dump(),
	} as unknown as D1Database;
}

type CoordinatorObject = { fetch(request: Request): Promise<Response>; alarm(): Promise<void> };

/**
 * A Durable Object namespace whose objects run in this isolate with in-memory
 * storage. The forum Worker routes thread mutations to these objects, so the
 * coordinator's storage-backed paths (mutation receipts, wake rows and
 * projections) run as they do in production.
 */
function localNamespace(make: (state: DurableObjectState) => CoordinatorObject, waitUntil: (promise: Promise<unknown>) => void) {
	const objects = new Map<string, { object: CoordinatorObject; storage: DurableObjectStorage }>();
	const namespace = {
		idFromName: (name: string) => ({ name, toString: () => name, equals: (other: { toString(): string }) => other.toString() === name }),
		get: (id: { toString(): string }) => {
			const key = id.toString();
			let entry = objects.get(key);
			if (!entry) {
				const { storage } = memoryDurableStorage();
				entry = { object: make({ id, storage, waitUntil } as unknown as DurableObjectState), storage };
				objects.set(key, entry);
			}
			const { object } = entry;
			return { fetch: (input: RequestInfo, init?: RequestInit) => object.fetch(input instanceof Request ? input : new Request(input, init)) };
		},
	};
	/** Run each alarm that an object set, once. */
	const runAlarms = async () => {
		for (const { object, storage } of objects.values()) {
			if (await storage.getAlarm() === null) continue;
			await storage.deleteAlarm();
			await object.alarm();
		}
	};
	return { namespace: namespace as unknown as DurableObjectNamespace, runAlarms };
}

/** The first `depth` application frames of the current stack. */
function applicationSite(depth: number): string {
	const frames = (new Error().stack ?? '').split('\n').slice(1).map(line => line.trim());
	const app = frames.filter(line => !/visit-recorder|guarded-storage|d1-boundary/.test(line) && /(packages|workers)\//.test(line));
	return app.slice(0, depth)
		.map(frame => frame.replace(/^at /, '').replace(/\(?\S*\/(packages|workers)\//, '$1/').replace(/\)$/, '').replace(/^(\S+) \S*\/([^/]+:\d+):\d+$/, '$1@$2'))
		.join(' < ') || '?';
}

export const d1OverloadMessage = 'D1_ERROR: D1 DB is overloaded. Requests queued for too long.';

/**
 * A fault plan: each entry throws `error` for the next `times` dispatches whose
 * SQL contains `sql` (a batch matches when any statement does). With
 * `afterCommit`, D1 runs the statement first and the error replaces its result.
 */
export type D1Fault = { sql: string; times: number; error: () => Error; afterCommit?: boolean };

function toolCallStream(calls: ScriptedToolCall[]): Response {
	return new Response(sseStream([
		{
			id: `gen-${calls[0]!.id}`,
			model: 'test/model',
			choices: [{ delta: { tool_calls: calls.map((call, index) => ({
				index, id: call.id, type: 'function',
				function: { name: call.name, arguments: JSON.stringify(providerToolArgsForTest(call.name, call.args)) },
			})) }, finish_reason: 'tool_calls' }],
			usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 },
		},
		'[DONE]',
	]), { headers: { 'content-type': 'text/event-stream' } });
}

/**
 * An enabled participant with a configured model, a forum with one thread by
 * another participant, and one comment per additional participant (six by default).
 */
export async function visitFixture(prefix: string, commentCount = 6) {
	const cookie = await authCookie();
	await seedWorld(cookie);
	const participant = await createBotForTest(cookie, `${prefix}-visitor`, { enabled: true });
	const author = await createBotForTest(cookie, `${prefix}-author`);
	const others = await Promise.all(Array.from({ length: commentCount }, (_, index) => createBotForTest(cookie, `${prefix}-other-${index}`)));
	const forum = await createForumForTest(cookie, `${prefix}-forum`);
	const thread = await createThreadForTest(forum.id, author.id, 'A thread to read', 'The visitor reads and replies.');
	const comments = [];
	for (const [index, other] of others.entries()) {
		comments.push(await createCommentForTest(thread.id, other.id, `Comment ${index} on the thread.`));
	}
	const ownerId = await userIdForHandle('octocat');
	const db = testEnv.BICKR_D1;
	const root = await accountDefaultConfigurationId(ownerId);
	const fixed = await botConfigurationId(participant.id);
	const time = new Date().toISOString();
	if (!await db.prepare('SELECT configuration_id FROM inference_configurations WHERE configuration_id = ?').bind(root).first()) {
		await insertAccountDefaultConfigurationStatement(db, { configurationId: root, ownerUserId: ownerId, now: time }).run();
	}
	if (!await db.prepare('SELECT configuration_id FROM inference_configurations WHERE configuration_id = ?').bind(fixed).first()) {
		await insertFixedConfigurationStatement(db, { kind: 'bot', configurationId: fixed, ownerUserId: ownerId, parentId: root, botId: participant.id, now: time }).run();
	}
	await db.prepare('UPDATE inference_graph_users SET writer_version = 1, cutover_version = 1, verified_cutover_at = ? WHERE owner_user_id = ?').bind(time, ownerId).run();
	const [current] = await loadInferenceConfigurationPath(db, ownerId, root);
	const overrides: InferenceConfigurationOverridePatch = { model: { kind: 'value', value: 'test/model' } };
	const edit = await handleAgentRuntimeRequest(
		new Request(`https://agent.internal/users/${ownerId}/inference-configurations/${root}`, {
			method: 'PATCH',
			headers: { 'content-type': 'application/json', 'x-bickr-user-id': ownerId },
			body: JSON.stringify({ expectedRevision: current!.revision, overrides, credential: { mode: 'value', secret: 'local-fixture-key' } }),
		}),
		testEnv as unknown as Parameters<typeof handleAgentRuntimeRequest>[1],
		{ ownerUserId: ownerId, objectId: 'test-owner', queue: new ExclusiveOperationQueue() },
	);
	expect(edit.status, await edit.text()).toBe(200);
	return { participant, forum, thread, comments, ownerId, cookie };
}

export type VisitOutcome = {
	run: { runId: string; status: string; error?: string };
	events: Array<{ type: string; payload: Record<string, unknown> }>;
	runtimeState: Record<string, unknown>;
};

/** Identify one direct fanout read or batch independently of task timing. */
function isNotificationDelivery(sqls: string[]): boolean {
	return sqls.some(sql =>
		(sql.startsWith('SELECT sequence AS eventSequence') && sql.includes('WHERE event_id = ?'))
		|| sql.startsWith('WITH RECURSIVE audience')
		|| sql.startsWith('SELECT user_id AS userId FROM human_subscriptions')
		|| sql.startsWith('INSERT INTO human_notifications')
		|| sql.startsWith('UPDATE human_notification_fanout')
	);
}

/**
 * Run one scheduled visit through the real Durable Object. Every D1 statement
 * that the object and the forum coordinator send is recorded. The phase
 * changes from `start` to `loop` at the first provider stream, so `start` is
 * admission and setup and `loop` is the tool work that follows.
 *
 * `faults` inject D1 errors below the overload boundary, where production
 * errors come from. `beforeRound(round)` runs before the provider answers
 * stream request `round` (0-based). `forumResponse` can replace the forum
 * Worker's answer after the Worker served the request, as a lost reply does.
 * Background notification delivery is awaited and returned separately.
 * `onDelivery` can hold a delivery statement to verify that the final snapshot
 * still includes runtime, forum and world background tasks.
 */
export async function recordVisit(
	botId: string,
	script: ScriptedToolCall[][],
	options: {
		faults?: D1Fault[];
		beforeRound?: (round: number) => Promise<void>;
		forumResponse?: (request: Request, response: Response) => Promise<Response>;
		onDelivery?: (sqls: string[]) => Promise<void>;
		onDispatch?: (sqls: string[], runtime: LocalRuntime) => Promise<void>;
	} = {},
): Promise<{ outcome: VisitOutcome; calls: RecordedStatement[]; deliveryCalls: RecordedStatement[] }> {
	const calls: RecordedStatement[] = [];
	const deliveryCalls: RecordedStatement[] = [];
	const backgroundTasks: Promise<unknown>[] = [];
	let phase = 'start';
	const faults = (options.faults ?? []).map(fault => ({ ...fault }));
	const stub = namespace.get(namespace.idFromName(botId));
	const outcome = await runInDurableObject(stub, async (instance, state) => {
		const runtime = instance as unknown as LocalRuntime;
		const originalEnv = runtime.env;
		const realWaitUntil = state.waitUntil;
		state.waitUntil = promise => {
			backgroundTasks.push(promise);
			realWaitUntil.call(state, promise);
		};
		const intercepted = interceptD1(originalEnv.BICKR_D1, async (sqls) => {
			await options.onDispatch?.(sqls, runtime);
			// D1 counts a batch as one query, so record it once. Delivery has a
			// separate budget and never depends on which phase ran the background task.
			(isNotificationDelivery(sqls) ? deliveryCalls : calls).push({ phase, sql: sqls.length === 1 ? sqls[0]! : `BATCH(${sqls.length}) ${sqls.join('; ')}`, site: applicationSite(4), statements: sqls.length });
			if (isNotificationDelivery(sqls)) await options.onDelivery?.(sqls);
			const fault = faults.find(entry => entry.times > 0 && sqls.some(sql => sql.includes(entry.sql)));
			if (fault) {
				fault.times -= 1;
				if (fault.afterCommit) return fault.error();
				throw fault.error();
			}
		});
		// The production order: the overload boundary wraps the raw binding.
		const bounded = withD1OverloadBoundary(intercepted, { sleep: async () => {} });
		let round = 0;
		vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
			const request = JSON.parse(String(init?.body ?? '{}')) as { stream?: boolean };
			if (request.stream !== true) {
				return Response.json({ usage: { prompt_tokens: 1000, completion_tokens: 1, total_tokens: 1001 } });
			}
			phase = 'loop';
			await options.beforeRound?.(round);
			const next = script[round] ?? [{ id: `call-log-off-${round}`, name: 'log_off', args: { reason: 'Done for now.' } }];
			round += 1;
			return toolCallStream(next);
		}));
		// The forum Worker as production deploys it: its entry and each
		// coordinator apply the overload boundary to the raw binding themselves.
		const forumEnv = {
			BICKR_D1: intercepted,
			BICKR_KV: testEnv.BICKR_KV,
			INTERNAL_SERVICE_SECRET: 'test-internal-service-secret',
			// The forum calls the runtime service only for index repair, which a
			// normal visit does not reach. A call fails the visit loudly.
			AGENT_RUNTIME_SERVICE: { fetch: async (request: Request) => { throw new Error(`Unexpected runtime service call: ${request.url}`); } },
		} as unknown as ForumWorkerEnv;
		const forums = localNamespace(state => new ForumCoordinator(state, forumEnv), promise => { backgroundTasks.push(promise); });
		const worlds = localNamespace(state => new WorldCoordinator(state, forumEnv), promise => { backgroundTasks.push(promise); });
		forumEnv.FORUM_COORDINATOR = forums.namespace;
		forumEnv.WORLD_COORDINATOR = worlds.namespace;
		runtime.env = {
			...originalEnv,
			BICKR_D1: bounded,
			FORUM_COORDINATOR_SERVICE: {
				fetch: async (request: Request) => {
					const response = await forumWorker.fetch(request.clone() as Parameters<typeof forumWorker.fetch>[0], forumEnv);
					return options.forumResponse ? options.forumResponse(request, response) : response;
				},
			},
		};
		try {
			const headers = new Headers({ 'content-type': 'application/json', 'x-bickr-scheduler': '1' });
			addInternalServiceAuthHeader(headers, 'test-internal-service-secret');
			const response = await runtime.fetch(new Request(internalServiceUrl(`/bots/${encodeURIComponent(botId)}/tick`), {
				method: 'POST', headers, body: JSON.stringify({}),
			}));
			const body = await response.json() as { ok: boolean; data: { run: VisitOutcome['run'] } };
			expect(body.ok, JSON.stringify(body)).toBe(true);
			// Coordinator alarms that the visit's writes scheduled, such as a
			// thread mutation's projection, count as part of the visit.
			phase = 'after';
			await forums.runAlarms();
			await worlds.runAlarms();
			phase = 'delivery';
			await Promise.all(backgroundTasks);
			const events = state.storage.sql.exec<{ type: string; payload_json: string }>("SELECT type, payload_json FROM events WHERE type != 'provider_request' ORDER BY seq").toArray()
				.map(row => ({ type: row.type, payload: JSON.parse(row.payload_json) as Record<string, unknown> }));
			const runtimeState = Object.fromEntries(state.storage.sql.exec<{ key: string; value_json: string }>('SELECT key, value_json FROM runtime_state').toArray()
				.map(row => [row.key, JSON.parse(row.value_json)]));
			return { run: body.data.run, events, runtimeState };
		} finally {
			vi.unstubAllGlobals();
			runtime.env = originalEnv;
			state.waitUntil = realWaitUntil;
		}
	});
	return { outcome, calls, deliveryCalls };
}

/** Binding calls in one phase. A batch is one call. */
export function bindingCalls(calls: RecordedStatement[], phase: string): number {
	return calls.filter(call => call.phase === phase).length;
}

/** SQL statements in one phase. Each statement in a batch counts. */
export function sqlStatements(calls: RecordedStatement[], phase: string): number {
	return calls.filter(call => call.phase === phase).reduce((total, call) => total + call.statements, 0);
}

/** Statement counts per site and SQL prefix, most frequent first. */
export function statementCounts(calls: RecordedStatement[], phase: string): Array<[string, number]> {
	const counts = new Map<string, number>();
	for (const call of calls.filter(call => call.phase === phase)) {
		const key = `${call.site} :: ${call.sql.slice(0, 110)}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}
