import {
	addBotGroupMembersRoute,
	authCookie,
	authCookieFor,
	bulkBotsRoute,
	contextFor,
	createBotForTest,
	createBotGroupRoute,
	createWorldForTest,
	describe,
	expect,
	getHumanProfile,
	it,
	jsonRequest,
	kvKeys,
	lt,
	meBots,
	patchBotGroupRoute,
	removeBotGroupMemberRoute,
	resolveBotsRoute,
	seedWorld,
	testEnv,
	userIdForHandle,
	worldBotGroups,
	worldBots,
} from "./helpers/index-harness";
import type { BotDocument } from "@bickr/shared/model";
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

function assertExactPublicBotBoundary(bot: Record<string, unknown>, forbiddenSentinels: string[]): void {
	const keys = Object.keys(bot).sort();
	for (const key of keys) {
		expect(ALLOWED_PUBLIC_BOT_KEYS, `unexpected public participant key ${key}`).toContain(key);
	}
	for (const required of REQUIRED_PUBLIC_BOT_KEYS) {
		expect(keys, `missing required public participant key ${required}`).toContain(required);
	}

	expect(Object.keys(bot.displayName as Record<string, unknown>).sort()).toEqual(["lang", "text"]);
	expect(Object.keys(bot.shortBio as Record<string, unknown>).sort()).toEqual(["lang", "text"]);
	expect(Object.keys(bot.tickSettings as Record<string, unknown>).sort()).toEqual(["enabled", "intervalSeconds"]);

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
		expect(Object.keys(bot.importSource as Record<string, unknown>).sort()).toEqual([
			"originalHandle",
			"provider",
		]);
	}
	if (bot.cloneSource !== undefined) {
		const cloneSource = bot.cloneSource as Record<string, unknown>;
		const cloneKeys = Object.keys(cloneSource).sort();
		for (const key of cloneKeys) {
			expect(["sourceBot", "sourceHandle", "sourceWorldHandle"]).toContain(key);
		}
		if (cloneSource.sourceBot !== undefined) {
			expect(Object.keys(cloneSource.sourceBot as Record<string, unknown>).sort()).toEqual([
				"handle",
				"homeWorldHandle",
			]);
		}
	}

	const serialized = JSON.stringify(bot);
	for (const secret of forbiddenSentinels) {
		expect(serialized, `leaked ${secret}`).not.toContain(secret);
	}
}

async function polluteBotInKv(
	botId: string,
	tag: string,
	options: {
		withCloneSource?: { sourceBotId: string; sourceWorldId: string; sourceWorldHandle: string; sourceHandle: string };
	} = {},
): Promise<void> {
	const raw = await testEnv.BICKR_KV.get(kvKeys.bot(botId), { type: "json" }) as BotDocument | null;
	if (!raw) throw new Error(`Missing bot ${botId} in KV`);
	const now = raw.updatedAt;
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
			byteSize: 4096,
			uploadedAt: now,
			crop: { x: 1, y: 2, size: 200, imageWidth: 512, imageHeight: 512, extraCrop: `EXTRA_CROP_${tag}` },
			source: {
				type: "generated",
				prompt: `SECRET_AVATAR_SOURCE_PROMPT_${tag}`,
				model: `private/model-${tag}`,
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
			enabled: true,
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
		...(options.withCloneSource ? {
			cloneSource: {
				sourceBotId: options.withCloneSource.sourceBotId,
				sourceWorldId: options.withCloneSource.sourceWorldId,
				sourceWorldHandle: options.withCloneSource.sourceWorldHandle,
				sourceHandle: options.withCloneSource.sourceHandle,
				clonedAt: now,
				linked: true,
				sourceBot: {
					id: options.withCloneSource.sourceBotId,
					homeWorldId: options.withCloneSource.sourceWorldId,
					homeWorldHandle: options.withCloneSource.sourceWorldHandle,
					handle: options.withCloneSource.sourceHandle,
					language: "en",
					includeLanguageInSystemPrompt: false,
					displayName: lt("Source Bot"),
					shortBio: lt("Source bio"),
					extraSourceBot: `EXTRA_SOURCE_BOT_${tag}`,
				},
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
				byteSize: 2048,
				uploadedAt: now,
				source: {
					type: "generated",
					prompt: `SECRET_LOCAL_OVERRIDE_AVATAR_${tag}`,
				},
			},
		},
		extraRoot: `EXTRA_ROOT_${tag}`,
	};
	await writeJson(testEnv.BICKR_KV, kvKeys.bot(botId), polluted);
}

describe("public participant field boundaries across HTTP routes", () => {
	it("returns only PublicBotSummary fields on world bots, groups, and human profiles while keeping owner routes intact", async () => {
		const aliceCookie = await authCookie();
		const bobCookie = await authCookieFor({
			subject: "bob-subject",
			login: "bob",
			displayName: "Bob",
		});
		await seedWorld(aliceCookie);
		await createWorldForTest(aliceCookie, "source-world", "Source World");

		const aliceBot = await createBotForTest(aliceCookie, "alice-bot");
		const aliceSource = await createBotForTest(aliceCookie, "alice-source");
		const bobBot = await createBotForTest(bobCookie, "bob-bot");

		await polluteBotInKv(aliceBot.id, "ALICE", {
			withCloneSource: {
				sourceBotId: aliceSource.id,
				sourceWorldId: aliceSource.homeWorldId,
				sourceWorldHandle: aliceSource.homeWorldHandle,
				sourceHandle: aliceSource.handle,
			},
		});
		await polluteBotInKv(bobBot.id, "BOB");

		const aliceSecrets = secretSentinelsFor("ALICE");
		const bobSecrets = secretSentinelsFor("BOB");
		const allSecrets = [...aliceSecrets, ...bobSecrets];

		// 1. GET /api/worlds/:worldHandle/bots — anonymous, other-owner, and owner viewers all get exact PublicBotSummary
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
			const body = await res.json() as { ok: true; data: { bots: Array<Record<string, unknown>> } };
			expect(body.data.bots.length, label).toBeGreaterThanOrEqual(3);
			for (const bot of body.data.bots) {
				assertExactPublicBotBoundary(bot, allSecrets);
			}
			const listedAlice = body.data.bots.find((bot) => bot.id === aliceBot.id)!;
			expect(listedAlice.avatarUrl).toBe(`https://assets.example/${aliceBot.id}.png`);
			expect(listedAlice.importSource).toEqual({ provider: "chirper", originalHandle: "chirper_ALICE" });
			expect(listedAlice.cloneSource).toEqual({
				sourceHandle: aliceSource.handle,
				sourceWorldHandle: aliceSource.homeWorldHandle,
				sourceBot: { handle: aliceSource.handle, homeWorldHandle: aliceSource.homeWorldHandle },
			});
		}

		// 2. Groups: Alice adds Bob's bot and her own bot to a group; mutations and list return PublicBotSummary only
		const createGroupRes = await createBotGroupRoute(
			contextFor<typeof createBotGroupRoute>(
				jsonRequest("http://example.com/api/worlds/patch-notes/groups", "POST", { customTitle: "Mixed Group" }, aliceCookie),
				{ worldHandle: "patch-notes" },
			),
		);
		expect(createGroupRes.status).toBe(201);
		const createdGroup = (await createGroupRes.json()) as { data: { group: { id: string } } };

		const addRes = await addBotGroupMembersRoute(
			contextFor<typeof addBotGroupMembersRoute>(
				jsonRequest(
					`http://example.com/api/worlds/patch-notes/groups/${createdGroup.data.group.id}/bots`,
					"POST",
					{ botIds: [aliceBot.id, bobBot.id] },
					aliceCookie,
				),
				{ worldHandle: "patch-notes", groupId: createdGroup.data.group.id },
			),
		);
		expect(addRes.status).toBe(200);
		const addedGroup = (await addRes.json()) as { data: { group: { bots: Array<Record<string, unknown>> } } };
		expect(addedGroup.data.group.bots).toHaveLength(2);
		for (const member of addedGroup.data.group.bots) {
			assertExactPublicBotBoundary(member, allSecrets);
		}

		const patchGroupRes = await patchBotGroupRoute(
			contextFor<typeof patchBotGroupRoute>(
				jsonRequest(
					`http://example.com/api/worlds/patch-notes/groups/${createdGroup.data.group.id}`,
					"PATCH",
					{ customTitle: "Renamed Group" },
					aliceCookie,
				),
				{ worldHandle: "patch-notes", groupId: createdGroup.data.group.id },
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
		const listedGroups = (await listGroupsRes.json()) as {
			data: { groups: Array<{ bots: Array<Record<string, unknown>> }> };
		};
		for (const group of listedGroups.data.groups) {
			for (const member of group.bots) {
				assertExactPublicBotBoundary(member, allSecrets);
			}
		}

		const removeRes = await removeBotGroupMemberRoute(
			contextFor<typeof removeBotGroupMemberRoute>(
				new Request(
					`http://example.com/api/worlds/patch-notes/groups/${createdGroup.data.group.id}/bots/${aliceBot.id}`,
					{ method: "DELETE", headers: { cookie: aliceCookie } },
				),
				{ worldHandle: "patch-notes", groupId: createdGroup.data.group.id, botId: aliceBot.id },
			),
		);
		expect(removeRes.status).toBe(200);
		const afterRemove = (await removeRes.json()) as { data: { group: { bots: Array<Record<string, unknown>> } } };
		expect(afterRemove.data.group.bots).toHaveLength(1);
		assertExactPublicBotBoundary(afterRemove.data.group.bots[0]!, allSecrets);

		// 3. GET /api/humans/:humanHandle — other-owner (Bob) and owner (Alice) get PublicBotSummary in botsByWorld
		const aliceId = await userIdForHandle("octocat");
		expect(aliceId).toBeTruthy();
		for (const [label, cookie] of [
			["other-owner (Bob)", bobCookie],
			["owner (Alice)", aliceCookie],
		] as const) {
			const res = await getHumanProfile(
				contextFor<typeof getHumanProfile>(
					new Request("http://example.com/api/humans/octocat", { headers: { cookie } }),
					{ humanHandle: "octocat" },
				),
			);
			expect(res.status, label).toBe(200);
			const body = await res.json() as {
				data: { profile: { botsByWorld: Array<{ bots: Array<Record<string, unknown>> }> } };
			};
			const listed = body.data.profile.botsByWorld.flatMap((group) => group.bots);
			expect(listed.length, label).toBeGreaterThanOrEqual(2);
			for (const bot of listed) {
				assertExactPublicBotBoundary(bot, aliceSecrets);
			}
		}

		// 4. Owner-only GET /api/me/bots preserves full owner summary (prompts, settings, overrides, avatar)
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
		const ownedAlice = myBotsBody.data.bots.find((bot) => bot.id === aliceBot.id)!;
		expect(ownedAlice.prompt?.text).toBe("SECRET_MAIN_PROMPT_ALICE");
		expect(ownedAlice.inferenceSettings?.recurringPrompt?.text).toBe("SECRET_RECURRING_PROMPT_ALICE");
		expect(ownedAlice.inferenceSettings?.imageGeneration?.prompt?.text).toBe("SECRET_IMAGE_GEN_PROMPT_ALICE");
		expect(ownedAlice.avatar?.source?.prompt).toBe("SECRET_AVATAR_SOURCE_PROMPT_ALICE");
		expect(ownedAlice.localOverrides?.prompt?.text).toBe("SECRET_LOCAL_OVERRIDE_PROMPT_ALICE");
		expect(ownedAlice.localOverrides?.inferenceSettings?.recurringPrompt?.text).toBe("SECRET_LOCAL_OVERRIDE_RECURRING_ALICE");
		expect(ownedAlice.toolSettings).toBeDefined();
		expect(ownedAlice.timeSettings).toBeDefined();
		expect(ownedAlice.effectiveTickSettings).toBeDefined();

		// 5. CLI resolve and bulk routes remain strictly owner-only (403 for another owner's bot)
		const bobResolveAlice = await resolveBotsRoute(
			contextFor<typeof resolveBotsRoute>(
				jsonRequest("http://example.com/api/cli/resolve/bots", "POST", { targets: [aliceBot.id] }, bobCookie),
			),
		);
		expect(bobResolveAlice.status).toBe(403);
		expect(await bobResolveAlice.text()).not.toContain("SECRET_MAIN_PROMPT_ALICE");

		const bobBulkAlice = await bulkBotsRoute(
			contextFor<typeof bulkBotsRoute>(
				jsonRequest(
					"http://example.com/api/cli/bulk/bots",
					"POST",
					{ targets: [aliceBot.id], update: { inferenceSettings: { model: "openai/gpt-5" } }, apply: false },
					bobCookie,
				),
			),
		);
		expect(bobBulkAlice.status).toBe(403);
		expect(await bobBulkAlice.text()).not.toContain("SECRET_MAIN_PROMPT_ALICE");
	});
});
