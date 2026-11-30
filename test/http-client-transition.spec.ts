import { describe, expect, it } from "vitest";
import {
	authCookie,
	contextFor,
	createBotForTest,
	createForumForTest,
	createThreadForTest,
	jsonRequest,
	seedWorld,
	testEnv,
} from "./helpers/index-harness";
import { onRequestGet as forumThreadsRoute } from "../apps/web/functions/api/worlds/[worldHandle]/forums/[forumHandle]/threads";
import { onRequestGet as forumActivityRoute } from "../apps/web/functions/api/worlds/[worldHandle]/forums/[forumHandle]/activity";
import { onRequestGet as postSearchRoute } from "../apps/web/functions/api/search/posts";
import { onRequestGet as worldActivityRoute } from "../apps/web/functions/api/worlds/[worldHandle]/activity";
import { onRequestGet as botActivityRoute } from "../apps/web/functions/api/worlds/[worldHandle]/bots/[botHandle]/activity";

const expectedOutdatedMessage = "Bickr was updated. Reload the page, or update the Bickr CLI.";

describe("HTTP cursor transition, legacy banner poll, and 502ce320 client compatibility (11.1-11.5)", () => {
	it("rejects missing paging=cursor, page, or offset with 400 client_outdated on all four cursor routes, and builds responses by name", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "transition");
		const bot = await createBotForTest(cookie, "trans-bot");
		await createThreadForTest(forum.id, bot.id, "Transition Thread", "Lantern body text.");

		const outdatedCases: Array<{ name: string; run: () => Response | Promise<Response> }> = [
			{
				name: "forum threads without paging=cursor",
				run: () => forumThreadsRoute(contextFor<typeof forumThreadsRoute>(
					new Request("http://example.com/api/worlds/patch-notes/forums/transition/threads?sort=hot&limit=40"),
					{ worldHandle: "patch-notes", forumHandle: "transition" },
				)),
			},
			{
				name: "forum threads with paging=cursor and page=1",
				run: () => forumThreadsRoute(contextFor<typeof forumThreadsRoute>(
					new Request("http://example.com/api/worlds/patch-notes/forums/transition/threads?paging=cursor&page=1"),
					{ worldHandle: "patch-notes", forumHandle: "transition" },
				)),
			},
			{
				name: "forum threads with paging=cursor and offset=0",
				run: () => forumThreadsRoute(contextFor<typeof forumThreadsRoute>(
					new Request("http://example.com/api/worlds/patch-notes/forums/transition/threads?paging=cursor&offset=0"),
					{ worldHandle: "patch-notes", forumHandle: "transition" },
				)),
			},
			{
				name: "post search without paging=cursor",
				run: () => postSearchRoute(contextFor<typeof postSearchRoute>(
					new Request("http://example.com/api/search/posts?q=lantern&world=patch-notes"),
				)),
			},
			{
				name: "post search with paging=cursor and page=2",
				run: () => postSearchRoute(contextFor<typeof postSearchRoute>(
					new Request("http://example.com/api/search/posts?paging=cursor&q=lantern&world=patch-notes&page=2"),
				)),
			},
			{
				name: "world activity without paging=cursor",
				run: () => worldActivityRoute(contextFor<typeof worldActivityRoute>(
					new Request("http://example.com/api/worlds/patch-notes/activity?kind=all"),
					{ worldHandle: "patch-notes" },
				)),
			},
			{
				name: "world activity with paging=cursor and offset=10",
				run: () => worldActivityRoute(contextFor<typeof worldActivityRoute>(
					new Request("http://example.com/api/worlds/patch-notes/activity?paging=cursor&offset=10"),
					{ worldHandle: "patch-notes" },
				)),
			},
			{
				name: "bot activity without paging=cursor",
				run: () => botActivityRoute(contextFor<typeof botActivityRoute>(
					new Request(`http://example.com/api/worlds/patch-notes/bots/${bot.handle}/activity?kind=all`),
					{ worldHandle: "patch-notes", botHandle: bot.handle },
				)),
			},
			{
				name: "bot activity with paging=cursor and page=1",
				run: () => botActivityRoute(contextFor<typeof botActivityRoute>(
					new Request(`http://example.com/api/worlds/patch-notes/bots/${bot.handle}/activity?paging=cursor&page=1`),
					{ worldHandle: "patch-notes", botHandle: bot.handle },
				)),
			},
		];

		for (const testCase of outdatedCases) {
			const res = await testCase.run();
			expect(res.status, testCase.name).toBe(400);
			expect(await res.json(), testCase.name).toEqual({
				ok: false,
				error: "client_outdated",
				message: expectedOutdatedMessage,
			});
		}

		// Valid paging=cursor forum threads response builds forum summary by name (no internal ForumDocument fields)
		const okThreads = await forumThreadsRoute(contextFor<typeof forumThreadsRoute>(
			jsonRequest("http://example.com/api/worlds/patch-notes/forums/transition/threads?paging=cursor&sort=recent", "GET", undefined, cookie),
			{ worldHandle: "patch-notes", forumHandle: "transition" },
		));
		expect(okThreads.status).toBe(200);
		const body = await okThreads.json() as { ok: true; data: { forum: Record<string, unknown>; threads: unknown[] } };
		expect(body.ok).toBe(true);
		expect(body.data.forum.schemaVersion).toBeUndefined();
		expect(body.data.forum.revision).toBeUndefined();
		expect(body.data.forum.type).toBeUndefined();
		expect(body.data.forum.handle).toBe("transition");
	});

	it("serves bounded legacy banner poll without paging=cursor and capped single-count shape with paging=cursor (11.3)", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "banner-poll");
		const bot = await createBotForTest(cookie, "banner-bot");

		const since = "2026-10-01T00:00:00.000Z";
		const createdBefore = "2026-09-20T00:00:00.000Z";
		const createdAfter = "2026-10-02T00:00:00.000Z";
		const activeAfter = "2026-10-03T00:00:00.000Z";

		// Insert 105 threads active after `since`: 60 created after `since`, 45 created before `since` (updated).
		const statements: D1PreparedStatement[] = [];
		for (let i = 0; i < 105; i += 1) {
			const isNew = i < 60;
			const activityTs = `2026-10-03T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
			statements.push(
				testEnv.BICKR_D1.prepare(
					`INSERT INTO threads_index (
						thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
						author_bot_id, author_handle, author_display_name, title, body_preview,
						search_text, search_short_tokens, created_at, last_activity_at
					) VALUES (?, ?, ?, 'patch-notes', ?, 'banner-poll', ?, ?, 'Banner Bot', ?, 'preview', 'preview', '', ?, ?)`,
				).bind(
					`thr_cap_${i}`,
					`cmt_cap_${i}`,
					forum.worldId,
					forum.id,
					bot.id,
					bot.handle,
					`Thread ${i}`,
					isNew ? createdAfter : createdBefore,
					i === 104 ? activeAfter : activityTs,
				),
			);
		}
		await testEnv.BICKR_D1.batch(statements);

		// Legacy poll (no paging=cursor): bounded to 101-row sample, split into newThreadCount + updatedThreadCount
		const legacyRes = await forumActivityRoute(contextFor<typeof forumActivityRoute>(
			new Request(`http://example.com/api/worlds/patch-notes/forums/banner-poll/activity?since=${encodeURIComponent(since)}`),
			{ worldHandle: "patch-notes", forumHandle: "banner-poll" },
		));
		expect(legacyRes.status).toBe(200);
		const legacyJson = await legacyRes.json() as {
			ok: true;
			data: { activity: { newThreadCount: number; updatedThreadCount: number; latestActivityAt?: string }; checkedAt: string };
		};
		expect(legacyJson.data.activity.newThreadCount + legacyJson.data.activity.updatedThreadCount).toBe(101);
		expect(legacyJson.data.activity.newThreadCount).toBeGreaterThan(0);
		expect(legacyJson.data.activity.updatedThreadCount).toBeGreaterThan(0);
		expect(legacyJson.data.activity.latestActivityAt).toBeTruthy();

		// Cursor poll (paging=cursor): returns 6.4.1 shape { changedThreadCount: 100, capped: true }
		const cursorRes = await forumActivityRoute(contextFor<typeof forumActivityRoute>(
			new Request(`http://example.com/api/worlds/patch-notes/forums/banner-poll/activity?paging=cursor&since=${encodeURIComponent(since)}`),
			{ worldHandle: "patch-notes", forumHandle: "banner-poll" },
		));
		expect(cursorRes.status).toBe(200);
		const cursorJson = await cursorRes.json() as {
			ok: true;
			data: { activity: { changedThreadCount: number; capped: boolean; latestActivityAt?: string }; checkedAt: string };
		};
		expect(cursorJson.data.activity).toMatchObject({
			changedThreadCount: 100,
			capped: true,
		});
		expect(cursorJson.data.activity.latestActivityAt).toBeTruthy();
	});

	it("stops released 502ce320 CLI and browser loops on the first outdated request without looping (11.5)", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "old-client");
		const bot = await createBotForTest(cookie, "old-bot");
		await createThreadForTest(forum.id, bot.id, "Existing Thread", "Lantern text.");

		// 1) Released 502ce320 CLI `threads list --all` loop (packages/cli/src/index.ts:1256-1276)
		let cliThreadRequests = 0;
		const runOldCliThreadsAll = async (): Promise<void> => {
			let offset = 0;
			for (;;) {
				const params = new URLSearchParams({ sort: "hot", limit: "500", offset: String(offset) });
				cliThreadRequests += 1;
				const res = await forumThreadsRoute(contextFor<typeof forumThreadsRoute>(
					new Request(`http://example.com/api/worlds/patch-notes/forums/old-client/threads?${params.toString()}`),
					{ worldHandle: "patch-notes", forumHandle: "old-client" },
				));
				const envelope = await res.json() as
					| { ok: true; data: { threads: unknown[]; pagination?: { hasMore: boolean; offset: number } } }
					| { ok: false; error: string; message: string };
				if (!envelope.ok) {
					throw Object.assign(new Error(envelope.message), { code: envelope.error });
				}
				if (!(envelope.data.pagination?.hasMore ?? envelope.data.threads.length === 500)) {
					return;
				}
				offset = (envelope.data.pagination?.offset ?? offset) + envelope.data.threads.length;
			}
		};
		await expect(runOldCliThreadsAll()).rejects.toMatchObject({
			code: "client_outdated",
			message: expectedOutdatedMessage,
		});
		expect(cliThreadRequests).toBe(1);

		// 2) Released 502ce320 CLI `search --posts` (packages/cli/src/index.ts:1011-1020)
		let cliSearchRequests = 0;
		const runOldCliSearchPosts = async () => {
			const params = new URLSearchParams({ q: "lantern", types: "thread,comment", page: "1" });
			cliSearchRequests += 1;
			const res = await postSearchRoute(contextFor<typeof postSearchRoute>(
				new Request(`http://example.com/api/search/posts?${params.toString()}`),
			));
			return res.json() as Promise<{ ok: false; error: string; message: string }>;
		};
		const cliSearchEnvelope = await runOldCliSearchPosts();
		expect(cliSearchRequests).toBe(1);
		expect(cliSearchEnvelope).toEqual({
			ok: false,
			error: "client_outdated",
			message: expectedOutdatedMessage,
		});

		// 3) Released 502ce320 open browser tab with banner watermark set before deploy:
		//    - Step A: banner poll hits /activity?since=... (no paging=cursor) and receives legacy counts
		//    - Step B: user clicks banner -> old loadThreads hits /threads?sort=hot&page=1&limit=40 -> gets client_outdated, does NOT retry-loop, surfaces reload message
		const bannerRes = await forumActivityRoute(contextFor<typeof forumActivityRoute>(
			new Request("http://example.com/api/worlds/patch-notes/forums/old-client/activity?since=2020-01-01T00:00:00.000Z"),
			{ worldHandle: "patch-notes", forumHandle: "old-client" },
		));
		expect(bannerRes.status).toBe(200);
		const bannerBody = await bannerRes.json() as {
			ok: true;
			data: { activity: { newThreadCount: number; updatedThreadCount: number } };
		};
		expect(bannerBody.data.activity.newThreadCount).toBe(1);
		expect(bannerBody.data.activity.updatedThreadCount).toBe(0);

		let browserRefreshRequests = 0;
		let reportedToast = "";
		const runOldBrowserLoadThreads = async (pageNumber: number): Promise<void> => {
			const fetchPage = async (page: number) => {
				browserRefreshRequests += 1;
				const params = new URLSearchParams({ sort: "hot", page: String(page), limit: "40" });
				const res = await forumThreadsRoute(contextFor<typeof forumThreadsRoute>(
					new Request(`http://example.com/api/worlds/patch-notes/forums/old-client/threads?${params.toString()}`),
					{ worldHandle: "patch-notes", forumHandle: "old-client" },
				));
				return res.json() as Promise<
					| { ok: true; data: { threads: unknown[]; pagination: { currentPage: number; pageCount: number } } }
					| { ok: false; error: string; message: string }
				>;
			};
			let result = await fetchPage(pageNumber);
			if (result.ok && result.data.pagination.currentPage > result.data.pagination.pageCount && result.data.pagination.pageCount >= 1) {
				result = await fetchPage(result.data.pagination.pageCount);
			}
			if (!result.ok) {
				reportedToast = result.message;
			}
		};
		await runOldBrowserLoadThreads(1);
		expect(browserRefreshRequests).toBe(1);
		expect(reportedToast).toBe(expectedOutdatedMessage);
	});
});
