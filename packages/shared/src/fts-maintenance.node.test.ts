import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
	ftsDefaultDeleteMergePercent,
	ftsMaintenanceDeleteMergePercent,
	ftsMaintenanceMergePageCount,
} from "./fts-maintenance";

function parseSqliteStats(stdout: string): { ids: string[]; cacheMisses: number; vmSteps: number } {
	const ids: string[] = [];
	let cacheMisses = -1;
	let vmSteps = -1;
	for (const line of stdout.split(/\r?\n/)) {
		if (/^\d+$/.test(line.trim())) {
			ids.push(line.trim());
		}
		const missMatch = /^Page cache misses:\s+(\d+)/.exec(line);
		if (missMatch) cacheMisses = Number(missMatch[1]);
		const vmMatch = /^Virtual Machine Steps:\s+(\d+)/.exec(line);
		if (vmMatch) vmSteps = Number(vmMatch[1]);
	}
	if (cacheMisses < 0 || vmSteps < 0) {
		throw new Error(`Failed to parse sqlite3 .stats output:\n${stdout}`);
	}
	return { ids, cacheMisses, vmSteps };
}

function coldProbe(dbPath: string, matchExpr = '"abc"'): { ids: string[]; cacheMisses: number; vmSteps: number } {
	const out = execFileSync(
		"sqlite3",
		["-readonly", dbPath, ".stats on", `SELECT rowid FROM fts WHERE fts MATCH '${matchExpr}' LIMIT 501;`],
		{ encoding: "utf8" },
	);
	return parseSqliteStats(out);
}

function runFtsMaintenanceTx(db: DatabaseSync, pageCount = ftsMaintenanceMergePageCount): void {
	db.exec("BEGIN");
	try {
		db.prepare(`INSERT INTO fts(fts, rank) VALUES ('deletemerge', CAST(? AS INTEGER))`).run(ftsMaintenanceDeleteMergePercent);
		db.prepare(`INSERT INTO fts(fts, rank) VALUES ('merge', CAST(? AS INTEGER))`).run(pageCount);
		db.prepare(`INSERT INTO fts(fts, rank) VALUES ('deletemerge', CAST(? AS INTEGER))`).run(ftsDefaultDeleteMergePercent);
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}
}

describe("Section 3.10 & 12.3: FTS5 deleted-posting maintenance on sparse & dilute fixtures (cold SQLite page misses)", () => {
	it("reduces cold FTS page misses on a sparse deletion fixture near its optimize control while preserving result IDs, records dilute residue, rolls back mid-batch errors, and supports foreground writes after partial merge", () => {
		const dir = mkdtempSync(join(tmpdir(), "bickr-fts-maint-"));
		try {
			// 1. Sparse deletion fixture (exact r2/r3 sparse construction: 100,000 rows, optimize, then delete all 'abc' rows except the last 12)
			const sparsePath = join(dir, "sparse.sqlite");
			const sparseOptPath = join(dir, "sparse-opt.sqlite");
			{
				const db = new DatabaseSync(sparsePath);
				db.exec(`
					PRAGMA journal_mode = DELETE;
					PRAGMA synchronous = OFF;
					CREATE VIRTUAL TABLE fts USING fts5(search_text, tokenize='trigram', content='', contentless_delete=1);
				`);
				const ins = db.prepare(`INSERT INTO fts(rowid, search_text) VALUES (?, ?)`);
				const n = 100_000;
				db.exec("BEGIN");
				for (let i = 1; i <= n; i += 1) {
					ins.run(i, i % 10 === 0 ? "abc" : "unrelated");
				}
				db.exec("COMMIT");
				db.exec(`INSERT INTO fts(fts) VALUES ('optimize')`);
				// Delete all 'abc' rows except the last 12 in one transaction (matching r2/fts-sparse.py)
				const cutoff = ((n / 10) - 12) * 10;
				db.exec("BEGIN");
				db.prepare(`DELETE FROM fts WHERE rowid <= ? AND rowid % 10 = 0`).run(cutoff);
				db.exec("COMMIT");
				db.close();
			}
			copyFileSync(sparsePath, sparseOptPath);
			{
				const dbOpt = new DatabaseSync(sparseOptPath);
				dbOpt.exec(`INSERT INTO fts(fts) VALUES ('optimize')`);
				dbOpt.close();
			}

			const sparseBefore = coldProbe(sparsePath);
			const sparseOpt = coldProbe(sparseOptPath);
			expect(sparseBefore.ids).toHaveLength(12);
			expect(sparseBefore.ids).toEqual(sparseOpt.ids);
			expect(sparseBefore.cacheMisses).toBeGreaterThan(sparseOpt.cacheMisses + 10);

			// Apply one maintenance step
			{
				const db = new DatabaseSync(sparsePath);
				runFtsMaintenanceTx(db, ftsMaintenanceMergePageCount);
				const cfg = db.prepare(`SELECT v FROM fts_config WHERE k = 'deletemerge'`).get() as { v: number };
				expect(cfg.v).toBe(ftsDefaultDeleteMergePercent);
				db.close();
			}

			const sparseAfter = coldProbe(sparsePath);
			expect(sparseAfter.ids).toEqual(sparseBefore.ids);
			// Cold page misses drop sharply toward the compacted optimize control (while VM steps stay unchanged)
			expect(sparseAfter.cacheMisses).toBeLessThan(sparseBefore.cacheMisses);
			expect(sparseAfter.cacheMisses).toBeLessThanOrEqual(sparseOpt.cacheMisses + 4);

			// 2. Dilute deletion fixture (modeled on r3 dilute fixture: large compacted live segment with <1% deleted entries)
			const dilutePath = join(dir, "dilute.sqlite");
			{
				const db = new DatabaseSync(dilutePath);
				db.exec(`
					PRAGMA journal_mode = DELETE;
					PRAGMA synchronous = OFF;
					CREATE VIRTUAL TABLE fts USING fts5(search_text, tokenize='trigram', content='', contentless_delete=1);
				`);
				const ins = db.prepare(`INSERT INTO fts(rowid, search_text) VALUES (?, ?)`);
				const del = db.prepare(`DELETE FROM fts WHERE rowid = ?`);
				db.exec("BEGIN");
				for (let i = 1; i <= 20_000; i += 1) {
					const hasTarget = i % 200 === 0;
					ins.run(i, hasTarget ? `dilute ${i} abc target prose` : `dilute ${i} ordinary content ${i % 97}`);
				}
				db.exec("COMMIT");
				db.exec(`INSERT INTO fts(fts) VALUES ('optimize')`);
				// Delete 98 of the 100 'abc' rows (<0.5% of the 20,000-row segment -> below 1% deletemerge threshold)
				db.exec("BEGIN");
				for (let i = 200; i <= 19_600; i += 200) {
					del.run(i);
				}
				db.exec("COMMIT");
				db.close();
			}
			const diluteBefore = coldProbe(dilutePath);
			expect(diluteBefore.ids).toEqual(["19800", "20000"]);
			{
				const db = new DatabaseSync(dilutePath);
				runFtsMaintenanceTx(db, ftsMaintenanceMergePageCount);
				const cfg = db.prepare(`SELECT v FROM fts_config WHERE k = 'deletemerge'`).get() as { v: number };
				expect(cfg.v).toBe(ftsDefaultDeleteMergePercent);
				db.close();
			}
			const diluteAfter = coldProbe(dilutePath);
			expect(diluteAfter.ids).toEqual(diluteBefore.ids);
			// Known residue: dilute <1% deletions stay in the large segment; cache misses do not regress
			expect(diluteAfter.cacheMisses).toBeLessThanOrEqual(diluteBefore.cacheMisses);

			// 3. Injected mid-batch failure rolls back deletemerge=1
			{
				const db = new DatabaseSync(dilutePath);
				expect(() => {
					db.exec("BEGIN");
					try {
						db.prepare(`INSERT INTO fts(fts, rank) VALUES ('deletemerge', CAST(? AS INTEGER))`).run(1);
						db.prepare(`INSERT INTO fts(fts, rank) VALUES ('not_a_real_command', CAST(? AS INTEGER))`).run(16);
						db.prepare(`INSERT INTO fts(fts, rank) VALUES ('deletemerge', CAST(? AS INTEGER))`).run(10);
						db.exec("COMMIT");
					} catch (error) {
						db.exec("ROLLBACK");
						throw error;
					}
				}).toThrow();
				const cfg = db.prepare(`SELECT v FROM fts_config WHERE k = 'deletemerge'`).get() as { v: number };
				expect(cfg.v).toBe(ftsDefaultDeleteMergePercent);
				db.close();
			}

			// 4. Foreground post inserts and edits after a partial merge preserve search accuracy
			{
				const db = new DatabaseSync(sparsePath);
				const ins = db.prepare(`INSERT INTO fts(rowid, search_text) VALUES (?, ?)`);
				const del = db.prepare(`DELETE FROM fts WHERE rowid = ?`);
				db.exec("BEGIN");
				for (let i = 100_001; i <= 100_020; i += 1) {
					ins.run(i, `foreground post ${i} abc residual merge check`);
				}
				db.exec("COMMIT");
				// Edit one foreground post (delete + insert)
				db.exec("BEGIN");
				del.run(100_001);
				ins.run(100_001, `edited foreground post 100001 xyz replaced target`);
				db.exec("COMMIT");
				db.close();
			}
			const afterForeground = coldProbe(sparsePath);
			expect(afterForeground.ids).toHaveLength(12 + 19);
			expect(afterForeground.ids).not.toContain("100001");
			expect(afterForeground.ids).toContain("100002");
			expect(coldProbe(sparsePath, '"xyz"').ids).toEqual(["100001"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
