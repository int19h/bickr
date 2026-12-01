import {
	authCookie,
	contextFor,
	createBotForTest,
	createCommentForTest,
	createForumForTest,
	createThreadForTest,
	createWorldForTest,
	deleteBot,
	describe,
	expect,
	it,
	jsonRequest,
	patchBot,
	seedWorld,
	testEnv,
} from "./helpers/index-harness";
import { onRequestGet as postSearchRoute } from "../apps/web/functions/api/search/posts";
import { parsePostSearchRequest, searchPosts } from "@bickr/shared/post-search";
import { substringIndexFields } from "@bickr/shared/indexed-substring-search";
import type { PostSearchResponse } from "@bickr/shared/model";

async function queryPosts(queryString: string): Promise<Response> {
	return postSearchRoute(
		contextFor<typeof postSearchRoute>(
			new Request(`http://example.com/api/search/posts?paging=cursor${queryString ? `&${queryString}` : ""}`),
		),
	);
}

describe("Post search (T6, T2, C2)", () => {
	it("filters by world, forum, author, type, merges newest first, handles author lifecycle and handle reuse", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		await createWorldForTest(cookie, "second-world", "Second World");

		const forum1 = await createForumForTest(cookie, "alpha");
		const forum2 = await createForumForTest(cookie, "beta");

		const alice = await createBotForTest(cookie, "alice");
		const bob = await createBotForTest(cookie, "bob");
		const ghost = await createBotForTest(cookie, "ghost");

		// Also seed a second-world participant with the same handle "alice"
		const secondWorldRow = (await testEnv.BICKR_D1.prepare(
			`SELECT world_id AS id FROM worlds_index WHERE handle = 'second-world'`,
		).first<{ id: string }>())!;
		const secondForumId = "frm_second_alpha";
		await testEnv.BICKR_D1.prepare(
			`INSERT INTO forums_index (forum_id, world_id, world_handle, handle, description, created_by_user_id, created_at, updated_at)
			 VALUES (?, ?, 'second-world', 'alpha', 'Second alpha', 'usr_test', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
		).bind(secondForumId, secondWorldRow.id).run();

		// Create threads and replies
		const tAlice = await createThreadForTest(forum1.id, alice.id, "Lantern Title", "Opening with lantern light");
		const tBob = await createThreadForTest(forum2.id, bob.id, "Bob Lantern", "Bob opening with lantern");
		const tGhost = await createThreadForTest(forum1.id, ghost.id, "Ghost Lantern", "Ghost opening with lantern");
		const cAlice = await createCommentForTest(tBob.id, alice.id, "Alice lantern reply");
		const cGhost = await createCommentForTest(tAlice.id, ghost.id, "Ghost lantern reply");

		// Control timestamps for deterministic newest-first ordering
		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(`UPDATE threads_index SET created_at = '2026-10-01T01:00:00.000Z' WHERE thread_id = ?`).bind(tAlice.id),
			testEnv.BICKR_D1.prepare(`UPDATE threads_index SET created_at = '2026-10-01T02:00:00.000Z' WHERE thread_id = ?`).bind(tBob.id),
			testEnv.BICKR_D1.prepare(`UPDATE threads_index SET created_at = '2026-10-01T03:00:00.000Z' WHERE thread_id = ?`).bind(tGhost.id),
			testEnv.BICKR_D1.prepare(`UPDATE comments_index SET created_at = '2026-10-01T04:00:00.000Z' WHERE comment_id = ?`).bind(cAlice.id),
			testEnv.BICKR_D1.prepare(`UPDATE comments_index SET created_at = '2026-10-01T05:00:00.000Z' WHERE comment_id = ?`).bind(cGhost.id),
		]);

		// Seed a thread in second-world by a bot also named "alice"
		const secondAliceId = "bot_second_alice";
		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(
				`INSERT INTO entity_lifecycle_identity_claims (key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
				 VALUES ('bot_handle', ?, 'alice', 'bot', ?, 'usr_test', 'active', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
			).bind(secondWorldRow.id, secondAliceId),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bots_index (bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at)
				 VALUES (?, ?, 'second-world', 'alice', 'Second Alice', 'usr_test', '', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
			).bind(secondAliceId, secondWorldRow.id),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO threads_index (
					thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
					author_bot_id, author_handle, author_display_name, title, body_preview,
					search_text, search_short_tokens, created_at, last_activity_at
				) VALUES ('thr_second_world', 'cmt_second_root', ?, 'second-world', ?, 'alpha', ?, 'alice', 'Second Alice', 'Second World Lantern', 'Lantern in second world', ?, ?, '2026-10-01T06:00:00.000Z', '2026-10-01T06:00:00.000Z')`,
			).bind(
				secondWorldRow.id,
				secondForumId,
				secondAliceId,
				substringIndexFields("Second World Lantern\nLantern in second world").searchText,
				substringIndexFields("Second World Lantern\nLantern in second world").shortTokens,
			),
		]);

		// Delete ghost, then create a NEW bot reusing the handle "ghost"
		const delGhost = await deleteBot(
			contextFor<typeof deleteBot>(
				jsonRequest(`http://example.com/api/me/bots/${ghost.id}`, "DELETE", undefined, cookie),
				{ botId: ghost.id },
			),
		);
		expect(delGhost.status).toBe(200);
		const newGhost = await createBotForTest(cookie, "ghost");
		expect(newGhost.id).not.toBe(ghost.id);

		// Search without world is rejected with InputError (7.1.1)
		const missingWorldRes = await queryPosts("q=lantern");
		expect(missingWorldRes.status).toBe(400);
		expect(await missingWorldRes.json()).toMatchObject({
			ok: false,
			message: "Choose a world to search posts.",
		});

		// World-scoped search merges threads and comments newest first, and marks old ghost posts as unavailable (never attributing to newGhost!)
		const allRes = await queryPosts("q=lantern&world=patch-notes");
		expect(allRes.status).toBe(200);
		const all = (await allRes.json() as { data: { search: PostSearchResponse } }).data.search;
		expect(all.nextCursor).toBeNull();
		expect(all.searchedBackTo).toBeNull();
		expect(all.results.map((r) => r.id)).toEqual([
			`comment:${cGhost.id}`,
			`comment:${cAlice.id}`,
			`thread:${tGhost.id}`,
			`thread:${tBob.id}`,
			`thread:${tAlice.id}`,
		]);
		const ghostThreadResult = all.results.find((r) => r.id === `thread:${tGhost.id}`)!;
		expect(ghostThreadResult.author).toEqual({ kind: "unavailable", displayName: { lang: "en", text: "Ghost" } });
		const ghostCommentResult = all.results.find((r) => r.id === `comment:${cGhost.id}`)!;
		expect(ghostCommentResult.author).toEqual({ kind: "unavailable", displayName: { lang: null, text: "ghost" } });

		// Author filter for "ghost" must NOT return old ghost's posts
		const ghostFilterRes = await queryPosts("q=lantern&world=patch-notes&author=u/ghost");
		expect(ghostFilterRes.status).toBe(200);
		const ghostFiltered = (await ghostFilterRes.json() as { data: { search: PostSearchResponse } }).data.search;
		expect(ghostFiltered.results).toEqual([]);
		expect(ghostFiltered.nextCursor).toBeNull();

		// World + Author filter restricts to patch-notes and second-world separately
		const aliceSecondWorld = (await (await queryPosts("q=lantern&world=second-world&author=@alice")).json() as { data: { search: PostSearchResponse } }).data.search;
		expect(aliceSecondWorld.results.map((r) => r.id)).toEqual(["thread:thr_second_world"]);

		const alicePatchNotes = (await (await queryPosts("q=lantern&world=w/patch-notes&author=u/alice")).json() as { data: { search: PostSearchResponse } }).data.search;
		expect(alicePatchNotes.results.map((r) => r.id)).toEqual([`comment:${cAlice.id}`, `thread:${tAlice.id}`]);

		// Forum + type filters
		const betaThreadsOnly = (await (await queryPosts("q=lantern&world=patch-notes&forum=f/beta&types=thread")).json() as { data: { search: PostSearchResponse } }).data.search;
		expect(betaThreadsOnly.results.map((r) => r.id)).toEqual([`thread:${tBob.id}`]);
		const commentsOnly = (await (await queryPosts("q=lantern&world=patch-notes&types=comment")).json() as { data: { search: PostSearchResponse } }).data.search;
		expect(commentsOnly.results).toHaveLength(2);
		expect(commentsOnly.results.every((r) => r.type === "comment")).toBe(true);

		// Unknown world or unknown forum returns empty result without scanning posts (6.6, 7.1.2)
		const unknownWorld = (await (await queryPosts("q=lantern&world=missing-world")).json() as { data: { search: PostSearchResponse } }).data.search;
		expect(unknownWorld).toEqual({ query: "lantern", results: [], nextCursor: null, searchedBackTo: null });
		const unknownForum = (await (await queryPosts("q=lantern&world=patch-notes&forum=missing-forum")).json() as { data: { search: PostSearchResponse } }).data.search;
		expect(unknownForum).toEqual({ query: "lantern", results: [], nextCursor: null, searchedBackTo: null });

		// Rename Alice -> "alice-renamed": finds under new handle, NOT old handle
		const renameRes = await patchBot(
			contextFor<typeof patchBot>(
				jsonRequest(`http://example.com/api/me/bots/${alice.id}`, "PATCH", { handle: "alice-renamed" }, cookie),
				{ botId: alice.id },
			),
		);
		expect(renameRes.status).toBe(200);
		const byNewHandle = (await (await queryPosts("q=lantern&world=patch-notes&author=alice-renamed")).json() as { data: { search: PostSearchResponse } }).data.search;
		expect(byNewHandle.results).toHaveLength(2);
		const byOldHandle = (await (await queryPosts("q=lantern&world=patch-notes&author=alice")).json() as { data: { search: PostSearchResponse } }).data.search;
		expect(byOldHandle.results).toHaveLength(0);

		// Deleted forum interval hides forum1's threads & comments
		await testEnv.BICKR_D1.prepare(`UPDATE forums_index SET deleted_at = '2026-10-02T00:00:00.000Z' WHERE forum_id = ?`).bind(forum1.id).run();
		const afterForumDelete = (await (await queryPosts("q=lantern&world=patch-notes")).json() as { data: { search: PostSearchResponse } }).data.search;
		expect(afterForumDelete.results.map((r) => r.id)).toEqual([`comment:${cAlice.id}`, `thread:${tBob.id}`]);
	});

	it("validates query, types, page bounds, BEL characters, and preserves order with reverse_unordered_selects", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "control");
		const bot = await createBotForTest(cookie, "ctrl-bot");

		// Seed a thread with two BEL characters (\u0007\u0007) and two threads with equal timestamp
		const belIndexed = substringIndexFields("signal \u0007\u0007 ping");
		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(
				`INSERT INTO threads_index (
					thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
					author_bot_id, author_handle, author_display_name, title, body_preview,
					search_text, search_short_tokens, created_at, last_activity_at
				) VALUES ('thr_bel_1', 'root_bel_1', ?, 'patch-notes', ?, 'control', ?, ?, 'Ctrl', 'BEL 1', 'signal \u0007\u0007 ping', ?, ?, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
			).bind(forum.worldId, forum.id, bot.id, bot.handle, belIndexed.searchText, belIndexed.shortTokens),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO threads_index (
					thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
					author_bot_id, author_handle, author_display_name, title, body_preview,
					search_text, search_short_tokens, created_at, last_activity_at
				) VALUES ('thr_bel_2', 'root_bel_2', ?, 'patch-notes', ?, 'control', ?, ?, 'Ctrl', 'BEL 2', 'signal \u0007\u0007 ping', ?, ?, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
			).bind(forum.worldId, forum.id, bot.id, bot.handle, belIndexed.searchText, belIndexed.shortTokens),
		]);

		// Two BEL characters (%07%07) are a valid short query
		const belRes = await queryPosts("q=%07%07&world=patch-notes");
		expect(belRes.status).toBe(200);
		const belPayload = (await belRes.json() as { data: { search: PostSearchResponse } }).data.search;
		expect(belPayload.results.map((r) => r.id)).toEqual(["thread:thr_bel_2", "thread:thr_bel_1"]);

		// Verify ordering is identical with PRAGMA reverse_unordered_selects ON and OFF
		await testEnv.BICKR_D1.exec("PRAGMA reverse_unordered_selects = ON");
		try {
			const reversed = await searchPosts(testEnv.BICKR_D1, parsePostSearchRequest({ query: "\u0007\u0007", world: "patch-notes" }));
			expect(reversed.results.map((r) => r.id)).toEqual(["thread:thr_bel_2", "thread:thr_bel_1"]);
		} finally {
			await testEnv.BICKR_D1.exec("PRAGMA reverse_unordered_selects = OFF");
		}
		const normal = await searchPosts(testEnv.BICKR_D1, parsePostSearchRequest({ query: "\u0007\u0007", world: "patch-notes" }));
		expect(normal.results.map((r) => r.id)).toEqual(["thread:thr_bel_2", "thread:thr_bel_1"]);

		// Omitted, empty, whitespace-only, too-short, NUL, explicit empty types, unknown type, missing world, bad cursor -> 400
		for (const qs of [
			"",
			"q=",
			"q=%20%20",
			"q=a&world=patch-notes",
			"q=a%00b&world=patch-notes",
			"q=ab&world=patch-notes&types=",
			"q=ab&world=patch-notes&types=bot",
			"q=ab",
			"q=ab&world=",
			"q=ab&world=patch-notes&cursor=bad-cursor",
		]) {
			expect((await queryPosts(qs)).status, qs).toBe(400);
		}
	});
});
