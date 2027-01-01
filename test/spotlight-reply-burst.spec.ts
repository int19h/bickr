import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { sendSpotlightInBatches } from "../apps/web/src/screens/forums/spotlight-delivery";
import { accountDefaultConfigurationId, botConfigurationId, insertFixedConfigurationStatement } from "@bickr/shared/inference-configuration-repository";
import { addInternalServiceAuthHeader, internalServiceUrl } from "@bickr/shared/internal-service";
import { runHumanNotificationFanout } from "@bickr/shared/human-notification-fanout";
import type { ExclusiveOperationQueue } from "@bickr/shared/exclusive-operation-queue";
import { makeId, makeShortContentId } from "@bickr/shared/ids";
import { kvKeys } from "@bickr/shared/storage";
import { readThread } from "@bickr/shared/social";
import type { BotDocument, ForumDocument, ThreadDocument } from "@bickr/shared/model";
import { readCanonicalThread, readPendingThreadMutation, ThreadKvWriter } from "../workers/forum-coordinator/src/thread-mutations";
import { contextFor, createThreadForTest, deferred, requiredLt, spotlightSend, sseStream, testEnv } from "./helpers/index-harness";
import { interceptD1, visitFixture } from "./helpers/visit-recorder";

// The normal cap is tested too. Only a marked local fixture may hold 240
// comments so the saturated case can test the large document at full volume.
vi.mock("@bickr/shared/thread-policy", async (original) => {
	const policy = await original<typeof import("@bickr/shared/thread-policy")>();
	return {
		...policy,
		effectiveThreadSettings: (...args: Parameters<typeof policy.effectiveThreadSettings>) =>
			args[1]?.commentLimit === 250 ? { commentLimit: 250 } : policy.effectiveThreadSettings(...args),
	};
});

const bindings = env as unknown as {
	BOT_RUNTIME: DurableObjectNamespace;
	BURST_FORUM_COORDINATOR: DurableObjectNamespace;
	BURST_FORUM_SERVICE: Fetcher;
};
const { BICKR_D1: db, BICKR_KV: kv } = testEnv;
const auth = "test-internal-service-secret";
const botStub = (id: string) => bindings.BOT_RUNTIME.get(bindings.BOT_RUNTIME.idFromName(id));
const forumStub = (id: string) => bindings.BURST_FORUM_COORDINATOR.get(bindings.BURST_FORUM_COORDINATOR.idFromName(id));
type RuntimeWithBindings = { env: { FORUM_COORDINATOR_SERVICE: Fetcher }; fetch(request: Request): Promise<Response> };
type ForumWithBindings = {
	env: { BICKR_D1: D1Database; BICKR_KV: KVNamespace };
	queue: ExclusiveOperationQueue;
	threadKvWriter: ThreadKvWriter;
};
type Fixture = Awaited<ReturnType<typeof visitFixture>>;

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function cloneAuthors(f: Fixture, count: number): Promise<string[]> {
	const base = await kv.get<BotDocument>(kvKeys.bot(f.participant.id), { type: "json" });
	const owner = f.ownerId;
	const parentId = await accountDefaultConfigurationId(owner);
	const now = new Date().toISOString();
	const templateCopies = await Promise.all(["entity_lifecycle_identity_claims", "bots_index", "bot_runtime_index"].map(async table => {
		const columns = (await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>()).results.map(column => column.name);
		const match = table === "entity_lifecycle_identity_claims" ? "entity_id = ? AND key_kind = 'bot_handle' AND claim_state = 'active'" : "bot_id = ?";
		const copy = columns.map(column =>
			column === "bot_id" || column === "entity_id" ? "?1"
			: column === "handle" || column === "key_value" ? "?2"
			: column === "display_name" ? "?2"
			: column).join(", ");
		return db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) SELECT ${copy} FROM ${table} WHERE ${match.replace("?", "?3")}`);
	}));
	const authors = Array.from({ length: count }, (_, i) => ({ id: makeId("bot"), handle: `burst-author-${i}` }));
	for (let offset = 0; offset < count; offset += 25) {
		const page = authors.slice(offset, offset + 25);
		const newConfigs = await Promise.all(page.map(({ id }) => botConfigurationId(id)));
		await db.batch(page.flatMap(({ id, handle }, index) => [
			...templateCopies.map(statement => statement.bind(id, handle, f.participant.id)),
			insertFixedConfigurationStatement(db, { kind: "bot", configurationId: newConfigs[index]!, ownerUserId: owner, parentId, botId: id, now }) as D1PreparedStatement,
		]));
		await Promise.all(page.map(({ id, handle }) => kv.put(kvKeys.bot(id), JSON.stringify({
			...base!, id, handle, displayName: requiredLt(handle), prompt: requiredLt(`You are ${handle}.`),
		} satisfies BotDocument))));
	}
	return authors.map(({ id }) => id);
}

async function seedThread(f: Fixture, comments: number, raisedCap: boolean): Promise<ThreadDocument> {
	const { id } = await createThreadForTest(f.forum.id, f.participant.id, `Reply to ${comments} comments`, "The parent of the burst replies.");
	const thread = await readThread(kv, id);
	const root = thread.comments[0]!;
	const dummy = Array.from({ length: comments - 1 }, (_, index) => ({
		...root, id: makeShortContentId(), parentCommentId: root.id,
		body: requiredLt(`Fixture reply ${index} ${"a".repeat(raisedCap ? 1325 : 40)}`),
	}));
	for (let start = 0; start < dummy.length; start += 50) {
		await db.batch(dummy.slice(start, start + 50).map(comment => db.prepare(`INSERT INTO comments_index (
			comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle, parent_comment_id, body_preview, search_text, search_short_tokens, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, '', '', '', ?)`).bind(comment.id, id, thread.worldId, thread.forumId, comment.authorBotId, comment.authorHandle, root.id, comment.createdAt)));
	}
	const fixture = { ...thread, comments: [root, ...dummy], commentCount: comments, recentCommentCount: comments };
	await kv.put(kvKeys.thread(id), JSON.stringify(fixture));
	await db.prepare("UPDATE threads_index SET comment_count = ?, recent_comment_count = ? WHERE thread_id = ?").bind(comments, comments, id).run();
	const forum = await kv.get<ForumDocument>(kvKeys.forum(f.forum.id), { type: "json" });
	if (raisedCap) await kv.put(kvKeys.forum(f.forum.id), JSON.stringify({ ...forum, threadSettings: { commentLimit: 250 } }));
	return fixture;
}

function internalPost(path: string, body: unknown): Request {
	const headers = new Headers({ "content-type": "application/json", "x-bickr-scheduler": "1" });
	addInternalServiceAuthHeader(headers, auth);
	return new Request(internalServiceUrl(path), { method: "POST", headers, body: JSON.stringify(body) });
}

function scriptedStream(...calls: Array<{ name: string; args: unknown }>): Response {
	return new Response(sseStream([{
		id: `gen-${crypto.randomUUID()}`, model: "test/model", choices: [{
			delta: { tool_calls: calls.map(({ name, args }, index) => ({
				index, id: `call-${crypto.randomUUID()}`, type: "function", function: { name, arguments: JSON.stringify(args) },
			})) },
			finish_reason: "tool_calls",
		}], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
	}, "[DONE]"]), { headers: { "content-type": "text/event-stream" } });
}

async function runVisits(input: {
	cookie: string;
	forum: Fixture["forum"];
	thread: ThreadDocument;
	botIds: string[];
	barrier?: boolean;
	prepareForum?: () => Promise<void>;
	forumResponse?: (request: Request, response: Promise<Response>) => Promise<Response>;
	stop?: Promise<void>;
}) {
	const { forum, thread, botIds } = input;
	const cookie = input.cookie;
	const spotlightId = makeId("spt");
	const background: Promise<unknown>[] = [];
	const batchSizes: number[] = [];
	const modelTurns = new Map<string, number>();
	const sent = new Map<string, number>();
	const started = Date.now();
	const barrierDeadline = started + 30_000;
	let forumReady = !input.barrier && !input.prepareForum;
	let setupError: unknown;
	const prepareForum = (async () => {
		if (forumReady) return;
		const required = input.barrier ? botIds.length : 1;
		while (sent.size < required && Date.now() < barrierDeadline) await scheduler.wait(25);
		if (sent.size < required) throw new Error(`Participants still outside the reply barrier: ${botIds.filter(id => !sent.has(id)).join(", ")}`);
		await input.prepareForum?.();
		forumReady = true;
	})().catch(error => { setupError = error; });
	const startTick = async (id: string, request: Request) => {
		const body = await request.text();
		const headers = [...request.headers];
		const url = request.url;
		const started = await runInDurableObject(botStub(id), async (instance, state) => {
			const runtime = instance as unknown as RuntimeWithBindings;
			const original = runtime.env;
			const waitUntil = state.waitUntil;
			const tasks: Promise<unknown>[] = [];
			state.waitUntil = promise => { tasks.push(promise); background.push(promise); waitUntil.call(state, promise); };
			runtime.env = { ...original, FORUM_COORDINATOR_SERVICE: { fetch: async (request: Request) => {
				sent.set(id, (sent.get(id) ?? 0) + 1);
				// Resume in each request's own workerd I/O context.
				while (!forumReady && !setupError) await scheduler.wait(25);
				if (setupError) throw setupError;
				const result = bindings.BURST_FORUM_SERVICE.fetch(request.clone());
				return input.forumResponse ? input.forumResponse(request, result) : result;
			} } as Fetcher };
			try {
				const response = await runtime.fetch(new Request(url, { method: "POST", headers, body }));
				return { payload: await response.json(), status: response.status };
			} finally {
				state.waitUntil = waitUntil;
				if (tasks.length) void Promise.allSettled(tasks).then(() => { runtime.env = original; });
				else runtime.env = original;
			}
		});
		return Response.json(started.payload, { status: started.status });
	};
	vi.stubGlobal("fetch", async (url: string, options?: RequestInit) => {
		if (String(url).startsWith("/api/")) {
			return spotlightSend(contextFor<typeof spotlightSend>(
				new Request(`https://bickr.test${url}`, { ...options, headers: { "content-type": "application/json", cookie } }),
				{ worldHandle: thread.worldHandle, forumHandle: forum.handle },
				{ AGENT_RUNTIME: { fetch: (request: Request) => {
					const botId = new URL(request.url).pathname.split("/")[2]!;
					return new URL(request.url).pathname.endsWith("/tick") ? startTick(botId, request) : botStub(botId).fetch(request);
				} } as Fetcher },
			));
		}
		const request = JSON.parse(String(options?.body ?? "{}")) as { stream?: boolean; messages?: unknown[] };
		if (!request.stream) return Response.json({ usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
		const actor = botIds.length === 1 ? botIds[0]! : JSON.stringify(request.messages).match(/You are (burst-author-\d+)\./)?.[1];
		if (!actor) throw new Error("The scripted provider did not get a burst participant prompt.");
		const round = (modelTurns.get(actor) ?? 0) + 1;
		modelTurns.set(actor, round);
		const logOff = { name: "log_off", args: { reason: requiredLt("Done.") } };
		if (round > 1) return scriptedStream(logOff);
		return scriptedStream({ name: "reply_to_comment", args: {
			commentRef: `c/${thread.rootCommentId}`, body: requiredLt(`Burst response ${thread.id}-${actor}.`),
		} }, logOff);
	});
	const updates: string[] = [];
	expect(await sendSpotlightInBatches({
		target: { worldHandle: thread.worldHandle, forumHandle: forum.handle, targetType: "threads",
			threadIds: [thread.id], commentIds: [], focusText: "", autoStartTick: true },
		botIds, spotlightId, signal: new AbortController().signal,
		onBatch: update => {
			expect(update.failures).toEqual([]);
			updates.push(...update.completedBotIds);
			batchSizes.push(update.completedBotIds.length);
		},
	})).toMatchObject({ kind: "completed" });
	expect(updates).toEqual(botIds);
	await prepareForum;
	if (setupError) throw setupError;
	if (input.stop) await input.stop;
	await Promise.all(background);
	const results = [];
	for (const id of botIds) {
		results.push(await runInDurableObject(botStub(id), (_instance, state) => {
			const pending = state.storage.sql.exec("SELECT key FROM runtime_state WHERE key = 'pending_tool_v3'").toArray();
			expect(pending).toEqual([]);
			const events = state.storage.sql.exec<{ type: string; payload_json: string }>(
				"SELECT type, payload_json FROM events WHERE type IN ('tool_result', 'tick_completed', 'tick_failed', 'tick_stopped') ORDER BY seq").toArray();
			return events.map(row => ({ type: row.type, ...JSON.parse(row.payload_json) } as {
				type: string; name?: string; outcome?: string;
				result?: { kind?: string; commentId?: string }; reason?: string; message?: string;
			}));
		}));
	}
	return { started, elapsed: Date.now() - started, spotlightId, batchSizes, modelTurns, sent, results };
}

async function noticeIds(spotlightId: string, sender: string): Promise<string[]> {
	for (let pass = 0; pass < 3; pass += 1) {
		if (!(await runHumanNotificationFanout(db)).pending) break;
	}
	const rows = await db.prepare(`SELECT user_id, source_id, event_key, notification_type, spotlight_label
		FROM human_notifications WHERE spotlight_id = ? ORDER BY source_id`).bind(spotlightId).all<{
			user_id: string; source_id: string; event_key: string; notification_type: string; spotlight_label: string;
		}>();
	for (const row of rows.results) expect(row).toMatchObject({ user_id: sender, event_key: `comment_created:${row.source_id}`, notification_type: "comment_created", spotlight_label: "spotlight" });
	return rows.results.map(row => row.source_id);
}

it.each([
	{ comments: 6, expected: 40, stagingMs: 25, kvMs: 50, projectionMs: 5 },
	{ comments: 140, expected: 100, stagingMs: 271, kvMs: 498, projectionMs: 110 },
])("settles $expected simultaneous replies with $comments existing comments", async ({ comments, expected, stagingMs, kvMs, projectionMs }) => {
	const f = await visitFixture("burst", 0);
	const botIds = await cloneAuthors(f, expected);
	const thread = await seedThread(f, comments, expected === 100);
	let writes = 0;
	let d1Calls = 0;
	const putAttempts: number[] = [];
	const modeledReplies: number[] = [];
	let kvRefusals = 0;
	let logicalTime = 0;
	const stub = forumStub(thread.id);
	const holds: number[] = [];
	const prepareForum = () => runInDurableObject(stub, instance => {
		const forum = instance as unknown as ForumWithBindings;
		forum.threadKvWriter = new ThreadKvWriter({
			now: () => logicalTime,
			sleep: async ms => { logicalTime += ms; },
		});
		const run = forum.queue.run.bind(forum.queue);
		forum.queue.run = <T>(operation: () => Promise<T>) => run(async () => {
			const started = Date.now();
			const before = writes;
			logicalTime += stagingMs;
			const result = await operation();
			if (writes > before) {
				logicalTime += projectionMs;
				modeledReplies.push(logicalTime);
				holds.push(Date.now() - started);
			}
			return result;
		});
		forum.env = { ...forum.env,
			BICKR_D1: interceptD1(db, sql => {
				d1Calls += 1;
				if (sql.some(statement => statement.includes("INSERT INTO thread_projection_receipts"))) writes += 1;
			}),
			BICKR_KV: {
				get: kv.get.bind(kv),
				put: async (key: string, value: string, options?: KVNamespacePutOptions) => {
					if (key === kvKeys.thread(thread.id)) {
						const previous = putAttempts.at(-1);
						putAttempts.push(logicalTime);
						if (previous !== undefined && logicalTime - previous < 1_000) {
							kvRefusals += 1;
							throw new Error("KV PUT failed: 429 Too Many Requests");
						}
						logicalTime += kvMs;
					}
					return kv.put(key, value, options);
				},
			} as KVNamespace,
		};
	});
	const responses: Array<{ elapsed: number; received: number; status: number }> = [];
	let threadRead: Promise<number> | undefined;
	const visit = await runVisits({
		cookie: f.cookie, forum: f.forum, thread, botIds, barrier: true, prepareForum,
		forumResponse: async (_request, pending) => {
			const started = Date.now();
			if (!threadRead) {
				const headers = new Headers();
				addInternalServiceAuthHeader(headers, auth);
				threadRead = bindings.BURST_FORUM_SERVICE.fetch(new Request(internalServiceUrl(`/threads/${thread.id}`), { headers }))
					.then(response => { expect(response.status).toBe(200); return Date.now() - started; });
			}
			const response = await pending;
			responses.push({ elapsed: Date.now() - started, received: Date.now(), status: response.status });
			return response;
		},
	});
	const final = await readThread(kv, thread.id);
	const replies = final.comments.slice(comments);
	if (replies.length !== expected || visit.sent.size !== expected) {
		const byState = new Map<string, number>();
		for (const events of visit.results) {
			const key = JSON.stringify(events.map(({ type, name, outcome, result, reason, message }) =>
				[type, name, outcome ?? result?.kind, reason, message]));
			byState.set(key, (byState.get(key) ?? 0) + 1);
		}
		console.log("Burst exit states", [...byState]);
	}
	expect(new Set(replies.map(comment => comment.authorBotId)).size).toBe(expected);
	expect(replies.every(comment => comment.parentCommentId === thread.rootCommentId)).toBe(true);
	expect(final.revision).toBe(thread.revision + expected);
	expect(writes).toBe(expected);
	expect(putAttempts).toHaveLength(expected);
	expect(kvRefusals).toBe(0);
	expect(putAttempts.slice(1).every((at, index) => at - putAttempts[index]! >= 1_000)).toBe(true);
	expect(modeledReplies).toHaveLength(expected);
	expect(modeledReplies.at(-1)).toBeLessThan(240_000);
	expect(visit.sent.size).toBe(expected);
	expect([...visit.sent.values()].every(n => n === 1)).toBe(true);
	expect(visit.batchSizes).toEqual(expected === 100 ? [...Array<number>(12).fill(8), 4] : Array<number>(5).fill(8));
	const replyResults = visit.results.flatMap(rows => rows.filter(row => row.name === "reply_to_comment"));
	expect(replyResults.filter(row => row.outcome === "unknown")).toHaveLength(0);
	const ids = replies.map(reply => reply.id).sort();
	expect(replyResults.filter(row => row.result?.kind === "reply_created").map(row => row.result?.commentId).sort()).toEqual(ids);
	expect(responses.map(({ status }) => status)).toEqual(Array<number>(expected).fill(201));
	expect(visit.modelTurns.size).toBe(expected);
	expect([...visit.modelTurns.values()].every(turns => turns === 1)).toBe(true);

	const indexed = await db.prepare("SELECT comment_id FROM comments_index WHERE thread_id = ? ORDER BY comment_id").bind(thread.id).all<{ comment_id: string }>();
	expect(indexed.results.map(row => row.comment_id)).toEqual(final.comments.map(comment => comment.id).sort());
	await runInDurableObject(stub, async (_instance, state) => {
		expect(await readCanonicalThread(state.storage)).toEqual(final);
		expect(await readPendingThreadMutation(state.storage)).toBeUndefined();
	});
	expect(await db.prepare("SELECT COUNT(*) AS active FROM bot_runtime_index WHERE active_run_id IS NOT NULL OR lease_expires_at IS NOT NULL").first())
		.toEqual({ active: 0 });
	expect(await noticeIds(visit.spotlightId, f.ownerId)).toEqual(ids);
	const lastAnswerMs = responses.filter(({ status }) => status === 201).at(-1)!.received;
	const quantiles = (items: number[]) => {
		const sorted = items.toSorted((left, right) => left - right);
		return { p50: sorted[Math.ceil(sorted.length * 0.5) - 1], p90: sorted[Math.ceil(sorted.length * 0.9) - 1], max: sorted.at(-1) };
	};
	console.log("Spotlight burst", { comments, visits: expected, published: replies.length, d1Calls, threadPuts: putAttempts.length, kvRefusals,
		localMs: visit.elapsed, firstAnswerMs: responses[0]!.received - visit.started, lastAnswerMs: lastAnswerMs - visit.started,
		localWaitMs: quantiles(responses.map(response => response.elapsed)), localHoldMs: quantiles(holds),
		threadReadMs: await threadRead, allNoticesVerifiedMs: Date.now() - lastAnswerMs,
		pacedReplyMs: quantiles(modeledReplies) });
}, 120_000);

it("admits only one reply when a thread has one slot left", async () => {
	const f = await visitFixture("spotlight-cap", 0);
	const botIds = await cloneAuthors(f, 3);
	const thread = await seedThread(f, 199, false);
	const statuses: number[] = [];
	const visit = await runVisits({
		cookie: f.cookie, forum: f.forum, thread, botIds,
		forumResponse: async (_request, pending) => {
			const response = await pending;
			statuses.push(response.status);
			return response;
		},
	});
	const final = await readThread(kv, thread.id);
	expect(statuses.sort()).toEqual([201, 409, 409]);
	expect(final.comments).toHaveLength(200);
	expect(final.revision).toBe(thread.revision + 1);
	const events = visit.results.flat().filter(event => event.name === "reply_to_comment");
	expect(events.filter(event => event.result?.kind === "reply_created").map(event => event.result?.commentId))
		.toEqual([final.comments.at(-1)!.id]);
	expect(events.some(event => event.outcome === "unknown")).toBe(false);
}, 15_000);

it.each(["loss", "stop"] as const)("settles the live visit after %s without losing the sender notice", async scenario => {
	const f = await visitFixture("spotlight-wait", 0);
	const thread = await readThread(kv, f.thread.id);
	const botId = f.participant.id;
	const committed = deferred<void>();
	const release = deferred<void>();
	const requests: Array<{ key: string | null; body: string }> = [];
	const stop = scenario === "stop" ? (async () => {
		await committed.promise;
		expect((await botStub(botId).fetch(internalPost(`/bots/${botId}/stop`, {}))).ok).toBe(true);
		release.resolve();
	})() : undefined;
	const result = await runVisits({
		cookie: f.cookie, forum: f.forum, thread, botIds: [botId], stop,
		forumResponse: async (request, pending) => {
			requests.push({ key: request.headers.get("x-bickr-idempotency-key"), body: await request.clone().text() });
			const response = await pending;
			if (requests.length === 1) {
				expect(response.status).toBe(201);
				committed.resolve();
				if (scenario === "loss") throw new TypeError("The transport lost the committed response.");
				await release.promise;
			}
			return response;
		},
	});
	const final = await readThread(kv, thread.id);
	const newId = final.comments.at(-1)!.id;
	expect(final.revision).toBe(thread.revision + 1);
	expect(await noticeIds(result.spotlightId, f.ownerId)).toEqual([newId]);
	const toolReplies = result.results.flat().filter(row => row.name === "reply_to_comment");
	expect(toolReplies).toHaveLength(1);
	if (scenario === "loss") {
		expect(requests).toHaveLength(2);
		expect(requests[1]).toEqual(requests[0]);
		expect(toolReplies[0]?.result).toMatchObject({ kind: "reply_created", commentId: newId });
	} else {
		expect(requests).toHaveLength(1);
		expect(toolReplies[0]).toMatchObject({ outcome: "unknown", result: { kind: "outcome_unknown" } });
		expect(result.results.flat().some(row => row.type === "tick_stopped")).toBe(true);
	}
}, 25_000);
