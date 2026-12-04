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
		const sample = await list({ mode: "random", limit: 1, minFollowers: 2, maxFollowers: 2 });
		expect(sample).toMatchObject({ total: 2, minFollowers: 2, maxFollowers: 2, profiles: [{ followers: 2 }] });
		expect(["alpha", "beta"]).toContain(sample.profiles[0]?.handle);
	});

	it("looks up follows by followed ID and follower state by participant ID in each counted query", async () => {
		const db = await seedProfiles();
		const statements: string[] = [];
		const recordingDb = {
			prepare(sql: string) {
				statements.push(sql);
				return db.prepare(sql);
			},
			batch: db.batch.bind(db),
		};
		for (const sort of ["handle", "followers-ascending", "followers-descending"] as const) {
			await listWorldPublicProfiles(recordingDb, world, viewer, { mode: "window", sort, minFollowers: 0, limit: 2 });
		}
		await listWorldPublicProfiles(recordingDb, world, viewer, { mode: "random", minFollowers: 0, limit: 2 });
		expect(new Set(statements).size).toBe(4);
		expect(statements).toHaveLength(4);
		for (const statement of statements) {
			const plan = await db.prepare(`EXPLAIN QUERY PLAN ${statement}`).bind(world, viewer, 0, null, 2, 0).all<{ detail: string }>();
			const steps = plan.results.map(row => row.detail);
			expect(steps).toEqual(expect.arrayContaining([
				expect.stringMatching(/SEARCH b USING INDEX \S+ \(home_world_id=\?/),
				expect.stringMatching(/SEARCH f USING COVERING INDEX \S+ \(followed_bot_id=\?\)/),
				expect.stringMatching(/SEARCH follower USING INDEX \S+ \(bot_id=\?\)/),
			]));
		}
		statements.length = 0;
		await listWorldPublicProfiles(recordingDb, world, viewer, { mode: "window", sort: "handle", limit: 2 });
		expect(statements[1]).toContain("ORDER BY handle ASC");
		expect(statements.every(statement => !statement.includes("WITH counted"))).toBe(true);
	});
});
