import { softDeleteThread, readThread } from "@bickr/shared/social";
import { repairOwnedObjectIndex } from "@bickr/shared/index-repair";
import {
	authCookie,
	createBotForTest,
	createBotInWorld,
	createForumForTest,
	createThreadForTest,
	createWorldForTest,
	describe,
	expect,
	fakeSearchBindings,
	it,
	kvKeys,
	seedWorld,
	testCoordinatorEnv,
	testEnv,
} from "./helpers/index-harness";
import {
	objectIndexRepairMaxRepairsPerRun,
	repairObjectIndexes as runRepairObjectIndexes,
	requestObjectIndexRepair,
	type ObjectIndexRepairOwnerEnv,
} from "@bickr/shared/index-repair";
import { entityIndexVersions } from "@bickr/shared/index-versions";
import { localizedText, schemaVersion } from "@bickr/shared/model";
import { rawBotById } from "@bickr/shared/repository";
import { parseLanguageTag } from "@bickr/shared/validation";

describe("KV-to-index repair sweep", () => {
	it.each([
		["null display name", { displayName: null }],
		["unsupported fixed locale", { instructionLanguage: { kind: "fixed", locale: "es" } }],
		["invalid route convergence time zone", { timeSettings: { mode: "absolute", timezone: "Not/AZone" } }],
		["stored JSON null", "null"],
		["malformed JSON", "{invalid JSON"],
	])("defers a middle clone with %s in both positions and continues through both coordinators", async (_label, fault) => {
		const { source, child: middle, grandchild } = await cloneRepairFixture({ childDisplayName: "Local name" });
		const { BICKR_KV: kv, BICKR_D1: db, FORUM_COORDINATOR_SERVICE: forum, INTERNAL_SERVICE_SECRET: secret } =
			testCoordinatorEnv();
		const [other] = await seedDriftedUserObjects(1);
		const raw = await rawBotById(kv, db, middle.id);
		const sourceRaw = await rawBotById(kv, db, source.id);
		const advanced = { ...sourceRaw, revision: sourceRaw.revision + 1, displayName: localizedText("New root", null), shortBio: localizedText("New bio", null) };
		await db.batch([
			db.prepare("UPDATE objects_index SET revision = ? WHERE object_id = ?").bind(advanced.revision, source.id),
			db.prepare("UPDATE bots_index SET display_name = ?, short_bio = ? WHERE bot_id = ?").bind("New root", "New bio", source.id),
			db.prepare("UPDATE bots_index SET display_name = ? WHERE bot_id = ?").bind("Stale child", grandchild.id),
		]);
		await kv.put(kvKeys.bot(source.id), JSON.stringify(advanced));
		// There is also a valid canonical route to converge. A deferral must
		// precede the KV write as well as the index and search writes.
		const staleRoute = { ...raw, homeWorldHandle: "previous-world" };
		const corrupt = typeof fault === "string" ? fault : JSON.stringify({ ...staleRoute, ...fault });
		await kv.put(kvKeys.bot(middle.id), corrupt);
		const index = (id: string) => db.prepare(
			"SELECT display_name, short_bio, home_world_handle FROM bots_index WHERE bot_id = ?",
		).bind(id).first();
		const before = [await index(middle.id), await index(grandchild.id)];
		const calls: Array<{ id: string; result: unknown }> = [];
		const run = () => runRepairObjectIndexes({
			BICKR_KV: kv,
			BICKR_D1: db,
			repairOwnedObject: async (request) => {
				const result = await requestObjectIndexRepair(forum, secret, request);
				calls.push({ id: request.id, result });
				return result;
			},
		});
		expect(await run()).toMatchObject({
			attempted: 3, repaired: 1, deferred: { invalid_candidate: 1, invalid_ancestor: 1 },
		});
		expect(calls).toContainEqual({ id: middle.id, result: { kind: "deferred", reason: "invalid_candidate" } });
		expect(calls).toContainEqual({ id: grandchild.id, result: { kind: "deferred", reason: "invalid_ancestor" } });
		expect(calls.at(-1)).toMatchObject({ id: other, result: { kind: "repaired" } });
		expect([await index(middle.id), await index(grandchild.id)]).toEqual(before);
		expect(await kv.get(kvKeys.bot(middle.id))).toBe(corrupt);
		expect((await objectIndexRows()).find((row) => row.id === other)?.revision).toBe(1);

		await kv.put(kvKeys.bot(middle.id), JSON.stringify(staleRoute));
		expect(await run()).toMatchObject({ attempted: 2, repaired: 2, deferred: {} });
		expect(await index(middle.id)).toEqual({ display_name: "Local name", short_bio: "New bio", home_world_handle: raw.homeWorldHandle });
		expect(await index(grandchild.id)).toMatchObject({ display_name: "Local name" });
		expect((await kv.get(kvKeys.bot(middle.id), { type: "json" }) as { homeWorldHandle: string }).homeWorldHandle).toBe(raw.homeWorldHandle);
	});

	it("defers invalid link metadata, a malformed projection and a malformed claim before route convergence", async () => {
		const { child } = await cloneRepairFixture();
		const env = { BICKR_D1: testEnv.BICKR_D1, BICKR_KV: testEnv.BICKR_KV };
		const db = env.BICKR_D1;
		const raw = await rawBotById(env.BICKR_KV, db, child.id);
		const pendingRoute = JSON.stringify({ ...raw, homeWorldHandle: "previous-world", revision: raw.revision + 1 });
		await env.BICKR_KV.put(kvKeys.bot(child.id), pendingRoute);
		const run = () => repairOwnedObjectIndex(env, { entityType: "bot", id: child.id, compareLinkedClone: true });
		const expectDeferral = async () => {
			expect(await run()).toEqual({ kind: "deferred", reason: "invalid_candidate" });
			expect(await env.BICKR_KV.get(kvKeys.bot(child.id))).toBe(pendingRoute);
			expect((await objectIndexRows()).find((row) => row.id === child.id)?.revision).toBe(raw.revision);
		};
		await db.prepare("UPDATE bot_clone_sources SET linked = 2 WHERE bot_id = ?").bind(child.id).run();
		await expectDeferral();
		await db.prepare("UPDATE bot_clone_sources SET linked = 1 WHERE bot_id = ?").bind(child.id).run();
		await db.prepare("UPDATE bots_index SET avatar_crop = 'invalid' WHERE bot_id = ?").bind(child.id).run();
		await expectDeferral();
		await db.prepare("UPDATE bots_index SET avatar_crop = NULL WHERE bot_id = ?").bind(child.id).run();
		const replaceClaim = (previous: string, next: string) => db.batch([
			db.prepare(`INSERT INTO entity_lifecycle_identity_claims
				(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
				SELECT key_kind, key_scope, ?1, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at
				FROM entity_lifecycle_identity_claims WHERE key_kind = 'bot_handle' AND entity_id = ?2 AND key_value = ?3`)
				.bind(next, child.id, previous),
			db.prepare("UPDATE bots_index SET handle = ? WHERE bot_id = ?").bind(next, child.id),
			db.prepare("DELETE FROM entity_lifecycle_identity_claims WHERE key_kind = 'bot_handle' AND entity_id = ? AND key_value = ?")
				.bind(child.id, previous),
		]);
		await replaceClaim(raw.handle, "");
		await expectDeferral();
		await replaceClaim("", raw.handle);
		expect(await run()).toMatchObject({ kind: "repaired", document: { homeWorldHandle: raw.homeWorldHandle } });
	});

	it("propagates a KV failure when reading a clone", async () => {
		const { child } = await cloneRepairFixture();
		const unavailable = new Error("KV unavailable");
		const kv = { get: async () => { throw unavailable; }, put: async () => {}, delete: async () => {} };
		await expect(repairOwnedObjectIndex({ BICKR_D1: testEnv.BICKR_D1, BICKR_KV: kv }, {
			entityType: "bot", id: child.id, compareLinkedClone: true,
		})).rejects.toBe(unavailable);
	});

	it.each(["", "usr_line\nbreak", "usr_猫"])("defers a clone with invalid indexed owner %j before routing to the account", async (ownerId) => {
		const { child } = await cloneRepairFixture();
		const env = testCoordinatorEnv();
		await env.BICKR_D1.prepare("UPDATE bots_index SET owner_user_id = ? WHERE bot_id = ?").bind(ownerId, child.id).run();
		expect(await requestObjectIndexRepair(env.FORUM_COORDINATOR_SERVICE, env.INTERNAL_SERVICE_SECRET, {
			entityType: "bot", id: child.id, compareLinkedClone: true,
		})).toEqual({ kind: "deferred", reason: "invalid_candidate" });
	});

	it("restores inherited profile changes through generations without replacing overrides", async () => {
		const { source, child, grandchild } = await cloneRepairFixture();
		const raw = await rawBotById(testEnv.BICKR_KV, testEnv.BICKR_D1, source.id);
		const lang = parseLanguageTag("fr");
		const next = { ...raw, revision: raw.revision + 1, displayName: localizedText("Nouveau", lang), shortBio: localizedText("Bio", lang) };
		await testEnv.BICKR_KV.put(kvKeys.bot(source.id), JSON.stringify(next));
		await testEnv.BICKR_D1.prepare("UPDATE objects_index SET revision = ? WHERE object_id = ?").bind(next.revision, source.id).run();
		await testEnv.BICKR_D1.prepare("UPDATE bots_index SET avatar_url = 'stale', avatar_crop = ? WHERE bot_id IN (?, ?)")
			.bind(JSON.stringify({ x: 0, y: 0, size: 100, imageWidth: 100, imageHeight: 100 }), child.id, grandchild.id).run();
		const env = { BICKR_D1: testEnv.BICKR_D1, BICKR_KV: testEnv.BICKR_KV };
		expect(await repairObjectIndexes(env)).toMatchObject({ attempted: 2, repaired: 2, deferred: {} });
		for (const [id, bio] of [[child.id, "Bio"], [grandchild.id, "Override"]]) {
			expect(await env.BICKR_D1.prepare("SELECT display_name, display_name_lang, short_bio, avatar_url, avatar_crop FROM bots_index WHERE bot_id = ?").bind(id).first())
				.toEqual({ display_name: "Nouveau", display_name_lang: "fr", short_bio: bio, avatar_url: null, avatar_crop: null });
		}
		expect(await repairObjectIndexes(env)).toMatchObject({ attempted: 2, repaired: 0, deferred: {} });
	});

	it("defers a missing or older ancestor, continues ordinary repair, and revisits on the next pass", async () => {
		const { source, child, grandchild } = await cloneRepairFixture();
		const env = { BICKR_D1: testEnv.BICKR_D1, BICKR_KV: testEnv.BICKR_KV };
		const raw = await rawBotById(env.BICKR_KV, env.BICKR_D1, source.id);
		const [other] = await seedDriftedUserObjects(1);
		await env.BICKR_KV.delete(kvKeys.bot(source.id));
		expect(await repairObjectIndexes(env)).toMatchObject({ attempted: 3, repaired: 1, deferred: { missing_ancestor: 2 } });
		expect((await objectIndexRows()).find((row) => row.id === other)?.revision).toBe(1);
		await env.BICKR_KV.put(kvKeys.bot(source.id), "{invalid JSON");
		expect(await repairObjectIndexes(env)).toMatchObject({ attempted: 2, repaired: 0, deferred: { invalid_ancestor: 2 } });
		await env.BICKR_D1.prepare("UPDATE objects_index SET revision = ? WHERE object_id = ?").bind(raw.revision + 1, source.id).run();
		await env.BICKR_KV.put(kvKeys.bot(source.id), JSON.stringify(raw));
		expect(await repairObjectIndexes(env)).toMatchObject({ attempted: 2, repaired: 0, deferred: { older_ancestor: 2 } });
		await env.BICKR_KV.put(kvKeys.bot(source.id), JSON.stringify({ ...raw, revision: raw.revision + 1, displayName: localizedText("Restored", null) }));
		expect(await repairObjectIndexes(env)).toMatchObject({ attempted: 2, repaired: 2, deferred: {} });
		for (const id of [child.id, grandchild.id]) {
			expect(await env.BICKR_D1.prepare("SELECT display_name FROM bots_index WHERE bot_id = ?").bind(id).first()).toEqual({ display_name: "Restored" });
		}
	});

	it("rechecks unlink and deletion after discovery and skips linked comparisons in scoped tasks", async () => {
		const { child, grandchild } = await cloneRepairFixture();
		const env = { BICKR_D1: testEnv.BICKR_D1, BICKR_KV: testEnv.BICKR_KV };
		const raw = await rawBotById(env.BICKR_KV, env.BICKR_D1, child.id);
		expect(await repairObjectIndexes(env, { scope: { kind: "world", worldId: raw.homeWorldId } })).toMatchObject({ attempted: 0, repaired: 0 });
		// Race both transitions before the first discovered candidate reaches its owner.
		expect(await runRepairObjectIndexes({ ...env, repairOwnedObject: async (request) => {
			await env.BICKR_D1.batch([
				env.BICKR_D1.prepare("UPDATE bot_clone_sources SET linked = 0 WHERE bot_id = ?").bind(child.id),
				env.BICKR_D1.prepare("UPDATE bots_index SET lifecycle_state = 'deleting' WHERE bot_id = ?").bind(grandchild.id),
			]);
			return repairOwnedObjectIndex(env, request);
		} })).toMatchObject({ attempted: 2, repaired: 0, deferred: {} });
	});

	it.each([151, 500])("counts all dispatches and resumes without skipping any of %i candidates", async (count) => {
		const env = { BICKR_D1: testEnv.BICKR_D1, BICKR_KV: testEnv.BICKR_KV };
		const ids = Array.from({ length: count }, (_, index) => `bot_cmp_${String(index).padStart(3, "0")}`);
		const now = "2026-07-11T00:00:00.000Z";
		await env.BICKR_D1.batch([
			env.BICKR_D1.prepare(`INSERT INTO entity_lifecycle_identity_claims
				(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
				SELECT 'bot_handle', 'w', value, 'bot', value, 'u', 'active', ?2, ?2 FROM json_each(?1)`).bind(JSON.stringify(ids), now),
			env.BICKR_D1.prepare(`INSERT INTO bots_index
				(bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at)
				SELECT value, 'w', 'world', value, '', 'u', '', ?2, ?2 FROM json_each(?1)`).bind(JSON.stringify(ids), now),
			env.BICKR_D1.prepare(`INSERT INTO objects_index(object_id, object_type, revision, index_version, updated_at)
				SELECT value, 'bot', 1, ?2, ?3 FROM json_each(?1)`).bind(JSON.stringify(ids), entityIndexVersions.bot, now),
			env.BICKR_D1.prepare(`INSERT INTO bot_clone_sources(bot_id, source_bot_id, source_world_id, source_world_handle, source_handle, cloned_at)
				SELECT value, 'missing', 'w', 'world', 'source', ?2 FROM json_each(?1)`).bind(JSON.stringify(ids), now),
		]);
		const [other] = await seedDriftedUserObjects(1);
		const attempted: string[] = [];
		const run = () => runRepairObjectIndexes({ ...env, repairOwnedObject: async (request) => {
			attempted.push(request.id);
			if (request.entityType !== "bot") return repairOwnedObjectIndex(env, request);
			expect(request.compareLinkedClone).toBe(true);
			if (attempted.length === 1) return { kind: "missing" };
			if (attempted.length === 2) return { kind: "deferred", reason: "missing_ancestor" };
			return { kind: "unchanged" };
		} });
		expect(await run()).toMatchObject({ scanned: 150, attempted: 150, repaired: 0, deferred: { missing_ancestor: 1 }, budgetExhausted: true });
		expect(await objectIndexRepairCursor()).toEqual({ afterObjectId: ids[149] });
		for (let processed = 150; processed < count + 1; processed += 150) {
			const result = await run();
			expect(result.attempted).toBe(Math.min(150, count + 1 - processed));
		}
		expect(attempted).toEqual([...ids, other]);
		expect(await objectIndexRepairCursor()).toBeNull();
	});
	it("never replaces a hidden lifecycle projection with a live KV snapshot", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "hidden-repair");
		const bot = await createBotForTest(cookie, "hidden-repair-author");
		const thread = await createThreadForTest(forum.id, bot.id, "Hidden", "Body");
		const world = await testEnv.BICKR_D1.prepare(`SELECT world_id AS id, created_by_user_id AS owner FROM worlds_index WHERE handle = 'patch-notes'`).first<{ id: string; owner: string }>();
		const env = { BICKR_D1: testEnv.BICKR_D1, BICKR_KV: testEnv.BICKR_KV };
		for (const [entityType, table, column, id, hasLifecycle] of [
			["forum", "forums_index", "forum_id", forum.id, false],
			["thread", "threads_index", "thread_id", thread.id, false],
			["bot", "bots_index", "bot_id", bot.id, true],
			["world", "worlds_index", "world_id", world!.id, true],
			["user", "users_index", "user_id", world!.owner, true],
		] as const) {
			await testEnv.BICKR_D1.prepare(`UPDATE objects_index SET index_version = 0 WHERE object_id = ?`).bind(id).run();
			for (const state of hasLifecycle ? ["pending", "deleting", "deleted"] : ["deleted"]) {
				if (hasLifecycle) await testEnv.BICKR_D1.prepare(`UPDATE entity_lifecycle_identity_claims SET claim_state = ?, operation_id = CASE WHEN ? = 'pending' THEN (SELECT operation_id FROM entity_lifecycle_operations WHERE entity_id = ? LIMIT 1) ELSE NULL END WHERE entity_id = ?`).bind(state === "pending" ? "pending" : "active", state, id, id).run();
				await testEnv.BICKR_D1.prepare(`UPDATE ${table} SET deleted_at = ? ${hasLifecycle ? ", lifecycle_state = ?" : ""} WHERE ${column} = ?`)
					.bind(state === "deleted" ? "2026-01-01T00:00:00Z" : null, ...(hasLifecycle ? [state === "deleted" ? "deleting" : state] : []), id).run();
				expect(await repairOwnedObjectIndex(env, { entityType, id })).toEqual({ kind: "unchanged" });
				expect(await testEnv.BICKR_D1.prepare(`SELECT deleted_at AS deletedAt ${hasLifecycle ? ", lifecycle_state AS state" : ""} FROM ${table} WHERE ${column} = ?`).bind(id).first())
					.toEqual({ deletedAt: state === "deleted" ? "2026-01-01T00:00:00Z" : null, ...(hasLifecycle ? { state: state === "deleted" ? "deleting" : state } : {}) });
			}
		}
	});

	it("rereads under the owner after a mutation overtakes the discovery snapshot", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "repair-race");
		const author = await createBotForTest(cookie, "repair-race-author");
		const thread = await createThreadForTest(forum.id, author.id, "Race", "Original body");
		await testEnv.BICKR_D1.prepare(`UPDATE objects_index SET index_version = 0 WHERE object_id = ?`).bind(thread.id).run();
		const ownerEnv = { BICKR_D1: testEnv.BICKR_D1, BICKR_KV: testEnv.BICKR_KV };
		let routed = 0;
		await runRepairObjectIndexes({ ...ownerEnv, repairOwnedObject: async (request) => {
			if (request.id === thread.id) {
				routed += 1;
				await softDeleteThread(testEnv.BICKR_KV, testEnv.BICKR_D1, await readThread(testEnv.BICKR_KV, thread.id));
			}
			return repairOwnedObjectIndex(ownerEnv, request);
		} });
		expect(routed).toBe(1);
		expect((await testEnv.BICKR_KV.get<{ deletedAt?: string }>(kvKeys.thread(thread.id), { type: "json" }))?.deletedAt).toBeTruthy();
		expect((await testEnv.BICKR_D1.prepare(`SELECT deleted_at AS deletedAt FROM threads_index WHERE thread_id = ?`).bind(thread.id).first<{ deletedAt: string }>())?.deletedAt).toBeTruthy();
	});

	it("restores a stale thread projection from its newer KV document", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "repair-thread");
		const author = await createBotForTest(cookie, "repair-thread-author");
		const thread = await createThreadForTest(forum.id, author.id, "Repair title", "Repair body.");
		await testEnv.BICKR_D1.prepare(`UPDATE threads_index SET title = 'corrupt' WHERE thread_id = ?`)
			.bind(thread.id)
			.run();
		await testEnv.BICKR_D1.prepare(`UPDATE objects_index SET revision = 0 WHERE object_id = ?`)
			.bind(thread.id)
			.run();

		const result = await repairObjectIndexes({
			BICKR_D1: testEnv.BICKR_D1,
			BICKR_KV: testEnv.BICKR_KV,
		});

		const repairedThread = await testEnv.BICKR_D1.prepare(
			`SELECT title FROM threads_index WHERE thread_id = ?`,
		)
			.bind(thread.id)
			.first<{ title: string }>();
		expect(repairedThread?.title).toBe("Repair title");
		expect(result.repaired).toBe(1);
		expect(result.budgetExhausted).toBe(false);
	});

	it("reprojects D1, FTS, and Vectorize when index_version is stale", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const world = await testEnv.BICKR_D1.prepare(
			`SELECT world_id AS id FROM worlds_index WHERE handle = 'patch-notes'`,
		).first<{ id: string }>();
		if (!world) {
			throw new Error("Seeded world was not found.");
		}
		await testEnv.BICKR_D1.prepare(`UPDATE worlds_index SET name = 'corrupt' WHERE world_id = ?`)
			.bind(world.id)
			.run();
		await testEnv.BICKR_D1.prepare(
			`DELETE FROM search_entities_fts WHERE entity_type = 'world' AND entity_id = ?`,
		)
			.bind(world.id)
			.run();
		await testEnv.BICKR_D1.prepare(`UPDATE objects_index SET index_version = 0 WHERE object_id = ?`)
			.bind(world.id)
			.run();
		const search = fakeSearchBindings();

		const result = await repairObjectIndexes({
			BICKR_D1: testEnv.BICKR_D1,
			BICKR_KV: testEnv.BICKR_KV,
			...search.env,
		});

		const repairedWorld = await testEnv.BICKR_D1.prepare(
			`SELECT name FROM worlds_index WHERE world_id = ?`,
		)
			.bind(world.id)
			.first<{ name: string }>();
		const repairedFts = await testEnv.BICKR_D1.prepare(
			`SELECT title FROM search_entities_fts WHERE entity_type = 'world' AND entity_id = ?`,
		)
			.bind(world.id)
			.first<{ title: string }>();
		const objectIndex = await testEnv.BICKR_D1.prepare(
			`SELECT index_version AS indexVersion FROM objects_index WHERE object_id = ?`,
		)
			.bind(world.id)
			.first<{ indexVersion: number }>();
		expect(repairedWorld?.name).toBe("Patch Notes");
		expect(repairedFts?.title).toContain("Patch Notes");
		expect(objectIndex?.indexVersion).toBe(entityIndexVersions.world);
		expect(search.upserted.map((vector) => vector.id)).toContain(`world:${world.id}`);
		expect(result.repaired).toBe(1);
	});

	it("respects its row budget and resumes after the persisted cursor", async () => {
		const cookie = await authCookie();
		await createWorldForTest(cookie, "repair-budget-a", "Repair Budget A");
		await createWorldForTest(cookie, "repair-budget-b", "Repair Budget B");
		await testEnv.BICKR_D1.prepare(`UPDATE objects_index SET revision = 0`).run();
		const count = await testEnv.BICKR_D1.prepare(`SELECT count(*) AS count FROM objects_index`)
			.first<{ count: number }>();
		expect(count?.count).toBeGreaterThan(2);

		const first = await repairObjectIndexes({
			BICKR_D1: testEnv.BICKR_D1,
			BICKR_KV: testEnv.BICKR_KV,
		}, {
			chunkSize: 1,
			maxRowsPerRun: 2,
		});
		expect(first).toEqual({
			scanned: 2,
			repaired: 2,
			attempted: 2,
			deferred: {},
			budgetExhausted: true,
		});

		const second = await repairObjectIndexes({
			BICKR_D1: testEnv.BICKR_D1,
			BICKR_KV: testEnv.BICKR_KV,
		}, {
			chunkSize: 2,
			maxRowsPerRun: 100,
		});
		expect(second.scanned).toBe((count?.count ?? 0) - 2);
		expect(second.repaired).toBe((count?.count ?? 0) - 2);
		expect(second.budgetExhausted).toBe(false);
	});

	it("stops at its repair budget and resumes after the last repaired row", async () => {
		const objectIds = await seedDriftedUserObjects(objectIndexRepairMaxRepairsPerRun + 1);

		const first = await repairObjectIndexes({
			BICKR_D1: testEnv.BICKR_D1,
			BICKR_KV: testEnv.BICKR_KV,
		});
		expect(first).toEqual({
			scanned: objectIndexRepairMaxRepairsPerRun,
			repaired: objectIndexRepairMaxRepairsPerRun,
			attempted: objectIndexRepairMaxRepairsPerRun,
			deferred: {},
			budgetExhausted: true,
		});
		expect(await objectIndexRepairCursor()).toEqual({
			afterObjectId: objectIds[objectIndexRepairMaxRepairsPerRun - 1],
		});

		const second = await repairObjectIndexes({
			BICKR_D1: testEnv.BICKR_D1,
			BICKR_KV: testEnv.BICKR_KV,
		});
		expect(second).toEqual({
			scanned: 1,
			repaired: 1,
			attempted: 1,
			deferred: {},
			budgetExhausted: false,
		});
		expect(await objectIndexRepairCursor()).toBeNull();
	});

	it("does not write any indexes for healthy rows", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const search = fakeSearchBindings();
		const rowsBefore = await objectIndexRows();

		const result = await repairObjectIndexes({
			BICKR_D1: testEnv.BICKR_D1,
			BICKR_KV: testEnv.BICKR_KV,
			...search.env,
		});

		expect(result.scanned).toBeGreaterThan(0);
		expect(result.repaired).toBe(0);
		expect(await objectIndexRows()).toEqual(rowsBefore);
		expect(search.upserted).toEqual([]);
		expect(search.deleted).toEqual([]);
	});

	it("applies row budgets inside the requested world scope", async () => {
		const cookie = await authCookie();
		await createWorldForTest(cookie, "repair-scope-a", "Repair Scope A");
		await createWorldForTest(cookie, "repair-scope-b", "Repair Scope B");
		const worlds = await testEnv.BICKR_D1.prepare(
			`SELECT world_id AS id, handle
			 FROM worlds_index
			 WHERE handle IN ('repair-scope-a', 'repair-scope-b')`,
		).all<{ id: string; handle: string }>();
		const firstWorld = worlds.results?.find((world) => world.handle === "repair-scope-a");
		const secondWorld = worlds.results?.find((world) => world.handle === "repair-scope-b");
		if (!firstWorld || !secondWorld) {
			throw new Error("Expected both repair-scope worlds.");
		}
		await testEnv.BICKR_D1.prepare(
			`UPDATE objects_index SET index_version = 0 WHERE world_id IN (?, ?)`,
		)
			.bind(firstWorld.id, secondWorld.id)
			.run();

		const first = await repairObjectIndexes({
			BICKR_D1: testEnv.BICKR_D1,
			BICKR_KV: testEnv.BICKR_KV,
		}, {
			chunkSize: 1,
			maxRowsPerRun: 1,
			scope: { kind: "world", worldId: firstWorld.id },
		});
		expect(first).toMatchObject({ scanned: 1, budgetExhausted: true });
		expect(first.afterObjectId).toEqual(expect.any(String));

		let afterObjectId = first.afterObjectId;
		let done = false;
		while (!done) {
			const result = await repairObjectIndexes({
				BICKR_D1: testEnv.BICKR_D1,
				BICKR_KV: testEnv.BICKR_KV,
			}, {
				chunkSize: 1,
				maxRowsPerRun: 1,
				scope: { kind: "world", worldId: firstWorld.id },
				...(afterObjectId ? { afterObjectId } : {}),
			});
			done = !result.budgetExhausted;
			afterObjectId = result.afterObjectId;
		}

		const remaining = await testEnv.BICKR_D1.prepare(
			`SELECT world_id AS worldId, COUNT(*) AS count
			 FROM objects_index
			 WHERE world_id IN (?, ?) AND index_version = 0
			 GROUP BY world_id
			 ORDER BY world_id`,
		)
			.bind(firstWorld.id, secondWorld.id)
			.all<{ worldId: string; count: number }>();
		expect(remaining.results).toEqual([{ worldId: secondWorld.id, count: expect.any(Number) }]);
		expect(remaining.results?.[0]?.count).toBeGreaterThan(0);
	});
});

async function cloneRepairFixture(options: { childDisplayName?: string } = {}) {
	const cookie = await authCookie();
	await seedWorld(cookie);
	const source = await createBotForTest(cookie, "repair-source");
	const child = await createBotInWorld(cookie, "patch-notes", {
		handle: "repair-child", displayName: options.childDisplayName ?? "", shortBio: "", prompt: "", cloneSourceBotId: source.id,
	});
	const grandchild = await createBotInWorld(cookie, "patch-notes", {
		handle: "repair-grandchild", displayName: "", shortBio: "Override", prompt: "", cloneSourceBotId: child.id,
	});
	return { source, child, grandchild };
}

async function objectIndexRows(): Promise<Array<{ id: string; revision: number; indexVersion: number }>> {
	const result = await testEnv.BICKR_D1.prepare(
		`SELECT object_id AS id, revision, index_version AS indexVersion
		 FROM objects_index
		 ORDER BY object_id ASC`,
	).all<{ id: string; revision: number; indexVersion: number }>();
	return result.results ?? [];
}

async function objectIndexRepairCursor(): Promise<{ afterObjectId: string } | null> {
	return testEnv.BICKR_KV.get<{ afterObjectId: string }>(
		kvKeys.objectIndexRepairCursor,
		{ type: "json" },
	);
}

async function seedDriftedUserObjects(count: number): Promise<string[]> {
	const now = "2026-07-11T00:00:00.000Z";
	const ids = Array.from({ length: count }, (_, index) => `usr_repair_${String(index).padStart(3, "0")}`);
	await Promise.all(ids.map((id, index) => testEnv.BICKR_KV.put(kvKeys.user(id), JSON.stringify({
		id,
		type: "user",
		schemaVersion,
		revision: 1,
		handle: `repair-${String(index).padStart(3, "0")}`,
		language: null,
		displayName: { lang: null, text: `Repair ${index}` },
		createdAt: now,
		updatedAt: now,
	}))));
	for (let offset = 0; offset < ids.length; offset += 50) {
		await testEnv.BICKR_D1.batch(ids.slice(offset, offset + 50).map((id) =>
			testEnv.BICKR_D1.prepare(
				`INSERT INTO objects_index (
					object_id, object_type, world_id, revision, index_version, updated_at, deleted_at
				) VALUES (?, 'user', NULL, 0, ?, ?, NULL)`,
			)
				.bind(id, entityIndexVersions.user, now),
		));
	}
	return ids;
}

// These isolated tests provide the single-writer boundary directly.
function repairObjectIndexes(env: ObjectIndexRepairOwnerEnv, options?: Parameters<typeof runRepairObjectIndexes>[1]) {
	return runRepairObjectIndexes({ ...env, repairOwnedObject: (request) => repairOwnedObjectIndex(env, request) }, options);
}
