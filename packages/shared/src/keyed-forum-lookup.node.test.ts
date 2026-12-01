import { describe, expect, it } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { resolveLiveWorldAndForumByHandles } from "./bounded-search";

function applyMigrations(db: DatabaseSync): void {
	const dir = path.resolve(process.cwd(), "migrations");
	const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
	for (const file of files) {
		db.exec(fs.readFileSync(path.join(dir, file), "utf8"));
	}
}

function createFixtureDb(): DatabaseSync {
	const db = new DatabaseSync(":memory:");
	applyMigrations(db);
	const now = "2026-10-01T00:00:00.000Z";
	db.exec("BEGIN");
	const insertWorldClaim = db.prepare(
		`INSERT INTO entity_lifecycle_identity_claims (
			key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at
		) VALUES ('world_handle', 'global', ?, 'world', ?, 'usr_1', 'active', ?, ?)`,
	);
	const insertWorld = db.prepare(
		`INSERT INTO worlds_index (
			world_id, handle, name, description, prompt, created_by_user_id, visibility, created_at, updated_at, lifecycle_state
		) VALUES (?, ?, ?, ?, '', 'usr_1', 'public', ?, ?, 'active')`,
	);
	const insertForum = db.prepare(
		`INSERT INTO forums_index (
			forum_id, world_id, world_handle, handle, description, created_by_user_id, created_at, updated_at
		) VALUES (?, ?, ?, ?, 'desc', 'usr_1', ?, ?)`,
	);
	for (let w = 0; w < 50; w += 1) {
		const wId = `wld_${w}`;
		const wHandle = `world-${w}`;
		insertWorldClaim.run(wHandle, wId, now, now);
		insertWorld.run(wId, wHandle, `World ${w}`, `Desc ${w}`, now, now);
		for (let f = 0; f < 40; f += 1) {
			insertForum.run(`frm_${w}_${f}`, wId, wHandle, `forum-${f}`, now, now);
		}
	}
	db.exec("COMMIT");
	return db;
}

function explainDetails(db: DatabaseSync, sql: string, params: SQLInputValue[]): string[] {
	const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
	return rows.map((row) => row.detail);
}

describe("Section 6.6: Keyed forum handle lookups avoid scanning forums_index", () => {
	const keyedLookupSql = `SELECT w.world_id AS worldId, f.forum_id AS forumId
		FROM worlds_index w
		CROSS JOIN forums_index f
			ON f.world_id = w.world_id AND f.handle = ? AND f.deleted_at IS NULL
		WHERE w.handle = ? AND w.deleted_at IS NULL AND w.lifecycle_state = 'active'
		LIMIT 1`;

	const pageMetadataSql = `SELECT
			f.forum_id AS id,
			f.world_id AS worldId,
			f.world_handle AS worldHandle,
			f.handle,
			f.description,
			f.personal_bot_id AS personalBotId
		FROM worlds_index w
		CROSS JOIN forums_index f
			ON f.world_id = w.world_id AND f.handle = ? AND f.deleted_at IS NULL
		WHERE w.handle = ? AND w.deleted_at IS NULL AND w.lifecycle_state = 'active'
		LIMIT 1`;

	for (const statsMode of ["none", "fresh"] as const) {
		it(`uses worlds_index then forums_index(world_id, handle) with zero table scan (${statsMode} stats)`, async () => {
			const db = createFixtureDb();
			try {
				if (statsMode === "fresh") {
					db.exec("ANALYZE");
				}
				for (const [label, sql] of [
					["resolveLiveWorldAndForumByHandles", keyedLookupSql],
					["forumMetadataByHandle", pageMetadataSql],
				] as const) {
					const plan = explainDetails(db, sql, ["forum-25", "world-30"]);
					expect(plan.join("\n"), `${label} (${statsMode})`).not.toMatch(/\bSCAN\b/i);
					expect(plan[0], `${label} (${statsMode})`).toMatch(/SEARCH w USING .*worlds_index/i);
					expect(plan[1], `${label} (${statsMode})`).toMatch(/SEARCH f USING .*forums_index/i);
				}

				// Functional check via D1-like wrapper for resolveLiveWorldAndForumByHandles
				const d1Like = {
					prepare: (sql: string) => ({
						bind: (...params: SQLInputValue[]) => ({
							first: async <T,>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
						}),
					}),
				};
				expect(await resolveLiveWorldAndForumByHandles(d1Like as never, "world-30", "forum-25")).toEqual({
					worldId: "wld_30",
					forumId: "frm_30_25",
				});
				expect(await resolveLiveWorldAndForumByHandles(d1Like as never, "missing-world", "forum-25")).toBeNull();
				expect(await resolveLiveWorldAndForumByHandles(d1Like as never, "world-30", "missing-forum")).toBeNull();
			} finally {
				db.close();
			}
		});
	}
});
