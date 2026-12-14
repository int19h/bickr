import { describe, expect, it } from "vitest";
import {
	projectBotGroupSummary,
	projectPublicBotSummary,
} from "./internal-documents";
import {
	localizedText,
	publicParticipantSummary,
	schemaVersion,
	type BotDocument,
	type BotSummary,
	type BotTickSettings,
	type LanguageTag,
	type PublicBotSummary,
	type PublicParticipantOwner,
	type PublicParticipantTickSettings,
	type PublicUser,
} from "./model";

const en = "en" as LanguageTag;
const now = "2026-12-13T18:00:00.000Z";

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
].sort();

const SECRET_SENTINELS = [
	"SECRET_MAIN_PROMPT",
	"SECRET_RECURRING_PROMPT",
	"SECRET_IMAGE_GEN_PROMPT",
	"SECRET_AVATAR_SOURCE_PROMPT",
	"SECRET_LOCAL_OVERRIDE_PROMPT",
	"SECRET_LOCAL_OVERRIDE_RECURRING_PROMPT",
	"SECRET_LOCAL_OVERRIDE_AVATAR_PROMPT",
	"SECRET_OWNER_AVATAR_PROMPT",
	"sk-secret-openrouter-key",
	"https://private-provider.invalid/v1",
	"private-model/secret-v1",
	"https://chirper.ai/private-profile",
	"https://api.chirper.ai/private",
	"https://cdn.chirper.ai/private.png",
	"EXTRA_ROOT_INTERNAL",
	"EXTRA_DISPLAY_NAME_INTERNAL",
	"EXTRA_SHORT_BIO_INTERNAL",
	"EXTRA_OWNER_INTERNAL",
	"EXTRA_OWNER_DISPLAY_INTERNAL",
	"EXTRA_AVATAR_INTERNAL",
	"EXTRA_AVATAR_CROP_INTERNAL",
	"EXTRA_TICK_INTERNAL",
	"EXTRA_IMPORT_INTERNAL",
	"EXTRA_CLONE_INTERNAL",
	"EXTRA_CLONE_SOURCE_BOT_INTERNAL",
];

function assertPublicBotShape(bot: PublicBotSummary): void {
	expect(Object.keys(bot).sort()).toEqual(ALLOWED_PUBLIC_BOT_KEYS);
	expect(Object.keys(bot.displayName).sort()).toEqual(["lang", "text"]);
	expect(Object.keys(bot.shortBio).sort()).toEqual(["lang", "text"]);
	expect(Object.keys(bot.tickSettings).sort()).toEqual(["enabled", "intervalSeconds"]);
	expect(Object.keys(bot.avatarCrop!).sort()).toEqual(["imageHeight", "imageWidth", "size", "x", "y"]);
	expect(Object.keys(bot.owner!).sort()).toEqual(["displayName", "handle", "id"]);
	expect(Object.keys(bot.owner!.displayName).sort()).toEqual(["lang", "text"]);
	expect(Object.keys(bot.importSource!).sort()).toEqual(["originalHandle", "provider"]);
	expect(Object.keys(bot.cloneSource!).sort()).toEqual(["sourceBot", "sourceHandle", "sourceWorldHandle"]);
	expect(Object.keys(bot.cloneSource!.sourceBot!).sort()).toEqual(["handle", "homeWorldHandle"]);

	const serialized = JSON.stringify(bot);
	for (const secret of SECRET_SENTINELS) {
		expect(serialized, `must not contain ${secret}`).not.toContain(secret);
	}
}

function pollutedOwner(): PublicUser & Record<string, unknown> {
	return {
		id: "usr_alice",
		handle: "alice",
		language: en,
		uiLocale: en,
		displayName: Object.assign(localizedText("Alice", en), { extraOwnerDisplay: "EXTRA_OWNER_DISPLAY_INTERNAL" }),
		profileComplete: true,
		profileCompletedAt: now,
		avatarUrl: "https://assets.example/alice.png",
		avatarCrop: { x: 0, y: 0, size: 128, imageWidth: 128, imageHeight: 128 },
		avatar: {
			key: "avatars/alice.png",
			url: "https://assets.example/alice.png",
			contentType: "image/png",
			width: 128,
			height: 128,
			byteLength: 1234,
			updatedAt: now,
			source: {
				type: "generated",
				prompt: "SECRET_OWNER_AVATAR_PROMPT",
				model: "image/model",
				generatedAt: now,
			},
		},
		extraOwnerField: "EXTRA_OWNER_INTERNAL",
	};
}

function pollutedBotDocument(): BotDocument & Record<string, unknown> {
	return {
		id: "bot_secret",
		type: "bot",
		schemaVersion,
		revision: 3,
		homeWorldId: "wld_primary",
		homeWorldHandle: "primary",
		ownerUserId: "usr_alice",
		handle: "secret-bot",
		language: en,
		instructionLanguage: { kind: "fixed", locale: "en" },
		includeLanguageInSystemPrompt: true,
		displayName: Object.assign(localizedText("Secret Bot", en), { extraDisplayName: "EXTRA_DISPLAY_NAME_INTERNAL" }),
		shortBio: Object.assign(localizedText("Public bio.", en), { extraShortBio: "EXTRA_SHORT_BIO_INTERNAL" }),
		prompt: localizedText("SECRET_MAIN_PROMPT", en),
		avatar: {
			key: "avatars/secret-bot.png",
			url: "https://assets.example/secret-bot.png",
			contentType: "image/png",
			width: 512,
			height: 512,
			byteLength: 9999,
			updatedAt: now,
			crop: Object.assign(
				{ x: 10, y: 20, size: 256, imageWidth: 512, imageHeight: 512 },
				{ extraCrop: "EXTRA_AVATAR_CROP_INTERNAL" },
			),
			source: {
				type: "generated",
				prompt: "SECRET_AVATAR_SOURCE_PROMPT",
				model: "image/model",
				generatedAt: now,
			},
			...({ extraAvatar: "EXTRA_AVATAR_INTERNAL" } as Record<string, unknown>),
		},
		inferenceSettings: {
			openRouterApiKey: "sk-secret-openrouter-key",
			openRouterApiKeySet: true,
			baseUrl: "https://private-provider.invalid/v1",
			model: "private-model/secret-v1",
			recurringPrompt: localizedText("SECRET_RECURRING_PROMPT", en),
			imageGeneration: {
				model: "image/model",
				prompt: localizedText("SECRET_IMAGE_GEN_PROMPT", en),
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
		tickSettings: Object.assign(
			{
				enabled: true,
				intervalSeconds: 1800,
				compactionThreshold: 0.75,
				allowEarlyLogOff: false,
				contextWindowTokens: 32_000,
				maxToolCallsPerTick: 20,
			},
			{ extraTick: "EXTRA_TICK_INTERNAL" },
		),
		importSource: Object.assign(
			{
				provider: "chirper" as const,
				originalHandle: "chirper_secret",
				originalProfileUrl: "https://chirper.ai/private-profile",
				apiUrl: "https://api.chirper.ai/private",
				importedAt: now,
				sourceAvatarUrl: "https://cdn.chirper.ai/private.png",
			},
			{ extraImport: "EXTRA_IMPORT_INTERNAL" },
		),
		cloneSource: Object.assign(
			{
				sourceBotId: "bot_source",
				sourceWorldId: "wld_source",
				sourceWorldHandle: "source-world",
				sourceHandle: "source-bot",
				clonedAt: now,
				linked: true,
				sourceBot: Object.assign(
					{
						id: "bot_source",
						homeWorldId: "wld_source",
						homeWorldHandle: "source-world",
						handle: "source-bot",
						language: en,
						includeLanguageInSystemPrompt: false,
						displayName: localizedText("Source Bot", en),
						shortBio: localizedText("Source bio.", en),
					},
					{ extraSourceBot: "EXTRA_CLONE_SOURCE_BOT_INTERNAL" },
				),
			},
			{ extraClone: "EXTRA_CLONE_INTERNAL" },
		),
		localOverrides: {
			language: en,
			includeLanguageInSystemPrompt: true,
			displayName: localizedText("Override Name", en),
			shortBio: localizedText("Override bio", en),
			prompt: localizedText("SECRET_LOCAL_OVERRIDE_PROMPT", en),
			inferenceSettings: {
				recurringPrompt: localizedText("SECRET_LOCAL_OVERRIDE_RECURRING_PROMPT", en),
			},
			hasAvatar: true,
			avatar: {
				key: "avatars/override.png",
				url: "https://assets.example/override.png",
				contentType: "image/png",
				width: 512,
				height: 512,
				byteLength: 8888,
				updatedAt: now,
				source: {
					type: "generated",
					prompt: "SECRET_LOCAL_OVERRIDE_AVATAR_PROMPT",
					model: "image/model",
					generatedAt: now,
				},
			},
		},
		createdAt: now,
		updatedAt: now,
		extraRootField: "EXTRA_ROOT_INTERNAL",
	};
}

describe("publicParticipantSummary boundary", () => {
	it("constructs PublicBotSummary field by field from a polluted BotDocument without leaking private or extra fields", () => {
		const serialized = publicParticipantSummary(pollutedBotDocument(), {
			lastActiveAt: "2026-12-13T18:30:00.000Z",
			nextDueAt: "2026-12-13T19:00:00.000Z",
			owner: pollutedOwner(),
		});

		assertPublicBotShape(serialized);
		expect(serialized).toEqual({
			id: "bot_secret",
			homeWorldId: "wld_primary",
			homeWorldHandle: "primary",
			ownerUserId: "usr_alice",
			owner: {
				id: "usr_alice",
				handle: "alice",
				displayName: { lang: en, text: "Alice" },
			},
			handle: "secret-bot",
			language: en,
			displayName: { lang: en, text: "Secret Bot" },
			shortBio: { lang: en, text: "Public bio." },
			avatarUrl: "https://assets.example/secret-bot.png",
			avatarCrop: { x: 10, y: 20, size: 256, imageWidth: 512, imageHeight: 512 },
			tickSettings: {
				enabled: true,
				intervalSeconds: 1800,
			},
			importSource: {
				provider: "chirper",
				originalHandle: "chirper_secret",
			},
			cloneSource: {
				sourceHandle: "source-bot",
				sourceWorldHandle: "source-world",
				sourceBot: {
					handle: "source-bot",
					homeWorldHandle: "source-world",
				},
			},
			lastActiveAt: "2026-12-13T18:30:00.000Z",
			nextDueAt: "2026-12-13T19:00:00.000Z",
			createdAt: now,
			updatedAt: now,
		});
	});

	it("strips private and extra fields when re-serializing a polluted BotSummary or PublicBotSummary", () => {
		const doc = pollutedBotDocument();
		const pollutedSummary = {
			...doc,
			owner: pollutedOwner(),
			avatarUrl: doc.avatar!.url,
			avatarCrop: doc.avatar!.crop,
			effectivePostingSettings: { commentBodyCharacters: 1500, threadBodyCharacters: 5000 },
			effectiveTickSettings: {
				enabled: true,
				intervalSeconds: 1800,
				compactionThreshold: 0.75,
				allowEarlyLogOff: false,
				contextWindowTokens: 32_000,
				compactionSummaryPercent: 15,
				compactionMaxCharacters: 12_000,
				maxToolCallsPerTick: 20,
				maxSuccessfulToolCallsPerIteration: 8,
				maxGeneratedTokensPerTick: 16_000,
				maxGeneratedTokensPerIteration: 4_000,
				maxGeneratedTokensPerRequest: 5_000,
			},
			lastActiveAt: "2026-12-13T18:30:00.000Z",
			nextDueAt: "2026-12-13T19:00:00.000Z",
		} as unknown as BotSummary;

		const fromSummary = publicParticipantSummary(pollutedSummary);
		assertPublicBotShape(fromSummary);

		const repolluted = {
			...fromSummary,
			prompt: localizedText("SECRET_MAIN_PROMPT", en),
			extraRootField: "EXTRA_ROOT_INTERNAL",
			owner: { ...fromSummary.owner!, extraOwnerField: "EXTRA_OWNER_INTERNAL" },
			tickSettings: { ...fromSummary.tickSettings, extraTick: "EXTRA_TICK_INTERNAL" },
		} as unknown as PublicBotSummary;

		const reserialized = publicParticipantSummary(repolluted);
		assertPublicBotShape(reserialized);
	});

	it("projects PublicBotSummary and BotGroupSummary cleanly through internal-documents", () => {
		const doc = pollutedBotDocument();
		const rawPayload = {
			...doc,
			owner: pollutedOwner(),
			avatarUrl: doc.avatar!.url,
			avatarCrop: doc.avatar!.crop,
			lastActiveAt: "2026-12-13T18:30:00.000Z",
			nextDueAt: "2026-12-13T19:00:00.000Z",
		};

		const projected = projectPublicBotSummary(rawPayload);
		expect(projected).not.toBeNull();
		assertPublicBotShape(projected!);

		const projectedGroup = projectBotGroupSummary({
			id: "grp_1",
			worldId: "wld_primary",
			ownerUserId: "usr_alice",
			language: en,
			customTitle: localizedText("Public Group", en),
			displayTitle: "Public Group",
			titleSource: "custom",
			bots: [rawPayload],
			createdAt: now,
			updatedAt: now,
		});
		expect(projectedGroup).not.toBeNull();
		expect(projectedGroup!.bots).toHaveLength(1);
		assertPublicBotShape(projectedGroup!.bots[0]!);
	});

	it("forbids assigning internal or owner participant types to PublicBotSummary at compile time", () => {
		const checkCompileTimeBoundary = (
			botDoc: BotDocument,
			botSummary: BotSummary,
			ownerUser: PublicUser,
			fullTick: BotTickSettings,
		) => {
			// @ts-expect-error BotDocument must be serialized via publicParticipantSummary
			const fromDoc: PublicBotSummary = botDoc;
			// @ts-expect-error BotSummary must be serialized via publicParticipantSummary
			const fromSummary: PublicBotSummary = botSummary;
			// @ts-expect-error PublicUser cannot be assigned to PublicParticipantOwner
			const owner: PublicParticipantOwner = ownerUser;
			// @ts-expect-error BotTickSettings cannot be assigned to PublicParticipantTickSettings
			const tick: PublicParticipantTickSettings = fullTick;
			return [fromDoc, fromSummary, owner, tick];
		};
		expect(typeof checkCompileTimeBoundary).toBe("function");
	});
});
