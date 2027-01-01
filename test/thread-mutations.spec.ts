import forumCoordinatorWorker from "../workers/forum-coordinator/src/index";
import { commitThreadMutation, pruneThreadMutationReceipts, replayThreadMutationReceipt } from "../workers/forum-coordinator/src/thread-mutations";
import { beforeEach, describe, expect, it } from "vitest";
import { readThread } from "@bickr/shared/social";
import { botServiceIssue, botServiceIssueManifest, isCommittedBotServiceIssue } from "@bickr/shared/bot-service-issues";
import { RepositoryError } from "@bickr/shared/repository";
import { parseInstructionIssue } from "@bickr/shared/instruction-issues";
import { type ForumDocument, type CommentDocument } from "@bickr/shared/model";
import { makeId } from "@bickr/shared/ids";
import { clearKv, resetD1Schema } from "./helpers/d1-schema";
import { authCookie, createBotForTest, createCommentForTest, createForumForTest, createThreadForTest, deferred, ExclusiveOperationQueue, handleForumCoordinatorRequest, jsonRequest, kvKeys, memoryDurableStorage, requiredLt, seedWorld, testEnv } from "./helpers/index-harness";
import { interceptD1 } from "./helpers/visit-recorder";

beforeEach(async () => { await resetD1Schema(testEnv.BICKR_D1); await clearKv(testEnv.BICKR_KV); });

async function fixture() {
	const cookie = await authCookie();
	await seedWorld(cookie);
	const forum = await createForumForTest(cookie, "durable-mutation");
	const bot = await createBotForTest(cookie, "durable-author");
	const thread = await createThreadForTest(forum.id, bot.id, "Durable thread", "Root.");
	const forumDoc = await testEnv.BICKR_KV.get<ForumDocument>(kvKeys.forum(forum.id), { type: "json" });
	const durable = memoryDurableStorage();
	const context = () => ({ objectId: thread.id, storage: durable.storage, cache: { entry: null }, queue: new ExclusiveOperationQueue() });
	const env = { BICKR_D1: testEnv.BICKR_D1, BICKR_KV: testEnv.BICKR_KV };
	const post = (key: string, body = "One new reply") => {
		const request = jsonRequest(`https://internal.bickr/threads/${thread.id}/comments`, "POST", { body: requiredLt(body) });
		request.headers.set("x-bickr-bot-id", bot.id);
		request.headers.set("x-bickr-idempotency-key", key);
		return request;
	};
	const reply = (key: string, body: string, options: { parent?: string; botId?: string; intent?: string; spotlightId?: string } = {}) =>
		jsonRequest(`https://internal.bickr/threads/${thread.id}/runtime-replies`, "POST", {
			version: 1, parentCommentId: options.parent ?? thread.rootCommentId, intent: options.intent ?? "ordinary", body: requiredLt(body), spotlightId: options.spotlightId,
		}, undefined, { "x-bickr-bot-id": options.botId ?? bot.id, "x-bickr-idempotency-key": key });
	const remove = (id: string) => new Request(`https://internal.bickr/forums/${forum.id}/threads/${thread.id}/comments/${id}`,
		{ method: "DELETE", headers: { "x-bickr-user-id": forumDoc!.createdByUserId } });
	return { forum, bot, thread, forumDoc: forumDoc!, owner: forumDoc!.createdByUserId, durable, context, env, post, reply, remove };
}

async function createdReply(response: Response): Promise<CommentDocument> {
	expect(response.status, await response.clone().text()).toBe(201);
	return (await response.json() as { data: { comment: CommentDocument } }).data.comment;
}

describe("runtime reply intent", () => {
	it("finds a queued prior reply on the canonical thread even with stale KV and a full thread", async () => {
		const f = await fixture();
		const base = await readThread(f.env.BICKR_KV, f.thread.id);
		await f.env.BICKR_KV.put(kvKeys.forum(f.forum.id), JSON.stringify({ ...f.forumDoc, threadSettings: { commentLimit: 2 } }));
		const canonicalHeld = deferred<void>();
		const resume = deferred<void>();
		const context = f.context();
		const db = interceptD1(f.env.BICKR_D1, async (statements) => {
			if (statements.some(sql => sql.includes("INSERT INTO thread_projection_receipts"))) {
				canonicalHeld.resolve();
				await resume.promise;
			}
		});
		const kv = {
			get: (key: string, options: { type: "json" }) => key === kvKeys.thread(f.thread.id) ? Promise.resolve(base) : f.env.BICKR_KV.get(key, options),
			put: f.env.BICKR_KV.put.bind(f.env.BICKR_KV),
		} as KVNamespace;
		const env = { BICKR_D1: db, BICKR_KV: kv };
		const first = handleForumCoordinatorRequest(f.reply("first", "First answer"), env, context);
		await canonicalHeld.promise;
		const second = handleForumCoordinatorRequest(f.reply("second", "Different wording"), env, context);
		resume.resolve();
		const reply = await createdReply(await first);
		expect(await (await second).json()).toMatchObject({ data: { kind: "prior_reply", reply: { commentId: reply.id, body: "First answer" } } });
		expect(await (await handleForumCoordinatorRequest(f.reply("later-visit", "Try later"), env, f.context())).json())
			.toMatchObject({ data: { kind: "prior_reply", reply: { commentId: reply.id } } });
		expect((await createdReply(await handleForumCoordinatorRequest(f.reply("first", "First answer"), env, f.context()))).id).toBe(reply.id);
		expect((await handleForumCoordinatorRequest(f.reply("first", "Different request"), env, f.context())).status).toBe(409);
		expect((await handleForumCoordinatorRequest(f.reply("explicit", "Additional answer", { intent: "additional" }), env, f.context())).status).toBe(409);
		expect((await readThread(f.env.BICKR_KV, f.thread.id)).revision).toBe(base.revision + 1);
	});

	it("keeps authors and parents independent, allows intentional seconds and resolves receipts across deletion", async () => {
		const f = await fixture();
		const other = await createBotForTest(await authCookie(), "another-author");
		const write = (key: string, body: string, options?: Parameters<typeof f.reply>[2]) =>
			handleForumCoordinatorRequest(f.reply(key, body, options), f.env, f.context());
		const first = await createdReply(await write("first", "First answer"));
		expect((await handleForumCoordinatorRequest(jsonRequest("https://internal.bickr/votes", "POST",
			{ commentId: f.thread.rootCommentId, value: 1 }, undefined, { "x-bickr-bot-id": other.id }), f.env, f.context())).ok).toBe(true);
		const fromOther = await createdReply(await write("other", "Another author answered", { botId: other.id }));
		const nested = await createdReply(await write("nested", "A different target", { parent: fromOther.id }));
		const explicit = await createdReply(await write("explicit", "Intentional second answer", { intent: "additional" }));
		expect(new Set([first.id, fromOther.id, nested.id, explicit.id]).size).toBe(4);
		expect((await createdReply(await write("explicit", "Intentional second answer", { intent: "additional" }))).id).toBe(explicit.id);
		expect((await write("explicit", "Intentional second answer")).status).toBe(409);
		expect((await write("explicit", "Intentional second answer", { intent: "additional", spotlightId: makeId("spt") })).status).toBe(409);
		await handleForumCoordinatorRequest(f.remove(fromOther.id), f.env, f.context());
		expect((await write("gone-parent", "Cannot reply there", { parent: fromOther.id })).status).toBe(404);
		expect((await createdReply(await write("nested", "A different target", { parent: fromOther.id }))).id).toBe(nested.id);
		for (const id of [first.id, explicit.id, nested.id]) {
			expect((await handleForumCoordinatorRequest(f.remove(id), f.env, f.context())).ok).toBe(true);
		}
		expect((await write("first", "First answer")).status).toBe(410);
		expect((await createdReply(await write("new", "A new answer after deletion"))).id).not.toBe(first.id);
		// Both existing endpoints still accept independent calls from MCP and
		// from a runtime deployed before the versioned command.
		await createdReply(await handleForumCoordinatorRequest(f.post("mcp"), f.env, f.context()));
		await createdReply(await handleForumCoordinatorRequest(jsonRequest(
			`https://internal.bickr/comments/${f.thread.rootCommentId}/replies`, "POST", { body: requiredLt("Legacy reply") }, undefined,
			{ "x-bickr-bot-id": f.bot.id, "x-bickr-idempotency-key": "old-runtime" }), f.env, f.context()));
	});

	it("refuses missing identity, unknown intent and mismatched Spotlight attribution", async () => {
		const f = await fixture();
		const other = await createBotForTest(await authCookie(), "not-spotlighted");
		const spotlightId = makeId("spt");
		const post = (request: Request) => handleForumCoordinatorRequest(request, f.env, f.context());
		expect((await post(f.reply("", "Missing key"))).status).toBe(400);
		expect((await post(f.reply("invalid", "Unknown intent", { intent: "invalid" }))).status).toBe(400);
		const { BICKR_D1: db } = f.env;
		await db.prepare(`INSERT INTO spotlight_deliveries
			(spotlight_id, user_id, bot_id, world_id, forum_id, target_type, target_ids_json, injected_text, status, created_at)
			VALUES (?, ?, ?, ?, ?, 'threads', '[]', '', 'injected_tick_failed', ?)`)
			.bind(spotlightId, f.owner, f.bot.id, f.forum.worldId, f.forum.id, new Date().toISOString()).run();
		expect((await post(f.reply("wrong-actor", "Missing actor", { botId: other.id, spotlightId }))).status).toBe(403);
		for (const [column, value] of [["world_id", "wrong-world"], ["user_id", "wrong-user"]]) {
			await db.prepare(`UPDATE spotlight_deliveries SET ${column} = ? WHERE spotlight_id = ? AND bot_id = ?`).bind(value, spotlightId, f.bot.id).run();
			expect((await post(f.reply(column, "Mismatched", { spotlightId }))).status).toBe(403);
			await db.prepare(`UPDATE spotlight_deliveries SET world_id = ?, user_id = ? WHERE spotlight_id = ? AND bot_id = ?`)
				.bind(f.forum.worldId, f.owner, spotlightId, f.bot.id).run();
		}
		const first = await createdReply(await post(f.reply("valid", "Scoped reply", { spotlightId })));
		const second = await createdReply(await post(f.reply("additional", "Also scoped", { intent: "additional", spotlightId })));
		expect(first.id).not.toBe(second.id);
		const events = await db.prepare(`SELECT json_extract(event_json, '$.spotlightSender.spotlightId') AS spotlightId
			FROM human_notification_fanout WHERE json_extract(event_json, '$.source.id') IN (?, ?)`).bind(first.id, second.id).all();
		expect(events.results).toEqual([{ spotlightId }, { spotlightId }]);
	});
});

async function expectCommittedResultUnavailable(response: Response): Promise<void> {
	expect(response.status).toBe(503);
	const body = await response.json() as { details: { botIssue: unknown } };
	const issue = parseInstructionIssue(botServiceIssueManifest, body.details.botIssue);
	expect(issue).not.toBeNull();
	expect(issue && isCommittedBotServiceIssue(issue)).toBe(true);
}

describe("durable thread mutations", () => {
	it.each(["queued", "staging"])("checks maintenance once at queue entry when the switch changes while %s", async (phase) => {
		const f = await fixture();
		const held = deferred<void>();
		const release = deferred<void>();
		class HeldQueue extends ExclusiveOperationQueue {
			override run<T>(operation: () => Promise<T>): Promise<T> {
				return super.run(async () => {
					held.resolve();
					await release.promise;
					return operation();
				});
			}
		}
		const context = f.context();
		if (phase === "queued") context.queue = new HeldQueue();
		let reads = 0;
		const db = interceptD1(f.env.BICKR_D1, async sqls => {
			reads += sqls.filter(sql => sql.includes("FROM maintenance_control")).length;
			if (phase === "staging" && sqls.some(sql => sql.includes("SELECT read_only AS readOnly FROM forums_index"))) {
				held.resolve();
				await release.promise;
			}
		});
		const pending = handleForumCoordinatorRequest(f.post(phase), { ...f.env, BICKR_D1: db }, context);
		await held.promise;
		const readsBeforeSwitch = reads;
		await testEnv.BICKR_D1.prepare("UPDATE maintenance_control SET enabled = 1, activated_at = ? WHERE id = 1")
			.bind("2026-12-01T00:00:00.000Z").run();
		release.resolve();
		const response = await pending;
		expect(readsBeforeSwitch).toBe(phase === "queued" ? 0 : 1);
		expect(reads).toBe(1);
		const thread = await readThread(testEnv.BICKR_KV, f.thread.id);
		if (phase === "queued") {
			expect(response.status).toBe(503);
			expect(await response.json()).toMatchObject({ error: "maintenance" });
			expect(f.durable.values.size).toBe(0);
			expect(thread.comments).toHaveLength(1);
		} else {
			// Maintenance drains work that was already running when the switch changed.
			expect(response.status).toBe(201);
			expect(thread.comments).toHaveLength(2);
		}
	});

	it("retains a replacement receipt when an old expiry entry survives the cleanup budget", async () => {
		const durable = memoryDurableStorage();
		const oldTime = Date.now() - 31 * 24 * 60 * 60_000;
		for (let index = 0; index < 26; index += 1) {
			await commitThreadMutation(durable.storage, testEnv.BICKR_D1, "receipt-owner", {
				id: String(index), createdAt: oldTime + index, requestHash: "same", receiptKey: `thread-mutation/receipt/${index}`,
				response: { status: 200, headers: [], body: "{}" }, thread: null, kv: [], sql: [],
			});
		}
		await pruneThreadMutationReceipts(durable.storage);
		const identity = { requestHash: "same", receiptKey: "thread-mutation/receipt/25" };
		await commitThreadMutation(durable.storage, testEnv.BICKR_D1, "receipt-owner", {
			id: "replacement", createdAt: Date.now(), ...identity,
			response: { status: 201, headers: [], body: "fresh" }, thread: null, kv: [], sql: [],
		});
		await pruneThreadMutationReceipts(durable.storage);
		expect(await replayThreadMutationReceipt(durable.storage, identity)).toEqual({ kind: "response", response: { status: 201, headers: [], body: "fresh" } });
	});

	it("preserves vote retry identity through the Worker router and stores compact receipts", async () => {
		const f = await fixture();
		const cookie = await authCookie();
		const voter = await createBotForTest(cookie, "durable-voter");
		const owner = f.context();
		const namespace = {
			idFromName: (id: string) => id as unknown as DurableObjectId,
			get: () => ({ fetch: (request: Request) => handleForumCoordinatorRequest(request, f.env, owner) }),
		} as unknown as DurableObjectNamespace;
		const env = { ...f.env, FORUM_COORDINATOR: namespace, WORLD_COORDINATOR: namespace, INTERNAL_SERVICE_SECRET: "test-secret" } as Parameters<typeof forumCoordinatorWorker.fetch>[1];
		const vote = (key: string, value: number) => forumCoordinatorWorker.fetch(jsonRequest("https://internal.bickr/votes", "POST", { commentId: f.thread.rootCommentId, value }, undefined, {
			"x-bickr-bot-id": voter.id, "x-bickr-idempotency-key": key, "x-bickr-internal-auth": "test-secret",
		}) as never, env);
		expect((await vote("up", 1)).status).toBe(200);
		expect((await vote("down", -1)).status).toBe(200);
		expect((await vote("up", 1)).status).toBe(200);
		expect((await vote("up", -1)).status).toBe(409);
		expect(await testEnv.BICKR_D1.prepare(`SELECT value FROM votes WHERE target_type = 'comment' AND target_id = ? AND bot_id = ?`).bind(f.thread.rootCommentId, voter.id).first()).toEqual({ value: -1 });
		const receiptChunks = [...f.durable.values.entries()].filter(([key, value]) => key.startsWith("thread-mutation/receipt/") && typeof value === "string");
		expect(receiptChunks).toHaveLength(2);
		for (const [, chunk] of receiptChunks) {
			expect(String(chunk).length).toBeLessThan(1024);
			expect(String(chunk)).not.toContain("Root.");
		}
	});

	it("routes an owner edit to the thread writer and replays a retried edit from its receipt", async () => {
		const f = await fixture();
		const routed: string[] = [];
		const owner = f.context();
		const namespace = {
			idFromName: (id: string) => { routed.push(id); return id as unknown as DurableObjectId; },
			get: () => ({ fetch: (request: Request) => handleForumCoordinatorRequest(request, f.env, owner) }),
		} as unknown as DurableObjectNamespace;
		const env = { ...f.env, FORUM_COORDINATOR: namespace, WORLD_COORDINATOR: namespace, INTERNAL_SERVICE_SECRET: "test-secret" } as Parameters<typeof forumCoordinatorWorker.fetch>[1];
		const ownerUserId = (await testEnv.BICKR_D1.prepare(`SELECT owner_user_id AS ownerUserId FROM bots_index WHERE bot_id = ?`).bind(f.bot.id).first<{ ownerUserId: string }>())!.ownerUserId;
		const edit = (key: string, body: string) => forumCoordinatorWorker.fetch(jsonRequest(`https://internal.bickr/forums/${f.forum.id}/threads/${f.thread.id}/comments/${f.thread.rootCommentId}`, "PATCH", { body, expectedBody: "Root." }, undefined, {
			"x-bickr-user-id": ownerUserId, "x-bickr-idempotency-key": key, "x-bickr-internal-auth": "test-secret",
		}) as never, env);
		const before = await readThread(testEnv.BICKR_KV, f.thread.id);
		expect((await edit("edit-once", "Edited root.")).status).toBe(200);
		expect(routed.at(-1)).toBe(f.thread.id);
		// The retry carries the same key and body: it replays, and writes nothing.
		const retry = await edit("edit-once", "Edited root.");
		expect(retry.status).toBe(200);
		const after = await readThread(testEnv.BICKR_KV, f.thread.id);
		expect(after.revision).toBe(before.revision + 1);
		expect(after.comments.find((comment) => comment.id === f.thread.rootCommentId)!.body.text).toBe("Edited root.");
		// A new edit that still expects the old text is stale.
		expect((await edit("edit-twice", "Edited again.")).status).toBe(409);
		expect([...f.durable.values.keys()].some((key) => key.startsWith("thread-mutation/receipt/"))).toBe(true);
	});

	it("replays a comment identity against the current thread and never recreates a deleted result", async () => {
		const f = await fixture();
		const response = await handleForumCoordinatorRequest(f.post("post-reply"), f.env, f.context());
		const payload = await response.json() as { data: { comment: { id: string } } };
		await handleForumCoordinatorRequest(f.post("post-later", "Later reply"), f.env, f.context());
		const retry = await handleForumCoordinatorRequest(f.post("post-reply"), f.env, f.context());
		const replayed = await retry.json() as { data: { comment: { id: string }; thread: { comments: unknown[] } } };
		expect(replayed.data.comment.id).toBe(payload.data.comment.id);
		expect(replayed.data.thread.comments).toHaveLength(3);
		await handleForumCoordinatorRequest(new Request(`https://internal.bickr/forums/${f.forum.id}/threads/${f.thread.id}/comments/${payload.data.comment.id}`, { method: "DELETE", headers: { "x-bickr-user-id": f.owner } }), f.env, f.context());
		expect((await handleForumCoordinatorRequest(f.post("post-reply"), f.env, f.context())).status).toBe(410);
		expect((await readThread(testEnv.BICKR_KV, f.thread.id)).comments).toHaveLength(2);
	});

	it("recovers creation after the thread writer commits but its handoff response is lost", async () => {
		const f = await fixture();
		const owners = new Map<string, ReturnType<typeof f.context>>();
		let loseResponse = true;
		const namespace = {
			idFromName: (id: string) => id as unknown as DurableObjectId,
			get: (id: DurableObjectId) => ({ fetch: async (request: Request) => {
				const key = String(id);
				if (!owners.has(key)) owners.set(key, { ...f.context(), objectId: key, storage: memoryDurableStorage().storage });
				const response = await handleForumCoordinatorRequest(request, f.env, owners.get(key)!);
				if (loseResponse) { loseResponse = false; throw new Error("Lost handoff response"); }
				return response;
			} }),
		} as unknown as DurableObjectNamespace;
		const request = () => jsonRequest(`https://internal.bickr/forums/${f.forum.id}/threads`, "POST", { title: requiredLt("Created once"), body: requiredLt("Root body") }, undefined, { "x-bickr-bot-id": f.bot.id, "x-bickr-idempotency-key": "creation-retry" });
		const creator = { ...f.context(), objectId: f.forum.id };
		const env = { ...f.env, FORUM_COORDINATOR: namespace };
		await expectCommittedResultUnavailable(await handleForumCoordinatorRequest(request(), env, creator));
		expect((await handleForumCoordinatorRequest(request(), env, creator)).status).toBe(201);
		expect(await testEnv.BICKR_D1.prepare(`SELECT count(*) AS count FROM threads_index WHERE forum_id = ? AND title = ?`).bind(f.forum.id, "Created once").first()).toEqual({ count: 1 });
	});

	it("delivers a handed-off thread once after the sender's cleanup", async () => {
		const f = await fixture();
		const order: string[] = [];
		const firstRead = deferred<void>();
		const releaseFirstRead = deferred<void>();
		const tasks: Promise<unknown>[] = [];
		const db = interceptD1(testEnv.BICKR_D1, async sqls => {
			if (sqls.some(sql => sql.startsWith("SELECT sequence AS eventSequence"))) {
				order.push("first-delivery-read");
				firstRead.resolve();
				await releaseFirstRead.promise;
			} else if (sqls.some(sql => sql.includes("DELETE FROM thread_mutation_wakes"))) {
				order.push("cleanup");
			}
		});
		const owners = new Map<string, ReturnType<typeof f.context> & { waitUntil(promise: Promise<unknown>): void }>();
		let loseResponse = true;
		const namespace = {
			idFromName: (id: string) => id as unknown as DurableObjectId,
			get: (id: DurableObjectId) => ({ fetch: async (request: Request) => {
				const key = String(id);
				if (!owners.has(key)) owners.set(key, { ...f.context(), objectId: key, storage: memoryDurableStorage().storage,
					waitUntil: (promise: Promise<unknown>) => { tasks.push(promise); },
				});
				const response = await handleForumCoordinatorRequest(request, { ...f.env, BICKR_D1: db }, owners.get(key)!);
				if (loseResponse) { loseResponse = false; throw new Error("Lost handoff response"); }
				return response;
			} }),
		} as unknown as DurableObjectNamespace;
		const request = () => jsonRequest(`https://internal.bickr/forums/${f.forum.id}/threads`, "POST", { title: requiredLt("Created once"), body: requiredLt("Root body") }, undefined, { "x-bickr-bot-id": f.bot.id, "x-bickr-idempotency-key": "creation-retry" });
		const creator = { ...f.context(), objectId: f.forum.id, waitUntil: (promise: Promise<unknown>) => { tasks.push(promise); } } as ReturnType<typeof f.context> & { waitUntil(promise: Promise<unknown>): void };
		const env = { ...f.env, BICKR_D1: db, FORUM_COORDINATOR: namespace };
		await expectCommittedResultUnavailable(await handleForumCoordinatorRequest(request(), env, creator));
		expect(order).not.toContain("first-delivery-read");
		const pendingResponse = handleForumCoordinatorRequest(request(), env, creator);
		await firstRead.promise;
		expect(order).toContain("cleanup");
		expect(order.indexOf("cleanup")).toBeLessThan(order.indexOf("first-delivery-read"));
		expect((await pendingResponse).status).toBe(201);
		releaseFirstRead.resolve();
		await Promise.all(tasks);
		const threadId = (await testEnv.BICKR_D1.prepare("SELECT thread_id AS id FROM threads_index WHERE title = 'Created once'").first<{ id: string }>())!.id;
		const notifications = () => testEnv.BICKR_D1.prepare("SELECT COUNT(*) AS count FROM human_notifications WHERE event_key = ?").bind(`thread_created:${threadId}`).first<{ count: number }>();
		expect(await notifications()).toEqual({ count: 1 });
		expect((await handleForumCoordinatorRequest(request(), env, creator)).status).toBe(201);
		await handleForumCoordinatorRequest(new Request("https://internal.bickr/maintenance/thread-mutations/recover", { method: "POST" }), env, owners.get(threadId)!);
		expect(await notifications()).toEqual({ count: 1 });
	});

	it("replays a failed D1 projection before the next deletion without resurrecting a comment", async () => {
		const f = await fixture();
		const first = await createCommentForTest(f.thread.id, f.bot.id, "First reply");
		const second = await createCommentForTest(f.thread.id, f.bot.id, "Second reply");
		let batches = 0;
		const db = { prepare: testEnv.BICKR_D1.prepare.bind(testEnv.BICKR_D1), batch: async (statements: D1PreparedStatement[]) => {
			batches += 1;
			if (batches === 2) throw new Error("Injected projection failure");
			return testEnv.BICKR_D1.batch(statements);
		} } as D1Database;
		const remove = (id: string) => {
			const request = new Request(`https://internal.bickr/forums/${f.forum.id}/threads/${f.thread.id}/comments/${id}`, { method: "DELETE", headers: { "x-bickr-user-id": f.owner } });
			return request;
		};
		await expectCommittedResultUnavailable(await handleForumCoordinatorRequest(remove(first.id), { ...f.env, BICKR_D1: db }, f.context()));
		expect((await handleForumCoordinatorRequest(remove(second.id), f.env, f.context())).status).toBe(200);
		expect((await readThread(testEnv.BICKR_KV, f.thread.id)).comments.map((comment) => comment.id)).toEqual([f.thread.rootCommentId]);
	});

	it.each(['generic', 'threadRootMissing', 'threadUnreadable'] as const)("returns the original post receipt after a %s error during committed-plan cleanup", async (failure) => {
		const f = await fixture();
		const transaction = f.durable.storage.transaction.bind(f.durable.storage);
		let calls = 0;
		f.durable.storage.transaction = async (closure) => {
			calls += 1;
			if (calls === 2) {
				if (failure === 'generic') throw new Error("Injected cleanup failure");
				throw new RepositoryError('server_error', 'Injected cleanup failure', 500,
					{ botIssue: botServiceIssue(`issue.service.${failure}`, {}) });
			}
			return transaction(closure);
		};
		await expectCommittedResultUnavailable(await handleForumCoordinatorRequest(f.post("same-post"), f.env, f.context()));
		const retried = await handleForumCoordinatorRequest(f.post("same-post"), f.env, f.context());
		expect(retried.status).toBe(201);
		expect((await readThread(testEnv.BICKR_KV, f.thread.id)).comments).toHaveLength(2);
		expect((await handleForumCoordinatorRequest(f.post("same-post", "Different payload"), f.env, f.context())).status).toBe(409);
		expect(await testEnv.BICKR_D1.prepare(`SELECT coordinator_id FROM thread_mutation_wakes WHERE coordinator_id = ?`).bind(f.thread.id).first()).toBeNull();
	});

	it("does not publish a document when its canonical storage transaction fails", async () => {
		const f = await fixture();
		const put = f.durable.storage.put.bind(f.durable.storage);
		f.durable.storage.put = (async (key: string, value: unknown) => {
			if (key.startsWith("thread-mutation/canonical")) throw new Error("Injected canonical commit failure");
			return put(key, value);
		}) as DurableObjectStorage["put"];
		expect((await handleForumCoordinatorRequest(f.post("failed-commit"), f.env, f.context())).status).toBe(500);
		expect((await readThread(testEnv.BICKR_KV, f.thread.id)).comments).toHaveLength(1);
		expect(await testEnv.BICKR_D1.prepare(`SELECT count(*) AS count FROM comments_index WHERE thread_id = ?`).bind(f.thread.id).first()).toEqual({ count: 1 });
	});

	it.each([
		["http200-error-body", () => Response.json({ error: "service_busy_unknown_outcome", message: "busy" }, { status: 200 })],
		["http200-missing-committed", () => Response.json({ ok: true, data: {} }, { status: 200 })],
		["http200-contradictory-ok-and-error", () => Response.json({ ok: true, error: "service_busy_unknown_outcome", data: { committed: true, threadId: "thr_any" } }, { status: 200 })],
		["http200-wrong-threadId", () => Response.json({ ok: true, data: { committed: true, threadId: "thr_wrong" } }, { status: 200 })],
	] as const)(
		"code-review r3 Finding 1: handoff retains pending plan and wake on invalid acknowledgment (%s)",
		async (_label, badResponse) => {
			const f = await fixture();
			const owners = new Map<string, ReturnType<typeof f.context>>();
			let rejectHandoff = true;
			let targetCalls = 0;
			const namespace = {
				idFromName: (id: string) => id as unknown as DurableObjectId,
				get: (id: DurableObjectId) => ({
					fetch: async (request: Request) => {
						const key = String(id);
						if (!owners.has(key)) owners.set(key, { ...f.context(), objectId: key, storage: memoryDurableStorage().storage });
						if (rejectHandoff) {
							rejectHandoff = false;
							return badResponse();
						}
						targetCalls += 1;
						return handleForumCoordinatorRequest(request, f.env, owners.get(key)!);
					},
				}),
			} as unknown as DurableObjectNamespace;
			const request = () => jsonRequest(
				`https://internal.bickr/forums/${f.forum.id}/threads`,
				"POST",
				{ title: requiredLt("Retained handoff"), body: requiredLt("Root body") },
				undefined,
				{ "x-bickr-bot-id": f.bot.id, "x-bickr-idempotency-key": "handoff-invalid-ack" },
			);
			const creatorStorage = memoryDurableStorage();
			const creator = { ...f.context(), objectId: f.forum.id, storage: creatorStorage.storage };
			const env = { ...f.env, FORUM_COORDINATOR: namespace };

			// First attempt gets invalid 200 acknowledgment -> fails as committed_result_unavailable (503),
			// leaves BOTH pending plan and wake row intact, and writes zero target threads!
			await expectCommittedResultUnavailable(await handleForumCoordinatorRequest(request(), env, creator));
			expect(targetCalls).toBe(0);
			expect(await creatorStorage.storage.get("thread-mutation/pending")).toBeDefined();
			expect(
				await testEnv.BICKR_D1.prepare(`SELECT coordinator_id FROM thread_mutation_wakes WHERE coordinator_id = ?`).bind(f.forum.id).first(),
			).toEqual({ coordinator_id: f.forum.id });
			expect(
				await testEnv.BICKR_D1.prepare(`SELECT count(*) AS count FROM threads_index WHERE forum_id = ? AND title = ?`).bind(f.forum.id, "Retained handoff").first(),
			).toEqual({ count: 0 });

			// Retry reaches real target -> commits with { ok: true, data: { committed: true } },
			// writes the thread once, and clears BOTH pending plan and wake row!
			const retried = await handleForumCoordinatorRequest(request(), env, creator);
			expect(retried.status).toBe(201);
			expect(targetCalls).toBeGreaterThanOrEqual(1);
			expect(await creatorStorage.storage.get("thread-mutation/pending")).toBeUndefined();
			expect(
				await testEnv.BICKR_D1.prepare(`SELECT coordinator_id FROM thread_mutation_wakes WHERE coordinator_id = ?`).bind(f.forum.id).first(),
			).toBeNull();
			expect(
				await testEnv.BICKR_D1.prepare(`SELECT count(*) AS count FROM threads_index WHERE forum_id = ? AND title = ?`).bind(f.forum.id, "Retained handoff").first(),
			).toEqual({ count: 1 });
		},
	);
});
