/// <reference types="node" />
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildBoundedSourceSql,
	decodeKeyCursor,
	encodeKeyCursor,
	logBoundedSourceStatement,
	mergeBoundedSources,
	unpackBoundedSourceRows,
	type BoundedSourceRawRow,
	type KeyCursor,
} from "./bounded-search";
import { classifySubstringQuery, requireAcceptedSubstringQuery } from "./indexed-substring-search";

const dbs: DatabaseSync[] = [];

afterEach(() => {
	for (const db of dbs.splice(0)) {
		db.close();
	}
});

type ProbePostRow = BoundedSourceRawRow & {
	postId: string;
	createdAt: string;
};

describe("buildBoundedSourceSql on real SQLite (3.3–3.8, 3.11)", () => {
	it.each(["none", "fresh"] as const)(
		"keeps raw reads bounded, switches cleanly at 500/501, and splits 99-tie + 901-older walk under %s statistics",
		(statsMode) => {
			const db = new DatabaseSync(":memory:");
			dbs.push(db);
			db.exec(`
				CREATE TABLE threads_index (
					thread_id TEXT PRIMARY KEY,
					world_id TEXT NOT NULL,
					deleted_at TEXT,
					created_at TEXT NOT NULL,
					search_text TEXT NOT NULL
				);
				CREATE INDEX threads_index_world_activity ON threads_index (world_id, deleted_at, created_at);
				CREATE VIRTUAL TABLE thread_search_trigrams USING fts5(
					search_text, tokenize='trigram', content='', contentless_delete=1
				);
			`);

			const tieTime = "2026-11-30T10:00:00.000Z";
			const olderTime = "2026-11-29T10:00:00.000Z";
			const insert = db.prepare(
				`INSERT INTO threads_index (thread_id, world_id, deleted_at, created_at, search_text) VALUES (?, 'w1', NULL, ?, ?)`,
			);
			const insertFts = db.prepare(`INSERT INTO thread_search_trigrams (rowid, search_text) VALUES (?, ?)`);

			db.exec("BEGIN");
			// 2,500 rows at tieTime, 2,500 rows at olderTime:
			// - "common" in all 5,000 rows
			// - "edge500" in exactly 500 rows (rowids 1..500) -> candidate plan
			// - "edge501" in exactly 501 rows (rowids 1..501) -> walk plan
			// - "comrarexyz": "com" in all 5,000, "rar" in 12 rows (rowids 1..12), "xyz" in all 5,000 -> gate picks middle probe "rar" -> candidate plan
			for (let i = 1; i <= 5_000; i += 1) {
				const t = i <= 2_500 ? tieTime : olderTime;
				const parts = ["common", "com", "xyz"];
				if (i <= 500) parts.push("edge500");
				if (i <= 501) parts.push("edge501");
				if (i <= 12) parts.push("comrarexyz");
				const text = parts.join(" ");
				insert.run(`thr_${String(i).padStart(5, "0")}`, t, text);
				insertFts.run(i, text);
			}
			db.exec("COMMIT");

			if (statsMode === "fresh") {
				db.exec("ANALYZE");
			}

			const runQuery = (queryText: string, cursor: KeyCursor | null, limit = 20) => {
				const query = requireAcceptedSubstringQuery(classifySubstringQuery(queryText));
				const built = buildBoundedSourceSql({
					rank: 0,
					table: "threads_index",
					alias: "t",
					timeColumn: "created_at",
					scopeIndex: "threads_index_world_activity",
					scopePrefixWhere: "world_id = ? AND deleted_at IS NULL",
					scopePrefixBinds: ["w1"],
					walkRowWhere: "t.deleted_at IS NULL AND instr(t.search_text, ?) > 0",
					walkRowBinds: [query.text],
					fts: {
						source: "thread",
						query,
						candidateRowWhere: "t.deleted_at IS NULL AND t.world_id = ? AND instr(t.search_text, ?) > 0",
						candidateRowBinds: ["w1", query.text],
					},
					visibilityJoins: "",
					pageSelect: "t.thread_id AS postId, t.created_at AS createdAt",
					cursor,
					limit,
				});
				const planRows = db
					.prepare(`EXPLAIN QUERY PLAN ${built.sql}`)
					.all(...(built.binds as []))
					.map((row) => ({ id: Number(row.id), parent: Number(row.parent), detail: String(row.detail) }));
				const plan = planRows.map((row) => row.detail);
				const rows = db.prepare(built.sql).all(...(built.binds as [])) as ProbePostRow[];
				const outcome = unpackBoundedSourceRows(rows, 0, (row) => ({ postId: row.postId, createdAt: row.createdAt }));
				const merged = mergeBoundedSources([outcome], limit);
				return { plan, planRows, outcome, merged };
			};

			// 1. Two-range cursor at rowid=100 in tieTime: 99 entries in tie (rowids 99..1) + 901 older entries (rowids 5000..4100).
			const cursorTie100 = decodeKeyCursor(encodeKeyCursor({ t: tieTime, r: 0, id: 100 }));
			const walkRes = runQuery("common", cursorTie100);
			expect(walkRes.outcome.status.branch).toBe("walk");
			expect(walkRes.outcome.status.gateCount).toBe(501);
			expect(walkRes.outcome.status.rawCount).toBe(1_000);
			// Floor is 901st older row: 5000 - 901 + 1 = 4100.
			expect(walkRes.outcome.status.floor).toEqual({ t: olderTime, r: 0, id: 4100 });
			expect(walkRes.merged.items).toHaveLength(20);
			expect(walkRes.merged.items[0]?.postId).toBe("thr_00099");
			// Verify covering index seeks for both ranges with no temp sort on the raw producers.
			const directChildrenOf = (label: string) => {
				const node = walkRes.planRows.find((row) => row.detail === label);
				expect(node, label).toBeDefined();
				return walkRes.planRows.filter((row) => row.parent === node!.id).map((row) => row.detail);
			};
			const eqChildren = directChildrenOf("MATERIALIZE _walk_eq");
			expect(eqChildren.some((line) => /COVERING INDEX threads_index_world_activity \(world_id=\? AND deleted_at=\? AND created_at=\? AND rowid<\?\)/.test(line))).toBe(true);
			expect(eqChildren.some((line) => line.includes("USE TEMP B-TREE"))).toBe(false);
			const oldChildren = directChildrenOf("MATERIALIZE _walk_old");
			expect(oldChildren.some((line) => /COVERING INDEX threads_index_world_activity \(world_id=\? AND deleted_at=\? AND created_at<\?\)/.test(line))).toBe(true);
			expect(oldChildren.some((line) => line.includes("USE TEMP B-TREE"))).toBe(false);
			expect(directChildrenOf("MATERIALIZE _walk_page_eq").some((line) => line.includes("USE TEMP B-TREE"))).toBe(false);
			expect(directChildrenOf("MATERIALIZE _walk_page_old").some((line) => line.includes("USE TEMP B-TREE"))).toBe(false);

			// 2. Threshold crossing: 500 candidates -> candidate branch; 501 candidates -> walk branch.
			const at500 = runQuery("edge500", null);
			expect(at500.outcome.status.branch).toBe("candidate");
			expect(at500.outcome.status.gateCount).toBe(500);
			expect(at500.outcome.status.rawCount).toBe(500);
			expect(at500.outcome.status.floor).toBeNull();

			const at501 = runQuery("edge501", null);
			expect(at501.outcome.status.branch).toBe("walk");
			expect(at501.outcome.status.gateCount).toBe(501);
			expect(at501.outcome.status.rawCount).toBe(1_000);
			expect(at501.outcome.status.floor).toEqual({ t: tieTime, r: 0, id: 1501 });

			// 3. Multi-probe gate picks the rarest probe ("rar", 12 hits) even when first ("com") and last ("xyz") hit 501.
			const multiProbe = runQuery("comrarexyz", null);
			expect(multiProbe.outcome.status.branch).toBe("candidate");
			expect(multiProbe.outcome.status.gateCount).toBe(12);
			expect(multiProbe.outcome.status.gatePostings).toBe(501 + 12 + 501);
			expect(multiProbe.outcome.status.rawCount).toBe(12);
			expect(multiProbe.merged.items).toHaveLength(12);
			expect(multiProbe.merged.nextCursor).toBeNull();
		},
	);

	it("logs one short structured JSON line per source statement with D1 metadata and zero user text (spec section 15)", () => {
		const spy = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			logBoundedSourceStatement(
				"post_search_thread",
				{
					rank: 0,
					items: [{
						item: { title: "SECRET_USER_TITLE_DO_NOT_LOG", body: "SECRET_USER_BODY" },
						key: { t: "2026-08-20T00:00:00.000Z", r: 0, id: 42 },
					}],
					status: {
						rank: 0,
						branch: "walk",
						gateCount: 501,
						gatePostings: 501,
						rawCount: 1000,
						floor: { t: "2026-08-19T00:00:00.000Z", r: 0, id: 10 },
					},
				},
				{
					success: true,
					results: [],
					meta: { rows_read: 1234, duration: 42.5 },
				},
			);
			expect(spy).toHaveBeenCalledTimes(1);
			const line = String(spy.mock.calls[0]?.[0] ?? "");
			expect(line).not.toContain("SECRET_USER");
			expect(JSON.parse(line)).toEqual({
				event: "bounded_read_source",
				source: "post_search_thread",
				rank: 0,
				branch: "walk",
				rawCount: 1000,
				pageRowCount: 1,
				rowsRead: 1234,
				durationMs: 42.5,
			});
		} finally {
			spy.mockRestore();
		}
	});
});
