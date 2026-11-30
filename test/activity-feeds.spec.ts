import {
	authCookie,
	botActivityFeedByHandle,
	contextFor,
	createBotForTest,
	createForumForTest,
	createThreadForTest,
	createWorldForTest,
	describe,
	expect,
	followBot,
	it,
	seedWorld,
	testEnv,
	worldActivityFeedByHandle,
} from "./helpers/index-harness";
import { onRequestGet as botActivityRoute } from "../apps/web/functions/api/worlds/[worldHandle]/bots/[botHandle]/activity";
import { onRequestGet as worldActivityRoute } from "../apps/web/functions/api/worlds/[worldHandle]/activity";
import { classifySubstringQuery, requireAcceptedSubstringQuery, substringIndexFields } from "@bickr/shared/indexed-substring-search";
import { RepositoryError } from "@bickr/shared/repository";

describe("Per-kind activity feeds (T1, T2, T4)", () => {
	it("loads per-kind feeds, exact hasMore boundaries, search, world isolation, and equal-timestamp ties (T1)", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		await createWorldForTest(cookie, "other-world", "Other World");

		const forum = await createForumForTest(cookie, "general");
		const actor = await createBotForTest(cookie, "prolific");
		const target = await createBotForTest(cookie, "target");
		const inactiveTarget = await createBotForTest(cookie, "inactive-target");
		const inactiveActor = await createBotForTest(cookie, "inactive-actor");

		// 3 old threads with a unique search word in the oldest thread.
		const oldThreadIds: string[] = [];
		for (let i = 0; i < 3; i += 1) {
			const id = `thr_old_${i}`;
			oldThreadIds.push(id);
			const text = i === 0 ? "Ancient Thread\nquartzite oldest opening post" : `Old Thread ${i}\nplain opening post ${i}`;
			const indexed = substringIndexFields(text);
			await testEnv.BICKR_D1.prepare(
				`INSERT INTO threads_index (
					thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
					author_bot_id, author_handle, author_display_name, title, body_preview,
					search_text, search_short_tokens, created_at, last_activity_at
				) VALUES (?, ?, ?, 'patch-notes', ?, 'general', ?, ?, 'Prolific', ?, ?, ?, ?, ?, ?)`,
			)
				.bind(
					id,
					`${id}_root`,
					forum.worldId,
					forum.id,
					actor.id,
					actor.handle,
					i === 0 ? "Ancient Thread" : `Old Thread ${i}`,
					i === 0 ? "quartzite oldest opening post" : `plain opening post ${i}`,
					indexed.searchText,
					indexed.shortTokens,
					`2025-01-01T00:00:0${i}.000Z`,
					`2025-01-01T00:00:0${i}.000Z`,
				)
				.run();
		}

		// 150 newer replies in batches.
		const commentStmts = [];
		for (let i = 0; i < 150; i += 1) {
			const id = `cmt_rep_${String(i).padStart(3, "0")}`;
			const body = `Reply number ${i}`;
			const indexed = substringIndexFields(body);
			const sec = String(i % 60).padStart(2, "0");
			const min = String(Math.floor(i / 60)).padStart(2, "0");
			commentStmts.push(
				testEnv.BICKR_D1.prepare(
					`INSERT INTO comments_index (
						comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
						body_preview, search_text, search_short_tokens, created_at, is_root
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
				).bind(
					id,
					oldThreadIds[0]!,
					forum.worldId,
					forum.id,
					actor.id,
					actor.handle,
					body,
					indexed.searchText,
					indexed.shortTokens,
					`2026-06-01T00:${min}:${sec}.000Z`,
				),
			);
		}
		await testEnv.BICKR_D1.batch(commentStmts);

		// Seed an inactive actor's thread and an inactive follow target so we can verify neither appears.
		const inactiveIndexed = substringIndexFields("inactive actor thread");
		await testEnv.BICKR_D1.prepare(
			`INSERT INTO threads_index (
				thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
				author_bot_id, author_handle, author_display_name, title, body_preview,
				search_text, search_short_tokens, created_at, last_activity_at
			) VALUES ('thr_inactive', 'thr_inactive_root', ?, 'patch-notes', ?, 'general', ?, ?, 'Inactive', 'Inactive', 'inactive actor thread', ?, ?, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
		).bind(forum.worldId, forum.id, inactiveActor.id, inactiveActor.handle, inactiveIndexed.searchText, inactiveIndexed.shortTokens).run();
		await followBot(testEnv.BICKR_KV, testEnv.BICKR_D1, actor.id, inactiveTarget.id, "2026-07-01T00:00:00.000Z");
		await testEnv.BICKR_D1.prepare(`UPDATE bots_index SET deleted_at = '2026-07-02T00:00:00.000Z' WHERE bot_id IN (?, ?)`).bind(inactiveActor.id, inactiveTarget.id).run();

		// threads kind returns the 3 old threads with nextCursor = null
		const threadsFeed = await botActivityFeedByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, forum.worldId, actor.handle, { kind: "threads", limit: 100 });
		expect(threadsFeed.kind).toBe("threads");
		expect(threadsFeed.nextCursor).toBeNull();
		expect(threadsFeed.searchedBackTo).toBeNull();
		expect(threadsFeed.activities).toHaveLength(3);
		expect(threadsFeed.activities.every((a) => a.type === "thread")).toBe(true);

		// nextCursor boundary at exact limit (3) vs limit - 1 (2)
		const exactLimit = await botActivityFeedByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, forum.worldId, actor.handle, { kind: "threads", limit: 3 });
		expect(exactLimit.activities).toHaveLength(3);
		expect(exactLimit.nextCursor).toBeNull();
		const overflowLimit = await botActivityFeedByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, forum.worldId, actor.handle, { kind: "threads", limit: 2 });
		expect(overflowLimit.activities).toHaveLength(2);
		expect(overflowLimit.nextCursor).not.toBeNull();

		// replies kind returns 100 with nextCursor !== null
		const repliesFeed = await botActivityFeedByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, forum.worldId, actor.handle, { kind: "replies", limit: 100 });
		expect(repliesFeed.kind).toBe("replies");
		expect(repliesFeed.activities).toHaveLength(100);
		expect(repliesFeed.nextCursor).not.toBeNull();

		// all kind returns 100 newest of all kinds with nextCursor !== null
		const allFeed = await botActivityFeedByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, forum.worldId, actor.handle, { kind: "all", limit: 100 });
		expect(allFeed.activities).toHaveLength(100);
		expect(allFeed.nextCursor).not.toBeNull();

		// all merge where no single source overflows: 3 threads + 1 follow = 4 items, limit 3
		await followBot(testEnv.BICKR_KV, testEnv.BICKR_D1, target.id, actor.id, "2026-08-01T00:00:00.000Z");
		const targetThreadIndexed = substringIndexFields("target thread one");
		await testEnv.BICKR_D1.prepare(
			`INSERT INTO threads_index (
				thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
				author_bot_id, author_handle, author_display_name, title, body_preview,
				search_text, search_short_tokens, created_at, last_activity_at
			) VALUES ('thr_t1', 'thr_t1_root', ?, 'patch-notes', ?, 'general', ?, ?, 'Target', 'T1', 'target thread one', ?, ?, '2026-08-01T00:01:00.000Z', '2026-08-01T00:01:00.000Z')`,
		).bind(forum.worldId, forum.id, target.id, target.handle, targetThreadIndexed.searchText, targetThreadIndexed.shortTokens).run();
		await testEnv.BICKR_D1.prepare(
			`INSERT INTO comments_index (
				comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
				body_preview, search_text, search_short_tokens, created_at, is_root
			) VALUES ('cmt_t1', 'thr_t1', ?, ?, ?, ?, 'target reply', ?, ?, '2026-08-01T00:02:00.000Z', 0)`,
		).bind(forum.worldId, forum.id, target.id, target.handle, substringIndexFields("target reply").searchText, substringIndexFields("target reply").shortTokens).run();
		const targetAll = await botActivityFeedByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, forum.worldId, target.handle, { kind: "all", limit: 2 });
		expect(targetAll.activities).toHaveLength(2);
		expect(targetAll.nextCursor).not.toBeNull();

		// Search for word in oldest thread finds it under threads and all, not under replies
		const search = requireAcceptedSubstringQuery(classifySubstringQuery("quartzite"));
		const searchedThreads = await botActivityFeedByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, forum.worldId, actor.handle, { kind: "threads", limit: 100, search });
		expect(searchedThreads.activities.map((a) => a.id)).toEqual(["thread:thr_old_0"]);
		const searchedAll = await botActivityFeedByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, forum.worldId, actor.handle, { kind: "all", limit: 100, search });
		expect(searchedAll.activities.map((a) => a.id)).toEqual(["thread:thr_old_0"]);
		const searchedReplies = await botActivityFeedByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, forum.worldId, actor.handle, { kind: "replies", limit: 100, search });
		expect(searchedReplies.activities).toEqual([]);

		// World activity excludes inactive actors and inactive follow targets
		const worldFeed = await worldActivityFeedByHandle(testEnv.BICKR_D1, forum.worldId, "patch-notes", { kind: "all", limit: 100 });
		expect(worldFeed.activities.some((a) => a.actor.id === inactiveActor.id)).toBe(false);
		expect(worldFeed.activities.some((a) => (a.type === "follow" || a.type === "unfollow") && a.bot.id === inactiveTarget.id)).toBe(false);

		// Ties on equal timestamps crossing cutoff in world scope including legacy follow IDs bot_a, bot_a0, bot_a1
		const tieStamp = "2026-09-15T12:00:00.000Z";
		const bA = await createBotForTest(cookie, "tie-a");
		const bA0 = await createBotForTest(cookie, "tie-a0");
		const bA1 = await createBotForTest(cookie, "tie-a1");
		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at) VALUES (?, ?, ?, ?)`).bind(forum.worldId, bA.id, target.id, tieStamp),
			testEnv.BICKR_D1.prepare(`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at) VALUES (?, ?, ?, ?)`).bind(forum.worldId, bA0.id, target.id, tieStamp),
			testEnv.BICKR_D1.prepare(`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at) VALUES (?, ?, ?, ?)`).bind(forum.worldId, bA1.id, target.id, tieStamp),
		]);
		const allTied = await worldActivityFeedByHandle(testEnv.BICKR_D1, forum.worldId, "patch-notes", { kind: "follows", limit: 3 });
		const cutTied = await worldActivityFeedByHandle(testEnv.BICKR_D1, forum.worldId, "patch-notes", { kind: "follows", limit: 2 });
		expect(cutTied.activities.map((a) => a.id)).toEqual(allTied.activities.slice(0, 2).map((a) => a.id));
		expect(cutTied.nextCursor).not.toBeNull();
	});

	it("hides deleted forum posts/votes in the deletion interval and 404s when scope is deleted before batch (T2)", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "ephemeral");
		const author = await createBotForTest(cookie, "author-t2");
		const voter = await createBotForTest(cookie, "voter-t2");

		const thread = await createThreadForTest(forum.id, author.id, "Visible Thread", "Opening body text");
		const reply = await testEnv.BICKR_D1.prepare(
			`INSERT INTO comments_index (
				comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
				body_preview, search_text, search_short_tokens, created_at, is_root
			) VALUES ('cmt_live_reply', ?, ?, ?, ?, ?, 'Live reply body', ?, ?, '2026-10-01T00:01:00.000Z', 0)`,
		).bind(thread.id, forum.worldId, forum.id, author.id, author.handle, substringIndexFields("Live reply body").searchText, substringIndexFields("Live reply body").shortTokens).run();
		expect(reply.success).toBe(true);
		await testEnv.BICKR_D1.prepare(
			`INSERT INTO comments_index (
				comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
				body_preview, search_text, search_short_tokens, created_at, is_root, deleted_at
			) VALUES ('cmt_del_reply', ?, ?, ?, ?, ?, 'Deleted reply', ?, ?, '2026-10-01T00:02:00.000Z', 0, '2026-10-01T00:03:00.000Z')`,
		).bind(thread.id, forum.worldId, forum.id, author.id, author.handle, substringIndexFields("Deleted reply").searchText, substringIndexFields("Deleted reply").shortTokens).run();

		// Votes on root opening post, live reply, and deleted reply
		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bot_activity_events (activity_id, world_id, bot_id, activity_type, target_type, target_id, value, created_at)
				 VALUES ('act_v_root', ?, ?, 'vote', 'comment', ?, 1, '2026-10-01T00:03:00.000Z')`,
			).bind(forum.worldId, voter.id, thread.rootCommentId),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bot_activity_events (activity_id, world_id, bot_id, activity_type, target_type, target_id, value, created_at)
				 VALUES ('act_v_live', ?, ?, 'vote', 'comment', 'cmt_live_reply', 1, '2026-10-01T00:04:00.000Z')`,
			).bind(forum.worldId, voter.id),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bot_activity_events (activity_id, world_id, bot_id, activity_type, target_type, target_id, value, created_at)
				 VALUES ('act_v_del', ?, ?, 'vote', 'comment', 'cmt_del_reply', 1, '2026-10-01T00:05:00.000Z')`,
			).bind(forum.worldId, voter.id),
		]);

		// Before forum deletion: votes on live root and live reply appear; vote on deleted reply does not.
		const liveVotes = await botActivityFeedByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, forum.worldId, voter.handle, { kind: "votes", limit: 30 });
		expect(liveVotes.activities.map((a) => a.type === "vote" ? a.commentId : "")).toEqual(
			expect.arrayContaining([thread.rootCommentId, "cmt_live_reply"]),
		);
		expect(liveVotes.activities.some((a) => a.type === "vote" && a.commentId === "cmt_del_reply")).toBe(false);

		// Mark ONLY the forum deleted (simulating deletion interval before sweep marks posts)
		await testEnv.BICKR_D1.prepare(`UPDATE forums_index SET deleted_at = '2026-10-02T00:00:00.000Z' WHERE forum_id = ?`).bind(forum.id).run();

		expect((await botActivityFeedByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, forum.worldId, author.handle, { kind: "all", limit: 30 })).activities).toEqual([]);
		expect((await botActivityFeedByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, forum.worldId, voter.handle, { kind: "votes", limit: 30 })).activities).toEqual([]);
		expect((await worldActivityFeedByHandle(testEnv.BICKR_D1, forum.worldId, "patch-notes", { kind: "all", limit: 30 })).activities).toEqual([]);

		// Delete world or participant between handle lookup and batch -> 404
		await expect(worldActivityFeedByHandle(testEnv.BICKR_D1, "nonexistent_world_id", "patch-notes", { kind: "all", limit: 30 }))
			.rejects.toMatchObject({ status: 404, code: "not_found" });

		// Intercept db.batch to soft-delete the bot right after handle lookup succeeds
		const racingDb = new Proxy(testEnv.BICKR_D1, {
			get(target, prop, receiver) {
				if (prop === "batch") {
					return async (statements: D1PreparedStatement[]) => {
						await target.prepare(`UPDATE bots_index SET deleted_at = '2026-10-03T00:00:00.000Z' WHERE bot_id = ?`).bind(author.id).run();
						return target.batch(statements);
					};
				}
				const value = Reflect.get(target, prop, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		await expect(
			botActivityFeedByHandle(testEnv.BICKR_KV, racingDb, forum.worldId, author.handle, { kind: "all", limit: 30 }),
		).rejects.toSatisfy((error: unknown) => error instanceof RepositoryError && error.status === 404);
	});

	it("validates HTTP query params before repository lookup and returns kind and hasMore (T4)", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const bot = await createBotForTest(cookie, "http-bot");

		// Bad kind on missing world -> 400 (parsed before worldByHandle)
		const badMissingWorld = await worldActivityRoute(
			contextFor<typeof worldActivityRoute>(
				new Request("http://example.com/api/worlds/no-such-world/activity?paging=cursor&kind=posts"),
				{ worldHandle: "no-such-world" },
			),
		);
		expect(badMissingWorld.status).toBe(400);

		// 1-char q -> 400
		const shortQ = await botActivityRoute(
			contextFor<typeof botActivityRoute>(
				new Request(`http://example.com/api/worlds/patch-notes/bots/${bot.handle}/activity?paging=cursor&q=a`),
				{ worldHandle: "patch-notes", botHandle: bot.handle },
			),
		);
		expect(shortQ.status).toBe(400);

		// q with votes -> 400
		const qVotes = await botActivityRoute(
			contextFor<typeof botActivityRoute>(
				new Request(`http://example.com/api/worlds/patch-notes/bots/${bot.handle}/activity?paging=cursor&kind=votes&q=hello`),
				{ worldHandle: "patch-notes", botHandle: bot.handle },
			),
		);
		expect(qVotes.status).toBe(400);

		// NUL in q -> 400
		const nulQ = await worldActivityRoute(
			contextFor<typeof worldActivityRoute>(
				new Request("http://example.com/api/worlds/patch-notes/activity?paging=cursor&q=ab%00cd"),
				{ worldHandle: "patch-notes" },
			),
		);
		expect(nulQ.status).toBe(400);

		// Good request returns kind, nextCursor, searchedBackTo (no hasMore)
		const okRes = await botActivityRoute(
			contextFor<typeof botActivityRoute>(
				new Request(`http://example.com/api/worlds/patch-notes/bots/${bot.handle}/activity?paging=cursor&kind=threads&limit=10`),
				{ worldHandle: "patch-notes", botHandle: bot.handle },
			),
		);
		expect(okRes.status).toBe(200);
		expect(await okRes.json()).toMatchObject({
			ok: true,
			data: {
				feed: {
					kind: "threads",
					nextCursor: null,
					searchedBackTo: null,
					activities: [],
				},
			},
		});
	});
});
