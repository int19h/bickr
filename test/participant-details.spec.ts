import { onRequestGet as getOwnerDetail, onRequestPatch as patchOwnerBot } from "../apps/web/functions/api/me/bots/[botId]";
import { onRequestGet as getPublicDetail } from "../apps/web/functions/api/worlds/[worldHandle]/bots/[botHandle]";
import { onRequestPatch as patchWorld } from "../apps/web/functions/api/worlds/[worldHandle]";
import { onRequestGet as getOwnerList } from "../apps/web/functions/api/me/bots";
import { onRequestGet as getWorldList } from "../apps/web/functions/api/worlds/[worldHandle]/bots";
import { kvKeys } from "@bickr/shared/storage";
import { rawBotById } from "@bickr/shared/repository";
import type { BotListItem, BotSummary, OwnedParticipantDetail, PublicParticipantDetail } from "@bickr/shared/model";
import { defaultPostingSettings } from "@bickr/shared/posting";
import { parseLanguageTag } from "@bickr/shared/validation";
import { authCookie, authCookieFor, contextFor, createBotForTest, createBotInWorld, expect, it, jsonRequest, seedWorld, testEnv } from "./helpers/index-harness";

const { BICKR_D1: db, BICKR_KV: kv } = testEnv;
const worldHandle = "patch-notes";
const date = "2026-12-01T01:00:00.000Z";

async function setup() {
	const cookie = await authCookie();
	await seedWorld(cookie);
	const bot = await createBotForTest(cookie, "detail-source", { enabled: true });
	const raw = await rawBotById(kv, db, bot.id);
	return { cookie, bot, raw };
}

async function ownerDetail(botId: string, cookie: string) {
	const request = new Request(`http://example.com/api/me/bots/${botId}`, { headers: { cookie } });
	return getOwnerDetail(contextFor<typeof getOwnerDetail>(request, { botId }));
}

async function publicDetail(botHandle: string, cookie = "", world = worldHandle) {
	const request = new Request(`http://example.com/api/worlds/${world}/bots/${botHandle}`, { headers: { cookie } });
	return getPublicDetail(contextFor<typeof getPublicDetail>(request, { worldHandle: world, botHandle }));
}

async function botFrom<T>(response: Response): Promise<T> {
	expect(response.status, await response.clone().text()).toBe(200);
	return (await response.json<{ data: { bot: T } }>()).data.bot;
}

it("uses the owner list shape for an authorized detail without copying arbitrary nested data", async () => {
	const { cookie, bot, raw } = await setup();
	const currentList = await getOwnerList(contextFor<typeof getOwnerList>(
		new Request("http://example.com/api/me/bots", { headers: { cookie } }),
	));
	const { inheritedPostingSettings, ...detail } = await botFrom<OwnedParticipantDetail>(await ownerDetail(bot.id, cookie));
	expect(inheritedPostingSettings).toEqual(defaultPostingSettings);
	expect(detail).toEqual((await currentList.json<{ data: { bots: BotSummary[] } }>()).data.bots[0]);

	const avatar = {
		key: "private-avatar-key", url: "/avatars/bot", contentType: "image/png", updatedAt: date,
		crop: { x: 0, y: 0, size: 10, imageWidth: 10, imageHeight: 10, privateCropField: "secret" },
		source: { type: "generated", model: "model-id", generatedAt: date, prompt: "Private image prompt", privateField: "secret" },
	};
	const document = {
		...raw,
		avatar,
		privateRootField: "secret",
		displayName: { ...raw.displayName, privateTextField: "secret" },
		tickSettings: { ...raw.tickSettings, privateTickField: "secret" },
		inferenceSettings: { ...raw.inferenceSettings, openRouterApiKey: "secret", recurringPrompt: { text: "Private recurring prompt", lang: "en" }, privateInferenceField: "secret" },
	};
	await kv.put(kvKeys.bot(bot.id), JSON.stringify(document));
	const owner = await botFrom<BotSummary>(await ownerDetail(bot.id, cookie));
	expect(owner.avatar?.source).toEqual({ type: "generated", model: "model-id", generatedAt: date, prompt: "Private image prompt" });
	expect(owner.inferenceSettings.recurringPrompt?.text).toBe("Private recurring prompt");
	expect(JSON.stringify(owner)).not.toContain("secret");
	expect(JSON.stringify(owner)).not.toContain("privateTickField");

	const foreign = await authCookieFor({ subject: "foreign-detail", login: "foreign-detail", displayName: "Other owner" });
	await db.prepare("UPDATE users_index SET display_name_lang = 'fr' WHERE user_id = ?").bind(raw.ownerUserId).run();
	expect((await ownerDetail(bot.id, "")).status).toBe(401);
	expect((await ownerDetail(bot.id, foreign)).status).toBe(404);
	const publicView = await botFrom<PublicParticipantDetail>(await publicDetail(bot.handle));
	expect(await botFrom<PublicParticipantDetail>(await publicDetail(bot.handle, foreign))).toEqual(publicView);
	expect(await botFrom<PublicParticipantDetail>(await publicDetail(bot.handle, cookie))).toEqual(publicView);
	expect(Object.keys(publicView).sort()).toEqual([
		"avatarCrop", "avatarUrl", "createdAt", "displayName", "handle", "homeWorldHandle", "homeWorldId", "id",
		"owner", "ownerUserId", "shortBio", "tick", "tickIntervalSeconds", "updatedAt",
	]);
	expect(Object.keys(publicView.owner ?? {}).sort()).toEqual(["displayName", "handle", "id"]);
	expect(publicView.owner?.displayName.lang).toBe("fr");
	expect(publicView.displayName).toEqual(raw.displayName);
	expect(publicView.avatarCrop).toEqual({ x: 0, y: 0, size: 10, imageWidth: 10, imageHeight: 10 });
	expect(JSON.stringify(publicView)).not.toMatch(/secret|private|Private|prompt/i);
});

it.each([
	{ sourceLanguage: null, local: false, expected: null },
	{ sourceLanguage: "de", local: false, expected: "de" },
	{ sourceLanguage: null, local: true, expected: "fr" },
])("matches all text tags on owner detail for source language $sourceLanguage and overrides $local", async ({ sourceLanguage, local, expected }) => {
	const { cookie, bot } = await setup();
	const sourceText = { displayName: "Source name", shortBio: "Source biography", prompt: "Source prompt" };
	const localText = { displayName: "Local name", shortBio: "Local biography", prompt: "Local prompt" };
	const sourceUpdate = await patchOwnerBot(contextFor<typeof patchOwnerBot>(
		jsonRequest(`http://example.com/api/me/bots/${bot.id}`, "PATCH", { language: sourceLanguage, ...sourceText }, cookie),
		{ botId: bot.id },
	));
	expect(sourceUpdate.status, await sourceUpdate.clone().text()).toBe(200);
	const clone = await createBotInWorld(cookie, worldHandle, {
		handle: "detail-language-clone",
		language: parseLanguageTag("fr"),
		cloneSourceBotId: bot.id,
		...(local ? localText : { displayName: "", shortBio: "", prompt: "" }),
	});
	const ownerRequest = (view = "") => new Request(`http://example.com/api/me/bots${view}`, { headers: { cookie } });
	const legacyResponse = await getOwnerList(contextFor<typeof getOwnerList>(ownerRequest()));
	const { data: { bots: legacy } } = await legacyResponse.json<{ data: { bots: BotSummary[] } }>();
	const { inheritedPostingSettings, ...detail } = await botFrom<OwnedParticipantDetail>(await ownerDetail(clone.id, cookie));
	expect(inheritedPostingSettings).toEqual(defaultPostingSettings);
	expect(detail).toEqual(legacy.find(({ id }) => id === clone.id));
	const text = local ? localText : sourceText;
	expect(detail).toMatchObject({
		language: "fr",
		displayName: { text: text.displayName, lang: expected },
		shortBio: { text: text.shortBio, lang: expected },
		prompt: { text: text.prompt, lang: expected },
	});

	const ownerList = await getOwnerList(contextFor<typeof getOwnerList>(ownerRequest("?view=list")));
	const worldList = await getWorldList(contextFor<typeof getWorldList>(
		new Request(`http://example.com/api/worlds/${worldHandle}/bots?view=list`), { worldHandle },
	));
	const publicView = await botFrom<PublicParticipantDetail>(await publicDetail(clone.handle));
	for (const response of [ownerList, worldList]) {
		expect(response.status, await response.clone().text()).toBe(200);
		const { data } = await response.json<{ data: { bots: BotListItem[] } }>();
		const item = data.bots.find(({ id }) => id === clone.id);
		expect(item).toMatchObject({ displayName: detail.displayName, shortBio: detail.shortBio });
		expect(item).toMatchObject({ displayName: publicView.displayName, shortBio: publicView.shortBio });
	}
	expect(publicView).not.toHaveProperty("prompt");
});

it("keeps the public fields limited to the named relationship, even in a retained clone chain", async () => {
	const { cookie, bot, raw } = await setup();
	const middle = await createBotInWorld(cookie, worldHandle, {
		handle: "detail-middle", cloneSourceBotId: bot.id, shortBio: "",
	});
	const leaf = await createBotInWorld(cookie, worldHandle, {
		handle: "detail-leaf", cloneSourceBotId: middle.id, shortBio: "",
	});
	const standaloneKeys = [
		"createdAt", "displayName", "handle", "homeWorldHandle", "homeWorldId", "id",
		"owner", "ownerUserId", "shortBio", "tick", "tickIntervalSeconds", "updatedAt",
	];
	expect(Object.keys(await botFrom<PublicParticipantDetail>(await publicDetail(bot.handle))).sort()).toEqual(standaloneKeys);
	async function checkClone(handle: string, sourceHandle: string, available: boolean) {
		const detail = await botFrom<PublicParticipantDetail>(await publicDetail(handle));
		expect(Object.keys(detail).sort()).toEqual(["cloneSource", ...standaloneKeys]);
		expect(detail.cloneSource).toEqual({ handle: sourceHandle, worldHandle, available });
	}
	await checkClone(middle.handle, bot.handle, true);
	await checkClone(leaf.handle, middle.handle, true);

	const tombstone = `deleted-${bot.id}`;
	await kv.put(kvKeys.bot(bot.id), JSON.stringify({
		...raw, handleAtDeletion: raw.handle, handle: tombstone, deletedAt: date, updatedAt: date,
	}));
	await db.prepare("UPDATE bots_index SET deleted_at = ?, handle = ?, lifecycle_state = 'deleting' WHERE bot_id = ?")
		.bind(date, tombstone, bot.id).run();
	await checkClone(middle.handle, bot.handle, false);
	await checkClone(leaf.handle, middle.handle, true);
});

it("returns the document handles in owner detail and the canonical D1 route in public detail", async () => {
	const { cookie, raw } = await setup();
	const renamedBot = await patchOwnerBot(contextFor<typeof patchOwnerBot>(
		jsonRequest(`http://example.com/api/me/bots/${raw.id}`, "PATCH", { handle: "renamed-participant" }, cookie),
		{ botId: raw.id },
	));
	expect(renamedBot.status, await renamedBot.clone().text()).toBe(200);
	const renamedWorld = await patchWorld(contextFor<typeof patchWorld>(
		jsonRequest(`http://example.com/api/worlds/${worldHandle}`, "PATCH", { handle: "renamed-world" }, cookie),
		{ worldHandle },
	));
	expect(renamedWorld.status, await renamedWorld.clone().text()).toBe(200);
	const current = await rawBotById(kv, db, raw.id);
	await kv.put(kvKeys.bot(raw.id), JSON.stringify(raw));
	const route = { homeWorldHandle: "renamed-world", handle: "renamed-participant" };
	expect(await botFrom<OwnedParticipantDetail>(await ownerDetail(raw.id, cookie))).toMatchObject({
		homeWorldHandle: raw.homeWorldHandle, handle: raw.handle, updatedAt: raw.updatedAt, inheritedPostingSettings: defaultPostingSettings,
	});
	expect(await botFrom<PublicParticipantDetail>(await publicDetail(route.handle, "", route.homeWorldHandle)))
		.toMatchObject({ ...route, updatedAt: raw.updatedAt });
	await kv.put(kvKeys.bot(raw.id), JSON.stringify(current));
	expect(await botFrom<OwnedParticipantDetail>(await ownerDetail(raw.id, cookie))).toMatchObject(route);
});

it("rejects document mismatches and hidden participant or world projections", async () => {
	const { cookie, bot, raw } = await setup();
	for (const mismatch of [{ id: "wrong" }, { ownerUserId: "wrong" }, { homeWorldId: "wrong" }, { deletedAt: date }]) {
		await kv.put(kvKeys.bot(bot.id), JSON.stringify({ ...raw, ...mismatch }));
		expect((await ownerDetail(bot.id, cookie)).status).toBe(404);
		expect((await publicDetail(bot.handle)).status).toBe(404);
	}
	await kv.put(kvKeys.bot(bot.id), JSON.stringify(raw));
	expect((await publicDetail(bot.handle, "", "absent")).status).toBe(404);
	await db.prepare("UPDATE worlds_index SET lifecycle_state = 'deleting' WHERE world_id = ?").bind(raw.homeWorldId).run();
	expect((await publicDetail(bot.handle)).status).toBe(404);
	await db.prepare("UPDATE worlds_index SET lifecycle_state = 'active' WHERE world_id = ?").bind(raw.homeWorldId).run();
	await db.prepare("UPDATE bots_index SET lifecycle_state = 'deleting' WHERE bot_id = ?").bind(bot.id).run();
	expect((await ownerDetail(bot.id, cookie)).status).toBe(404);
	expect((await publicDetail(bot.handle)).status).toBe(404);
});

it("uses only a matching runtime row and exposes only the source label for linked and unlinked clones", async () => {
	const { cookie, bot, raw } = await setup();
	const child = await createBotInWorld(cookie, worldHandle, {
		handle: "detail-child", cloneSourceBotId: bot.id, displayName: "Local name", shortBio: "", prompt: "Local override prompt",
	});
	const fromPublic = () => publicDetail(child.handle).then(botFrom<PublicParticipantDetail>);
	const source = { handle: bot.handle, worldHandle, available: true };
	expect(await fromPublic()).toMatchObject({ cloneSource: source, displayName: { text: "Local name" }, tick: "paused", tickIntervalSeconds: expect.any(Number) });
	const owner = await botFrom<BotSummary>(await ownerDetail(child.id, cookie));
	expect(owner.localOverrides?.prompt?.text).toBe("Local override prompt");
	expect((await fromPublic()).cloneSource).toEqual(source);
	expect(JSON.stringify(await fromPublic())).not.toContain("Local override prompt");
	await db.prepare("UPDATE bot_clone_sources SET linked = 0 WHERE bot_id = ?").bind(child.id).run();
	expect((await fromPublic()).cloneSource).toEqual(source);
	await db.prepare("UPDATE bots_index SET lifecycle_state = 'deleting' WHERE bot_id = ?").bind(bot.id).run();
	expect((await fromPublic()).cloneSource).toEqual({ ...source, available: false });

	await db.prepare("UPDATE bot_runtime_index SET owner_user_id = 'mismatch' WHERE bot_id = ?").bind(child.id).run();
	expect(await fromPublic()).toMatchObject({ tick: "unknown", tickIntervalSeconds: null });
	await db.prepare("UPDATE bot_runtime_index SET owner_user_id = ?, world_id = 'mismatch' WHERE bot_id = ?").bind(raw.ownerUserId, child.id).run();
	expect(await fromPublic()).toMatchObject({ tick: "unknown", tickIntervalSeconds: null });
	await db.prepare("UPDATE bot_runtime_index SET world_id = ?, enabled = 2 WHERE bot_id = ?").bind(raw.homeWorldId, child.id).run();
	expect(await fromPublic()).toMatchObject({ tick: "unknown", tickIntervalSeconds: expect.any(Number) });
	await db.prepare("DELETE FROM bot_runtime_index WHERE bot_id = ?").bind(child.id).run();
	expect(await fromPublic()).toMatchObject({ tick: "unknown", tickIntervalSeconds: null });
});

it("returns only the original handle for an imported participant", async () => {
	const { bot, raw } = await setup();
	await kv.put(kvKeys.bot(bot.id), JSON.stringify({
		...raw, importSource: { provider: "chirper", originalHandle: "original", importedAt: date, privateField: "secret" },
	}));
	expect((await botFrom<PublicParticipantDetail>(await publicDetail(bot.handle))).importSource).toEqual({ originalHandle: "original" });
});
