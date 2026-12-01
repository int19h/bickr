import { describe, expect, it } from "vitest";
import { substringIndexFields } from "@bickr/shared/indexed-substring-search";
import { parsePostSearchRequest, searchPosts } from "@bickr/shared/post-search";
import {
	editCommentBody,
	forumActivitySince,
	listThreadsPageWithReadState,
	recordThreadRead,
	threadActivitySince,
	threadWithReadState,
	upsertThreadIndexProjection,
} from "@bickr/shared/social";
import { onRequestPost as spotlightSendRoute } from "../apps/web/functions/api/worlds/[worldHandle]/forums/[forumHandle]/spotlight/send";
import { onRequestGet as forumActivityRoute } from "../apps/web/functions/api/worlds/[worldHandle]/forums/[forumHandle]/activity";
import { onRequestGet as threadActivityRoute } from "../apps/web/functions/api/worlds/[worldHandle]/forums/[forumHandle]/threads/[threadId]/activity";
import { onRequestGet as forumThreadsRoute } from "../apps/web/functions/api/worlds/[worldHandle]/forums/[forumHandle]/threads";
import {
	authCookie,
	contextFor,
	createBotForTest,
	createCommentForTest,
	createForumForTest,
	createThreadForTest,
	jsonRequest,
	readThread,
	seedWorld,
	testEnv,
} from "./helpers/index-harness";

describe("Milestone 1 server runtime checks on workerd D1 (3.9.7, 6.4, 6.5, 6.6)", () => {
	it("3.9.1 & 3.9.7: all post writers replace NUL with space in search_text and set matching short tokens while preserving visible text", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "nul-writers");
		const bot = await createBotForTest(cookie, "nul-bot");

		// 1. Opening post with NUL (thread writer)
		const thread = await createThreadForTest(forum.id, bot.id, "Alpha\u0000Title", "Red\u0000fox and red\u0000ox");
		const threadRow = (await testEnv.BICKR_D1.prepare(
			`SELECT title, body_preview AS bodyPreview, search_text AS searchText, search_short_tokens AS shortTokens
			 FROM threads_index WHERE thread_id = ?`,
		).bind(thread.id).first<{ title: string; bodyPreview: string; searchText: string; shortTokens: string }>())!;
		expect(threadRow.title).toBe("Alpha\u0000Title"); // Visible text unchanged
		expect(threadRow.searchText).not.toContain("\u0000");
		expect(threadRow.searchText).toBe("alpha title\nred fox and red ox");
		expect(threadRow.shortTokens).toBe(substringIndexFields("Alpha\u0000Title\nRed\u0000fox and red\u0000ox").shortTokens);

		// 2. Reply writer with NUL
		const reply = await createCommentForTest(thread.id, bot.id, "Blue\u0000wolf\u0000zy");
		const replyRow = (await testEnv.BICKR_D1.prepare(
			`SELECT search_text AS searchText, search_short_tokens AS shortTokens FROM comments_index WHERE comment_id = ?`,
		).bind(reply.id).first<{ searchText: string; shortTokens: string }>())!;
		expect(replyRow.searchText).toBe("blue wolf zy");
		expect(replyRow.shortTokens).toBe(substringIndexFields("Blue\u0000wolf\u0000zy").shortTokens);

		// Search finds text after NUL (trigram "fox", "wolf", cross-NUL "d f", short "ox", "zy")
		for (const [q, expectedId] of [
			["fox", `thread:${thread.id}`],
			["d f", `thread:${thread.id}`],
			["ox", `thread:${thread.id}`],
			["wolf", `comment:${reply.id}`],
			["e w", `comment:${reply.id}`],
			["zy", `comment:${reply.id}`],
		] as const) {
			const res = await searchPosts(testEnv.BICKR_D1, parsePostSearchRequest({ query: q, world: "patch-notes" }));
			expect(res.results.map((r) => r.id), q).toContain(expectedId);
		}

		// 3. Edit writer with NUL
		const currentThread = await readThread(testEnv.BICKR_KV, thread.id);
		await editCommentBody(testEnv.BICKR_KV, testEnv.BICKR_D1, currentThread, {
			commentId: reply.id,
			text: "Edited\u0000quartz",
			expectedBody: "Blue\u0000wolf\u0000zy",
		});
		const editedRow = (await testEnv.BICKR_D1.prepare(
			`SELECT search_text AS searchText, search_short_tokens AS shortTokens FROM comments_index WHERE comment_id = ?`,
		).bind(reply.id).first<{ searchText: string; shortTokens: string }>())!;
		expect(editedRow.searchText).toBe("edited quartz");
		expect(editedRow.shortTokens).toBe(substringIndexFields("Edited\u0000quartz").shortTokens);
		const editedHit = await searchPosts(testEnv.BICKR_D1, parsePostSearchRequest({ query: "quartz", world: "patch-notes" }));
		expect(editedHit.results.map((r) => r.id)).toEqual([`comment:${reply.id}`]);

		// 4. Projection repair writer (`upsertThreadIndexProjection`)
		const storedThread = await readThread(testEnv.BICKR_KV, thread.id);
		await upsertThreadIndexProjection(testEnv.BICKR_D1, storedThread);
		const repairedRow = (await testEnv.BICKR_D1.prepare(
			`SELECT search_text AS searchText, search_short_tokens AS shortTokens FROM threads_index WHERE thread_id = ?`,
		).bind(thread.id).first<{ searchText: string; shortTokens: string }>())!;
		expect(repairedRow.searchText).toBe("alpha title\nred fox and red ox");
		expect(repairedRow.shortTokens).toBe(threadRow.shortTokens);
	});

	it("6.5: spotlight send HTTP route rejects 41 threads with HTTP 400", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		await createForumForTest(cookie, "spot-cap");
		const bot = await createBotForTest(cookie, "spot-bot");
		const fortyOneIds = Array.from({ length: 41 }, (_, i) => `thr_${i + 1}`);
		const res = await spotlightSendRoute(
			contextFor<typeof spotlightSendRoute>(
				jsonRequest(
					"http://example.com/api/worlds/patch-notes/forums/spot-cap/spotlight/send",
					"POST",
					{ targetType: "threads", threadIds: fortyOneIds, botIds: [bot.id] },
					cookie,
				),
				{ worldHandle: "patch-notes", forumHandle: "spot-cap" },
			),
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ ok: false, error: "bad_request" });
	});

	it("6.4 & 6.6: capped banner/thread/read-state counts and unknown world/forum 404s on workerd D1", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "counts");
		const bot = await createBotForTest(cookie, "counter-bot");
		const owner = (await testEnv.BICKR_D1.prepare(
			`SELECT created_by_user_id AS id FROM worlds_index WHERE handle = 'patch-notes'`,
		).first<{ id: string }>())!;

		const tSeen = await createThreadForTest(forum.id, bot.id, "Seen Thread", "Body");
		const tUnseen = await createThreadForTest(forum.id, bot.id, "Unseen Thread", "Body");
		const seenAt = "2026-10-02T00:00:00.000Z";
		const f = substringIndexFields("counter reply");
		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(
				`UPDATE threads_index SET created_at = '2026-10-01T00:00:00.000Z', last_activity_at = '2026-10-03T00:00:00.000Z', comment_count = 150 WHERE thread_id = ?`,
			).bind(tSeen.id),
			testEnv.BICKR_D1.prepare(
				`UPDATE threads_index SET created_at = '2026-10-03T00:00:00.000Z', last_activity_at = '2026-10-03T00:00:00.000Z', comment_count = 150 WHERE thread_id = ?`,
			).bind(tUnseen.id),
		]);
		await recordThreadRead(testEnv.BICKR_D1, owner.id, tSeen.id, seenAt);

		// Insert 150 comments after seenAt on tSeen and 150 comments on tUnseen
		const commentStmts = [];
		for (let i = 1; i <= 150; i += 1) {
			const cTs = new Date(Date.parse("2026-10-02T01:00:00.000Z") + i * 1000).toISOString();
			commentStmts.push(
				testEnv.BICKR_D1.prepare(
					`INSERT INTO comments_index (
						comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
						body_preview, search_text, search_short_tokens, vote_score, created_at, is_root
					) VALUES (?, ?, ?, ?, ?, ?, 'Reply', ?, ?, 0, ?, 0)`,
				).bind(`cs_${i}`, tSeen.id, forum.worldId, forum.id, bot.id, bot.handle, f.searchText, f.shortTokens, cTs),
			);
			commentStmts.push(
				testEnv.BICKR_D1.prepare(
					`INSERT INTO comments_index (
						comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
						body_preview, search_text, search_short_tokens, vote_score, created_at, is_root
					) VALUES (?, ?, ?, ?, ?, ?, 'Reply', ?, ?, 0, ?, 0)`,
				).bind(`cu_${i}`, tUnseen.id, forum.worldId, forum.id, bot.id, bot.handle, f.searchText, f.shortTokens, cTs),
			);
		}
		for (let i = 0; i < commentStmts.length; i += 50) {
			await testEnv.BICKR_D1.batch(commentStmts.slice(i, i + 50));
		}

		const listRes = await listThreadsPageWithReadState(testEnv.BICKR_D1, forum.id, owner.id, { sort: "recent", limit: 20 });
		expect(listRes.threads.find((t) => t.id === tSeen.id)?.readState).toEqual({
			isNew: false,
			hasNewComments: true,
			newCommentCount: 100,
			capped: true,
		});
		expect(listRes.threads.find((t) => t.id === tUnseen.id)?.readState).toEqual({
			isNew: true,
			hasNewComments: false,
			newCommentCount: 150,
			capped: false,
		});

		const detailSeen = await threadWithReadState(
			testEnv.BICKR_D1,
			{ ...(await readThread(testEnv.BICKR_KV, tSeen.id)), createdAt: "2026-10-01T00:00:00.000Z", lastActivityAt: "2026-10-03T00:00:00.000Z" },
			owner.id,
		);
		expect(detailSeen.readState).toEqual({ isNew: false, hasNewComments: true, newCommentCount: 100, capped: true });

		// Thread activity route returns capped=true and newCommentCount=100
		const taRes = await threadActivityRoute(
			contextFor<typeof threadActivityRoute>(
				new Request(`http://example.com/api/worlds/patch-notes/forums/counts/threads/${tSeen.id}/activity?since=${encodeURIComponent(seenAt)}`),
				{ worldHandle: "patch-notes", forumHandle: "counts", threadId: tSeen.id },
			),
		);
		expect(taRes.status).toBe(200);
		expect(await taRes.json()).toMatchObject({
			ok: true,
			data: { activity: { newCommentCount: 100, capped: true } },
		});
		expect(await threadActivitySince(testEnv.BICKR_D1, tSeen.id, seenAt)).toMatchObject({ newCommentCount: 100, capped: true });

		// Forum activity route returns changedThreadCount + capped
		const faRes = await forumActivityRoute(
			contextFor<typeof forumActivityRoute>(
				new Request(`http://example.com/api/worlds/patch-notes/forums/counts/activity?paging=cursor&since=${encodeURIComponent(seenAt)}`),
				{ worldHandle: "patch-notes", forumHandle: "counts" },
			),
		);
		expect(faRes.status).toBe(200);
		expect(await faRes.json()).toMatchObject({
			ok: true,
			data: { activity: { changedThreadCount: 2, capped: false } },
		});
		expect(await forumActivitySince(testEnv.BICKR_D1, forum.id, seenAt)).toMatchObject({ changedThreadCount: 2, capped: false });

		// 6.6 Unknown world handle and unknown forum handle return 404
		const badForum = await forumThreadsRoute(
			contextFor<typeof forumThreadsRoute>(
				new Request("http://example.com/api/worlds/patch-notes/forums/no-such-forum/threads?paging=cursor"),
				{ worldHandle: "patch-notes", forumHandle: "no-such-forum" },
			),
		);
		expect(badForum.status).toBe(404);
		const badWorld = await forumThreadsRoute(
			contextFor<typeof forumThreadsRoute>(
				new Request("http://example.com/api/worlds/no-such-world/forums/counts/threads?paging=cursor"),
				{ worldHandle: "no-such-world", forumHandle: "counts" },
			),
		);
		expect(badWorld.status).toBe(404);
	});
});
