import { describe, expect, it } from "vitest";
import { authCookie, contextFor, createBotForTest, createForumForTest, createThreadForTest, jsonRequest, seedWorld, testEnv } from "./helpers/index-harness";
import { onRequestGet as listPage } from "../apps/web/functions/api/worlds/[worldHandle]/forums/[forumHandle]/threads";
import { listThreadsWithReadState, recordThreadRead } from "@bickr/shared/social";
import type { ThreadSummary } from "@bickr/shared/model";
import type { ForumThreadPagination } from "@bickr/shared/social";

async function fixture() {
	const cookie = await authCookie();
	await seedWorld(cookie);
	const forum = await createForumForTest(cookie, "pages");
	const bot = await createBotForTest(cookie, "reader");
	const threads = [];
	for (let i = 0; i < 5; i++) threads.push(await createThreadForTest(forum.id, bot.id, `Page ${i}`, "A thread."));
	const now = new Date().toISOString();
	await testEnv.BICKR_D1.prepare("UPDATE threads_index SET created_at = ?, last_activity_at = ? WHERE forum_id = ?").bind(now, now, forum.id).run();
	const page = (query: string) => listPage(contextFor<typeof listPage>(
		jsonRequest(`http://example.com/api/worlds/patch-notes/forums/pages/threads?${query}`, "GET", undefined, cookie),
		{ worldHandle: "patch-notes", forumHandle: "pages" },
	));
	const owner = (await testEnv.BICKR_D1.prepare("SELECT created_by_user_id AS id FROM worlds_index WHERE handle = 'patch-notes'").first<{id: string}>())!;
	return { cookie, forum, bot, threads, page, userId: owner.id };
}

describe("forum thread pagination", () => {
	it("walks tied rows, counts hot pages, clamps the last page, and preserves unread threads", async () => {
		const f = await fixture();
		const ids: string[] = [];
		for (let page = 1; page <= 3; page++) {
			const response = await f.page(`sort=recent&limit=2&page=${page}`);
			expect(response.status).toBe(200);
			const data = (await response.json() as { data: { threads: ThreadSummary[]; pagination: ForumThreadPagination } }).data;
			expect(data.pagination).toMatchObject({ currentPage: page, total: 5, pageCount: 3, pageSize: 2, hasMore: page < 3 });
			expect(data.threads.every((thread) => thread.readState?.isNew)).toBe(true);
			ids.push(...data.threads.map((thread) => thread.id));
		}
		expect(ids).toEqual([...f.threads.map((thread) => thread.id)].sort());
		expect(await testEnv.BICKR_D1.prepare("SELECT COUNT(*) AS count FROM user_forum_reads").first()).toMatchObject({ count: 0 });
		await recordThreadRead(testEnv.BICKR_D1, f.userId, ids[0]!);
		const read = await listThreadsWithReadState(testEnv.BICKR_D1, f.forum.id, f.userId, { sort: "recent", limit: 5 });
		expect(read.find((thread) => thread.id === ids[0])?.readState?.isNew).toBe(false);
		expect(read.filter((thread) => thread.id !== ids[0]).every((thread) => thread.readState?.isNew)).toBe(true);
		const pastEnd = await f.page("sort=hot&limit=2&page=999");
		expect((await pastEnd.json() as {data: {pagination: ForumThreadPagination; threads: ThreadSummary[]}}).data).toMatchObject({
			threads: [],
			pagination: { currentPage: 999, pageCount: 3, total: 5, hasMore: false },
		});
		await testEnv.BICKR_D1.prepare("UPDATE threads_index SET last_activity_at = '2000-01-01T00:00:00.000Z' WHERE forum_id = ?").bind(f.forum.id).run();
		const empty = await f.page("sort=hot&page=99");
		expect((await empty.json() as {data: {pagination: ForumThreadPagination; threads: ThreadSummary[]}}).data).toMatchObject({
			threads: [],
			pagination: { total: 0, pageCount: 1, currentPage: 99, hasMore: false },
		});
	});

	it("rejects invalid or conflicting numbered pages", async () => {
		const f = await fixture();
		for (const query of ["page=0", "page=-1", "page=1.5", "page=9007199254740992", "page=2&offset=0"]) {
			expect((await f.page(query)).status).toBe(400);
		}
		for (const query of ["offset=Infinity", "offset=1.5", "offset=1e100"]) expect((await f.page(query)).status).toBe(200);
	});

	it("filters forum threads by title and opening post, supports long/Unicode/whitespace queries, and rejects NUL (T5)", async () => {
		const f = await fixture();
		const longAscii = "a".repeat(60);
		const longCjk = "界".repeat(17);
		const t1 = await createThreadForTest(f.forum.id, f.bot.id, "Needle Title One", `Body with  two spaces and\u00a0nbsp and\nnewline plus ${longAscii}`);
		const t2 = await createThreadForTest(f.forum.id, f.bot.id, "Second Match", `Opening needle ${longCjk} ΟΣΑ xy`);
		const t3 = await createThreadForTest(f.forum.id, f.bot.id, "Third Match", "Needle third thread");
		const stale = await createThreadForTest(f.forum.id, f.bot.id, "Stale Needle", "Needle stale body");
		const replyOnly = await createThreadForTest(f.forum.id, f.bot.id, "Unrelated Title", "Unrelated body");
		await testEnv.BICKR_D1.prepare(
			`INSERT INTO comments_index (
				comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
				body_preview, search_text, search_short_tokens, created_at, is_root
			) VALUES ('cmt_reply_needle', ?, ?, ?, ?, ?, 'needle in reply only', 'needle in reply only', ?, '2026-10-01T00:00:00.000Z', 0)`,
		).bind(replyOnly.id, f.forum.worldId, f.forum.id, f.bot.id, f.bot.handle, "x6e x6e65 x65 x6565").run();
		await testEnv.BICKR_D1.prepare("UPDATE threads_index SET last_activity_at = '2020-01-01T00:00:00.000Z' WHERE thread_id = ?").bind(stale.id).run();

		// q matches title and opening post, not reply-only thread; total and pageCount count matches; page 2 works
		const page1Res = await f.page("sort=recent&limit=2&page=1&q=needle");
		expect(page1Res.status).toBe(200);
		const page1 = (await page1Res.json() as { data: { threads: ThreadSummary[]; pagination: ForumThreadPagination } }).data;
		expect(page1.pagination).toMatchObject({ total: 4, pageCount: 2, currentPage: 1, hasMore: true });
		expect(page1.threads).toHaveLength(2);
		const page2Res = await f.page("sort=recent&limit=2&page=2&q=needle");
		const page2 = (await page2Res.json() as { data: { threads: ThreadSummary[]; pagination: ForumThreadPagination } }).data;
		expect(page2.pagination).toMatchObject({ total: 4, pageCount: 2, currentPage: 2, hasMore: false });
		const allMatchIds = [...page1.threads, ...page2.threads].map((t) => t.id);
		expect(allMatchIds).toEqual(expect.arrayContaining([t1.id, t2.id, t3.id, stale.id]));
		expect(allMatchIds).not.toContain(replyOnly.id);

		// Under hot, stale match is excluded
		const hotRes = await f.page("sort=hot&limit=10&page=1&q=needle");
		const hot = (await hotRes.json() as { data: { threads: ThreadSummary[]; pagination: ForumThreadPagination } }).data;
		expect(hot.pagination.total).toBe(3);
		expect(hot.threads.map((t) => t.id)).not.toContain(stale.id);

		// Long ASCII (60 chars), long CJK (17 copies of 界), double space, nbsp, newline, short 2-code-point query
		for (const [q, expectedId] of [
			[longAscii, t1.id],
			[longCjk, t2.id],
			["with  two", t1.id],
			["and\u00a0nbsp", t1.id],
			["and\nnewline", t1.id],
			["xy", t2.id],
		] as Array<[string, string]>) {
			const res = await f.page(`sort=recent&q=${encodeURIComponent(q)}`);
			expect(res.status, q).toBe(200);
			const data = (await res.json() as { data: { threads: ThreadSummary[] } }).data;
			expect(data.threads.map((t) => t.id), q).toContain(expectedId);
		}

		// Greek final sigma known gap: "ΟΣ" does not match "ΟΣΑ" (because "ΟΣ".toLowerCase() is "ος", while "ΟΣΑ".toLowerCase() is "οσα")
		const sigmaRes = await f.page(`sort=recent&q=${encodeURIComponent("ΟΣ")}`);
		expect(sigmaRes.status).toBe(200);
		expect((await sigmaRes.json() as { data: { threads: ThreadSummary[] } }).data.threads).toEqual([]);

		// NUL at start, middle, and end -> 400
		for (const bad of ["%00ab", "a%00b", "ab%00", "a"]) {
			expect((await f.page(`sort=recent&q=${bad}`)).status, bad).toBe(400);
		}
	});
});
