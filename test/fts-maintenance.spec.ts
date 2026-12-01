import { beforeEach, describe, expect, it } from "vitest";
import {
	ftsDefaultDeleteMergePercent,
	ftsMaintenanceDeleteMergePercent,
	ftsMaintenanceMergePageCount,
	maintainSearchFtsIndexes,
	searchFtsMaintenanceStatements,
	searchFtsTables,
} from "@bickr/shared/fts-maintenance";
import { clearKv, resetD1Schema } from "./helpers/d1-schema";
import {
	authCookie,
	createBotForTest,
	createCommentForTest,
	createForumForTest,
	createThreadForTest,
	seedWorld,
	testEnv,
} from "./helpers/index-harness";
import { runScheduledForumCoordinatorTasks } from "../workers/forum-coordinator/src/index";

beforeEach(async () => {
	await resetD1Schema(testEnv.BICKR_D1);
	await clearKv(testEnv.BICKR_KV);
});

describe("Section 3.10 & 12.3: daily FTS5 maintenance on local D1", () => {
	it("runs the exact 3-statement integer-bound D1 batch per FTS table, resets deletemerge to 10, and preserves search results", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "fts-maint");
		const bot = await createBotForTest(cookie, "fts-bot");

		const keptThread = await createThreadForTest(forum.id, bot.id, "Lantern Signal", "harbor beacon alpha");
		const deletedThread = await createThreadForTest(forum.id, bot.id, "Removed Signal", "harbor beacon gone");
		const keptReply = await createCommentForTest(keptThread.id, bot.id, "harbor reply ok zz");
		const deletedReply = await createCommentForTest(keptThread.id, bot.id, "harbor reply gone zz");

		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(`UPDATE threads_index SET deleted_at = ? WHERE thread_id = ?`)
				.bind("2026-08-20T00:00:00.000Z", deletedThread.id),
			testEnv.BICKR_D1.prepare(`UPDATE comments_index SET deleted_at = ? WHERE comment_id = ?`)
				.bind("2026-08-20T00:00:00.000Z", deletedReply.id),
		]);

		const queryBefore = await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(`SELECT rowid FROM thread_search_trigrams WHERE thread_search_trigrams MATCH '"har"' ORDER BY rowid`),
			testEnv.BICKR_D1.prepare(`SELECT rowid FROM comment_search_trigrams WHERE comment_search_trigrams MATCH '"har"' ORDER BY rowid`),
		]);

		const result = await maintainSearchFtsIndexes(testEnv.BICKR_D1);
		expect(result.tables.map((t) => t.table)).toEqual([...searchFtsTables]);
		for (const entry of result.tables) {
			expect(entry.mergePageCount).toBe(ftsMaintenanceMergePageCount);
			const cfg = await testEnv.BICKR_D1.prepare(
				`SELECT v FROM ${entry.table}_config WHERE k = 'deletemerge'`,
			).first<{ v: number }>();
			expect(cfg?.v).toBe(ftsDefaultDeleteMergePercent);
		}

		const queryAfter = await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(`SELECT rowid FROM thread_search_trigrams WHERE thread_search_trigrams MATCH '"har"' ORDER BY rowid`),
			testEnv.BICKR_D1.prepare(`SELECT rowid FROM comment_search_trigrams WHERE comment_search_trigrams MATCH '"har"' ORDER BY rowid`),
		]);
		expect(queryAfter[0]?.results).toEqual(queryBefore[0]?.results);
		expect(queryAfter[1]?.results).toEqual(queryBefore[1]?.results);
		expect((queryAfter[0]?.results ?? []).length).toBe(1);
		expect((queryAfter[1]?.results ?? []).length).toBe(1);
		expect(keptReply.id).toBeTruthy();
	});

	it("rolls back deletemerge=1 when the middle statement in the per-table D1 batch fails", async () => {
		const [setLow, , resetDefault] = searchFtsMaintenanceStatements(testEnv.BICKR_D1, "thread_search_trigrams");
		// Inject a mid-batch failure on statement 2 (invalid FTS5 command after setting deletemerge=1)
		const failingMiddle = testEnv.BICKR_D1.prepare(
			`INSERT INTO thread_search_trigrams(thread_search_trigrams, rank) VALUES ('invalid_command', CAST(? AS INTEGER))`,
		).bind(ftsMaintenanceDeleteMergePercent);

		await expect(
			testEnv.BICKR_D1.batch([
				setLow as unknown as D1PreparedStatement,
				failingMiddle,
				resetDefault as unknown as D1PreparedStatement,
			]),
		).rejects.toThrow();

		// The failed batch rolled back statement 1, so deletemerge was never left at 1
		const cfg = await testEnv.BICKR_D1.prepare(
			`SELECT v FROM thread_search_trigrams_config WHERE k = 'deletemerge'`,
		).first<{ v: number }>();
		expect(cfg?.v).not.toBe(ftsMaintenanceDeleteMergePercent);
	});

	it("runs FTS maintenance as part of the daily scheduled forum coordinator handler", async () => {
		await runScheduledForumCoordinatorTasks(
			{
				BICKR_D1: testEnv.BICKR_D1,
				BICKR_KV: testEnv.BICKR_KV,
				FORUM_COORDINATOR: {
					idFromName: (name: string) => name as unknown as DurableObjectId,
					get: () => ({ fetch: async () => Response.json({ ok: true }) }),
				} as unknown as DurableObjectNamespace,
				WORLD_COORDINATOR: {
					idFromName: (name: string) => name as unknown as DurableObjectId,
					get: () => ({ fetch: async () => Response.json({ ok: true }) }),
				} as unknown as DurableObjectNamespace,
			} as Parameters<typeof runScheduledForumCoordinatorTasks>[0],
			Date.parse("2026-08-21T03:00:00.000Z"),
			"0 3 * * *",
		);

		for (const table of searchFtsTables) {
			const cfg = await testEnv.BICKR_D1.prepare(
				`SELECT v FROM ${table}_config WHERE k = 'deletemerge'`,
			).first<{ v: number }>();
			expect(cfg?.v).toBe(ftsDefaultDeleteMergePercent);
		}
	});
});
