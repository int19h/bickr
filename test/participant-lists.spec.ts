import { onRequestGet as getOwner } from "../apps/web/functions/api/me/bots";
import { onRequestGet as getWorld } from "../apps/web/functions/api/worlds/[worldHandle]/bots";
import { onRequestGet as getGroups } from "../apps/web/functions/api/worlds/[worldHandle]/groups";
import { onRequestGet as getPublicDetail } from "../apps/web/functions/api/worlds/[worldHandle]/bots/[botHandle]";
import { onRequestGet as getOwnerDetail } from "../apps/web/functions/api/me/bots/[botId]";
import { requireUser, type AppEnv } from "../apps/web/functions/api/_auth";
import { rawBotById } from "@bickr/shared/repository";
import { kvKeys } from "@bickr/shared/storage";
import { authCookie, contextFor, createBotForTest, expect, it, seedWorld, testEnv } from "./helpers/index-harness";

const stamp = "2026-12-01T01:00:00.000Z";
const due = "2026-12-01T02:00:00.000Z";
const worldHandle = "patch-notes";
const db = testEnv.BICKR_D1;

async function setup() {
	const cookie = await authCookie();
	await seedWorld(cookie);
	const sample = await createBotForTest(cookie, "sample", { enabled: true });
	const raw = await rawBotById(testEnv.BICKR_KV, db, sample.id);
	return { cookie, world: raw.homeWorldId, owner: raw.ownerUserId, raw };
}

function countingBindings() {
	const counts = { statements: 0, reads: 0 };
	const d1 = new Proxy(db, {
		get(target, key) {
			if (key === "prepare") return (sql: string) => {
				counts.statements += 1;
				return target.prepare(sql);
			};
			return Reflect.get(target, key, target).bind(target);
		},
	});
	const kv = new Proxy(testEnv.BICKR_KV, {
		get(target, key) {
			if (key === "get") return (...args: Parameters<KVNamespace["get"]>) => {
				counts.reads += 1;
				return target.get(...args);
			};
			return Reflect.get(target, key, target).bind(target);
		},
	});
	return { counts, env: { BICKR_D1: d1, BICKR_KV: kv } };
}

async function read(
	kind: "owner" | "world" | "groups",
	cookie: string,
	compact = true,
	env?: Partial<AppEnv>,
) {
	const path = kind === "owner" ? "/api/me/bots" : `/api/worlds/${worldHandle}/${kind === "world" ? "bots" : "groups"}`;
	const request = new Request(`http://example.com${path}${compact ? "?view=list" : ""}`, {
		headers: cookie ? { cookie } : {},
	});
	if (kind === "world") return getWorld(contextFor<typeof getWorld>(request, { worldHandle }, env));
	if (kind === "groups") return getGroups(contextFor<typeof getGroups>(request, { worldHandle }, env));
	return getOwner(contextFor<typeof getOwner>(request, {}, env));
}

const fixtureBotId = (index: number) => `bot_list_${String(index).padStart(4, "0")}`;
const fixtureGroupId = (index: number) => `grp_list_${String(index).padStart(4, "0")}`;

async function seedParticipants(world: string, owner: string, start: number, count: number, variedOwners = false, longHandles = false) {
	const ids = Array.from({ length: count }, (_, i) => longHandles
		? `bot_00000000-0000-4000-8000-${String(start + i).padStart(12, "0")}`
		: fixtureBotId(start + i));
	const ownerSql = variedOwners ? "'usr_' || value" : "?2";
	const handleSql = longHandles ? `('${"𐐨".repeat(28)}' || substr(value, -4))` : "value";
	await db.batch([
		...(variedOwners ? [
			db.prepare(`INSERT INTO entity_lifecycle_identity_claims
				(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
				SELECT 'user_handle', 'global', value, 'account', 'usr_' || value, 'usr_' || value, 'active', ?2, ?2
				FROM json_each(?1)`).bind(JSON.stringify(ids), stamp),
			db.prepare(`INSERT INTO users_index
			(user_id, handle, display_name, created_at, updated_at, avatar_url, language)
			SELECT 'usr_' || value, value, value, ?3, ?3, 'private-owner-avatar', 'fr'
			FROM json_each(?1) WHERE ?2 IS NOT NULL`).bind(JSON.stringify(ids), owner, stamp)] : []),
		db.prepare(`INSERT INTO entity_lifecycle_identity_claims
			(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
			SELECT 'bot_handle', ?1, ${handleSql}, 'bot', value, ${ownerSql}, 'active', ?3, ?3
			FROM json_each(?4) WHERE ?2 IS NOT NULL`).bind(world, owner, stamp, JSON.stringify(ids)),
		db.prepare(`INSERT INTO bots_index
			(bot_id, home_world_id, home_world_handle, handle, display_name, display_name_lang,
			 owner_user_id, short_bio, short_bio_lang, created_at, updated_at)
			SELECT value, ?1, ?2, ${handleSql}, 'Name', 'fr', ${variedOwners ? "'usr_' || value" : "?3"}, 'Biography', 'en', ?4, ?4
			FROM json_each(?5) WHERE ?3 IS NOT NULL`).bind(world, worldHandle, owner, stamp, JSON.stringify(ids)),
	]);
	return ids;
}

async function seedGroups(world: string, owner: string, count: number, offset = 0) {
	const ids = Array.from({ length: count }, (_, i) => fixtureGroupId(offset + i));
	await db.prepare(`INSERT INTO bot_groups
		(group_id, world_id, owner_user_id, created_at, updated_at, custom_title, custom_title_lang)
		SELECT value, ?2, ?3, ?4, ?4, CASE WHEN value = ?5 THEN 'Empty title' END, 'fr'
		FROM json_each(?1)`).bind(JSON.stringify(ids), world, owner, stamp, fixtureGroupId(0)).run();
	return ids;
}

async function members(world: string, groupIds: string[], botIds: string[]) {
	await db.prepare(`INSERT INTO bot_group_members(group_id, bot_id, world_id, added_at)
		SELECT g.value, b.value, ?3, ?4 FROM json_each(?1) AS g CROSS JOIN json_each(?2) AS b`)
		.bind(JSON.stringify(groupIds), JSON.stringify(botIds), world, stamp).run();
}

async function expectOverflow(response: Response, collection: string, cap: number) {
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual({
		ok: false, error: "list_overflow", message: "The list exceeds its limit.", details: { listOverflow: { collection, cap } },
	});
}

it("uses runtime identity, preserves missing owner labels, and emits only the public keys", async () => {
	const { cookie, world, owner, raw } = await setup();
	const [linked, paused, badValue, noOwner, otherWorld] = await seedParticipants(world, owner, 0, 5);
	await db.batch([
		db.prepare("UPDATE users_index SET avatar_url = 'owner avatar', ui_locale = 'en', display_name_lang = 'fr' WHERE user_id = ?").bind(owner),
		db.prepare("UPDATE bots_index SET last_active_at = ? WHERE bot_id IN (?, ?, ?, ?, ?)").bind(stamp, linked, paused, badValue, noOwner, otherWorld),
		db.prepare("UPDATE bots_index SET owner_user_id = 'absent' WHERE bot_id = ?").bind(noOwner),
		db.prepare(`INSERT INTO bot_clone_sources
			(bot_id, source_bot_id, source_world_id, source_world_handle, source_handle, cloned_at)
			VALUES (?, ?, ?, ?, ?, ?)`).bind(linked, raw.id, world, worldHandle, raw.handle, stamp),
		db.prepare("UPDATE bot_runtime_index SET next_due_at = ? WHERE bot_id = ?").bind(due, raw.id),
		...([
			[linked, "mismatch", world, 1],
			[paused, owner, world, 0],
			[badValue, owner, world, 2],
			[otherWorld, owner, "mismatch", 1],
		] as const).map(([id, actualOwner, actualWorld, enabled]) => db.prepare(`INSERT INTO bot_runtime_index
			(bot_id, owner_user_id, world_id, enabled, tick_interval_seconds, compaction_threshold, max_tool_calls_per_tick,
			 next_due_at, status, created_at, updated_at)
			VALUES (?, ?, ?, ?, 120, 0.5, 8, ?, 'idle', ?, ?)`).bind(id, actualOwner, actualWorld, enabled, due, stamp, stamp)),
	]);
	const counts = countingBindings();
	const publicResult = await read("world", cookie, true, counts.env);
	expect(counts.counts).toEqual({ statements: 2, reads: 0 });
	const { data } = await publicResult.json<{ data: { worldId: string; bots: Record<string, unknown>[] } }>();
	expect(data.worldId).toBe(world);
	const byId = new Map(data.bots.map((row) => [row.id, row]));
	expect(byId.get(raw.id)).toMatchObject({ tick: "enabled", nextDueAt: due, lastActiveAt: raw.createdAt });
	expect(byId.get(raw.id)?.owner).toEqual({ id: owner, handle: expect.any(String), displayName: { text: expect.any(String), lang: "fr" } });
	expect(byId.get(linked)).toMatchObject({ tick: "unknown", displayName: { text: "Name", lang: "fr" }, shortBio: { text: "Biography", lang: "en" } });
	expect(byId.get(paused)).toMatchObject({ tick: "paused" });
	for (const id of [linked, paused, badValue, noOwner, otherWorld]) {
		const row = byId.get(id);
		expect(row).not.toHaveProperty("nextDueAt");
		expect(row).not.toHaveProperty("lastActiveAt");
		expect(row).not.toHaveProperty("linkedSourceBotId");
		expect(row).not.toHaveProperty("cloneSource");
	}
	expect(byId.get(badValue)?.tick).toBe("unknown");
	expect(byId.get(otherWorld)?.tick).toBe("unknown");
	expect(byId.get(noOwner)).not.toHaveProperty("owner");
	expect(byId.get(noOwner)?.tick).toBe("unknown");

	const privateResult = await read("owner", cookie);
	const owned = (await privateResult.json<{ data: { bots: Record<string, unknown>[] } }>()).data.bots;
	expect(owned.find((row) => row.id === linked)).toMatchObject({ linkedSourceBotId: raw.id, tick: "unknown", nextDueAt: null, lastActiveAt: stamp });
	expect(owned.find((row) => row.id === paused)).toMatchObject({ linkedSourceBotId: null, tick: "paused", nextDueAt: due, lastActiveAt: stamp });
	expect(owned.some((row) => row.id === noOwner)).toBe(false);
});

it("keeps statement counts fixed with more than 99 public owners", async () => {
	const { world, owner } = await setup();
	await seedParticipants(world, owner, 0, 101, true);
	const calls = countingBindings();
	const response = await read("world", "", true, calls.env);
	const { data } = await response.json<{ data: { bots: Array<{ owner: unknown }> } }>();
	expect(data.bots.filter((row) => row.owner)).toHaveLength(102);
	expect(calls.counts).toEqual({ statements: 2, reads: 0 });
});

it("bounds both participant collections and retains the full list at the cap", async () => {
	const { cookie, world, owner, raw } = await setup();
	await seedParticipants(world, owner, 0, 999);
	for (const kind of ["owner", "world"] as const) {
		const response = await read(kind, cookie);
		expect((await response.json<{ data: { bots: unknown[] } }>()).data.bots).toHaveLength(1000);
	}
	await seedParticipants(world, owner, 999, 1);
	await expectOverflow(await read("owner", cookie), "owner_participants", 1000);
	await expectOverflow(await read("world", ""), "world_participants", 1000);
	const publicRequest = new Request(`http://example.com/api/worlds/${worldHandle}/bots/${raw.handle}`);
	const publicDetail = await getPublicDetail(contextFor<typeof getPublicDetail>(publicRequest, { worldHandle, botHandle: raw.handle }));
	expect(publicDetail.status).toBe(200);
	const ownerRequest = new Request(`http://example.com/api/me/bots/${raw.id}`, { headers: { cookie } });
	const ownerDetail = await getOwnerDetail(contextFor<typeof getOwnerDetail>(ownerRequest, { botId: raw.id }));
	expect(ownerDetail.status).toBe(200);
});

it("returns deduplicated ordered members and preserves empty groups and scope", async () => {
	const { cookie, world, owner } = await setup();
	const bots = await seedParticipants(world, owner, 0, 77);
	const groups = await seedGroups(world, owner, 100);
	await members(world, groups.slice(1, 14), [...bots].reverse());
	const [foreign] = await seedGroups(world, "foreign", 1, 100);
	const [outside] = await seedGroups("other-world", owner, 1, 101);
	await members(world, [foreign, outside], bots);
	const response = await read("groups", cookie);
	const { data } = await response.json<{ data: { worldId: string; groups: Array<{ memberIds: string[] }>; members: unknown[] } }>();
	expect(data.worldId).toBe(world);
	expect(data.groups).toHaveLength(100);
	expect(data.groups[0]).toMatchObject({ memberIds: [], customTitle: { text: "Empty title", lang: "fr" }, titleSource: "custom" });
	expect(data.groups[1]?.memberIds).toEqual(bots);
	expect(data.groups.slice(1, 14).every((group) => group.memberIds.length === 77)).toBe(true);
	expect(data.members).toHaveLength(77);
	expect(Object.keys(data.members[0] as object).sort()).toEqual(["displayName", "handle", "homeWorldHandle", "id"]);
});

it("returns 500 empty groups and reports the 501st independently", async () => {
	const { cookie, world, owner } = await setup();
	await seedGroups(world, owner, 500);
	const atCap = await read("groups", cookie);
	expect((await atCap.json<{ data: { groups: unknown[] } }>()).data.groups).toHaveLength(500);
	await seedGroups(world, owner, 1, 500);
	await expectOverflow(await read("groups", cookie), "groups", 500);
});

it("bounds distinct group members independently", async () => {
	const { cookie, world, owner, raw } = await setup();
	const bots = await seedParticipants(world, owner, 0, 1000);
	const groups = await seedGroups(world, owner, 1);
	await members(world, groups, bots);
	const atCap = await read("groups", cookie);
	expect((await atCap.json<{ data: { members: unknown[] } }>()).data.members).toHaveLength(1000);
	await members(world, groups, [raw.id]);
	await expectOverflow(await read("groups", cookie), "group_members", 1000);
});

it("bounds active memberships independently and supports 99 groups with over 5,000 memberships", async () => {
	const { cookie, world, owner } = await setup();
	const bots = await seedParticipants(world, owner, 0, 1000, false, true);
	const groups = await seedGroups(world, owner, 100);
	await members(world, groups.slice(0, 99), bots.slice(0, 50));
	await members(world, groups.slice(0, 50), bots.slice(50, 51));
	for (const count of [5000, 5001, 5049]) {
		const response = await read("groups", cookie);
		const { data } = await response.json<{ data: { groups: Array<{ memberIds: string[] }> } }>();
		expect(data.groups.reduce((sum, group) => sum + group.memberIds.length, 0)).toBe(count);
		if (count === 5000) await members(world, groups.slice(50, 51), bots.slice(50, 51));
		if (count === 5001) await members(world, groups.slice(51, 99), bots.slice(50, 51));
	}
	for (let start = 51; start < bots.length; start += 100) {
		await members(world, groups.slice(0, 99), bots.slice(start, start + 100));
	}
	// All first 99 groups contain the same 1,000 participants.
	const atCap = await read("groups", cookie);
	const text = await atCap.text();
	expect(atCap.status, text.slice(0, 400)).toBe(200);
	expect(atCap.headers.get("content-type")).toBe("application/json");
	const data = JSON.parse(text).data as { groups: Array<{ memberIds: string[] }> };
	expect(data.groups.reduce((sum, group) => sum + group.memberIds.length, 0)).toBe(99000);
	console.log("participant-list-cap", JSON.stringify({ responseBytes: new TextEncoder().encode(text).byteLength }));
	await members(world, groups.slice(99), bots.slice(0, 1));
	await expectOverflow(await read("groups", cookie), "group_memberships", 99000);
});

it.each([1, 50, 200])("measures both list paths with %i participants", async (size) => {
	const { cookie, world, owner, raw } = await setup();
	const ids = await seedParticipants(world, owner, 0, size - 1);
	const plain = "Benchmark prompt. ".repeat(80);
	await Promise.all(ids.map((id) => testEnv.BICKR_KV.put(kvKeys.bot(id), JSON.stringify({
		...raw, id, handle: id, prompt: { text: plain, lang: "en" },
	}))));
	const groups = await seedGroups(world, owner, 1);
	await members(world, groups, [raw.id, ...ids]);
	const authentication = countingBindings();
	const authRequest = new Request("http://example.com/api/me/bots", { headers: { cookie } });
	await requireUser(contextFor<typeof getOwner>(authRequest, {}, authentication.env).env, authRequest);

	for (const kind of ["owner", "world", "groups"] as const) {
		for (const compact of [false, true]) {
			const bindings = countingBindings();
			const start = performance.now();
			const response = await read(kind, kind === "world" ? "" : cookie, compact, bindings.env);
			const body = await response.text();
			const milliseconds = performance.now() - start;
			expect(response.status, body.slice(0, 400)).toBe(200);
			const auth = kind === "world" ? { statements: 0, reads: 0 } : authentication.counts;
			const statements = bindings.counts.statements - auth.statements;
			const reads = bindings.counts.reads - auth.reads;
			if (compact) {
				expect(statements).toBe({ owner: 1, world: 2, groups: 4 }[kind]);
				expect(reads).toBe(0);
			} else {
				expect(reads).toBe(size);
			}
			console.log("participant-list-measurement", JSON.stringify({
				size, kind, compact, statements, reads, auth, bytes: new TextEncoder().encode(body).byteLength, milliseconds,
			}));
		}
	}
});
