import { onRequestPost as spreadTicks } from "../apps/web/functions/api/me/bots/spread-ticks";
import { onRequestPost as createGroup } from "../apps/web/functions/api/worlds/[worldHandle]/groups";
import { onRequestDelete as deleteGroup, onRequestPatch as updateGroup } from "../apps/web/functions/api/worlds/[worldHandle]/groups/[groupId]";
import { onRequestPost as addMembers } from "../apps/web/functions/api/worlds/[worldHandle]/groups/[groupId]/bots";
import { onRequestDelete as removeMember } from "../apps/web/functions/api/worlds/[worldHandle]/groups/[groupId]/bots/[botId]";
import { listParticipantGroups } from "@bickr/shared/participant-lists";
import type { BotDocument, BotTickSpreadOutcome, ShortBotGroupReply } from "@bickr/shared/model";
import { rawBotById, worldByHandle } from "@bickr/shared/repository";
import { kvKeys } from "@bickr/shared/storage";
import {
	authCookie, authCookieFor, contextFor, createBotForTest, createWorldForTest, expect, it, jsonRequest, seedWorld, testEnv,
} from "./helpers/index-harness";

const { BICKR_D1: db, BICKR_KV: kv } = testEnv;
const stamp = "2026-12-01T00:00:00.000Z";

function countCalls() {
	const sql: string[] = [];
	const reads: Array<string | string[]> = [];
	const boundStatements = new WeakMap<D1PreparedStatement, string>();
	const recordStatement = (statement: D1PreparedStatement, query: string): D1PreparedStatement => {
		const wrapped = new Proxy(statement, {
			get(target, key) {
				if (key === "bind") return (...values: unknown[]) => recordStatement(target.bind(...values), query);
				if (key === "first" || key === "all" || key === "run") {
					return (...args: unknown[]) => {
						sql.push(query);
						return Reflect.apply(target[key], target, args);
					};
				}
				return Reflect.get(target, key, target);
			},
		});
		boundStatements.set(wrapped, query);
		originalStatements.set(wrapped, statement);
		return wrapped;
	};
	const originalStatements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
	const d1 = new Proxy(db, {
		get(target, key) {
			if (key === "prepare") return (query: string) => recordStatement(target.prepare(query), query);
			if (key === "batch") return (batch: D1PreparedStatement[]) => {
				sql.push(...batch.map((statement) => boundStatements.get(statement)!));
				return target.batch(batch.map((statement) => originalStatements.get(statement)!));
			};
			return Reflect.get(target, key, target);
		},
	});
	const countedKv = new Proxy(kv, {
		get(target, key) {
			if (key === "get") return (...args: Parameters<KVNamespace["get"]>) => {
				reads.push(args[0]);
				return target.get(...args);
			};
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return {
		env: { BICKR_D1: d1, BICKR_KV: countedKv },
		assertShort(label: string) {
			expect(reads.flat().filter((key) => key.startsWith("v1:bot:"))).toEqual([]);
			expect(sql.some((query) => /WITH selected AS|SELECT m\.group_id AS groupId/.test(query))).toBe(false);
			console.log("short-reply", JSON.stringify({ label, statements: sql.length, kvReads: reads.length }));
		},
	};
}

async function seedBots(template: BotDocument, prefix: string, count: number, world = { id: template.homeWorldId, handle: template.homeWorldHandle }, sources?: string[]) {
	const ids = Array.from({ length: count }, (_, i) => `bot_${prefix}_${i}`);
	await db.batch([
		db.prepare(`INSERT INTO entity_lifecycle_identity_claims
			(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
			SELECT 'bot_handle', ?2, value, 'bot', value, ?3, 'active', ?4, ?4 FROM json_each(?1)`)
			.bind(JSON.stringify(ids), world.id, template.ownerUserId, stamp),
		db.prepare(`INSERT INTO bots_index
			(bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at)
			SELECT value, ?2, ?3, value, 'Test', ?4, 'Test', ?5, ?5 FROM json_each(?1)`)
			.bind(JSON.stringify(ids), world.id, world.handle, template.ownerUserId, stamp),
		...(sources ? [db.prepare(`INSERT INTO bot_clone_sources
			(bot_id, source_bot_id, source_world_id, source_world_handle, source_handle, cloned_at)
			SELECT b.value, s.value, ?3, ?4, s.value, ?5
			FROM json_each(?1) b JOIN json_each(?2) s ON s.key = b.key`)
			.bind(JSON.stringify(ids), JSON.stringify(sources), template.homeWorldId, template.homeWorldHandle, stamp)] : []),
	]);
	await Promise.all(ids.map((id) => kv.put(kvKeys.bot(id), JSON.stringify({
		...template, id, handle: id, homeWorldId: world.id, homeWorldHandle: world.handle,
	}))));
	return ids;
}

async function outcome(response: Response): Promise<BotTickSpreadOutcome> {
	expect(response.status, await response.clone().text()).toBe(200);
	const reply = await response.json<{ data: { spread: BotTickSpreadOutcome } }>();
	expect(Object.keys(reply.data)).toEqual(["spread"]);
	expect(reply.data.spread).not.toHaveProperty("bots");
	return reply.data.spread;
}

async function groupReply(response: Response, status: number, id?: string): Promise<string> {
	expect(response.status, await response.clone().text()).toBe(status);
	const { data } = await response.json<{ data: ShortBotGroupReply }>();
	expect(data).toEqual({ groupId: id ?? expect.any(String) });
	return data.groupId;
}

it("spreads one participant without loading a 901-participant standalone fleet", async () => {
	const cookie = await authCookie();
	await seedWorld(cookie);
	const bot = await createBotForTest(cookie, "standalone-spread", { enabled: true });
	const raw = await rawBotById(kv, db, bot.id);
	await seedBots(raw, "standalone", 900);
	const call = countCalls();
	const path = "http://example.com/api/me/bots/spread-ticks?reply=short";
	const response = await spreadTicks(contextFor<typeof spreadTicks>(
		jsonRequest(path, "POST", { botIds: [bot.id] }, cookie), {}, call.env,
	));
	expect((await outcome(response)).scheduled.map(({ botId }) => botId)).toEqual([bot.id]);
	call.assertShort("standalone Spread");
	const atLimit = await spreadTicks(contextFor<typeof spreadTicks>(
		jsonRequest(path, "POST", { botIds: Array(1000).fill(bot.id) }, cookie), {}, call.env,
	));
	expect((await outcome(atLimit)).scheduled).toHaveLength(1);
	const overLimit = await spreadTicks(contextFor<typeof spreadTicks>(
		jsonRequest(path, "POST", { botIds: Array(1001).fill(bot.id) }, cookie), {}, call.env,
	));
	expect(overLimit.status).toBe(400);
});

it("carries short results through both coordinators with 340 linked pairs across two worlds", async () => {
	const cookie = await authCookie();
	await seedWorld(cookie);
	const root = await createBotForTest(cookie, "linked-spread", { enabled: true });
	const raw = await rawBotById(kv, db, root.id);
	await createWorldForTest(cookie, "linked-group-world", "Linked Group World");
	const other = await worldByHandle(db, "linked-group-world");
	const sources = await seedBots(raw, "source", 340);
	const clones = await seedBots(raw, "clone", 340, other, sources);
	const spreadCall = countCalls();
	const spread = await spreadTicks(contextFor<typeof spreadTicks>(
		jsonRequest("http://example.com/api/me/bots/spread-ticks?reply=short", "POST", { botIds: [root.id] }, cookie), {}, spreadCall.env,
	));
	expect((await outcome(spread)).scheduled).toHaveLength(1);
	spreadCall.assertShort("linked fleet Spread");

	const base = `http://example.com/api/worlds/${other.handle}/groups`;
	const params = { worldHandle: other.handle };
	const create = countCalls();
	const groupId = await groupReply(await createGroup(contextFor<typeof createGroup>(
		jsonRequest(`${base}?reply=short`, "POST", { language: "en" }, cookie), params, create.env,
	)), 201);
	create.assertShort("create");

	const path = `${base}/${groupId}`;
	const groupParams = { ...params, groupId };
	const add = countCalls();
	await groupReply(await addMembers(contextFor<typeof addMembers>(
		jsonRequest(`${path}/bots?reply=short`, "POST", { botIds: clones.slice(0, 96) }, cookie), groupParams, add.env,
	)), 200, groupId);
	add.assertShort("add 96 linked members");
	const tooMany = await addMembers(contextFor<typeof addMembers>(
		jsonRequest(`${path}/bots?reply=short`, "POST", { botIds: clones.slice(0, 97) }, cookie), groupParams, add.env,
	));
	expect(tooMany.status).toBe(400);
	const update = countCalls();
	await groupReply(await updateGroup(contextFor<typeof updateGroup>(
		jsonRequest(`${path}?reply=short`, "PATCH", { language: "en", customTitle: "Changed" }, cookie), groupParams, update.env,
	)), 200, groupId);
	update.assertShort("update with linked members");

	const botId = clones[0]!;
	const removal = countCalls();
	await groupReply(await removeMember(contextFor<typeof removeMember>(
		new Request(`${path}/bots/${botId}?reply=short`, { method: "DELETE", headers: { cookie } }),
		{ ...groupParams, botId }, removal.env,
	)), 200, groupId);
	removal.assertShort("remove from linked members");

	const groups = await listParticipantGroups(db, other.handle, raw.ownerUserId);
	expect(groups.groups[0]).toMatchObject({ id: groupId, displayTitle: "Changed" });
	expect(groups.groups[0]?.memberIds).toHaveLength(95);
	expect(groups.groups[0]?.memberIds).not.toContain(botId);

	const stranger = await authCookieFor({ subject: "group-stranger", login: "group-stranger", displayName: "Stranger" });
	expect((await deleteGroup(contextFor<typeof deleteGroup>(
		new Request(`${path}?reply=short`, { method: "DELETE", headers: { cookie: stranger } }), groupParams,
	))).status).toBe(404);

	const deletion = countCalls();
	await groupReply(await deleteGroup(contextFor<typeof deleteGroup>(
		new Request(`${path}?reply=short`, { method: "DELETE", headers: { cookie } }), groupParams, deletion.env,
	)), 200, groupId);
	deletion.assertShort("delete with linked members");
	expect((await listParticipantGroups(db, other.handle, raw.ownerUserId)).groups).toEqual([]);
});
