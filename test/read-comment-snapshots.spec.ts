import { describe, expect, it } from "vitest";
import { readCommentSnapshots } from "../workers/agent-runtime/src/runtime/read-comment-snapshots";
import { testEnv } from "./helpers/index-harness";

const worldId = "wld_snapshot_plan";

/** Captures each SQL text and its bindings, then runs the statement on the test database. */
function recordingD1(statements: { sql: string; binds: unknown[] }[]): D1Database {
	const db = testEnv.BICKR_D1;
	return new Proxy(db, {
		get(target, key, receiver) {
			if (key !== "prepare") return Reflect.get(target, key, receiver);
			return (sql: string) => {
				const prepared = target.prepare(sql);
				return new Proxy(prepared, {
					get(statement, member, statementReceiver) {
						if (member !== "bind") return Reflect.get(statement, member, statementReceiver);
						return (...binds: unknown[]) => {
							statements.push({ sql, binds });
							return statement.bind(...binds);
						};
					},
				});
			};
		},
	});
}

describe("readCommentSnapshots", () => {
	it("looks up requested comments by primary key in a large world", async () => {
		// Production D1 chose the (world_id, deleted_at, created_at) index for this filter
		// and scanned the whole world. D1 does not expose its planner statistics, so this
		// test writes statistics that make SQLite rate that index as highly selective. The
		// query must still use the primary key.
		const insert = testEnv.BICKR_D1.prepare(`INSERT INTO comments_index
			(comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle, body_preview, search_text, search_short_tokens, created_at)
			VALUES (?, 'thr_plan', ?, 'frm_plan', 'bot_plan', 'plan', '', '', '', ?)`);
		await testEnv.BICKR_D1.batch(Array.from({ length: 400 }, (_, index) =>
			insert.bind(`cmt${String(index).padStart(5, "0")}`, worldId, `2026-12-01T00:00:${String(index % 60).padStart(2, "0")}.000Z`)));
		await testEnv.BICKR_D1.exec("ANALYZE");
		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare("DELETE FROM sqlite_stat1 WHERE tbl = 'comments_index' AND idx = 'comments_index_world_activity'"),
			testEnv.BICKR_D1.prepare("INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES ('comments_index', 'comments_index_world_activity', '400 1 1 1')"),
		]);
		await testEnv.BICKR_D1.exec("ANALYZE sqlite_schema");

		const statements: { sql: string; binds: unknown[] }[] = [];
		const env = { BICKR_D1: recordingD1(statements), BICKR_KV: testEnv.BICKR_KV };
		await readCommentSnapshots(env, worldId, ["cmt00001", "cmt00002", "cmt00003", "cmt00004"]);

		expect(statements).toHaveLength(1);
		const [{ sql, binds }] = statements;
		const plan = await testEnv.BICKR_D1.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
		const details = plan.results.map((row) => row.detail).join("\n");
		expect(details).toMatch(/USING INDEX sqlite_autoindex_comments_index_1 \(comment_id=\?\)/);
		expect(details).not.toMatch(/comments_index_world_activity/);
	});
});
