import { describe, expect, it } from "vitest";
import { listWorldPublicProfiles } from "@bickr/shared/social";
import { testEnv } from "./helpers/index-harness";

const world = "profile-list-world";
const viewer = "profile-list-viewer";
const now = "2026-12-04T00:00:00Z";

async function seedProfiles() {
	const db = testEnv.BICKR_D1;
	const bots = [
		[viewer, "viewer", world, "active", null],
		["zulu", "zulu", world, "active", null],
		["beta", "beta", world, "active", null],
		["alpha", "alpha", world, "active", null],
		["zero", "zero", world, "active", null],
		["inactive", "inactive", world, "deleting", null],
		["deleted", "deleted", world, "active", now],
		["elsewhere", "elsewhere", "another-world", "active", null],
	] as const;
	const follows = [
		[viewer, "zulu"], ["beta", "zulu"], ["alpha", "zulu"], ["zulu", viewer],
		[viewer, "alpha"], ["zulu", "alpha"],
		["alpha", "beta"], ["zulu", "beta"],
		["inactive", "alpha"], ["deleted", "beta"],
	] as const;
	await db.batch([
		...bots.filter(([, , , , deletedAt]) => deletedAt === null).map(([id, handle, worldId]) => db.prepare(
			`INSERT INTO entity_lifecycle_identity_claims (key_kind, key_scope, key_value, entity_kind, entity_id,
			 owner_user_id, claim_state, created_at, updated_at)
			 VALUES ('bot_handle', ?, ?, 'bot', ?, 'profile-list-owner', 'active', ?, ?)`,
		).bind(worldId, handle, id, now, now)),
		...bots.map(([id, handle, worldId, state, deletedAt]) => db.prepare(
			`INSERT INTO bots_index (bot_id, home_world_id, home_world_handle, handle, display_name,
			 owner_user_id, short_bio, created_at, updated_at, lifecycle_state, deleted_at)
			 VALUES (?, ?, ?, ?, ?, 'profile-list-owner', '', ?, ?, ?, ?)`,
		).bind(id, worldId, worldId, handle, handle, now, now, state, deletedAt)),
		...follows.map(([follower, followed]) => db.prepare(
			`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at) VALUES (?, ?, ?, ?)`,
		).bind(world, follower, followed, now)),
	]);
	return db;
}

async function seedWorldForPlan(worldId: string, participants: number, follows: number) {
	const db = testEnv.BICKR_D1;
	const sequence = `WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i + 1 FROM seq WHERE i + 1 < ?2)`;
	await db.batch([
		db.prepare(`${sequence}
			INSERT INTO entity_lifecycle_identity_claims (key_kind, key_scope, key_value, entity_kind,
			 entity_id, owner_user_id, claim_state, created_at, updated_at)
			SELECT 'bot_handle', ?1, 'member' || i, 'bot', ?1 || i, 'owner', 'active', ?3, ?3 FROM seq`)
			.bind(worldId, participants, now),
		db.prepare(`${sequence}
			INSERT INTO bots_index (bot_id, home_world_id, home_world_handle, handle, display_name,
			 owner_user_id, short_bio, created_at, updated_at)
			SELECT ?1 || i, ?1, ?1, 'member' || i, 'Member ' || i, 'owner', 'Bio ' || i, ?3, ?3 FROM seq`)
			.bind(worldId, participants, now),
	]);
	if (follows > 0) {
		// Each source follows distinct participants in the same world, excluding itself.
		await db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i + 1 FROM seq WHERE i + 1 < ?2)
			INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at)
			SELECT ?1, ?1 || CAST(i % ?3 AS INTEGER),
			       ?1 || CAST((i % ?3 + 1 + i / CAST(?3 AS INTEGER)) % ?3 AS INTEGER), ?4 FROM seq`)
			.bind(worldId, follows, participants, now).run();
	}
}

describe("public profile list in local D1", () => {
	it("sorts by the displayed active follower count and keeps handle ties in both directions", async () => {
		const db = await seedProfiles();
		const list = (options: Parameters<typeof listWorldPublicProfiles>[3]) => listWorldPublicProfiles(db, world, viewer, options);
		const byHandle = await list({ mode: "window", limit: 50 });
		const summarized = (page: typeof byHandle) => page.profiles.map(({ handle, followers }) => [handle, followers]);
		expect(summarized(byHandle)).toEqual([["alpha", 2], ["beta", 2], ["zero", 0], ["zulu", 3]]);
		expect(summarized(await list({ mode: "window", sort: "followers-ascending", limit: 50 })))
			.toEqual([["zero", 0], ["alpha", 2], ["beta", 2], ["zulu", 3]]);
		const descending = await list({ mode: "window", sort: "followers-descending", limit: 2 });
		expect(descending).toMatchObject({ total: 4, hasMore: true, profiles: [{ handle: "zulu", followers: 3, isFollowedByMe: true, isFollowingMe: true }, { handle: "alpha", followers: 2 }] });
		expect(summarized(await list({ mode: "window", sort: "followers-descending", limit: 2, offset: 2 })))
			.toEqual([["beta", 2], ["zero", 0]]);
	});

	it("filters before paging or sampling and returns the filtered total even for an empty page", async () => {
		const db = await seedProfiles();
		const list = (options: Parameters<typeof listWorldPublicProfiles>[3]) => listWorldPublicProfiles(db, world, viewer, options);
		const window = { mode: "window", limit: 50 } as const;
		const handles = (page: Awaited<ReturnType<typeof list>>) => page.profiles.map(profile => profile.handle);
		const atLeastTwo = await list({ ...window, minFollowers: 2 });
		expect(atLeastTwo.total).toBe(3);
		expect(handles(atLeastTwo)).toEqual(["alpha", "beta", "zulu"]);
		expect(handles(await list({ ...window, maxFollowers: 2 }))).toEqual(["alpha", "beta", "zero"]);
		expect(handles(await list({ ...window, maxFollowers: 0 }))).toEqual(["zero"]);
		expect(await list({ ...window, minFollowers: 2, maxFollowers: 3, offset: 10 }))
			.toMatchObject({ total: 3, hasMore: false, profiles: [] });
		expect(await list({ ...window, minFollowers: 4 })).toMatchObject({ total: 0, hasMore: false, profiles: [] });
		for (const sort of ["handle", "followers-ascending"] as const) {
			expect(await list({ ...window, sort, offset: Number.MAX_SAFE_INTEGER })).toMatchObject({ total: 4, hasMore: false, profiles: [] });
		}
		const sample = await list({ mode: "random", limit: 1, minFollowers: 2, maxFollowers: 2 });
		expect(sample).toMatchObject({ total: 2, minFollowers: 2, maxFollowers: 2, profiles: [{ followers: 2 }] });
		expect(["alpha", "beta"]).toContain(sample.profiles[0]?.handle);
	});

	it("bounds every counted page to one world with stale statistics and unrelated world growth", async () => {
		const db = testEnv.BICKR_D1;
		await seedWorldForPlan("seed", 2, 1);
		await db.prepare("ANALYZE").run();
		await seedWorldForPlan("A", 250, 8104);
		const graph = await db.prepare(`SELECT COUNT(*) AS total FROM follows AS f
			JOIN bots_index AS source ON source.bot_id = f.follower_bot_id
			JOIN bots_index AS target ON target.bot_id = f.followed_bot_id
			WHERE f.world_id = 'A' AND source.home_world_id = 'A' AND target.home_world_id = 'A'
			AND source.bot_id <> target.bot_id`).first<{ total: number }>();
		expect(graph?.total).toBe(8104);
		const statements: string[] = [];
		const recordingDb = {
			prepare(sql: string) {
				statements.push(sql);
				return db.prepare(sql);
			},
			batch: db.batch.bind(db),
		};
		for (const sort of ["handle", "followers-ascending", "followers-descending"] as const) {
			await listWorldPublicProfiles(recordingDb, "A", "A0", { mode: "window", sort, minFollowers: 0, limit: 50 });
		}
		await listWorldPublicProfiles(recordingDb, "A", "A0", { mode: "random", minFollowers: 0, limit: 50 });
		expect(new Set(statements).size).toBe(4);
		expect(statements).toHaveLength(4);
		const bind = ["A", "A0", 0, null, 50, 0];
		const rowsBeforeGrowth = await Promise.all(statements.map(async statement =>
			(await db.prepare(statement).bind(...bind).all()).meta.rows_read));
		await seedWorldForPlan("away", 2000, 0);
		for (const [index, statement] of statements.entries()) {
			const plan = await db.prepare(`EXPLAIN QUERY PLAN ${statement}`).bind(...bind).all<{ detail: string }>();
			const steps = plan.results.map(row => row.detail);
			expect(steps).toEqual(expect.arrayContaining([
				expect.stringMatching(/SEARCH b USING INDEX \S+ \(home_world_id=\?/),
				expect.stringMatching(/SEARCH f USING COVERING INDEX \S+ \(followed_bot_id=\?\)/),
				expect.stringMatching(/SEARCH follower USING INDEX \S+ \(bot_id=\?\)/),
			]));
			expect(steps.filter(step => /^(SEARCH|SCAN) b\b/.test(step))).toEqual([
				expect.stringMatching(/^SEARCH b USING INDEX \S+ \(home_world_id=\?/),
			]);
			const page = await db.prepare(statement).bind(...bind).all<{ total: number }>();
			expect(page.results).toHaveLength(50);
			expect(page.results[0]?.total).toBe(249);
			// A random sample can differ in how many of its relationship probes find a row.
			expect(Math.abs(page.meta.rows_read - rowsBeforeGrowth[index]!)).toBeLessThanOrEqual(100);
		}
		statements.length = 0;
		await listWorldPublicProfiles(recordingDb, "A", "A0", { mode: "window", sort: "handle", limit: 2 });
		expect(statements[1]).toContain("ORDER BY handle ASC");
		expect(statements.every(statement => !statement.includes("WITH counted"))).toBe(true);
	});
});
