import { vi } from "vitest";
import {
	addBotGroupMembersRoute,
	authCookie,
	authCookieFor,
	botActivity,
	botById,
	bulkBotsRoute,
	contextFor,
	createBotForTest,
	createBotInWorld,
	createBotGroupRoute,
	createForumForTest,
	createWorldForTest,
	deleteBot,
	deleteBotGroupRoute,
	deleteProfileRoute,
	describe,
	expect,
	forumThreads,
	getHumanProfile,
	getSubscriptionsRoute,
	it,
	jsonRequest,
	kvKeys,
	lt,
	meBots,
	patchBot,
	patchBotGroupRoute,
	patchSubscriptionsRoute,
	patchWorld,
	removeBotGroupMemberRoute,
	resolveBotsRoute,
	seedWorld,
	setSubscriptionRoute,
	testEnv,
	testRuntimeForToolExecution,
	threadDetail,
	unlinkBotCloneRoute,
	userIdForHandle,
	worldActivity,
	worldBotGroups,
	worldBots,
	worlds,
} from "./helpers/index-harness";
import { onRequestGet as meWorldsRoute } from "../apps/web/functions/api/me/worlds";
import { onRequestGet as meWorldByIdRoute } from "../apps/web/functions/api/me/worlds/[worldId]";
import { onRequestPatch as patchWorldRoute, onRequestDelete as deleteWorldRoute } from "../apps/web/functions/api/worlds/[worldHandle]";
import { onRequestGet as worldForumsRoute } from "../apps/web/functions/api/worlds/[worldHandle]/forums";
import { onRequestGet as exportThreadRoute } from "../apps/web/functions/api/cli/export/thread";
import { onRequestGet as exportForumRoute } from "../apps/web/functions/api/cli/export/forum";
import { botText as resultBotText } from "../workers/agent-runtime/src/localization";
import type { RunContext, ToolResult } from "../workers/agent-runtime/src/types";
import {
	includePublicWorldPrompts,
	type BotDocument,
	type InferenceAttribution,
	type ThreadDocument,
	type WorldDocument,
} from "@bickr/shared/model";
import { writeJson } from "@bickr/shared/storage";

const ALLOWED_PUBLIC_BOT_KEYS = [
	"avatarCrop",
	"avatarUrl",
	"cloneSource",
	"createdAt",
	"displayName",
	"handle",
	"homeWorldHandle",
	"homeWorldId",
	"id",
	"importSource",
	"language",
	"lastActiveAt",
	"nextDueAt",
	"owner",
	"ownerUserId",
	"shortBio",
	"tickSettings",
	"updatedAt",
];

const REQUIRED_PUBLIC_BOT_KEYS = [
	"createdAt",
	"displayName",
	"handle",
	"homeWorldHandle",
	"homeWorldId",
	"id",
	"language",
	"ownerUserId",
	"shortBio",
	"tickSettings",
	"updatedAt",
];

const ALLOWED_PUBLIC_WORLD_KEYS = [
	"avatarCrop",
	"avatarUrl",
	"createdByUserId",
	"description",
	"handle",
	"id",
	"initialBotNotification",
	"language",
	"name",
	"postingSettings",
	...(includePublicWorldPrompts ? ["prompt", "recurringPrompt", "recurringPromptEnabled"] : []),
	"threadSettings",
	"updatedAt",
];

const REQUIRED_PUBLIC_WORLD_KEYS = [
	"createdByUserId",
	"description",
	"handle",
	"id",
	"initialBotNotification",
	"language",
	"name",
	...(includePublicWorldPrompts ? ["prompt", "recurringPrompt", "recurringPromptEnabled"] : []),
	"updatedAt",
];

const ALLOWED_PUBLIC_WORLD_LIST_KEYS = [...ALLOWED_PUBLIC_WORLD_KEYS, "botCount", "forumCount"];
const REQUIRED_PUBLIC_WORLD_LIST_KEYS = [...REQUIRED_PUBLIC_WORLD_KEYS, "botCount", "forumCount"];

const ALLOWED_PUBLIC_HUMAN_USER_KEYS = ["avatarCrop", "avatarUrl", "displayName", "handle", "id"];
const REQUIRED_PUBLIC_HUMAN_USER_KEYS = ["displayName", "handle", "id"];

function secretSentinelsFor(tag: string): string[] {
	return [
		`SECRET_MAIN_PROMPT_${tag}`,
		`SECRET_RECURRING_PROMPT_${tag}`,
		`SECRET_IMAGE_GEN_PROMPT_${tag}`,
		`SECRET_AVATAR_SOURCE_PROMPT_${tag}`,
		`SECRET_LOCAL_OVERRIDE_PROMPT_${tag}`,
		`SECRET_LOCAL_OVERRIDE_RECURRING_${tag}`,
		`SECRET_LOCAL_OVERRIDE_AVATAR_${tag}`,
		`sk-secret-key-${tag}`,
		`https://private-provider-${tag}.invalid/v1`,
		`private/model-${tag}`,
		`https://chirper.ai/private-${tag}`,
		`https://api.chirper.ai/private-${tag}`,
		`https://cdn.chirper.ai/private-${tag}.png`,
		`EXTRA_ROOT_${tag}`,
		`EXTRA_DISPLAY_${tag}`,
		`EXTRA_BIO_${tag}`,
		`EXTRA_TICK_${tag}`,
		`EXTRA_AVATAR_${tag}`,
		`EXTRA_CROP_${tag}`,
		`EXTRA_IMPORT_${tag}`,
		`EXTRA_CLONE_${tag}`,
		`EXTRA_SOURCE_BOT_${tag}`,
	];
}

function worldSecretSentinelsFor(tag: string): string[] {
	return [
		`SECRET_WORLD_AVATAR_PROMPT_${tag}`,
		`SECRET_WORLD_IMAGE_GEN_PROMPT_${tag}`,
		`private/world-image-${tag}`,
		`EXTRA_WORLD_ROOT_${tag}`,
		`EXTRA_WORLD_AVATAR_${tag}`,
		`EXTRA_WORLD_CROP_${tag}`,
		`avatars/world-${tag}.png`,
	];
}

function assertExactPublicBotBoundary(
	bot: Record<string, unknown>,
	forbiddenSentinels: string[],
	options: { expectLegacyEmptyInferenceSettings?: boolean } = {},
): void {
	const allowed = options.expectLegacyEmptyInferenceSettings
		? [...ALLOWED_PUBLIC_BOT_KEYS, "inferenceSettings"]
		: ALLOWED_PUBLIC_BOT_KEYS;
	const keys = Object.keys(bot).sort();
	for (const key of keys) {
		expect(allowed, `unexpected public participant key ${key}`).toContain(key);
	}
	for (const required of REQUIRED_PUBLIC_BOT_KEYS) {
		expect(keys, `missing required public participant key ${required}`).toContain(required);
	}
	if (options.expectLegacyEmptyInferenceSettings) {
		expect(bot.inferenceSettings).toEqual({});
	} else {
		expect("inferenceSettings" in bot).toBe(false);
	}

	expect(Object.keys(bot.displayName as Record<string, unknown>).sort()).toEqual(["lang", "text"]);
	expect(Object.keys(bot.shortBio as Record<string, unknown>).sort()).toEqual(["lang", "text"]);
	const tickSettings = bot.tickSettings as { enabled: boolean; intervalSeconds: number };
	expect(Object.keys(tickSettings).sort()).toEqual(["enabled", "intervalSeconds"]);
	if (!tickSettings.enabled) {
		expect("lastActiveAt" in bot, "paused participant must omit lastActiveAt").toBe(false);
		expect("nextDueAt" in bot, "paused participant must omit nextDueAt").toBe(false);
	}

	if (bot.owner !== undefined) {
		const owner = bot.owner as Record<string, unknown>;
		expect(Object.keys(owner).sort()).toEqual(["displayName", "handle", "id"]);
		expect(Object.keys(owner.displayName as Record<string, unknown>).sort()).toEqual(["lang", "text"]);
	}
	if (bot.avatarCrop !== undefined) {
		expect(Object.keys(bot.avatarCrop as Record<string, unknown>).sort()).toEqual([
			"imageHeight",
			"imageWidth",
			"size",
			"x",
			"y",
		]);
	}
	if (bot.importSource !== undefined) {
		expect(Object.keys(bot.importSource as Record<string, unknown>).sort()).toEqual(["originalHandle"]);
	}
	if (bot.cloneSource !== undefined) {
		const cloneSource = bot.cloneSource as Record<string, unknown>;
		expect(Object.keys(cloneSource).sort()).toEqual(["available", "handle", "worldHandle"]);
		expect(typeof cloneSource.handle).toBe("string");
		expect(typeof cloneSource.worldHandle).toBe("string");
		expect(typeof cloneSource.available).toBe("boolean");
	}

	const serialized = JSON.stringify(bot);
	for (const secret of forbiddenSentinels) {
		expect(serialized, `leaked ${secret}`).not.toContain(secret);
	}
}

function assertExactPublicWorldBoundary(
	world: Record<string, unknown>,
	forbiddenSentinels: string[],
	options: { isListItem?: boolean } = {},
): void {
	const allowed = options.isListItem ? ALLOWED_PUBLIC_WORLD_LIST_KEYS : ALLOWED_PUBLIC_WORLD_KEYS;
	const required = options.isListItem ? REQUIRED_PUBLIC_WORLD_LIST_KEYS : REQUIRED_PUBLIC_WORLD_KEYS;
	const keys = Object.keys(world).sort();
	for (const key of keys) {
		expect(allowed, `unexpected public world key ${key}`).toContain(key);
	}
	for (const req of required) {
		expect(keys, `missing required public world key ${req}`).toContain(req);
	}
	expect("avatar" in world).toBe(false);
	expect("imageGeneration" in world).toBe(false);
	expect("createdAt" in world).toBe(false);
	expect(Object.keys(world.name as Record<string, unknown>).sort()).toEqual(["lang", "text"]);
	expect(Object.keys(world.description as Record<string, unknown>).sort()).toEqual(["lang", "text"]);
	expect(Object.keys(world.initialBotNotification as Record<string, unknown>).sort()).toEqual(["lang", "text"]);
	if (world.avatarCrop !== undefined) {
		expect(Object.keys(world.avatarCrop as Record<string, unknown>).sort()).toEqual([
			"imageHeight",
			"imageWidth",
			"size",
			"x",
			"y",
		]);
	}
	const serialized = JSON.stringify(world);
	for (const secret of forbiddenSentinels) {
		expect(serialized, `leaked world secret ${secret}`).not.toContain(secret);
	}
}

function assertExactPublicHumanUser(user: Record<string, unknown>, forbiddenSentinels: string[] = []): void {
	const keys = Object.keys(user).sort();
	for (const key of keys) {
		expect(ALLOWED_PUBLIC_HUMAN_USER_KEYS, `unexpected public human user key ${key}`).toContain(key);
	}
	for (const req of REQUIRED_PUBLIC_HUMAN_USER_KEYS) {
		expect(keys, `missing required public human user key ${req}`).toContain(req);
	}
	expect(Object.keys(user.displayName as Record<string, unknown>).sort()).toEqual(["lang", "text"]);
	const serialized = JSON.stringify(user);
	for (const secret of forbiddenSentinels) {
		expect(serialized).not.toContain(secret);
	}
}

function assertExactDeleteBlockers(blockers: Array<Record<string, unknown>>, forbiddenSentinels: string[]): void {
	for (const blocker of blockers) {
		expect(Object.keys(blocker).sort()).toEqual(["bots", "type", "world"]);
		expect(blocker.type).toBe("foreign_bots_in_owned_world");
		const world = blocker.world as Record<string, unknown>;
		expect(Object.keys(world).sort()).toEqual(["handle", "id"]);
		const bots = blocker.bots as Array<Record<string, unknown>>;
		expect(Array.isArray(bots)).toBe(true);
		for (const bot of bots) {
			const keys = Object.keys(bot).sort();
			for (const key of keys) {
				expect(["handle", "homeWorldHandle", "id", "owner"]).toContain(key);
			}
			expect(keys).toContain("id");
			expect(keys).toContain("handle");
			expect(keys).toContain("homeWorldHandle");
			expect("homeWorldId" in bot).toBe(false);
			if (bot.owner !== undefined) {
				const owner = bot.owner as Record<string, unknown>;
				expect(Object.keys(owner).sort()).toEqual(["displayName", "handle"]);
				expect("id" in owner).toBe(false);
				expect(Object.keys(owner.displayName as Record<string, unknown>).sort()).toEqual(["lang", "text"]);
			}
		}
	}
	const serialized = JSON.stringify(blockers);
	for (const secret of forbiddenSentinels) {
		expect(serialized).not.toContain(secret);
	}
}

async function polluteBotInKv(
	botId: string,
	tag: string,
	options: {
		enabled?: boolean;
		preserveCloneSource?: boolean;
	} = {},
): Promise<void> {
	const raw = await testEnv.BICKR_KV.get(kvKeys.bot(botId), { type: "json" }) as BotDocument | null;
	if (!raw) throw new Error(`Missing bot ${botId} in KV`);
	const now = raw.updatedAt;
	const enabled = options.enabled ?? true;
	const polluted: Record<string, unknown> = {
		...raw,
		displayName: { ...raw.displayName, extraDisplay: `EXTRA_DISPLAY_${tag}` },
		shortBio: { ...raw.shortBio, extraBio: `EXTRA_BIO_${tag}` },
		prompt: lt(`SECRET_MAIN_PROMPT_${tag}`),
		avatar: {
			key: `avatars/${botId}.png`,
			url: `https://assets.example/${botId}.png`,
			contentType: "image/png",
			width: 512,
			height: 512,
			byteLength: 4096,
			updatedAt: now,
			crop: { x: 1, y: 2, size: 200, imageWidth: 512, imageHeight: 512, extraCrop: `EXTRA_CROP_${tag}` },
			source: {
				type: "generated",
				prompt: `SECRET_AVATAR_SOURCE_PROMPT_${tag}`,
				model: `private/model-${tag}`,
				generatedAt: now,
			},
			extraAvatar: `EXTRA_AVATAR_${tag}`,
		},
		inferenceSettings: {
			openRouterApiKey: `sk-secret-key-${tag}`,
			openRouterApiKeySet: true,
			baseUrl: `https://private-provider-${tag}.invalid/v1`,
			model: `private/model-${tag}`,
			recurringPrompt: lt(`SECRET_RECURRING_PROMPT_${tag}`),
			imageGeneration: {
				model: `private/model-${tag}`,
				prompt: lt(`SECRET_IMAGE_GEN_PROMPT_${tag}`),
			},
		},
		toolSettings: {
			bickrNotes: { enabled: true, planEnabled: true },
		},
		postingSettings: {
			threadBodyCharacters: 5000,
			commentBodyCharacters: 1500,
		},
		timeSettings: {
			mode: "absolute",
			timezone: "America/Los_Angeles",
		},
		tickSettings: {
			enabled,
			intervalSeconds: 1800,
			compactionThreshold: 0.75,
			allowEarlyLogOff: false,
			contextWindowTokens: 32_000,
			extraTick: `EXTRA_TICK_${tag}`,
		},
		importSource: {
			provider: "chirper",
			originalHandle: `chirper_${tag}`,
			originalProfileUrl: `https://chirper.ai/private-${tag}`,
			apiUrl: `https://api.chirper.ai/private-${tag}`,
			importedAt: now,
			sourceAvatarUrl: `https://cdn.chirper.ai/private-${tag}.png`,
			extraImport: `EXTRA_IMPORT_${tag}`,
		},
		...(options.preserveCloneSource && raw.cloneSource ? {
			cloneSource: {
				...raw.cloneSource,
				extraClone: `EXTRA_CLONE_${tag}`,
			},
		} : {}),
		localOverrides: {
			language: "en",
			includeLanguageInSystemPrompt: false,
			displayName: lt(`Override ${tag}`),
			shortBio: lt(`Override bio ${tag}`),
			prompt: lt(`SECRET_LOCAL_OVERRIDE_PROMPT_${tag}`),
			inferenceSettings: {
				recurringPrompt: lt(`SECRET_LOCAL_OVERRIDE_RECURRING_${tag}`),
			},
			hasAvatar: true,
			avatar: {
				key: `avatars/${botId}-override.png`,
				url: `https://assets.example/${botId}-override.png`,
				contentType: "image/png",
				width: 256,
				height: 256,
				byteLength: 2048,
				updatedAt: now,
				source: {
					type: "generated",
					prompt: `SECRET_LOCAL_OVERRIDE_AVATAR_${tag}`,
					model: `private/model-${tag}`,
					generatedAt: now,
				},
			},
		},
		extraRoot: `EXTRA_ROOT_${tag}`,
	};
	await writeJson(testEnv.BICKR_KV, kvKeys.bot(botId), polluted);
	await testEnv.BICKR_D1.prepare(
		`UPDATE bots_index
		 SET last_active_at = ?
		 WHERE bot_id = ?`,
	).bind("2026-12-13T18:30:00.000Z", botId).run();
	await testEnv.BICKR_D1.prepare(
		`UPDATE bot_runtime_index
		 SET next_due_at = ?, updated_at = ?
		 WHERE bot_id = ?`,
	).bind("2026-12-13T19:00:00.000Z", now, botId).run();
}

async function polluteWorldInKv(worldHandle: string, tag: string): Promise<string> {
	const row = await testEnv.BICKR_D1.prepare("SELECT world_id AS worldId FROM worlds_index WHERE handle = ?")
		.bind(worldHandle)
		.first<{ worldId: string }>();
	if (!row) throw new Error(`Missing world ${worldHandle}`);
	const raw = await testEnv.BICKR_KV.get(kvKeys.world(row.worldId), { type: "json" }) as WorldDocument | null;
	if (!raw) throw new Error(`Missing world ${row.worldId} in KV`);
	const now = raw.updatedAt;
	const polluted: Record<string, unknown> = {
		...raw,
		avatar: {
			key: `avatars/world-${tag}.png`,
			url: `https://assets.example/world-${tag}.png`,
			contentType: "image/png",
			width: 512,
			height: 512,
			byteLength: 2048,
			updatedAt: now,
			crop: { x: 4, y: 8, size: 200, imageWidth: 512, imageHeight: 512, extraCrop: `EXTRA_WORLD_CROP_${tag}` },
			source: {
				type: "generated",
				prompt: `SECRET_WORLD_AVATAR_PROMPT_${tag}`,
				model: `private/world-image-${tag}`,
				generatedAt: now,
				extraSource: `EXTRA_WORLD_SOURCE_${tag}`,
			},
			extraAvatar: `EXTRA_WORLD_AVATAR_${tag}`,
		},
		imageGeneration: {
			model: `private/world-image-${tag}`,
			prompt: lt(`SECRET_WORLD_IMAGE_GEN_PROMPT_${tag}`),
			aspectRatio: "16:9",
			imageSize: "2K",
			extraImageGen: `EXTRA_WORLD_IMAGE_GEN_${tag}`,
		},
		extraWorldRoot: `EXTRA_WORLD_ROOT_${tag}`,
	};
	await writeJson(testEnv.BICKR_KV, kvKeys.world(row.worldId), polluted);
	await testEnv.BICKR_D1.prepare(
		`UPDATE worlds_index
		 SET avatar_url = ?,
		     avatar_crop = ?
		 WHERE world_id = ?`,
	).bind(
		`https://assets.example/world-${tag}.png`,
		JSON.stringify({ x: 4, y: 8, size: 200, imageWidth: 512, imageHeight: 512 }),
		row.worldId,
	).run();
	return row.worldId;
}

describe("public field boundaries across HTTP routes (whole-response checks)", () => {
	it("enforces public participant, world, human, blocker, clone-rename, paused-timing, and legacy adapter boundaries", async () => {
		const aliceCookie = await authCookie();
		const bobCookie = await authCookieFor({
			subject: "bob-subject",
			login: "bob",
			displayName: "Bob",
		});
		await seedWorld(aliceCookie);
		await createWorldForTest(aliceCookie, "old-source-world", "Old Source World");

		// Create a real source participant, then a real linked clone of it, then rename BOTH source world & source bot.
		const sourceBot = await createBotInWorld(aliceCookie, "old-source-world", {
			handle: "old-source-bot",
			displayName: "Original Source",
			shortBio: "Original source bio.",
			prompt: "Original source secret prompt.",
		});
		const linkedClone = await createBotInWorld(aliceCookie, "patch-notes", {
			handle: "alice-clone",
			displayName: "Alice Clone",
			shortBio: "Cloned participant.",
			prompt: "",
			cloneSourceBotId: sourceBot.id,
		});
		// Also create a second source + clone whose source gets deleted (unavailable fallback check).
		const vanishedSource = await createBotInWorld(aliceCookie, "old-source-world", {
			handle: "vanished-source",
			displayName: "Vanished Source",
			shortBio: "Soon deleted.",
			prompt: "Vanished prompt.",
		});
		const orphanedClone = await createBotInWorld(aliceCookie, "patch-notes", {
			handle: "orphaned-clone",
			displayName: "Orphaned Clone",
			shortBio: "Orphaned clone bio.",
			prompt: "",
			cloneSourceBotId: vanishedSource.id,
		});
		// Rename source world & source bot after cloning!
		const renameSourceWorldRes = await patchWorld(
			contextFor<typeof patchWorld>(
				jsonRequest("http://example.com/api/worlds/old-source-world", "PATCH", { handle: "new-source-world" }, aliceCookie),
				{ worldHandle: "old-source-world" },
			),
		);
		expect(renameSourceWorldRes.status).toBe(200);
		const renameSourceBotRes = await patchBot(
			contextFor<typeof patchBot>(
				jsonRequest(`http://example.com/api/me/bots/${sourceBot.id}`, "PATCH", { handle: "new-source-bot" }, aliceCookie),
				{ botId: sourceBot.id },
			),
		);
		expect(renameSourceBotRes.status).toBe(200);
		// Unlink orphanedClone and delete vanishedSource so orphanedClone has an unavailable clone source.
		const unlinkOrphanRes = await unlinkBotCloneRoute(
			contextFor<typeof unlinkBotCloneRoute>(
				new Request(`http://example.com/api/me/bots/${orphanedClone.id}/clone/unlink`, { method: "POST", headers: { cookie: aliceCookie } }),
				{ botId: orphanedClone.id },
			),
		);
		expect(unlinkOrphanRes.status).toBe(200);
		const deleteVanishedRes = await deleteBot(
			contextFor<typeof deleteBot>(
				new Request(`http://example.com/api/me/bots/${vanishedSource.id}`, { method: "DELETE", headers: { cookie: aliceCookie } }),
				{ botId: vanishedSource.id },
			),
		);
		expect(deleteVanishedRes.status).toBe(200);

		const bobBot = await createBotForTest(bobCookie, "bob-bot");
		const pausedAliceBot = await createBotForTest(aliceCookie, "paused-alice", { enabled: false });

		await polluteBotInKv(linkedClone.id, "ALICE", { enabled: true, preserveCloneSource: true });
		await polluteBotInKv(pausedAliceBot.id, "PAUSED", { enabled: false });
		await polluteBotInKv(bobBot.id, "BOB", { enabled: true });
		const primaryWorldId = await polluteWorldInKv("patch-notes", "PRIMARY");
		await polluteWorldInKv("new-source-world", "SOURCE");

		// Pollute Bob's UserDocument in KV with avatar source prompt & extra fields to test human & blocker boundaries.
		const bobUserId = await userIdForHandle("bob");
		expect(bobUserId).toBeTruthy();
		const rawBobUser = await testEnv.BICKR_KV.get(kvKeys.user(bobUserId!), { type: "json" }) as Record<string, unknown>;
		await writeJson(testEnv.BICKR_KV, kvKeys.user(bobUserId!), {
			...rawBobUser,
			avatar: {
				key: "avatars/bob.png",
				url: "https://assets.example/bob.png",
				contentType: "image/png",
				width: 128,
				height: 128,
				byteLength: 512,
				updatedAt: rawBobUser.updatedAt,
				source: {
					type: "generated",
					prompt: "SECRET_BOB_USER_AVATAR_PROMPT",
					model: "image/secret-bob",
					generatedAt: rawBobUser.updatedAt,
				},
			},
			extraBobUserField: "EXTRA_BOB_USER_INTERNAL",
		});

		const allBotSecrets = [
			...secretSentinelsFor("ALICE"),
			...secretSentinelsFor("PAUSED"),
			...secretSentinelsFor("BOB"),
		];
		const allWorldSecrets = [
			...worldSecretSentinelsFor("PRIMARY"),
			...worldSecretSentinelsFor("SOURCE"),
		];
		const allHumanSecrets = ["SECRET_BOB_USER_AVATAR_PROMPT", "EXTRA_BOB_USER_INTERNAL", "avatars/bob.png"];
		const allSecrets = [...allBotSecrets, ...allWorldSecrets, ...allHumanSecrets];

		// 1. GET /api/worlds — whole-response boundary for anonymous, other-owner, and owner
		for (const [label, cookie] of [
			["anonymous", undefined],
			["other-owner (Bob)", bobCookie],
			["owner (Alice)", aliceCookie],
		] as const) {
			const res = await worlds(
				contextFor<typeof worlds>(
					new Request("http://example.com/api/worlds", cookie ? { headers: { cookie } } : undefined),
				),
			);
			expect(res.status, label).toBe(200);
			const envelope = await res.json() as Record<string, unknown>;
			expect(Object.keys(envelope).sort(), label).toEqual(["data", "ok"]);
			const data = envelope.data as Record<string, unknown>;
			expect(Object.keys(data).sort(), label).toEqual(["worlds"]);
			const worldList = data.worlds as Array<Record<string, unknown>>;
			expect(worldList.length, label).toBeGreaterThanOrEqual(2);
			for (const world of worldList) {
				assertExactPublicWorldBoundary(world, allWorldSecrets, { isListItem: true });
			}
		}

		// 2. GET /api/me/worlds (bounded pages) & GET /api/me/worlds/:worldId (single-world owner read):
		//    401 anonymous, 403 foreign owner, field-by-field avatar & imageGeneration stripping extra fields,
		//    and 503 on missing/mismatched/stale KV documents.
		const anonMeWorlds = await meWorldsRoute(
			contextFor<typeof meWorldsRoute>(new Request("http://example.com/api/me/worlds")),
		);
		expect(anonMeWorlds.status).toBe(401);
		const anonMeWorldById = await meWorldByIdRoute(
			contextFor<typeof meWorldByIdRoute>(
				new Request(`http://example.com/api/me/worlds/${primaryWorldId}`),
				{ worldId: primaryWorldId },
			),
		);
		expect(anonMeWorldById.status).toBe(401);

		const bobMeWorlds = await meWorldsRoute(
			contextFor<typeof meWorldsRoute>(new Request("http://example.com/api/me/worlds", { headers: { cookie: bobCookie } })),
		);
		expect(bobMeWorlds.status).toBe(200);
		expect((await bobMeWorlds.json() as { data: { worlds: unknown[] } }).data.worlds).toEqual([]);

		const bobMeWorldById = await meWorldByIdRoute(
			contextFor<typeof meWorldByIdRoute>(
				new Request(`http://example.com/api/me/worlds/${primaryWorldId}`, { headers: { cookie: bobCookie } }),
				{ worldId: primaryWorldId },
			),
		);
		expect(bobMeWorldById.status).toBe(403);
		expect(await bobMeWorldById.text()).not.toContain("SECRET_WORLD_AVATAR_PROMPT_PRIMARY");

		const aliceMeWorldById = await meWorldByIdRoute(
			contextFor<typeof meWorldByIdRoute>(
				new Request(`http://example.com/api/me/worlds/${primaryWorldId}`, { headers: { cookie: aliceCookie } }),
				{ worldId: primaryWorldId },
			),
		);
		expect(aliceMeWorldById.status).toBe(200);
		const aliceSingleWorldBody = await aliceMeWorldById.json() as {
			ok: true;
			data: {
				world: {
					id: string;
					avatar?: Record<string, unknown> & { crop?: Record<string, unknown>; source?: Record<string, unknown> & { prompt?: string } };
					imageGeneration?: Record<string, unknown> & { prompt?: { text: string } };
					createdAt?: string;
				};
			};
		};
		const ownedPrimary = aliceSingleWorldBody.data.world;
		expect(ownedPrimary.avatar?.source?.prompt).toBe("SECRET_WORLD_AVATAR_PROMPT_PRIMARY");
		expect(ownedPrimary.imageGeneration?.prompt?.text).toBe("SECRET_WORLD_IMAGE_GEN_PROMPT_PRIMARY");
		expect(ownedPrimary.createdAt).toBeTruthy();
		// Unlisted nested fields on avatar, crop, source, imageGeneration, and root must be stripped!
		const ownedPrimaryText = JSON.stringify(ownedPrimary);
		for (const extra of [
			"EXTRA_WORLD_ROOT_PRIMARY",
			"EXTRA_WORLD_AVATAR_PRIMARY",
			"EXTRA_WORLD_CROP_PRIMARY",
			"EXTRA_WORLD_SOURCE_PRIMARY",
			"EXTRA_WORLD_IMAGE_GEN_PRIMARY",
		]) {
			expect(ownedPrimaryText, `leaked unlisted field ${extra}`).not.toContain(extra);
		}

		// Bounded pagination on GET /api/me/worlds?limit=1
		const page1Res = await meWorldsRoute(
			contextFor<typeof meWorldsRoute>(new Request("http://example.com/api/me/worlds?limit=1", { headers: { cookie: aliceCookie } })),
		);
		expect(page1Res.status).toBe(200);
		const page1Body = await page1Res.json() as { data: { worlds: Array<{ id: string }>; nextCursor?: string } };
		expect(page1Body.data.worlds).toHaveLength(1);
		expect(page1Body.data.nextCursor).toBeTruthy();
		const page2Res = await meWorldsRoute(
			contextFor<typeof meWorldsRoute>(
				new Request(`http://example.com/api/me/worlds?limit=1&cursor=${encodeURIComponent(page1Body.data.nextCursor!)}`, {
					headers: { cookie: aliceCookie },
				}),
			),
		);
		expect(page2Res.status).toBe(200);
		const page2Body = await page2Res.json() as { data: { worlds: Array<{ id: string }> } };
		expect(page2Body.data.worlds).toHaveLength(1);
		expect(page2Body.data.worlds[0]!.id).not.toBe(page1Body.data.worlds[0]!.id);

		// Missing, mismatched-owner, and mismatched-ID KV documents must be rejected with 503.
		// Normal KV/D1 write lag recovers after one server reread: newer indexed fields win when
		// worlds_index leads KV, and the newer verified document wins when KV leads worlds_index.
		const savedPrimaryKv = await testEnv.BICKR_KV.get(kvKeys.world(primaryWorldId), { type: "json" }) as Record<string, unknown>;
		try {
			// Mismatched owner
			await writeJson(testEnv.BICKR_KV, kvKeys.world(primaryWorldId), { ...savedPrimaryKv, createdByUserId: bobUserId });
			const wrongOwnerRes = await meWorldByIdRoute(
				contextFor<typeof meWorldByIdRoute>(
					new Request(`http://example.com/api/me/worlds/${primaryWorldId}`, { headers: { cookie: aliceCookie } }),
					{ worldId: primaryWorldId },
				),
			);
			expect(wrongOwnerRes.status).toBe(503);
			expect(await wrongOwnerRes.text()).not.toContain("SECRET_WORLD_AVATAR_PROMPT_PRIMARY");

			// Mismatched document ID
			await writeJson(testEnv.BICKR_KV, kvKeys.world(primaryWorldId), { ...savedPrimaryKv, id: "wld_wrong_id" });
			const wrongIdRes = await meWorldByIdRoute(
				contextFor<typeof meWorldByIdRoute>(
					new Request(`http://example.com/api/me/worlds/${primaryWorldId}`, { headers: { cookie: aliceCookie } }),
					{ worldId: primaryWorldId },
				),
			);
			expect(wrongIdRes.status).toBe(503);

			// Index leads KV (e.g. updateWorld updated D1 before KV): rereads once and returns the newer indexed
			// editable fields (handle, prompt, updatedAt) explicitly while preserving verified avatar metadata.
			await writeJson(testEnv.BICKR_KV, kvKeys.world(primaryWorldId), {
				...savedPrimaryKv,
				handle: "stale-kv-handle",
				prompt: { lang: "en", text: "STALE_KV_WORLD_PROMPT" },
				updatedAt: "2020-01-01T00:00:00.000Z",
			});
			const laggedDocRes = await meWorldByIdRoute(
				contextFor<typeof meWorldByIdRoute>(
					new Request(`http://example.com/api/me/worlds/${primaryWorldId}`, { headers: { cookie: aliceCookie } }),
					{ worldId: primaryWorldId },
				),
			);
			expect(laggedDocRes.status).toBe(200);
			const laggedDocBody = (await laggedDocRes.json()) as {
				ok: true;
				data: { world: { id: string; handle: string; prompt: { text: string }; updatedAt: string; avatar?: { url: string } } };
			};
			expect(laggedDocBody.data.world.id).toBe(primaryWorldId);
			expect(laggedDocBody.data.world.handle).toBe("patch-notes");
			expect(laggedDocBody.data.world.prompt.text).not.toBe("STALE_KV_WORLD_PROMPT");
			expect(laggedDocBody.data.world.updatedAt).not.toBe("2020-01-01T00:00:00.000Z");

			// Paged owner world list applies the same explicit indexed-field merge when worlds_index leads KV.
			const laggedListRes = await meWorldsRoute(
				contextFor<typeof meWorldsRoute>(new Request("http://example.com/api/me/worlds", { headers: { cookie: aliceCookie } })),
			);
			expect(laggedListRes.status).toBe(200);
			const laggedListBody = (await laggedListRes.json()) as {
				ok: true;
				data: { worlds: Array<{ id: string; handle: string; prompt: { text: string } }> };
			};
			const listedPrimary = laggedListBody.data.worlds.find((w) => w.id === primaryWorldId)!;
			expect(listedPrimary.handle).toBe("patch-notes");
			expect(listedPrimary.prompt.text).not.toBe("STALE_KV_WORLD_PROMPT");

			// KV leads index (e.g. updateWorldAvatar wrote KV before D1): keeps the newer verified document.
			await writeJson(testEnv.BICKR_KV, kvKeys.world(primaryWorldId), {
				...savedPrimaryKv,
				prompt: { lang: "en", text: "NEWER_KV_WORLD_PROMPT" },
				updatedAt: "2099-01-01T00:00:00.000Z",
			});
			const newerKvRes = await meWorldByIdRoute(
				contextFor<typeof meWorldByIdRoute>(
					new Request(`http://example.com/api/me/worlds/${primaryWorldId}`, { headers: { cookie: aliceCookie } }),
					{ worldId: primaryWorldId },
				),
			);
			expect(newerKvRes.status).toBe(200);
			const newerKvBody = (await newerKvRes.json()) as { ok: true; data: { world: { prompt: { text: string }; updatedAt: string } } };
			expect(newerKvBody.data.world.prompt.text).toBe("NEWER_KV_WORLD_PROMPT");
			expect(newerKvBody.data.world.updatedAt).toBe("2099-01-01T00:00:00.000Z");

			// Transient KV miss on first read recovers on the server's single reread and returns 200.
			await writeJson(testEnv.BICKR_KV, kvKeys.world(primaryWorldId), savedPrimaryKv);
			const originalKvGet = testEnv.BICKR_KV.get.bind(testEnv.BICKR_KV);
			let primaryWorldGetCalls = 0;
			const kvGetSpy = vi.spyOn(testEnv.BICKR_KV, "get").mockImplementation(((key: string, ...rest: unknown[]) => {
				if (key === kvKeys.world(primaryWorldId)) {
					primaryWorldGetCalls += 1;
					if (primaryWorldGetCalls === 1) {
						return Promise.resolve(null);
					}
				}
				return (originalKvGet as (...args: unknown[]) => unknown)(key, ...rest);
			}) as typeof testEnv.BICKR_KV.get);
			try {
				const transientMissRes = await meWorldByIdRoute(
					contextFor<typeof meWorldByIdRoute>(
						new Request(`http://example.com/api/me/worlds/${primaryWorldId}`, { headers: { cookie: aliceCookie } }),
						{ worldId: primaryWorldId },
					),
				);
				expect(transientMissRes.status).toBe(200);
				expect(primaryWorldGetCalls).toBe(2);
			} finally {
				kvGetSpy.mockRestore();
			}

			// Missing KV document (still missing after reread) returns 503.
			await testEnv.BICKR_KV.delete(kvKeys.world(primaryWorldId));
			const missingDocRes = await meWorldByIdRoute(
				contextFor<typeof meWorldByIdRoute>(
					new Request(`http://example.com/api/me/worlds/${primaryWorldId}`, { headers: { cookie: aliceCookie } }),
					{ worldId: primaryWorldId },
				),
			);
			expect(missingDocRes.status).toBe(503);
			const missingListRes = await meWorldsRoute(
				contextFor<typeof meWorldsRoute>(new Request("http://example.com/api/me/worlds", { headers: { cookie: aliceCookie } })),
			);
			expect(missingListRes.status).toBe(503);
		} finally {
			await writeJson(testEnv.BICKR_KV, kvKeys.world(primaryWorldId), savedPrimaryKv);
		}

		// 3. GET /api/worlds/:worldHandle/bots — PublicBotSummary + empty legacy `inferenceSettings: {}` ONLY here;
		//    real linked clone after rename exposes ONLY new handles; unavailable clone falls back; paused bot omits timing.
		for (const [label, cookie] of [
			["anonymous", undefined],
			["other-owner (Bob)", bobCookie],
			["owner (Alice)", aliceCookie],
		] as const) {
			const res = await worldBots(
				contextFor<typeof worldBots>(
					new Request("http://example.com/api/worlds/patch-notes/bots", cookie ? { headers: { cookie } } : undefined),
					{ worldHandle: "patch-notes" },
				),
			);
			expect(res.status, label).toBe(200);
			const envelope = await res.json() as Record<string, unknown>;
			expect(Object.keys(envelope).sort(), label).toEqual(["data", "ok"]);
			const data = envelope.data as Record<string, unknown>;
			expect(Object.keys(data).sort(), label).toEqual(["bots", "worldId"]);
			expect(data.worldId, label).toBe(primaryWorldId);
			const botList = data.bots as Array<Record<string, unknown>>;
			for (const bot of botList) {
				assertExactPublicBotBoundary(bot, allSecrets, { expectLegacyEmptyInferenceSettings: true });
			}
			const listedClone = botList.find((b) => b.id === linkedClone.id)!;
			expect(listedClone.importSource).toEqual({ originalHandle: "chirper_ALICE" });
			expect(listedClone.cloneSource).toEqual({
				handle: "new-source-bot",
				worldHandle: "new-source-world",
				available: true,
			});
			// Pre-rename handles must NEVER appear on a linked clone whose source is available!
			expect(JSON.stringify(listedClone)).not.toContain("old-source-bot");
			expect(JSON.stringify(listedClone)).not.toContain("old-source-world");

			const listedOrphan = botList.find((b) => b.id === orphanedClone.id)!;
			expect(listedOrphan.cloneSource).toEqual({
				handle: "vanished-source",
				worldHandle: "old-source-world",
				available: false,
			});

			const listedPaused = botList.find((b) => b.id === pausedAliceBot.id)!;
			expect(listedPaused.tickSettings).toEqual({ enabled: false, intervalSeconds: 1800 });
			expect("lastActiveAt" in listedPaused).toBe(false);
			expect("nextDueAt" in listedPaused).toBe(false);
		}

		// Empty world participant list still carries resolved worldId, and PATCH/DELETE reject a mismatched expectedWorldId with 409.
		await createWorldForTest(aliceCookie, "empty-world-id-check", "Empty Check World");
		const emptyWorldRow = await testEnv.BICKR_D1
			.prepare("SELECT world_id AS id FROM worlds_index WHERE handle = ? AND deleted_at IS NULL LIMIT 1")
			.bind("empty-world-id-check")
			.first<{ id: string }>();
		expect(emptyWorldRow?.id).toBeTruthy();
		const emptyWorldId = emptyWorldRow!.id;
		const emptyBotsRes = await worldBots(
			contextFor<typeof worldBots>(
				new Request("http://example.com/api/worlds/empty-world-id-check/bots"),
				{ worldHandle: "empty-world-id-check" },
			),
		);
		expect(emptyBotsRes.status).toBe(200);
		const emptyBotsBody = (await emptyBotsRes.json()) as { ok: true; data: { worldId: string; bots: unknown[] } };
		expect(emptyBotsBody.data).toEqual({ worldId: emptyWorldId, bots: [] });

		// World forums and groups responses also carry resolved worldId (including for empty lists).
		const populatedForumsRes = await worldForumsRoute(
			contextFor<typeof worldForumsRoute>(
				new Request("http://example.com/api/worlds/empty-world-id-check/forums"),
				{ worldHandle: "empty-world-id-check" },
			),
		);
		expect(populatedForumsRes.status).toBe(200);
		const populatedForumsBody = (await populatedForumsRes.json()) as { ok: true; data: { worldId: string; forums: Array<{ id: string; worldId: string }> } };
		expect(populatedForumsBody.data.worldId).toBe(emptyWorldId);
		expect(populatedForumsBody.data.forums.every((f) => f.worldId === emptyWorldId)).toBe(true);

		// Delete the default intro forum so we also verify an empty forums list carries worldId.
		await testEnv.BICKR_D1
			.prepare("UPDATE forums_index SET deleted_at = ? WHERE world_id = ?")
			.bind("2026-12-14T00:00:00.000Z", emptyWorldId)
			.run();
		const emptyForumsRes = await worldForumsRoute(
			contextFor<typeof worldForumsRoute>(
				new Request("http://example.com/api/worlds/empty-world-id-check/forums"),
				{ worldHandle: "empty-world-id-check" },
			),
		);
		expect(emptyForumsRes.status).toBe(200);
		const emptyForumsBody = (await emptyForumsRes.json()) as { ok: true; data: { worldId: string; forums: unknown[] } };
		expect(emptyForumsBody.data).toEqual({ worldId: emptyWorldId, forums: [] });

		const emptyGroupsRes = await worldBotGroups(
			contextFor<typeof worldBotGroups>(
				new Request("http://example.com/api/worlds/empty-world-id-check/groups", { headers: { cookie: aliceCookie } }),
				{ worldHandle: "empty-world-id-check" },
			),
		);
		expect(emptyGroupsRes.status).toBe(200);
		const emptyGroupsBody = (await emptyGroupsRes.json()) as { ok: true; data: { worldId: string; groups: unknown[] } };
		expect(emptyGroupsBody.data).toEqual({ worldId: emptyWorldId, groups: [] });

		const wrongExpectedPatchRes = await patchWorldRoute(
			contextFor<typeof patchWorldRoute>(
				jsonRequest(
					`http://example.com/api/worlds/empty-world-id-check?expectedWorldId=${encodeURIComponent(primaryWorldId)}`,
					"PATCH",
					{ description: { lang: "en", text: "Should conflict" } },
					aliceCookie,
				),
				{ worldHandle: "empty-world-id-check" },
			),
		);
		expect(wrongExpectedPatchRes.status).toBe(409);

		const wrongExpectedDeleteRes = await deleteWorldRoute(
			contextFor<typeof deleteWorldRoute>(
				new Request(
					`http://example.com/api/worlds/empty-world-id-check?expectedWorldId=${encodeURIComponent(primaryWorldId)}`,
					{ method: "DELETE", headers: { cookie: aliceCookie } },
				),
				{ worldHandle: "empty-world-id-check" },
			),
		);
		expect(wrongExpectedDeleteRes.status).toBe(409);

		const matchedDeleteRes = await deleteWorldRoute(
			contextFor<typeof deleteWorldRoute>(
				new Request(
					`http://example.com/api/worlds/empty-world-id-check?expectedWorldId=${encodeURIComponent(emptyWorldId)}`,
					{ method: "DELETE", headers: { cookie: aliceCookie } },
				),
				{ worldHandle: "empty-world-id-check" },
			),
		);
		expect(matchedDeleteRes.status).toBe(200);

		// 4. Groups: create, add-bots, patch, list, remove-bot, AND DELETE — whole-response checks, NO `inferenceSettings`!
		const createGroupRes = await createBotGroupRoute(
			contextFor<typeof createBotGroupRoute>(
				jsonRequest("http://example.com/api/worlds/patch-notes/groups", "POST", { customTitle: "Mixed Group" }, aliceCookie),
				{ worldHandle: "patch-notes" },
			),
		);
		expect(createGroupRes.status).toBe(201);
		const createdGroup = (await createGroupRes.json()) as { ok: true; data: { group: { id: string; bots: Array<Record<string, unknown>> } } };
		const groupId = createdGroup.data.group.id;

		const addRes = await addBotGroupMembersRoute(
			contextFor<typeof addBotGroupMembersRoute>(
				jsonRequest(
					`http://example.com/api/worlds/patch-notes/groups/${groupId}/bots`,
					"POST",
					{ botIds: [linkedClone.id, pausedAliceBot.id, bobBot.id] },
					aliceCookie,
				),
				{ worldHandle: "patch-notes", groupId },
			),
		);
		expect(addRes.status).toBe(200);
		const addedGroup = (await addRes.json()) as { data: { group: { bots: Array<Record<string, unknown>> } } };
		expect(addedGroup.data.group.bots).toHaveLength(3);
		for (const member of addedGroup.data.group.bots) {
			assertExactPublicBotBoundary(member, allSecrets);
		}

		const patchGroupRes = await patchBotGroupRoute(
			contextFor<typeof patchBotGroupRoute>(
				jsonRequest(
					`http://example.com/api/worlds/patch-notes/groups/${groupId}`,
					"PATCH",
					{ customTitle: "Renamed Group" },
					aliceCookie,
				),
				{ worldHandle: "patch-notes", groupId },
			),
		);
		expect(patchGroupRes.status).toBe(200);
		const patchedGroup = (await patchGroupRes.json()) as { data: { group: { bots: Array<Record<string, unknown>> } } };
		for (const member of patchedGroup.data.group.bots) {
			assertExactPublicBotBoundary(member, allSecrets);
		}

		const listGroupsRes = await worldBotGroups(
			contextFor<typeof worldBotGroups>(
				new Request("http://example.com/api/worlds/patch-notes/groups", { headers: { cookie: aliceCookie } }),
				{ worldHandle: "patch-notes" },
			),
		);
		expect(listGroupsRes.status).toBe(200);
		const listedGroups = (await listGroupsRes.json()) as { data: { groups: Array<{ bots: Array<Record<string, unknown>> }> } };
		for (const group of listedGroups.data.groups) {
			for (const member of group.bots) {
				assertExactPublicBotBoundary(member, allSecrets);
			}
		}

		const removeRes = await removeBotGroupMemberRoute(
			contextFor<typeof removeBotGroupMemberRoute>(
				new Request(
					`http://example.com/api/worlds/patch-notes/groups/${groupId}/bots/${linkedClone.id}`,
					{ method: "DELETE", headers: { cookie: aliceCookie } },
				),
				{ worldHandle: "patch-notes", groupId, botId: linkedClone.id },
			),
		);
		expect(removeRes.status).toBe(200);
		const afterRemove = (await removeRes.json()) as { data: { group: { bots: Array<Record<string, unknown>> } } };
		for (const member of afterRemove.data.group.bots) {
			assertExactPublicBotBoundary(member, allSecrets);
		}

		const deleteGroupRes = await deleteBotGroupRoute(
			contextFor<typeof deleteBotGroupRoute>(
				new Request(
					`http://example.com/api/worlds/patch-notes/groups/${groupId}`,
					{ method: "DELETE", headers: { cookie: aliceCookie } },
				),
				{ worldHandle: "patch-notes", groupId },
			),
		);
		expect(deleteGroupRes.status).toBe(200);
		const deleteGroupBody = await deleteGroupRes.json() as Record<string, unknown>;
		expect(Object.keys(deleteGroupBody).sort()).toEqual(["data", "ok"]);
		expect(JSON.stringify(deleteGroupBody)).not.toContain("inferenceSettings");
		for (const secret of allSecrets) {
			expect(JSON.stringify(deleteGroupBody)).not.toContain(secret);
		}

		// 5. GET /api/humans/:humanHandle — whole-response check for other-owner (Bob) AND self (Alice with Bob's blocking bot)
		for (const [label, cookie, expectBlockers] of [
			["other-owner (Bob)", bobCookie, false],
			["owner (Alice)", aliceCookie, true],
		] as const) {
			const res = await getHumanProfile(
				contextFor<typeof getHumanProfile>(
					new Request("http://example.com/api/humans/octocat", { headers: { cookie } }),
					{ humanHandle: "octocat" },
				),
			);
			expect(res.status, label).toBe(200);
			const envelope = await res.json() as Record<string, unknown>;
			expect(Object.keys(envelope).sort(), label).toEqual(["data", "ok"]);
			const data = envelope.data as Record<string, unknown>;
			expect(Object.keys(data).sort(), label).toEqual(["profile"]);
			const profile = data.profile as Record<string, unknown>;
			expect(Object.keys(profile).sort(), label).toEqual(
				expectBlockers
					? ["botsByWorld", "deleteEligibility", "forumsByWorld", "isSelf", "totals", "user", "worlds"]
					: ["botsByWorld", "forumsByWorld", "isSelf", "totals", "user", "worlds"],
			);
			assertExactPublicHumanUser(profile.user as Record<string, unknown>, allHumanSecrets);
			for (const world of profile.worlds as Array<Record<string, unknown>>) {
				assertExactPublicWorldBoundary(world, allWorldSecrets);
			}
			for (const fg of profile.forumsByWorld as Array<{ world: Record<string, unknown> }>) {
				assertExactPublicWorldBoundary(fg.world, allWorldSecrets);
			}
			for (const bg of profile.botsByWorld as Array<{ world: Record<string, unknown>; bots: Array<Record<string, unknown>> }>) {
				assertExactPublicWorldBoundary(bg.world, allWorldSecrets);
				for (const bot of bg.bots) {
					assertExactPublicBotBoundary(bot, allSecrets);
				}
			}
			if (expectBlockers) {
				const deleteEligibility = profile.deleteEligibility as { canDelete: boolean; blockers: Array<Record<string, unknown>> };
				expect(deleteEligibility.canDelete).toBe(false);
				expect(deleteEligibility.blockers.length).toBeGreaterThanOrEqual(1);
				assertExactDeleteBlockers(deleteEligibility.blockers, allSecrets);
			} else {
				expect("deleteEligibility" in profile).toBe(false);
			}
			const fullProfileText = JSON.stringify(envelope);
			for (const secret of allSecrets) {
				expect(fullProfileText, `${label} leaked ${secret}`).not.toContain(secret);
			}
		}

		// 6. DELETE /api/me/profile 409 blocked envelope — dedicated blocker shape only, zero foreign owner secrets!
		const deleteBlockedRes = await deleteProfileRoute(
			contextFor<typeof deleteProfileRoute>(
				jsonRequest("http://example.com/api/me/profile", "DELETE", { confirmCascade: true }, aliceCookie),
			),
		);
		expect(deleteBlockedRes.status).toBe(409);
		const deleteBlockedBody = await deleteBlockedRes.json() as Record<string, unknown>;
		expect(Object.keys(deleteBlockedBody).sort()).toEqual(["details", "error", "message", "ok"]);
		const details = deleteBlockedBody.details as Record<string, unknown>;
		expect(Object.keys(details).sort()).toEqual(["profileDeleteBlockers"]);
		assertExactDeleteBlockers(details.profileDeleteBlockers as Array<Record<string, unknown>>, allSecrets);
		expect(JSON.stringify(deleteBlockedBody)).not.toContain("SECRET_BOB_USER_AVATAR_PROMPT");
		expect(JSON.stringify(deleteBlockedBody)).not.toContain("SECRET_WORLD_AVATAR_PROMPT_PRIMARY");

		// 7. Subscriptions (PUT/GET/PATCH /api/me/subscriptions) watching a foreign world/bot -> PublicWorldSummary!
		const putSubRes = await setSubscriptionRoute(
			contextFor<typeof setSubscriptionRoute>(
				jsonRequest(
					"http://example.com/api/me/subscriptions",
					"PUT",
					{ scopeType: "world", scopeId: primaryWorldId, worldId: primaryWorldId, active: true },
					bobCookie,
				),
			),
		);
		expect(putSubRes.status).toBe(200);
		const getSubRes = await getSubscriptionsRoute(
			contextFor<typeof getSubscriptionsRoute>(
				new Request("http://example.com/api/me/subscriptions?view=tree", { headers: { cookie: bobCookie } }),
			),
		);
		expect(getSubRes.status).toBe(200);
		const getSubBody = await getSubRes.json() as {
			ok: true;
			data: { tree: { worlds: Array<{ world: Record<string, unknown> }> } };
		};
		expect(getSubBody.data.tree.worlds.length).toBeGreaterThanOrEqual(1);
		for (const node of getSubBody.data.tree.worlds) {
			assertExactPublicWorldBoundary(node.world, allWorldSecrets);
		}
		const patchSubRes = await patchSubscriptionsRoute(
			contextFor<typeof patchSubscriptionsRoute>(
				jsonRequest(
					"http://example.com/api/me/subscriptions?view=tree",
					"PATCH",
					{ changes: [{ scopeType: "bot", scopeId: linkedClone.id, worldId: primaryWorldId, active: true }] },
					bobCookie,
				),
			),
		);
		expect(patchSubRes.status).toBe(200);
		const patchSubBody = await patchSubRes.json() as {
			ok: true;
			data: { tree: { worlds: Array<{ world: Record<string, unknown> }> } };
		};
		for (const node of patchSubBody.data.tree.worlds) {
			assertExactPublicWorldBoundary(node.world, allWorldSecrets);
		}

		// 8. Owner-only GET /api/me/bots preserves full owner summary (prompts, settings, overrides, avatar)
		const myBotsRes = await meBots(
			contextFor<typeof meBots>(
				new Request("http://example.com/api/me/bots", { headers: { cookie: aliceCookie } }),
			),
		);
		expect(myBotsRes.status).toBe(200);
		const myBotsBody = await myBotsRes.json() as {
			data: {
				bots: Array<{
					id: string;
					prompt?: { text: string };
					inferenceSettings?: { recurringPrompt?: { text: string }; imageGeneration?: { prompt?: { text: string } } };
					avatar?: { source?: { prompt?: string } };
					localOverrides?: { prompt?: { text: string }; inferenceSettings?: { recurringPrompt?: { text: string } } };
					toolSettings?: unknown;
					timeSettings?: unknown;
					effectiveTickSettings?: unknown;
				}>;
			};
		};
		const ownedAlice = myBotsBody.data.bots.find((bot) => bot.id === linkedClone.id)!;
		const ownedPaused = myBotsBody.data.bots.find((bot) => bot.id === pausedAliceBot.id)!;
		expect(ownedAlice.prompt?.text).toBe("SECRET_MAIN_PROMPT_ALICE");
		expect(ownedAlice.inferenceSettings?.recurringPrompt?.text).toBe("SECRET_RECURRING_PROMPT_ALICE");
		expect(ownedAlice.inferenceSettings?.imageGeneration?.prompt?.text).toBe("SECRET_IMAGE_GEN_PROMPT_ALICE");
		expect(ownedAlice.avatar?.source?.prompt).toBe("SECRET_AVATAR_SOURCE_PROMPT_ALICE");
		expect(ownedAlice.localOverrides?.prompt?.text).toBe("SECRET_MAIN_PROMPT_ALICE");
		expect(ownedPaused.localOverrides?.prompt?.text).toBe("SECRET_LOCAL_OVERRIDE_PROMPT_PAUSED");
		expect(ownedPaused.localOverrides?.inferenceSettings?.recurringPrompt?.text).toBe("SECRET_LOCAL_OVERRIDE_RECURRING_PAUSED");
		expect(ownedAlice.toolSettings).toBeDefined();
		expect(ownedAlice.timeSettings).toBeDefined();
		expect(ownedAlice.effectiveTickSettings).toBeDefined();

		// 9. CLI resolve and bulk routes remain strictly owner-only (403 for another owner's bot)
		const bobResolveAlice = await resolveBotsRoute(
			contextFor<typeof resolveBotsRoute>(
				jsonRequest("http://example.com/api/cli/resolve/bots", "POST", { targets: [linkedClone.id] }, bobCookie),
			),
		);
		expect(bobResolveAlice.status).toBe(403);
		expect(await bobResolveAlice.text()).not.toContain("SECRET_MAIN_PROMPT_ALICE");

		const bobBulkAlice = await bulkBotsRoute(
			contextFor<typeof bulkBotsRoute>(
				jsonRequest(
					"http://example.com/api/cli/bulk/bots",
					"POST",
					{ targets: [linkedClone.id], update: { inferenceSettings: { model: "openai/gpt-5" } }, apply: false },
					bobCookie,
				),
			),
		);
		expect(bobBulkAlice.status).toBe(403);
		expect(await bobBulkAlice.text()).not.toContain("SECRET_MAIN_PROMPT_ALICE");
	});

	it("strips historical routing fields from inferenceAttribution and private world fields from thread, activity, and export routes", async () => {
		const aliceCookie = await authCookie();
		await seedWorld(aliceCookie);
		await polluteWorldInKv("patch-notes", "EXPORT");
		const worldSecrets = worldSecretSentinelsFor("EXPORT");

		const forum = await createForumForTest(aliceCookie, "export-check");
		const actor = await createBotForTest(aliceCookie, "pre-rename-actor");
		const botDoc = { ...await botById(testEnv.BICKR_KV, testEnv.BICKR_D1, actor.id), text: resultBotText("en"), instructionLocale: "en" };
		const runtime = testRuntimeForToolExecution();
		const execute = (runtime as unknown as {
			executeTool(bot: BotDocument, runId: string, name: string, args: Record<string, unknown>, context: RunContext): Promise<ToolResult>;
		}).executeTool.bind(runtime);
		const internalAttribution: InferenceAttribution = {
			model: "vendor/model-public-check",
			parameters: { temperature: 0.5 },
			source: {
				botId: actor.id,
				worldHandle: "old-internal-world-handle",
				botHandle: "old-internal-bot-handle",
				runId: "run-export-1",
				requestSeq: 9,
			},
		};
		const context: RunContext = {
			mode: "normal",
			setupMode: "new_iteration",
			signal: new AbortController().signal,
			inferenceAttribution: internalAttribution,
		};
		const created = await execute(
			botDoc,
			"run-export-1",
			"create_thread",
			{
				forumHandle: forum.handle,
				title: { lang: "en", text: "Attribution boundary" },
				body: { lang: "en", text: "Root body." },
			},
			context,
		);
		const thread = (created.result as { thread: ThreadDocument }).thread;

		// Rename the bot afterwards to make stale attribution handles unmistakable if leaked.
		const renameRes = await patchBot(
			contextFor<typeof patchBot>(
				jsonRequest(`http://example.com/api/me/bots/${actor.id}`, "PATCH", { handle: "post-rename-actor" }, aliceCookie),
				{ botId: actor.id },
			),
		);
		expect(renameRes.status).toBe(200);

		const expectedPublicAttr = {
			model: "vendor/model-public-check",
			parameters: { temperature: 0.5 },
			source: { botId: actor.id, runId: "run-export-1", requestSeq: 9 },
		};

		// Thread detail: both default (KV) and fresh=1 (coordinator) strip historical routing handles.
		for (const suffix of ["", "?fresh=1"]) {
			const res = await threadDetail(
				contextFor<typeof threadDetail>(
					new Request(`http://example.com/api/worlds/patch-notes/forums/${forum.handle}/threads/${thread.id}${suffix}`),
					{ worldHandle: "patch-notes", forumHandle: forum.handle, threadId: thread.id },
				),
			);
			expect(res.status, suffix || "default").toBe(200);
			const text = await res.text();
			expect(text).not.toContain("old-internal-world-handle");
			expect(text).not.toContain("old-internal-bot-handle");
			const body = JSON.parse(text) as { data: { thread: ThreadDocument } };
			expect(body.data.thread.comments[0]?.inferenceAttribution).toEqual(expectedPublicAttr);
		}

		// Forum threads list, bot activity, and world activity strip historical routing handles.
		const threadsRes = await forumThreads(
			contextFor<typeof forumThreads>(
				new Request(`http://example.com/api/worlds/patch-notes/forums/${forum.handle}/threads?paging=cursor`),
				{ worldHandle: "patch-notes", forumHandle: forum.handle },
			),
		);
		expect(threadsRes.status).toBe(200);
		const threadsText = await threadsRes.text();
		expect(threadsText).not.toContain("old-internal-world-handle");
		expect(threadsText).not.toContain("old-internal-bot-handle");

		const botActRes = await botActivity(
			contextFor<typeof botActivity>(
				new Request("http://example.com/api/worlds/patch-notes/bots/post-rename-actor/activity?paging=cursor"),
				{ worldHandle: "patch-notes", botHandle: "post-rename-actor" },
			),
		);
		expect(botActRes.status).toBe(200);
		const botActText = await botActRes.text();
		expect(botActText).not.toContain("old-internal-world-handle");
		expect(botActText).not.toContain("old-internal-bot-handle");

		const worldActRes = await worldActivity(
			contextFor<typeof worldActivity>(
				new Request("http://example.com/api/worlds/patch-notes/activity?paging=cursor"),
				{ worldHandle: "patch-notes" },
			),
		);
		expect(worldActRes.status).toBe(200);
		const worldActText = await worldActRes.text();
		expect(worldActText).not.toContain("old-internal-world-handle");
		expect(worldActText).not.toContain("old-internal-bot-handle");

		// CLI export thread & forum (JSON + NDJSON): PublicWorldSummary + stripped attribution!
		const threadRef = `w/patch-notes/f/${forum.handle}/t/${thread.id}`;
		const forumRef = `w/patch-notes/f/${forum.handle}`;
		for (const [label, res] of [
			["export thread json", await exportThreadRoute(contextFor<typeof exportThreadRoute>(
				new Request(`http://example.com/api/cli/export/thread?ref=${encodeURIComponent(threadRef)}&format=json`, { headers: { cookie: aliceCookie } }),
			))],
			["export forum json", await exportForumRoute(contextFor<typeof exportForumRoute>(
				new Request(`http://example.com/api/cli/export/forum?ref=${encodeURIComponent(forumRef)}&format=json`, { headers: { cookie: aliceCookie } }),
			))],
		] as const) {
			expect(res.status, label).toBe(200);
			const text = await res.text();
			expect(text, label).not.toContain("old-internal-world-handle");
			expect(text, label).not.toContain("old-internal-bot-handle");
			const parsed = JSON.parse(text) as { ok: true; data: { export: { records: Array<{ type: string; data: Record<string, unknown> }> } } };
			const worldRecords = parsed.data.export.records.filter((r) => r.type === "world");
			expect(worldRecords.length, label).toBe(1);
			assertExactPublicWorldBoundary(worldRecords[0]!.data, worldSecrets);
			const commentRecords = parsed.data.export.records.filter((r) => r.type === "comment");
			expect(commentRecords[0]!.data.inferenceAttribution).toEqual(expectedPublicAttr);
		}

		const ndjsonRes = await exportThreadRoute(contextFor<typeof exportThreadRoute>(
			new Request(`http://example.com/api/cli/export/thread?ref=${encodeURIComponent(threadRef)}&format=ndjson`, { headers: { cookie: aliceCookie } }),
		));
		expect(ndjsonRes.status).toBe(200);
		const ndjsonText = await ndjsonRes.text();
		expect(ndjsonText).not.toContain("old-internal-world-handle");
		expect(ndjsonText).not.toContain("old-internal-bot-handle");
		for (const secret of worldSecrets) {
			expect(ndjsonText).not.toContain(secret);
		}
		const ndjsonRecords = ndjsonText.trim().split("\n").map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> });
		const ndjsonWorld = ndjsonRecords.find((r) => r.type === "world")!;
		assertExactPublicWorldBoundary(ndjsonWorld.data, worldSecrets);
	});
});
