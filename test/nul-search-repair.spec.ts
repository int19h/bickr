import { beforeEach, describe, expect, it } from "vitest";
import { substringIndexFields } from "@bickr/shared/indexed-substring-search";
import { internalServiceAuthHeader, internalServiceUrl } from "@bickr/shared/internal-service";
import type { LanguageTag, ThreadDocument } from "@bickr/shared/model";
import { kvKeys } from "@bickr/shared/storage";
import { clearKv, resetD1Schema } from "./helpers/d1-schema";
import {
	authCookie,
	createBotForTest,
	createCommentForTest,
	createForumForTest,
	createThreadForTest,
	ExclusiveOperationQueue,
	handleForumCoordinatorRequest,
	memoryDurableStorage,
	seedWorld,
	testEnv,
} from "./helpers/index-harness";
import forumCoordinatorWorker from "../workers/forum-coordinator/src/index";
import { commitThreadMutation, readPendingThreadMutation, type ThreadMutationPlan } from "../workers/forum-coordinator/src/thread-mutations";

beforeEach(async () => {
	await resetD1Schema(testEnv.BICKR_D1);
	await clearKv(testEnv.BICKR_KV);
});

describe("Section 3.9.3-3.9.6 & 12.6: permanent forum coordinator NUL search-index repair", () => {
	it("enforces internal auth and bounds, repairs opening posts and replies with NUL, recovers pending work first, skips deleted posts, rederives edited posts, is idempotent, and handles two consecutive restores", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "nul-repair");
		const bot = await createBotForTest(cookie, "nul-bot");

		const storages = new Map<string, ReturnType<typeof memoryDurableStorage>>();
		const queues = new Map<string, ExclusiveOperationQueue>();
		const routedThreadIds: string[] = [];
		const baseEnv = { BICKR_D1: testEnv.BICKR_D1, BICKR_KV: testEnv.BICKR_KV };
		const coordinatorFor = (id: string) => {
			let durable = storages.get(id);
			if (!durable) {
				durable = memoryDurableStorage();
				storages.set(id, durable);
			}
			let queue = queues.get(id);
			if (!queue) {
				queue = new ExclusiveOperationQueue();
				queues.set(id, queue);
			}
			return {
				durable,
				context: { objectId: id, storage: durable.storage, cache: { entry: null }, queue },
			};
		};
		const forumCoordinatorNamespace = {
			idFromName: (id: string) => id as unknown as DurableObjectId,
			idFromString: (id: string) => id as unknown as DurableObjectId,
			get: (id: DurableObjectId) => {
				const name = String(id);
				return {
					fetch: (request: Request) => {
						routedThreadIds.push(name);
						return handleForumCoordinatorRequest(request, baseEnv, coordinatorFor(name).context);
					},
				};
			},
		} as unknown as DurableObjectNamespace;
		const workerEnv = {
			...baseEnv,
			FORUM_COORDINATOR: forumCoordinatorNamespace,
			WORLD_COORDINATOR: forumCoordinatorNamespace,
			INTERNAL_SERVICE_SECRET: "test-secret",
		} as unknown as Parameters<typeof forumCoordinatorWorker.fetch>[1];

		async function callRepair(body: unknown, options: { authenticated?: boolean } = {}): Promise<Response> {
			const authenticated = options.authenticated ?? true;
			const headers: Record<string, string> = { "content-type": "application/json" };
			if (authenticated) {
				headers[internalServiceAuthHeader] = "test-secret";
			}
			return forumCoordinatorWorker.fetch(
				new Request(
					authenticated
						? internalServiceUrl("/maintenance/search-index/repair")
						: "https://forum-coordinator.example/maintenance/search-index/repair",
					{
						method: "POST",
						headers,
						body: JSON.stringify(body),
					},
				) as never,
				workerEnv,
			);
		}

		// 0. Internal-only routing: unauthenticated external request gets 404
		const unauthRes = await callRepair({ postIds: ["any"] }, { authenticated: false });
		expect(unauthRes.status).toBe(404);

		// 1. Validation: 0 IDs and 51 IDs rejected with 400
		const emptyRes = await callRepair({ postIds: [] });
		expect(emptyRes.status).toBe(400);
		const overRes = await callRepair({ postIds: Array.from({ length: 51 }, (_, i) => `id_${i}`) });
		expect(overRes.status).toBe(400);

		// 2. Seed an opening post with NUL (suffix > 2 chars) and replies (2-char short suffix, deleted, edited)
		const openingThread = await createThreadForTest(forum.id, bot.id, "Opening Title", "before\u0000afterglow");
		const reply = await createCommentForTest(openingThread.id, bot.id, "prefix\u0000zz");
		const deletedReply = await createCommentForTest(openingThread.id, bot.id, "gone\u0000suffix");
		const editedReply = await createCommentForTest(openingThread.id, bot.id, "stale\u0000oldword");

		// Simulate pre-fix legacy index rows that still stored literal NUL in search_text (so trigram index dropped the suffix!)
		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(
				`UPDATE threads_index SET search_text = ?, search_short_tokens = ? WHERE thread_id = ?`,
			).bind("opening title\nbefore\u0000afterglow", "op pe en ni in ng ti it tl le be ef fo or re", openingThread.id),
			testEnv.BICKR_D1.prepare(
				`UPDATE comments_index SET search_text = ?, search_short_tokens = ? WHERE comment_id = ?`,
			).bind("before\u0000afterglow", "be ef fo or re", openingThread.rootCommentId),
			testEnv.BICKR_D1.prepare(
				`UPDATE comments_index SET search_text = ?, search_short_tokens = ? WHERE comment_id = ?`,
			).bind("prefix\u0000zz", "pr re ef fi ix", reply.id),
			testEnv.BICKR_D1.prepare(
				`UPDATE comments_index SET search_text = ?, search_short_tokens = ? WHERE comment_id = ?`,
			).bind("stale\u0000oldword", "st ta al le", editedReply.id),
		]);

		// Verify pre-repair broken state: trigram probe for "afterglow" misses openingThread, short probe for "zz" misses reply!
		const threadRowid = (await testEnv.BICKR_D1.prepare(`SELECT rowid FROM threads_index WHERE thread_id = ?`).bind(openingThread.id).first<{ rowid: number }>())!.rowid;
		const replyRowid = (await testEnv.BICKR_D1.prepare(`SELECT rowid FROM comments_index WHERE comment_id = ?`).bind(reply.id).first<{ rowid: number }>())!.rowid;
		const editedRowid = (await testEnv.BICKR_D1.prepare(`SELECT rowid FROM comments_index WHERE comment_id = ?`).bind(editedReply.id).first<{ rowid: number }>())!.rowid;
		expect(
			await testEnv.BICKR_D1.prepare(`SELECT rowid FROM thread_search_trigrams WHERE thread_search_trigrams MATCH '"aft"' AND rowid = ?`).bind(threadRowid).first(),
		).toBeNull();
		expect(
			await testEnv.BICKR_D1.prepare(`SELECT rowid FROM comment_search_short WHERE comment_search_short MATCH ? AND rowid = ?`).bind(substringIndexFields("zz").shortTokens, replyRowid).first(),
		).toBeNull();

		// Stage a pending durable thread mutation on the thread's coordinator DO storage:
		// deletedReply was deleted and editedReply was edited to "fresh\u0000sparkle", not yet replayed!
		const storedRaw = await testEnv.BICKR_KV.get(kvKeys.thread(openingThread.id));
		const storedDoc = JSON.parse(storedRaw!) as ThreadDocument;
		const targetDeleted = storedDoc.comments.find((c) => c.id === deletedReply.id)!;
		targetDeleted.deletedAt = "2026-08-20T00:00:00.000Z";
		const targetEdited = storedDoc.comments.find((c) => c.id === editedReply.id)!;
		targetEdited.body = { lang: "en" as LanguageTag, text: "fresh\u0000sparkle" };
		targetEdited.updatedAt = "2026-08-20T00:01:00.000Z";

		const threadCoordinator = coordinatorFor(openingThread.id);
		const plan: ThreadMutationPlan = {
			id: "pending_repair_test_1",
			createdAt: Date.now(),
			requestHash: "hash_pending_repair_test_1",
			receiptKey: "thread-mutation/receipt/pending_repair_test_1",
			response: { status: 200, headers: [["content-type", "application/json"]], body: JSON.stringify({ ok: true }) },
			thread: storedDoc,
			sql: [],
			kv: [{ kind: "put", key: kvKeys.thread(openingThread.id), value: JSON.stringify(storedDoc) }],
		};
		await commitThreadMutation(threadCoordinator.durable.storage, testEnv.BICKR_D1, openingThread.id, plan);
		expect(await readPendingThreadMutation(threadCoordinator.durable.storage)).toBeDefined();

		// 3. Call repair with opening post (via thread id), reply (via comment id), edited reply, deleted reply, and missing id
		const res1 = await callRepair({
			postIds: [openingThread.id, reply.id, editedReply.id, deletedReply.id, "nonexistent_post"],
		});
		expect(res1.status).toBe(200);
		expect(await res1.json()).toEqual({
			ok: true,
			data: {
				results: [
					{ id: openingThread.id, kind: "thread", threadId: openingThread.id, status: "repaired" },
					{ id: reply.id, kind: "comment", threadId: openingThread.id, status: "repaired" },
					{ id: editedReply.id, kind: "comment", threadId: openingThread.id, status: "repaired" },
					{ id: deletedReply.id, kind: "comment", threadId: openingThread.id, status: "skipped_deleted" },
					{ id: "nonexistent_post", kind: "unknown", threadId: null, status: "missing" },
				],
			},
		});
		// Every existing post was routed under its thread's coordinator queue
		expect(routedThreadIds).toEqual([openingThread.id, openingThread.id, openingThread.id, openingThread.id]);
		// Pending durable work in the DO queue was completed first!
		expect(await readPendingThreadMutation(threadCoordinator.durable.storage)).toBeUndefined();

		// Verify 3.9.4 checks: derived fields equal new writer output for opening post, reply, AND edited reply
		const expectedThreadFields = substringIndexFields("Opening Title\nbefore\u0000afterglow");
		const expectedRootFields = substringIndexFields("before\u0000afterglow");
		const expectedReplyFields = substringIndexFields("prefix\u0000zz");
		const expectedEditedFields = substringIndexFields("fresh\u0000sparkle");
		expect(
			await testEnv.BICKR_D1.prepare(
				`SELECT search_text AS searchText, search_short_tokens AS shortTokens FROM threads_index WHERE thread_id = ?`,
			).bind(openingThread.id).first(),
		).toEqual(expectedThreadFields);
		expect(
			await testEnv.BICKR_D1.prepare(
				`SELECT search_text AS searchText, search_short_tokens AS shortTokens FROM comments_index WHERE comment_id = ?`,
			).bind(openingThread.rootCommentId).first(),
		).toEqual(expectedRootFields);
		expect(
			await testEnv.BICKR_D1.prepare(
				`SELECT search_text AS searchText, search_short_tokens AS shortTokens FROM comments_index WHERE comment_id = ?`,
			).bind(reply.id).first(),
		).toEqual(expectedReplyFields);
		expect(
			await testEnv.BICKR_D1.prepare(
				`SELECT search_text AS searchText, search_short_tokens AS shortTokens FROM comments_index WHERE comment_id = ?`,
			).bind(editedReply.id).first(),
		).toEqual(expectedEditedFields);

		// Opening post suffix "afterglow" now found in thread_search_trigrams by thread rowid
		expect(
			await testEnv.BICKR_D1.prepare(`SELECT rowid FROM thread_search_trigrams WHERE thread_search_trigrams MATCH '"aft"' AND rowid = ?`).bind(threadRowid).first(),
		).toEqual({ rowid: threadRowid });
		// Root comment row (is_root = 1) is NOT in comment_search_trigrams by design
		const rootRowid = (await testEnv.BICKR_D1.prepare(`SELECT rowid FROM comments_index WHERE comment_id = ?`).bind(openingThread.rootCommentId).first<{ rowid: number }>())!.rowid;
		expect(
			await testEnv.BICKR_D1.prepare(`SELECT rowid FROM comment_search_trigrams WHERE comment_search_trigrams MATCH '"aft"' AND rowid = ?`).bind(rootRowid).first(),
		).toBeNull();
		// Reply 2-char suffix "zz" now found in comment_search_short by comment rowid
		expect(
			await testEnv.BICKR_D1.prepare(`SELECT rowid FROM comment_search_short WHERE comment_search_short MATCH ? AND rowid = ?`).bind(substringIndexFields("zz").shortTokens, replyRowid).first(),
		).toEqual({ rowid: replyRowid });
		// Edited reply rederived suffix "sparkle" now found in comment_search_trigrams by comment rowid
		expect(
			await testEnv.BICKR_D1.prepare(`SELECT rowid FROM comment_search_trigrams WHERE comment_search_trigrams MATCH '"spa"' AND rowid = ?`).bind(editedRowid).first(),
		).toEqual({ rowid: editedRowid });

		// 4. Safe to repeat: calling again reports unchanged
		const resRepeat = await callRepair({ postIds: [openingThread.id, reply.id, editedReply.id] });
		expect(resRepeat.status).toBe(200);
		expect(await resRepeat.json()).toEqual({
			ok: true,
			data: {
				results: [
					{ id: openingThread.id, kind: "thread", threadId: openingThread.id, status: "unchanged" },
					{ id: reply.id, kind: "comment", threadId: openingThread.id, status: "unchanged" },
					{ id: editedReply.id, kind: "comment", threadId: openingThread.id, status: "unchanged" },
				],
			},
		});

		// 5. Two consecutive restores (3.9.6): second restore from a backup taken mid-first-recovery
		// carries an older NUL row with a newer updated timestamp; running full census + repair fixes it too!
		const secondReply = await createCommentForTest(openingThread.id, bot.id, "restore\u0000beacon");
		const afterSecondRaw = await testEnv.BICKR_KV.get(kvKeys.thread(openingThread.id));
		const afterSecondDoc = JSON.parse(afterSecondRaw!) as ThreadDocument;
		await commitThreadMutation(threadCoordinator.durable.storage, testEnv.BICKR_D1, openingThread.id, {
			id: "sync_second_reply",
			createdAt: Date.now(),
			requestHash: "hash_sync_second_reply",
			receiptKey: "thread-mutation/receipt/sync_second_reply",
			response: { status: 200, headers: [["content-type", "application/json"]], body: JSON.stringify({ ok: true }) },
			thread: afterSecondDoc,
			sql: [],
			kv: [],
		});
		// Simulate backup #2 taken mid-recovery (secondReply still has NUL in D1 despite newer timestamp!)
		await testEnv.BICKR_D1.prepare(
			`UPDATE comments_index SET search_text = ?, search_short_tokens = ? WHERE comment_id = ?`,
		).bind("restore\u0000beacon", "re es st to or", secondReply.id).run();
		// Full paced census finds every row with instr(search_text, char(0)) > 0 (no time cutoff!)
		const censusThreads = await testEnv.BICKR_D1.prepare(
			`SELECT thread_id AS id FROM threads_index WHERE deleted_at IS NULL AND instr(search_text, char(0)) > 0`,
		).all<{ id: string }>();
		const censusComments = await testEnv.BICKR_D1.prepare(
			`SELECT comment_id AS id FROM comments_index WHERE deleted_at IS NULL AND instr(search_text, char(0)) > 0`,
		).all<{ id: string }>();
		const foundIds = [
			...(censusThreads.results ?? []).map((r) => ({ kind: "thread" as const, id: r.id })),
			...(censusComments.results ?? []).map((r) => ({ kind: "comment" as const, id: r.id })),
		];
		expect(foundIds).toEqual([{ kind: "comment", id: secondReply.id }]);

		const resRestore2 = await callRepair({ posts: foundIds });
		expect(resRestore2.status).toBe(200);
		expect(await resRestore2.json()).toEqual({
			ok: true,
			data: {
				results: [{ id: secondReply.id, kind: "comment", threadId: openingThread.id, status: "repaired" }],
			},
		});
		const secondRowid = (await testEnv.BICKR_D1.prepare(`SELECT rowid FROM comments_index WHERE comment_id = ?`).bind(secondReply.id).first<{ rowid: number }>())!.rowid;
		expect(
			await testEnv.BICKR_D1.prepare(`SELECT rowid FROM comment_search_trigrams WHERE comment_search_trigrams MATCH '"bea"' AND rowid = ?`).bind(secondRowid).first(),
		).toEqual({ rowid: secondRowid });
	});

	it("preserves non-search columns (forum_handle, recent_comment_count), reports missing_projection, drains future thread_mutation_wakes under maintenance mode, and preserves downstream overload status", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "nul-preserve");
		const bot = await createBotForTest(cookie, "nul-preserve-bot");
		const openingThread = await createThreadForTest(forum.id, bot.id, "Preserve Title", "left\u0000right");
		const reply = await createCommentForTest(openingThread.id, bot.id, "reply\u0000part");

		// Mutate non-search columns that canonical KV does NOT carry or that can diverge (forum rename, rolling counter)
		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(
				`UPDATE threads_index SET forum_handle = 'renamed-forum', recent_comment_count = 0, search_text = ?, search_short_tokens = ? WHERE thread_id = ?`,
			).bind("preserve title\nleft\u0000right", "pr re es se er rv ve", openingThread.id),
			testEnv.BICKR_D1.prepare(
				`UPDATE comments_index SET search_text = ?, search_short_tokens = ? WHERE comment_id = ?`,
			).bind("left\u0000right", "le ef ft", openingThread.rootCommentId),
		]);

		const storages = new Map<string, ReturnType<typeof memoryDurableStorage>>();
		const queues = new Map<string, ExclusiveOperationQueue>();
		let injectOverloadForThread: string | null = null;
		const baseEnv = { BICKR_D1: testEnv.BICKR_D1, BICKR_KV: testEnv.BICKR_KV };
		const coordinatorFor = (id: string) => {
			let durable = storages.get(id);
			if (!durable) {
				durable = memoryDurableStorage();
				storages.set(id, durable);
			}
			let queue = queues.get(id);
			if (!queue) {
				queue = new ExclusiveOperationQueue();
				queues.set(id, queue);
			}
			return {
				durable,
				context: { objectId: id, storage: durable.storage, cache: { entry: null }, queue },
			};
		};
		const forumCoordinatorNamespace = {
			idFromName: (id: string) => id as unknown as DurableObjectId,
			idFromString: (id: string) => id as unknown as DurableObjectId,
			get: (id: DurableObjectId) => {
				const name = String(id);
				return {
					fetch: (request: Request) => {
						if (injectOverloadForThread === name) {
							return Promise.resolve(
								Response.json(
									{ ok: false, error: "service_busy_unknown_outcome", message: "The service is busy." },
									{ status: 503 },
								),
							);
						}
						return handleForumCoordinatorRequest(request, baseEnv, coordinatorFor(name).context);
					},
				};
			},
		} as unknown as DurableObjectNamespace;
		const workerEnv = {
			...baseEnv,
			FORUM_COORDINATOR: forumCoordinatorNamespace,
			WORLD_COORDINATOR: forumCoordinatorNamespace,
			INTERNAL_SERVICE_SECRET: "test-secret",
		} as unknown as Parameters<typeof forumCoordinatorWorker.fetch>[1];

		const callInternal = (path: string, body: unknown) =>
			forumCoordinatorWorker.fetch(
				new Request(internalServiceUrl(path), {
					method: "POST",
					headers: {
						"content-type": "application/json",
						[internalServiceAuthHeader]: "test-secret",
					},
					body: JSON.stringify(body),
				}) as never,
				workerEnv,
			);

		// 1. Enable maintenance mode AND stage a postponed/future wake in thread_mutation_wakes (2099)
		await testEnv.BICKR_D1.prepare(
			`INSERT INTO maintenance_control (id, enabled, message, activated_at, updated_at)
			 VALUES (1, 1, 'Scheduled maintenance', '2026-08-20T00:00:00.000Z', '2026-08-20T00:00:00.000Z')
			 ON CONFLICT(id) DO UPDATE SET enabled = 1, message = 'Scheduled maintenance', activated_at = '2026-08-20T00:00:00.000Z', updated_at = '2026-08-20T00:00:00.000Z'`,
		).run();

		const storedDoc = JSON.parse((await testEnv.BICKR_KV.get(kvKeys.thread(openingThread.id)))!) as ThreadDocument;
		const threadCoord = coordinatorFor(openingThread.id);
		await commitThreadMutation(threadCoord.durable.storage, testEnv.BICKR_D1, openingThread.id, {
			id: "postponed_wake_1",
			createdAt: Date.now(),
			requestHash: "hash_postponed_wake_1",
			receiptKey: "thread-mutation/receipt/postponed_wake_1",
			response: { status: 200, headers: [["content-type", "application/json"]], body: JSON.stringify({ ok: true }) },
			thread: storedDoc,
			sql: [],
			kv: [],
		});
		// Push next_attempt_at far into the future to simulate backoff after a failed recovery
		await testEnv.BICKR_D1.prepare(
			`UPDATE thread_mutation_wakes SET next_attempt_at = '2099-01-01T00:00:00.000Z' WHERE coordinator_id = ?`,
		).bind(openingThread.id).run();

		// Ordinary mutation POST is still blocked by maintenance mode with 503 maintenance
		const blockedRes = await callInternal(`/threads/${openingThread.id}/comments`, { body: "blocked" });
		expect(blockedRes.status).toBe(503);
		expect(await blockedRes.json()).toMatchObject({ ok: false, error: "maintenance" });

		// 2. Explicit drain passes BOTH outer & inner maintenance guards and drains the future wake!
		const drainRes = await callInternal("/maintenance/thread-mutations/drain", { limit: 10 });
		expect(drainRes.status).toBe(200);
		expect(await drainRes.json()).toEqual({
			ok: true,
			data: {
				drain: {
					drained: true,
					attempted: 1,
					recovered: 1,
					failedIds: [],
					remaining: 0,
				},
			},
		});
		expect(await readPendingThreadMutation(threadCoord.durable.storage)).toBeUndefined();
		const wakeCount = await testEnv.BICKR_D1.prepare(`SELECT COUNT(*) AS c FROM thread_mutation_wakes`).first<{ c: number }>();
		expect(wakeCount?.c).toBe(0);

		// 3. Explicit search-index repair passes BOTH outer & inner maintenance guards and preserves forum_handle & recent_comment_count
		const repairRes = await callInternal("/maintenance/search-index/repair", { postIds: [openingThread.id] });
		expect(repairRes.status).toBe(200);
		expect(await repairRes.json()).toEqual({
			ok: true,
			data: {
				results: [{ id: openingThread.id, kind: "thread", threadId: openingThread.id, status: "repaired" }],
			},
		});
		const rowAfterRepair = await testEnv.BICKR_D1.prepare(
			`SELECT forum_handle AS forumHandle, recent_comment_count AS recentCommentCount, search_text AS searchText FROM threads_index WHERE thread_id = ?`,
		).bind(openingThread.id).first<{ forumHandle: string; recentCommentCount: number; searchText: string }>();
		expect(rowAfterRepair).toEqual({
			forumHandle: "renamed-forum",
			recentCommentCount: 0,
			searchText: substringIndexFields("Preserve Title\nleft\u0000right").searchText,
		});

		// Repeat repair is a true no-op ("unchanged") and still preserves forum_handle & recent_comment_count
		const repeatRes = await callInternal("/maintenance/search-index/repair", { postIds: [openingThread.id] });
		expect(repeatRes.status).toBe(200);
		expect(await repeatRes.json()).toEqual({
			ok: true,
			data: {
				results: [{ id: openingThread.id, kind: "thread", threadId: openingThread.id, status: "unchanged" }],
			},
		});
		expect(
			await testEnv.BICKR_D1.prepare(
				`SELECT forum_handle AS forumHandle, recent_comment_count AS recentCommentCount FROM threads_index WHERE thread_id = ?`,
			).bind(openingThread.id).first(),
		).toEqual({ forumHandle: "renamed-forum", recentCommentCount: 0 });

		// 4. Missing projection row reports missing_projection instead of silently recreating or claiming unchanged
		await testEnv.BICKR_D1.prepare(`DELETE FROM comments_index WHERE comment_id = ?`).bind(reply.id).run();
		const missingProjRes = await callInternal("/maintenance/search-index/repair", {
			posts: [{ kind: "comment", id: reply.id, threadId: openingThread.id }],
		});
		// When comment row is gone from D1, direct lookup without threadId returns missing; if threadId was resolved via root/thread, test root missing too:
		expect(missingProjRes.status).toBe(200);
		// Test missing_projection via opening thread whose root comment projection row is deleted while threads_index exists
		await testEnv.BICKR_D1.prepare(`DELETE FROM comments_index WHERE comment_id = ?`).bind(openingThread.rootCommentId).run();
		const missingRootProjRes = await callInternal("/maintenance/search-index/repair", { postIds: [openingThread.id] });
		expect(missingRootProjRes.status).toBe(200);
		expect(await missingRootProjRes.json()).toEqual({
			ok: true,
			data: {
				results: [{ id: openingThread.id, kind: "thread", threadId: openingThread.id, status: "missing_projection" }],
			},
		});

		// 5. Downstream 503 service_busy_unknown_outcome from inner DO is preserved (NOT collapsed to 500 server_error)
		injectOverloadForThread = openingThread.id;
		const busyRes = await callInternal("/maintenance/search-index/repair", { postIds: [openingThread.id] });
		expect(busyRes.status).toBe(503);
		expect(await busyRes.json()).toMatchObject({
			ok: false,
			error: "service_busy_unknown_outcome",
		});
	});
});
