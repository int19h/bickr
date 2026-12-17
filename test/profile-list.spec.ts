import { describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { listWorldPublicProfiles } from "@bickr/shared/social";
import type { D1DatabaseLike } from "@bickr/shared/storage";
import { botText } from "../workers/agent-runtime/src/localization";
import { ResultContextScope } from "../workers/agent-runtime/src/runtime/result-context-scope";
import { RuntimeTools, type RuntimeToolsRuntime } from "../workers/agent-runtime/src/runtime/tools";
import type { RunContext, RuntimeBotDocument } from "../workers/agent-runtime/src/types";
import { recordD1Calls } from "./helpers/d1-call-boundary";
import { testEnv, testLanguage } from "./helpers/index-harness";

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

async function addSnapshotProfiles(first: number, last: number, large: boolean) {
	const db = testEnv.BICKR_D1;
	const sequence = `WITH RECURSIVE seq(i) AS (VALUES(CAST(?1 AS INTEGER)) UNION ALL SELECT i + 1 FROM seq WHERE i < ?2)`;
	const name = large ? "m" + "\u0001".repeat(73) : "Member";
	const bio = large ? "\u0001".repeat(1195) : "A profile bio.";
	await db.batch([
		db.prepare(`${sequence}
			INSERT INTO entity_lifecycle_identity_claims (key_kind, key_scope, key_value, entity_kind,
			 entity_id, owner_user_id, claim_state, created_at, updated_at)
			SELECT 'bot_handle', ?3, printf('member%02d', i), 'bot', 'member' || i, 'owner', 'active', ?4, ?4 FROM seq`)
			.bind(first, last, world, now),
		db.prepare(`${sequence}
			INSERT INTO bots_index (bot_id, home_world_id, home_world_handle, handle, display_name,
			 owner_user_id, short_bio, created_at, updated_at)
			SELECT 'member' || i, ?3, ?3, printf('member%02d', i), ?5, 'owner', ?6, ?4, ?4 FROM seq`)
			.bind(first, last, world, now, name, bio),
	]);
}

const snapshotViewer: RuntimeBotDocument = {
	id: "member0", handle: "member00", homeWorldId: world, homeWorldHandle: world,
	type: "bot", schemaVersion: 1, revision: 1, ownerUserId: "owner", createdAt: now, updatedAt: now,
	language: testLanguage, instructionLocale: "en", text: botText("en"), includeLanguageInSystemPrompt: false,
	displayName: { lang: testLanguage, text: "Viewer" }, shortBio: { lang: testLanguage, text: "" },
	prompt: { lang: testLanguage, text: "" }, inferenceSettings: {}, toolSettings: {},
	tickSettings: { enabled: true, intervalSeconds: 60, allowEarlyLogOff: true, compactionThreshold: 0.75 },
};

async function fetchSnapshotPage(db: RuntimeToolsRuntime["env"]["BICKR_D1"], args: Record<string, unknown>, budget: number) {
	const unused = () => { throw new Error("Unexpected capability in list_profiles."); };
	const tools = new RuntimeTools({
		env: { BICKR_D1: db, BICKR_KV: testEnv.BICKR_KV },
		notificationDb: db,
		waitUntil: () => {},
		appendEvent: (runId, type, payload) => ({ seq: 1, runId, type, payload, tokenEstimate: 0, createdAt: now }),
		replaceEventPayload: unused, throwIfStopped() {}, forumService: unused, vectorSearchBots: unused,
		readCommentTreeTokenBudget: async () => budget, resultContextScope: async () => new ResultContextScope(),
		markToolDispatched() {}, markToolReading() {}, recordMutationIdentity() {}, recentToolResultRows: unused,
		setLastSuccessfulLogOffSeq: unused, listNotes: unused, readNote: unused, writeNote: unused,
		deleteNote: unused, viewProfiles: unused,
	});
	const result = await tools.executeTool(snapshotViewer, "snapshot", "list_profiles", args, {
		mode: "normal", setupMode: "new_iteration", signal: new AbortController().signal,
	});
	if (result.envelope.kind !== "profiles_listed" || result.view?.kind !== "profiles") {
		throw new Error("Expected a profile list result.");
	}
	return { page: result.envelope.page, view: result.view, markdown: String(result.providerResult) };
}

function expectSnapshotPage(result: Awaited<ReturnType<typeof fetchSnapshotPage>>, total: number, shown: number, omitted: number, limit: number, offset: number) {
	const { page, view, markdown } = result;
	const next = snapshotNextArgs(markdown);
	const more = page.mode === "window" && offset + shown < total;
	const line = total === 0 ? "No profiles matched."
		: page.mode === "random" ? `Random sample: ${shown} shown out of ${total}.`
			: shown === 0 ? `The offset is past the end of the list. The total number of matches is ${total}.`
				: `Profiles ${offset + 1}–${offset + shown} of ${total}.`;
	expect({
		total: page.total,
		viewTotal: view.page?.total,
		fetched: page.profiles.length,
		shown: view.profiles.length,
		omitted: view.omittedCount,
		line: markdown.split("\n")[0],
		next,
	}).toEqual({
		total, viewTotal: total, fetched: shown + omitted, shown, omitted, line,
		next: more ? { mode: "window", limit, offset: offset + shown } : null,
	});
	if (page.mode === "window") expect(page.hasMore).toBe(offset + shown + omitted < total);
	if (omitted) expect(markdown).toContain(`${omitted} more item did not fit in this result.`);
	if (page.profiles.length > 0) expect(markdown).not.toContain("No profiles matched.");
}

function snapshotNextArgs(markdown: string): { mode: "window"; limit: number; offset: number } | null {
	const next = markdown.match(/call list_profiles with `([^`]+)`/);
	return next ? JSON.parse(next[1]!) : null;
}

describe("default profile list across a concurrent membership change", () => {
	it.each([
		{ mode: "window", cut: "tokens", change: "join", offset: 0, initial: 1, shownBefore: 1, shownAfter: 1 },
		{ mode: "window", cut: "tokens", change: "deletion", offset: 0, initial: 1, shownBefore: 1, shownAfter: 0 },
		{ mode: "random", cut: "tokens", change: "join", offset: 0, initial: 0, shownBefore: 0, shownAfter: 0 },
		{ mode: "random", cut: "tokens", change: "deletion", offset: 0, initial: 1, shownBefore: 0, shownAfter: 0 },
		{ mode: "window", cut: "bytes", change: "join", offset: 2, initial: 50, shownBefore: 48, shownAfter: 48 },
		{ mode: "window", cut: "bytes", change: "deletion", offset: 2, initial: 51, shownBefore: 48, shownAfter: 48 },
		{ mode: "random", cut: "bytes", change: "join", offset: 0, initial: 48, shownBefore: 48, shownAfter: 48 },
		{ mode: "random", cut: "bytes", change: "deletion", offset: 0, initial: 49, shownBefore: 48, shownAfter: 48 },
	])("keeps a $mode result consistent across a $change with the $cut limit", async ({ mode, cut, change, offset, initial, shownBefore, shownAfter }) => {
		const db = testEnv.BICKR_D1;
		const large = cut === "bytes";
		const limit = large ? 50 : 2;
		const budget = large ? 1_000_000 : 1;
		await addSnapshotProfiles(0, initial, large);
		let applied = false;
		const { binding, calls } = recordD1Calls(db, async () => {
			if (applied) return;
			applied = true;
			if (change === "join") await addSnapshotProfiles(initial + 1, initial + 1, large);
			else await db.prepare("UPDATE bots_index SET lifecycle_state = 'deleting' WHERE bot_id = ?").bind(`member${initial}`).run();
		});
		const args = mode === "window" ? { mode, limit, offset } : { mode, limit };
		const snapshot = await fetchSnapshotPage(binding as RuntimeToolsRuntime["env"]["BICKR_D1"], args, budget);
		expectSnapshotPage(snapshot, initial, shownBefore, initial - offset - shownBefore, limit, offset);
		expect(applied).toBe(true);
		expect(calls[0]).toMatchObject({ method: "batch", queries: [{ bindings: [world, "member0"] }, {
			bindings: mode === "window" ? [world, "member0", limit, offset] : [world, "member0", limit],
		}] });

		const totalAfter = initial + (change === "join" ? 1 : -1);
		const fresh = await fetchSnapshotPage(db, args, budget);
		expectSnapshotPage(fresh, totalAfter, shownAfter, totalAfter - offset - shownAfter, limit, offset);
		const next = snapshotNextArgs(change === "join" ? fresh.markdown : snapshot.markdown);
		if (next) {
			const following = await fetchSnapshotPage(db, next, budget);
			expectSnapshotPage(following, totalAfter, change === "join" ? 1 : 0, 0, limit, next.offset);
		}
	});
});

describe("profile list dispatch during a visit", () => {
	it.each(["stop", "erase"] as const)("blocks relationship reads after %s during the count and page batch", async interruption => {
		await addSnapshotProfiles(0, 1, false);
		const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;
		const stub = namespace.get(namespace.idFromName(snapshotViewer.id));
		await runInDurableObject(stub, async instance => {
			const runtime = instance as unknown as {
				env: { BICKR_D1: D1DatabaseLike };
				runtimeStorageClearedAt: string | null;
				readCommentTreeTokenBudget(bot: RuntimeBotDocument): Promise<number>;
				executeTool(bot: RuntimeBotDocument, runId: string, name: string, args: object, context: RunContext): Promise<unknown>;
			};
			const original = runtime.env;
			const originalBudget = runtime.readCommentTreeTokenBudget;
			const signal = new AbortController();
			const { binding, calls } = recordD1Calls(original.BICKR_D1, async call => {
				if (call.method !== "batch") return;
				if (interruption === "stop") signal.abort();
				else runtime.runtimeStorageClearedAt = now;
			});
			runtime.env = { ...original, BICKR_D1: binding };
			runtime.readCommentTreeTokenBudget = async () => 10_000;
			try {
				await expect(runtime.executeTool(snapshotViewer, "visit", "list_profiles", { mode: "window", limit: 2 }, {
					mode: "normal", setupMode: "new_iteration", signal: signal.signal,
				})).rejects.toMatchObject({ name: "TickStoppedError" });
				expect(calls).toHaveLength(1);
				expect(calls[0]).toMatchObject({ method: "batch", queries: [
					{ bindings: [world, snapshotViewer.id] },
					{ bindings: [world, snapshotViewer.id, 2, 0] },
				] });
			} finally {
				runtime.env = original;
				runtime.readCommentTreeTokenBudget = originalBudget;
				runtime.runtimeStorageClearedAt = null;
			}
		});
	});
});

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
		const { binding: recordingDb, calls } = recordD1Calls(db);
		for (const sort of ["handle", "followers-ascending", "followers-descending"] as const) {
			await listWorldPublicProfiles(recordingDb, "A", "A0", { mode: "window", sort, minFollowers: 0, limit: 50 });
		}
		await listWorldPublicProfiles(recordingDb, "A", "A0", { mode: "random", minFollowers: 0, limit: 50 });
		const statements = calls.flatMap(call => call.queries.map(query => query.sql));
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
		calls.length = 0;
		await listWorldPublicProfiles(recordingDb, "A", "A0", { mode: "window", sort: "handle", limit: 2 });
		expect(calls[0]).toMatchObject({ method: "batch", queries: [
			{ sql: expect.stringContaining("SELECT COUNT(*)"), bindings: ["A", "A0"] },
			{ sql: expect.stringContaining("ORDER BY handle ASC"), bindings: ["A", "A0", 2, 0] },
		] });
	});
});
