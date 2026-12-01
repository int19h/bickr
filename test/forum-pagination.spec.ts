import { describe, expect, it } from "vitest";
import { encodeHotCursor, encodeKeyCursor } from "@bickr/shared/bounded-search";
import { authCookie, contextFor, createBotForTest, createForumForTest, createThreadForTest, jsonRequest, seedWorld, testEnv } from "./helpers/index-harness";
import { onRequestGet as listPage } from "../apps/web/functions/api/worlds/[worldHandle]/forums/[forumHandle]/threads";
import { listThreadsWithReadState, recordThreadRead } from "@bickr/shared/social";
import type { ThreadSummary } from "@bickr/shared/model";

type ForumCursorResponse = {
	data: {
		threads: ThreadSummary[];
		nextCursor: string | null;
		searchedBackTo: string | null;
		loadedAt: string;
	};
};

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
		jsonRequest(`http://example.com/api/worlds/patch-notes/forums/pages/threads?paging=cursor${query ? `&${query}` : ""}`, "GET", undefined, cookie),
		{ worldHandle: "patch-notes", forumHandle: "pages" },
	));
	const owner = (await testEnv.BICKR_D1.prepare("SELECT created_by_user_id AS id FROM worlds_index WHERE handle = 'patch-notes'").first<{id: string}>())!;
	return { cookie, forum, bot, threads, page, userId: owner.id };
}

describe("forum thread cursor pagination (6.1, 12.7)", () => {
	it("walks tied rows under New and Hot cursors without drops/duplicates and preserves unread threads", async () => {
		const f = await fixture();
		const ids: string[] = [];
		let cursor: string | null = null;
		let pages = 0;
		do {
			const qs = cursor ? `sort=recent&limit=2&cursor=${encodeURIComponent(cursor)}` : "sort=recent&limit=2";
			const response = await f.page(qs);
			expect(response.status).toBe(200);
			const data = ((await response.json()) as ForumCursorResponse).data;
			expect(data.threads.every((thread) => thread.readState?.isNew)).toBe(true);
			ids.push(...data.threads.map((thread) => thread.id));
			cursor = data.nextCursor;
			pages += 1;
		} while (cursor);
		expect(pages).toBe(3);
		expect(ids).toEqual([...f.threads.map((thread) => thread.id)].reverse());
		expect(await testEnv.BICKR_D1.prepare("SELECT COUNT(*) AS count FROM user_forum_reads").first()).toMatchObject({ count: 0 });

		await recordThreadRead(testEnv.BICKR_D1, f.userId, ids[0]!);
		const read = await listThreadsWithReadState(testEnv.BICKR_D1, f.forum.id, f.userId, { sort: "recent", limit: 5 });
		expect(read.threads.find((thread) => thread.id === ids[0])?.readState?.isNew).toBe(false);
		expect(read.threads.filter((thread) => thread.id !== ids[0]).every((thread) => thread.readState?.isNew)).toBe(true);

		// Hot cursor paging with varying page sizes
		const hotIds: string[] = [];
		let hotCursor: string | null = null;
		const limits = [2, 1, 3];
		for (let i = 0; ; i += 1) {
			const lim = limits[i % limits.length]!;
			const qs = hotCursor ? `sort=hot&limit=${lim}&cursor=${encodeURIComponent(hotCursor)}` : `sort=hot&limit=${lim}`;
			const res = await f.page(qs);
			expect(res.status).toBe(200);
			const data = ((await res.json()) as ForumCursorResponse).data;
			hotIds.push(...data.threads.map((t) => t.id));
			if (!data.nextCursor) break;
			hotCursor = data.nextCursor;
		}
		expect(hotIds).toHaveLength(5);
		expect(new Set(hotIds)).toEqual(new Set(f.threads.map((t) => t.id)));

		// Expired threads drop out of Hot
		await testEnv.BICKR_D1.prepare("UPDATE threads_index SET last_activity_at = '2000-01-01T00:00:00.000Z' WHERE forum_id = ?").bind(f.forum.id).run();
		const empty = await f.page("sort=hot");
		expect(((await empty.json()) as ForumCursorResponse).data).toMatchObject({
			threads: [],
			nextCursor: null,
			searchedBackTo: null,
		});
	});

	it("rejects malformed cursors and cursor kind mismatches (3.13, 12.4)", async () => {
		const f = await fixture();
		const keyCursor = encodeKeyCursor({ t: "2026-10-01T00:00:00.000Z", r: 0, id: 1 });
		const hotCursor = encodeHotCursor({ at: "2026-10-01T00:00:00.000Z", n: 2 });

		// Hot cursor on New -> 400
		const hotOnNew = await f.page(`sort=recent&cursor=${encodeURIComponent(hotCursor)}`);
		expect(hotOnNew.status).toBe(400);
		expect(await hotOnNew.json()).toMatchObject({ message: "This page link is no longer valid." });

		// Key cursor on Hot -> 400
		const keyOnHot = await f.page(`sort=hot&cursor=${encodeURIComponent(keyCursor)}`);
		expect(keyOnHot.status).toBe(400);
		expect(await keyOnHot.json()).toMatchObject({ message: "This page link is no longer valid." });

		// Malformed cursors -> 400
		for (const bad of ["", "not-valid", "e30"]) {
			expect((await f.page(`sort=recent&cursor=${encodeURIComponent(bad)}`)).status, bad).toBe(400);
			expect((await f.page(`sort=hot&cursor=${encodeURIComponent(bad)}`)).status, bad).toBe(400);
		}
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

		// q matches title and opening post, not reply-only thread; cursor paging walks all 4 matches
		const page1Res = await f.page("sort=recent&limit=2&q=needle");
		expect(page1Res.status).toBe(200);
		const page1 = ((await page1Res.json()) as ForumCursorResponse).data;
		expect(page1.threads).toHaveLength(2);
		expect(page1.nextCursor).not.toBeNull();

		const page2Res = await f.page(`sort=recent&limit=2&q=needle&cursor=${encodeURIComponent(page1.nextCursor!)}`);
		expect(page2Res.status).toBe(200);
		const page2 = ((await page2Res.json()) as ForumCursorResponse).data;
		expect(page2.threads).toHaveLength(2);
		expect(page2.nextCursor).toBeNull();
		const allMatchIds = [...page1.threads, ...page2.threads].map((t) => t.id);
		expect(allMatchIds).toEqual(expect.arrayContaining([t1.id, t2.id, t3.id, stale.id]));
		expect(allMatchIds).not.toContain(replyOnly.id);

		// Under hot, stale match is excluded
		const hotRes = await f.page("sort=hot&limit=10&q=needle");
		const hot = ((await hotRes.json()) as ForumCursorResponse).data;
		expect(hot.threads).toHaveLength(3);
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
			const data = ((await res.json()) as ForumCursorResponse).data;
			expect(data.threads.map((t) => t.id), q).toContain(expectedId);
		}

		// Greek final sigma known gap: "ΟΣ" does not match "ΟΣΑ"
		const sigmaRes = await f.page(`sort=recent&q=${encodeURIComponent("ΟΣ")}`);
		expect(sigmaRes.status).toBe(200);
		expect(((await sigmaRes.json()) as ForumCursorResponse).data.threads).toEqual([]);

		// NUL at start, middle, and end -> 400
		for (const bad of ["%00ab", "a%00b", "ab%00", "a"]) {
			expect((await f.page(`sort=recent&q=${bad}`)).status, bad).toBe(400);
		}
	});
});
