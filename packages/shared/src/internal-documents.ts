import { instructionLanguageNames, type InstructionLanguagePreference, type InstructionLocale } from "./instruction-language";
import type { IndexedEntityType } from "./index-versions";
import type {
	AvatarCrop,
	AvatarImage,
	AvatarImageSource,
	BotCloneSourceSummary,
	BotDocument,
	BotEffectivePostingSettings,
	BotEffectiveTickSettings,
	BotGroupSummary,
	BotImageGenerationSettings,
	BotInferenceSettings,
	BotLocalOverrides,
	BotSummary,
	BotTickSettings,
	BotToolSettings,
	ChirperImportSource,
	CommentDocument,
	CommentReadState,
	ForumDocument,
	ForumSummary,
	InferenceAttribution,
	JsonObject,
	JsonValue,
	LanguageTag,
	LocalizedText,
	ParticipantTimeSettings,
	PostingSettings,
	PublicBotInferenceSettings,
	PublicBotLocalOverrides,
	PublicUser,
	ThreadDocument,
	ThreadReadState,
	ThreadSettings,
	UiLocalePreference,
	UserDocument,
	WorldDocument,
	WorldSummary,
} from "./model";

export type ProjectedIndexedDocument =
	| BotDocument
	| ForumDocument
	| ThreadDocument
	| UserDocument
	| WorldDocument;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function optionalNonEmptyString(value: unknown): string | undefined | null {
	if (value === undefined) return undefined;
	return nonEmptyString(value);
}

function nullableLanguageTag(value: unknown): LanguageTag | null | undefined {
	if (value === null) return null;
	return typeof value === "string" && value.length > 0 ? (value as LanguageTag) : undefined;
}

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function optionalFiniteNumber(value: unknown): number | undefined | null {
	if (value === undefined) return undefined;
	return finiteNumber(value);
}

function safeInteger(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function projectJsonValue(value: unknown, depth = 0): JsonValue | undefined {
	if (depth > 8) return undefined;
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (Array.isArray(value)) {
		const out: JsonValue[] = [];
		for (const item of value) {
			const projected = projectJsonValue(item, depth + 1);
			if (projected === undefined) return undefined;
			out.push(projected);
		}
		return out;
	}
	if (isPlainRecord(value)) {
		const out: JsonObject = {};
		for (const [k, v] of Object.entries(value)) {
			if (v === undefined) continue;
			const projected = projectJsonValue(v, depth + 1);
			if (projected === undefined) return undefined;
			out[k] = projected;
		}
		return out;
	}
	return undefined;
}

function projectJsonObject(value: unknown): JsonObject | null {
	if (!isPlainRecord(value)) return null;
	const projected = projectJsonValue(value);
	return projected && typeof projected === "object" && !Array.isArray(projected) ? projected : null;
}

export function projectLocalizedText(value: unknown): LocalizedText | null {
	if (!isPlainRecord(value)) return null;
	if (typeof value.text !== "string") return null;
	const lang = nullableLanguageTag(value.lang);
	if (lang === undefined) return null;
	return { lang, text: value.text };
}

export function projectAvatarCrop(value: unknown): AvatarCrop | null {
	if (!isPlainRecord(value)) return null;
	const x = finiteNumber(value.x);
	const y = finiteNumber(value.y);
	const size = finiteNumber(value.size);
	const imageWidth = finiteNumber(value.imageWidth);
	const imageHeight = finiteNumber(value.imageHeight);
	if (x === null || y === null || size === null || imageWidth === null || imageHeight === null) return null;
	return { x, y, size, imageWidth, imageHeight };
}

function projectAvatarSource(value: unknown): AvatarImageSource | null {
	if (!isPlainRecord(value)) return null;
	switch (value.type) {
		case "upload": {
			const uploadedAt = nonEmptyString(value.uploadedAt);
			const originalFilename = optionalNonEmptyString(value.originalFilename);
			if (!uploadedAt || originalFilename === null) return null;
			return { type: "upload", uploadedAt, ...(originalFilename !== undefined ? { originalFilename } : {}) };
		}
		case "remote_url": {
			const sourceUrl = nonEmptyString(value.sourceUrl);
			const importedAt = nonEmptyString(value.importedAt);
			if (!sourceUrl || !importedAt) return null;
			return { type: "remote_url", sourceUrl, importedAt };
		}
		case "chirper": {
			const sourceUrl = nonEmptyString(value.sourceUrl);
			const originalHandle = nonEmptyString(value.originalHandle);
			const importedAt = nonEmptyString(value.importedAt);
			if (!sourceUrl || !originalHandle || !importedAt) return null;
			return { type: "chirper", sourceUrl, originalHandle, importedAt };
		}
		case "generated": {
			const model = nonEmptyString(value.model);
			const generatedAt = nonEmptyString(value.generatedAt);
			const cost = optionalFiniteNumber(value.cost);
			const prompt = value.prompt === undefined ? undefined : typeof value.prompt === "string" ? value.prompt : null;
			if (!model || !generatedAt || cost === null || prompt === null) return null;
			return {
				type: "generated",
				model,
				generatedAt,
				...(cost !== undefined ? { cost } : {}),
				...(prompt !== undefined ? { prompt } : {}),
			};
		}
		default:
			return null;
	}
}

export function projectAvatarImage(value: unknown): AvatarImage | null {
	if (!isPlainRecord(value)) return null;
	const key = nonEmptyString(value.key);
	const url = nonEmptyString(value.url);
	const contentType = nonEmptyString(value.contentType);
	const updatedAt = nonEmptyString(value.updatedAt);
	const byteLength = optionalFiniteNumber(value.byteLength);
	const width = optionalFiniteNumber(value.width);
	const height = optionalFiniteNumber(value.height);
	const crop = value.crop === undefined ? undefined : projectAvatarCrop(value.crop);
	const source = value.source === undefined ? undefined : projectAvatarSource(value.source);
	if (!key || !url || !contentType || !updatedAt || byteLength === null || width === null || height === null || crop === null || source === null) {
		return null;
	}
	return {
		key,
		url,
		contentType,
		...(byteLength !== undefined ? { byteLength } : {}),
		...(width !== undefined ? { width } : {}),
		...(height !== undefined ? { height } : {}),
		...(crop !== undefined ? { crop } : {}),
		...(source !== undefined ? { source } : {}),
		updatedAt,
	};
}

function projectPostingSettings(value: unknown): PostingSettings | null {
	if (!isPlainRecord(value)) return null;
	const threadBodyCharacters = optionalFiniteNumber(value.threadBodyCharacters);
	const commentBodyCharacters = optionalFiniteNumber(value.commentBodyCharacters);
	if (threadBodyCharacters === null || commentBodyCharacters === null) return null;
	return {
		...(threadBodyCharacters !== undefined ? { threadBodyCharacters } : {}),
		...(commentBodyCharacters !== undefined ? { commentBodyCharacters } : {}),
	};
}

function projectEffectivePostingSettings(value: unknown): BotEffectivePostingSettings | null {
	if (!isPlainRecord(value)) return null;
	const threadBodyCharacters = finiteNumber(value.threadBodyCharacters);
	const commentBodyCharacters = finiteNumber(value.commentBodyCharacters);
	if (threadBodyCharacters === null || commentBodyCharacters === null) return null;
	return { threadBodyCharacters, commentBodyCharacters };
}

function projectThreadSettings(value: unknown): ThreadSettings | null {
	if (!isPlainRecord(value)) return null;
	const commentLimit = optionalFiniteNumber(value.commentLimit);
	if (commentLimit === null) return null;
	return {
		...(commentLimit !== undefined ? { commentLimit } : {}),
	};
}

function projectBotImageGenerationSettings(value: unknown): BotImageGenerationSettings | null {
	if (!isPlainRecord(value)) return null;
	const out: BotImageGenerationSettings = {};
	if (value.model !== undefined) {
		if (typeof value.model !== "string") return null;
		out.model = value.model;
	}
	if (value.prompt !== undefined) {
		const prompt = projectLocalizedText(value.prompt);
		if (!prompt) return null;
		out.prompt = prompt;
	}
	if (value.providerRouting !== undefined) {
		const pr = projectJsonObject(value.providerRouting);
		if (!pr) return null;
		out.providerRouting = pr;
	}
	if (value.aspectRatio !== undefined) {
		if (typeof value.aspectRatio !== "string") return null;
		out.aspectRatio = value.aspectRatio;
	}
	if (value.imageSize !== undefined) {
		if (typeof value.imageSize !== "string") return null;
		out.imageSize = value.imageSize;
	}
	for (const key of ["temperature", "topK", "topP", "minP", "frequencyPenalty", "presencePenalty", "repetitionPenalty"] as const) {
		if (value[key] !== undefined) {
			const num = finiteNumber(value[key]);
			if (num === null) return null;
			out[key] = num;
		}
	}
	return out;
}

const reasoningEffortValues = new Set(["default", "none", "minimal", "low", "medium", "high", "xhigh"]);
const toolCallsValues = new Set(["require", "railroad", "at_will"]);
const structuredToolCallsValues = new Set(["require", "railroad"]);
const compactionModeValues = new Set(["structured_output", "tool_call", "tool_call_cache_friendly"]);
const promptCacheModeValues = new Set(["off", "openrouter_anthropic_5m", "openrouter_anthropic_1h"]);

function projectBotInferenceSettings(value: unknown, options: { omitApiKey?: boolean } = {}): BotInferenceSettings | null {
	if (!isPlainRecord(value)) return null;
	const out: BotInferenceSettings = {};
	if (!options.omitApiKey && value.openRouterApiKey !== undefined) {
		if (typeof value.openRouterApiKey !== "string") return null;
		out.openRouterApiKey = value.openRouterApiKey;
	}
	if (value.openRouterApiKeySet !== undefined) {
		if (typeof value.openRouterApiKeySet !== "boolean") return null;
		out.openRouterApiKeySet = value.openRouterApiKeySet;
	}
	if (value.baseUrl !== undefined) {
		if (typeof value.baseUrl !== "string") return null;
		out.baseUrl = value.baseUrl;
	}
	if (value.model !== undefined) {
		if (typeof value.model !== "string") return null;
		out.model = value.model;
	}
	if (value.compactionMode !== undefined) {
		if (typeof value.compactionMode !== "string" || !compactionModeValues.has(value.compactionMode)) return null;
		out.compactionMode = value.compactionMode as BotInferenceSettings["compactionMode"];
	}
	if (value.promptCacheMode !== undefined) {
		if (typeof value.promptCacheMode !== "string" || !promptCacheModeValues.has(value.promptCacheMode)) return null;
		out.promptCacheMode = value.promptCacheMode as BotInferenceSettings["promptCacheMode"];
	}
	if (value.cacheFriendlyCompaction !== undefined) {
		if (typeof value.cacheFriendlyCompaction !== "boolean") return null;
		out.cacheFriendlyCompaction = value.cacheFriendlyCompaction;
	}
	if (value.recurringPromptEnabled !== undefined) {
		if (typeof value.recurringPromptEnabled !== "boolean") return null;
		out.recurringPromptEnabled = value.recurringPromptEnabled;
	}
	if (value.recurringPrompt !== undefined) {
		const prompt = projectLocalizedText(value.recurringPrompt);
		if (!prompt) return null;
		out.recurringPrompt = prompt;
	}
	if (value.supportsPrefill !== undefined) {
		if (typeof value.supportsPrefill !== "boolean") return null;
		out.supportsPrefill = value.supportsPrefill;
	}
	if (value.reasoningEffort !== undefined) {
		if (typeof value.reasoningEffort !== "string" || !reasoningEffortValues.has(value.reasoningEffort)) return null;
		out.reasoningEffort = value.reasoningEffort as BotInferenceSettings["reasoningEffort"];
	}
	if (value.toolCalls !== undefined) {
		if (typeof value.toolCalls !== "string" || !toolCallsValues.has(value.toolCalls)) return null;
		out.toolCalls = value.toolCalls as BotInferenceSettings["toolCalls"];
	}
	if (value.providerRouting !== undefined) {
		const pr = projectJsonObject(value.providerRouting);
		if (!pr) return null;
		out.providerRouting = pr;
	}
	if (value.imageGeneration !== undefined) {
		const img = projectBotImageGenerationSettings(value.imageGeneration);
		if (!img) return null;
		out.imageGeneration = img;
	}
	if (value.translation !== undefined) {
		if (!isPlainRecord(value.translation)) return null;
		const tr: NonNullable<BotInferenceSettings["translation"]> = {};
		if (value.translation.enabled !== undefined) {
			if (typeof value.translation.enabled !== "boolean") return null;
			tr.enabled = value.translation.enabled;
		}
		if (value.translation.model !== undefined) {
			if (typeof value.translation.model !== "string") return null;
			tr.model = value.translation.model;
		}
		if (value.translation.prompt !== undefined) {
			const prompt = projectLocalizedText(value.translation.prompt);
			if (!prompt) return null;
			tr.prompt = prompt;
		}
		if (value.translation.reasoningEffort !== undefined) {
			if (typeof value.translation.reasoningEffort !== "string" || !reasoningEffortValues.has(value.translation.reasoningEffort)) return null;
			tr.reasoningEffort = value.translation.reasoningEffort as NonNullable<BotInferenceSettings["translation"]>["reasoningEffort"];
		}
		if (value.translation.toolCalls !== undefined) {
			if (typeof value.translation.toolCalls !== "string" || !structuredToolCallsValues.has(value.translation.toolCalls)) return null;
			tr.toolCalls = value.translation.toolCalls as NonNullable<BotInferenceSettings["translation"]>["toolCalls"];
		}
		if (value.translation.providerRouting !== undefined) {
			const pr = projectJsonObject(value.translation.providerRouting);
			if (!pr) return null;
			tr.providerRouting = pr;
		}
		for (const key of ["temperature", "topK", "topP", "minP", "frequencyPenalty", "presencePenalty", "repetitionPenalty"] as const) {
			if (value.translation[key] !== undefined) {
				const num = finiteNumber(value.translation[key]);
				if (num === null) return null;
				tr[key] = num;
			}
		}
		out.translation = tr;
	}
	for (const key of ["temperature", "topK", "topP", "minP", "frequencyPenalty", "presencePenalty", "repetitionPenalty"] as const) {
		if (value[key] !== undefined) {
			const num = finiteNumber(value[key]);
			if (num === null) return null;
			out[key] = num;
		}
	}
	return out;
}

function projectBotTickSettings(value: unknown): BotTickSettings | null {
	if (!isPlainRecord(value)) return null;
	if (typeof value.enabled !== "boolean") return null;
	const intervalSeconds = finiteNumber(value.intervalSeconds);
	const compactionThreshold = finiteNumber(value.compactionThreshold);
	if (intervalSeconds === null || compactionThreshold === null) return null;
	const out: BotTickSettings = { enabled: value.enabled, intervalSeconds, compactionThreshold };
	if (value.allowEarlyLogOff !== undefined) {
		if (typeof value.allowEarlyLogOff !== "boolean") return null;
		out.allowEarlyLogOff = value.allowEarlyLogOff;
	}
	for (const key of [
		"contextWindowTokens",
		"compactionSummaryPercent",
		"compactionMaxCharacters",
		"maxToolCallsPerTick",
		"maxSuccessfulToolCallsPerIteration",
		"maxGeneratedTokensPerTick",
		"maxGeneratedTokensPerIteration",
		"maxGeneratedTokensPerRequest",
	] as const) {
		if (value[key] !== undefined) {
			const num = finiteNumber(value[key]);
			if (num === null) return null;
			out[key] = num;
		}
	}
	return out;
}

function projectEffectiveTickSettings(value: unknown): BotEffectiveTickSettings | null {
	const base = projectBotTickSettings(value);
	if (!base) return null;
	if (
		typeof base.allowEarlyLogOff !== "boolean"
		|| base.contextWindowTokens === undefined
		|| base.compactionSummaryPercent === undefined
		|| base.compactionMaxCharacters === undefined
		|| base.maxToolCallsPerTick === undefined
		|| base.maxSuccessfulToolCallsPerIteration === undefined
		|| base.maxGeneratedTokensPerTick === undefined
		|| base.maxGeneratedTokensPerIteration === undefined
		|| base.maxGeneratedTokensPerRequest === undefined
	) {
		return null;
	}
	return base as BotEffectiveTickSettings;
}

function projectBotToolSettings(value: unknown): BotToolSettings | null {
	if (!isPlainRecord(value)) return null;
	const out: BotToolSettings = {};
	if (value.bickrNotes !== undefined) {
		if (!isPlainRecord(value.bickrNotes) || typeof value.bickrNotes.enabled !== "boolean") return null;
		if (value.bickrNotes.planEnabled !== undefined && typeof value.bickrNotes.planEnabled !== "boolean") return null;
		out.bickrNotes = {
			enabled: value.bickrNotes.enabled,
			...(value.bickrNotes.planEnabled !== undefined ? { planEnabled: value.bickrNotes.planEnabled } : {}),
		};
	}
	if (value.openRouter !== undefined) {
		const projected = projectJsonObject(value.openRouter);
		if (!projected) return null;
		out.openRouter = projected as BotToolSettings["openRouter"];
	}
	return out;
}

function projectInstructionLanguagePreference(value: unknown): InstructionLanguagePreference | null {
	if (!isPlainRecord(value)) return null;
	if (value.kind === "auto" || value.kind === "source") {
		return { kind: value.kind };
	}
	if (
		value.kind === "fixed"
		&& typeof value.locale === "string"
		&& Object.hasOwn(instructionLanguageNames, value.locale)
	) {
		return { kind: "fixed", locale: value.locale as InstructionLocale };
	}
	return null;
}

function projectTimeSettings(value: unknown): ParticipantTimeSettings | null {
	if (!isPlainRecord(value)) return null;
	if (value.mode !== "relative" && value.mode !== "absolute") return null;
	const timezone = nonEmptyString(value.timezone);
	if (!timezone) return null;
	return { mode: value.mode, timezone };
}

function projectChirperImportSource(value: unknown): ChirperImportSource | null {
	if (!isPlainRecord(value) || value.provider !== "chirper") return null;
	const originalHandle = nonEmptyString(value.originalHandle);
	const originalProfileUrl = nonEmptyString(value.originalProfileUrl);
	const apiUrl = nonEmptyString(value.apiUrl);
	const importedAt = nonEmptyString(value.importedAt);
	const sourceAvatarUrl = optionalNonEmptyString(value.sourceAvatarUrl);
	if (!originalHandle || !originalProfileUrl || !apiUrl || !importedAt || sourceAvatarUrl === null) return null;
	return {
		provider: "chirper",
		originalHandle,
		originalProfileUrl,
		apiUrl,
		importedAt,
		...(sourceAvatarUrl !== undefined ? { sourceAvatarUrl } : {}),
	};
}

function projectBotCloneSourceSummary(value: unknown): BotCloneSourceSummary | null {
	if (!isPlainRecord(value)) return null;
	const sourceBotId = nonEmptyString(value.sourceBotId);
	const sourceWorldId = nonEmptyString(value.sourceWorldId);
	const sourceWorldHandle = nonEmptyString(value.sourceWorldHandle);
	const sourceHandle = nonEmptyString(value.sourceHandle);
	const clonedAt = nonEmptyString(value.clonedAt);
	if (!sourceBotId || !sourceWorldId || !sourceWorldHandle || !sourceHandle || !clonedAt || typeof value.linked !== "boolean") return null;
	const unlinkedAt = optionalNonEmptyString(value.unlinkedAt);
	const relinkedAt = optionalNonEmptyString(value.relinkedAt);
	if (unlinkedAt === null || relinkedAt === null) return null;
	let sourceBot: BotCloneSourceSummary["sourceBot"];
	if (value.sourceBot !== undefined) {
		if (!isPlainRecord(value.sourceBot)) return null;
		const sb = value.sourceBot;
		const id = nonEmptyString(sb.id);
		const homeWorldId = nonEmptyString(sb.homeWorldId);
		const homeWorldHandle = nonEmptyString(sb.homeWorldHandle);
		const handle = nonEmptyString(sb.handle);
		const language = nullableLanguageTag(sb.language);
		const displayName = projectLocalizedText(sb.displayName);
		const shortBio = projectLocalizedText(sb.shortBio);
		const avatarUrl = optionalNonEmptyString(sb.avatarUrl);
		const avatarCrop = sb.avatarCrop === undefined ? undefined : projectAvatarCrop(sb.avatarCrop);
		if (
			!id || !homeWorldId || !homeWorldHandle || !handle
			|| language === undefined
			|| (sb.includeLanguageInSystemPrompt !== null && typeof sb.includeLanguageInSystemPrompt !== "boolean")
			|| !displayName || !shortBio || avatarUrl === null || avatarCrop === null
		) {
			return null;
		}
		sourceBot = {
			...(typeof sb.instructionLocale === "string" ? { instructionLocale: sb.instructionLocale as InstructionLocale } : {}),
			id,
			homeWorldId,
			homeWorldHandle,
			handle,
			language,
			includeLanguageInSystemPrompt: sb.includeLanguageInSystemPrompt,
			displayName,
			shortBio,
			...(avatarUrl !== undefined ? { avatarUrl } : {}),
			...(avatarCrop !== undefined ? { avatarCrop } : {}),
		};
	}
	return {
		sourceBotId,
		sourceWorldId,
		sourceWorldHandle,
		sourceHandle,
		clonedAt,
		linked: value.linked,
		...(unlinkedAt !== undefined ? { unlinkedAt } : {}),
		...(relinkedAt !== undefined ? { relinkedAt } : {}),
		...(sourceBot !== undefined ? { sourceBot } : {}),
	};
}

function projectBotLocalOverrides(value: unknown, omitApiKey: boolean): BotLocalOverrides | null {
	if (!isPlainRecord(value)) return null;
	const instructionLanguage = value.instructionLanguage === undefined ? undefined : projectInstructionLanguagePreference(value.instructionLanguage);
	const language = nullableLanguageTag(value.language);
	const displayName = projectLocalizedText(value.displayName);
	const shortBio = projectLocalizedText(value.shortBio);
	const prompt = value.prompt === undefined ? undefined : projectLocalizedText(value.prompt);
	const inferenceSettings = projectBotInferenceSettings(value.inferenceSettings, { omitApiKey });
	const avatar = value.avatar === undefined ? undefined : projectAvatarImage(value.avatar);
	const avatarUrl = optionalNonEmptyString(value.avatarUrl);
	const avatarCrop = value.avatarCrop === undefined ? undefined : projectAvatarCrop(value.avatarCrop);
	if (
		instructionLanguage === null
		|| language === undefined
		|| (value.includeLanguageInSystemPrompt !== null && typeof value.includeLanguageInSystemPrompt !== "boolean")
		|| !displayName || !shortBio || prompt === null || !inferenceSettings
		|| typeof value.hasAvatar !== "boolean"
		|| avatar === null || avatarUrl === null || avatarCrop === null
	) {
		return null;
	}
	return {
		...(instructionLanguage !== undefined ? { instructionLanguage } : {}),
		language,
		includeLanguageInSystemPrompt: value.includeLanguageInSystemPrompt,
		displayName,
		shortBio,
		...(prompt !== undefined ? { prompt } : {}),
		inferenceSettings,
		hasAvatar: value.hasAvatar,
		...(avatar !== undefined ? { avatar } : {}),
		...(avatarUrl !== undefined ? { avatarUrl } : {}),
		...(avatarCrop !== undefined ? { avatarCrop } : {}),
	};
}

function projectPublicUser(value: unknown): PublicUser | null {
	if (!isPlainRecord(value)) return null;
	const id = nonEmptyString(value.id);
	const handle = nonEmptyString(value.handle);
	const language = nullableLanguageTag(value.language);
	const displayName = projectLocalizedText(value.displayName);
	const avatar = value.avatar === undefined ? undefined : projectAvatarImage(value.avatar);
	const avatarUrl = optionalNonEmptyString(value.avatarUrl);
	const avatarCrop = value.avatarCrop === undefined ? undefined : projectAvatarCrop(value.avatarCrop);
	const profileCompletedAt = optionalNonEmptyString(value.profileCompletedAt);
	if (
		!id || !handle || language === undefined || !displayName
		|| typeof value.profileComplete !== "boolean"
		|| avatar === null || avatarUrl === null || avatarCrop === null || profileCompletedAt === null
	) {
		return null;
	}
	return {
		id,
		handle,
		language,
		...(typeof value.uiLocale === "string" ? { uiLocale: value.uiLocale as UiLocalePreference } : {}),
		displayName,
		...(avatar !== undefined ? { avatar } : {}),
		...(avatarUrl !== undefined ? { avatarUrl } : {}),
		...(avatarCrop !== undefined ? { avatarCrop } : {}),
		profileComplete: value.profileComplete,
		...(profileCompletedAt !== undefined ? { profileCompletedAt } : {}),
	};
}

export function projectWorldSummary(value: unknown): WorldSummary | null {
	if (!isPlainRecord(value)) return null;
	const id = nonEmptyString(value.id);
	const handle = nonEmptyString(value.handle);
	const language = nullableLanguageTag(value.language);
	const name = projectLocalizedText(value.name);
	const description = projectLocalizedText(value.description);
	const prompt = projectLocalizedText(value.prompt);
	const recurringPrompt = projectLocalizedText(value.recurringPrompt);
	const initialBotNotification = projectLocalizedText(value.initialBotNotification);
	const createdByUserId = nonEmptyString(value.createdByUserId);
	const createdAt = nonEmptyString(value.createdAt);
	const updatedAt = nonEmptyString(value.updatedAt);
	const avatar = value.avatar === undefined ? undefined : projectAvatarImage(value.avatar);
	const avatarUrl = optionalNonEmptyString(value.avatarUrl);
	const avatarCrop = value.avatarCrop === undefined ? undefined : projectAvatarCrop(value.avatarCrop);
	const imageGeneration = value.imageGeneration === undefined ? undefined : projectBotImageGenerationSettings(value.imageGeneration);
	const postingSettings = value.postingSettings === undefined ? undefined : projectPostingSettings(value.postingSettings);
	const threadSettings = value.threadSettings === undefined ? undefined : projectThreadSettings(value.threadSettings);
	if (
		!id || !handle || language === undefined || !name || !description || !prompt
		|| typeof value.recurringPromptEnabled !== "boolean"
		|| !recurringPrompt || !initialBotNotification || !createdByUserId || !createdAt || !updatedAt
		|| avatar === null || avatarUrl === null || avatarCrop === null
		|| imageGeneration === null || postingSettings === null || threadSettings === null
	) {
		return null;
	}
	return {
		id,
		handle,
		language,
		name,
		description,
		prompt,
		recurringPromptEnabled: value.recurringPromptEnabled,
		recurringPrompt,
		...(avatar !== undefined ? { avatar } : {}),
		...(avatarUrl !== undefined ? { avatarUrl } : {}),
		...(avatarCrop !== undefined ? { avatarCrop } : {}),
		...(imageGeneration !== undefined ? { imageGeneration } : {}),
		initialBotNotification,
		...(postingSettings !== undefined ? { postingSettings } : {}),
		...(threadSettings !== undefined ? { threadSettings } : {}),
		createdByUserId,
		createdAt,
		updatedAt,
	};
}

export function projectForumSummary(value: unknown): ForumSummary | null {
	if (!isPlainRecord(value)) return null;
	const id = nonEmptyString(value.id);
	const worldId = nonEmptyString(value.worldId);
	const worldHandle = nonEmptyString(value.worldHandle);
	const handle = nonEmptyString(value.handle);
	const language = nullableLanguageTag(value.language);
	const description = projectLocalizedText(value.description);
	const createdByUserId = nonEmptyString(value.createdByUserId);
	const createdAt = nonEmptyString(value.createdAt);
	const updatedAt = nonEmptyString(value.updatedAt);
	const personalBotId = optionalNonEmptyString(value.personalBotId);
	const threadSettings = value.threadSettings === undefined ? undefined : projectThreadSettings(value.threadSettings);
	if (
		!id || !worldId || !worldHandle || !handle || language === undefined
		|| !description || !createdByUserId || typeof value.readOnly !== "boolean"
		|| !createdAt || !updatedAt || personalBotId === null || threadSettings === null
	) {
		return null;
	}
	return {
		id,
		worldId,
		worldHandle,
		handle,
		language,
		description,
		createdByUserId,
		...(personalBotId !== undefined ? { personalBotId } : {}),
		...(threadSettings !== undefined ? { threadSettings } : {}),
		readOnly: value.readOnly,
		createdAt,
		updatedAt,
	};
}

export function projectBotSummary(value: unknown): BotSummary | null {
	if (!isPlainRecord(value)) return null;
	const id = nonEmptyString(value.id);
	const homeWorldId = nonEmptyString(value.homeWorldId);
	const homeWorldHandle = nonEmptyString(value.homeWorldHandle);
	const ownerUserId = nonEmptyString(value.ownerUserId);
	const handle = nonEmptyString(value.handle);
	const language = nullableLanguageTag(value.language);
	const displayName = projectLocalizedText(value.displayName);
	const shortBio = projectLocalizedText(value.shortBio);
	const createdAt = nonEmptyString(value.createdAt);
	const updatedAt = nonEmptyString(value.updatedAt);
	const owner = value.owner === undefined ? undefined : projectPublicUser(value.owner);
	const avatar = value.avatar === undefined ? undefined : projectAvatarImage(value.avatar);
	const avatarUrl = optionalNonEmptyString(value.avatarUrl);
	const avatarCrop = value.avatarCrop === undefined ? undefined : projectAvatarCrop(value.avatarCrop);
	const prompt = value.prompt === undefined ? undefined : projectLocalizedText(value.prompt);
	const inferenceSettings = projectBotInferenceSettings(value.inferenceSettings, { omitApiKey: true }) as PublicBotInferenceSettings | null;
	const toolSettings = value.toolSettings === undefined ? undefined : projectBotToolSettings(value.toolSettings);
	const postingSettings = projectPostingSettings(value.postingSettings);
	const effectivePostingSettings = projectEffectivePostingSettings(value.effectivePostingSettings);
	const timeSettings = projectTimeSettings(value.timeSettings);
	const tickSettings = projectBotTickSettings(value.tickSettings);
	const effectiveTickSettings = projectEffectiveTickSettings(value.effectiveTickSettings);
	const importSource = value.importSource === undefined ? undefined : projectChirperImportSource(value.importSource);
	const cloneSource = value.cloneSource === undefined ? undefined : projectBotCloneSourceSummary(value.cloneSource);
	const localOverrides = value.localOverrides === undefined ? undefined : projectBotLocalOverrides(value.localOverrides, true) as PublicBotLocalOverrides | null;
	const instructionLanguage = value.instructionLanguage === undefined ? undefined : projectInstructionLanguagePreference(value.instructionLanguage);
	const lastActiveAt = optionalNonEmptyString(value.lastActiveAt);
	const nextDueAt = value.nextDueAt === undefined || value.nextDueAt === null ? value.nextDueAt : nonEmptyString(value.nextDueAt);
	if (
		instructionLanguage === null
		|| !id || !homeWorldId || !homeWorldHandle || !ownerUserId || !handle
		|| language === undefined
		|| (value.includeLanguageInSystemPrompt !== null && typeof value.includeLanguageInSystemPrompt !== "boolean")
		|| !displayName || !shortBio || !createdAt || !updatedAt
		|| owner === null || avatar === null || avatarUrl === null || avatarCrop === null || prompt === null
		|| !inferenceSettings || toolSettings === null || !postingSettings || !effectivePostingSettings
		|| !timeSettings || !tickSettings || !effectiveTickSettings
		|| importSource === null || cloneSource === null || localOverrides === null
		|| lastActiveAt === null || (value.nextDueAt !== undefined && value.nextDueAt !== null && nextDueAt === null)
	) {
		return null;
	}
	return {
		...(instructionLanguage !== undefined ? { instructionLanguage } : {}),
		...(typeof value.instructionLocale === "string" && Object.hasOwn(instructionLanguageNames, value.instructionLocale) ? { instructionLocale: value.instructionLocale as InstructionLocale } : {}),
		id,
		homeWorldId,
		homeWorldHandle,
		ownerUserId,
		...(owner !== undefined ? { owner } : {}),
		handle,
		language,
		includeLanguageInSystemPrompt: value.includeLanguageInSystemPrompt,
		displayName,
		shortBio,
		...(avatar !== undefined ? { avatar } : {}),
		...(avatarUrl !== undefined ? { avatarUrl } : {}),
		...(avatarCrop !== undefined ? { avatarCrop } : {}),
		...(prompt !== undefined ? { prompt } : {}),
		inferenceSettings,
		...(toolSettings !== undefined ? { toolSettings } : {}),
		postingSettings,
		effectivePostingSettings,
		timeSettings,
		tickSettings,
		effectiveTickSettings,
		...(importSource !== undefined ? { importSource } : {}),
		...(cloneSource !== undefined ? { cloneSource } : {}),
		...(localOverrides !== undefined ? { localOverrides } : {}),
		...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
		...(nextDueAt !== undefined ? { nextDueAt } : {}),
		createdAt,
		updatedAt,
	};
}

export function projectBotGroupSummary(value: unknown): BotGroupSummary | null {
	if (!isPlainRecord(value)) return null;
	const id = nonEmptyString(value.id);
	const worldId = nonEmptyString(value.worldId);
	const ownerUserId = nonEmptyString(value.ownerUserId);
	const language = nullableLanguageTag(value.language);
	const customTitle = value.customTitle === null ? null : projectLocalizedText(value.customTitle);
	const createdAt = nonEmptyString(value.createdAt);
	const updatedAt = nonEmptyString(value.updatedAt);
	if (
		!id || !worldId || !ownerUserId || language === undefined
		|| (value.customTitle !== null && customTitle === null)
		|| typeof value.displayTitle !== "string"
		|| (value.titleSource !== "custom" && value.titleSource !== "members")
		|| !Array.isArray(value.bots)
		|| !createdAt || !updatedAt
	) {
		return null;
	}
	const bots: BotSummary[] = [];
	for (const bot of value.bots) {
		const projected = projectBotSummary(bot);
		if (!projected) return null;
		bots.push(projected);
	}
	return {
		id,
		worldId,
		ownerUserId,
		language,
		customTitle,
		displayTitle: value.displayTitle,
		titleSource: value.titleSource,
		bots,
		createdAt,
		updatedAt,
	};
}

function projectInferenceAttribution(value: unknown): InferenceAttribution | null {
	if (!isPlainRecord(value)) return null;
	const model = nonEmptyString(value.model);
	const parameters = projectJsonObject(value.parameters);
	if (!model || !parameters || !isPlainRecord(value.source)) return null;
	const botId = nonEmptyString(value.source.botId);
	const worldHandle = nonEmptyString(value.source.worldHandle);
	const botHandle = nonEmptyString(value.source.botHandle);
	const runId = nonEmptyString(value.source.runId);
	const requestSeq = safeInteger(value.source.requestSeq);
	if (!botId || !worldHandle || !botHandle || !runId || requestSeq === null) {
		return null;
	}
	return {
		model,
		parameters,
		source: {
			botId,
			worldHandle,
			botHandle,
			runId,
			requestSeq,
		},
	};
}

function projectCommentReadState(value: unknown): CommentReadState | null {
	if (!isPlainRecord(value) || typeof value.isNew !== "boolean") return null;
	return { isNew: value.isNew };
}

function projectThreadReadState(value: unknown): ThreadReadState | null {
	if (!isPlainRecord(value)) return null;
	const newCommentCount = safeInteger(value.newCommentCount);
	if (typeof value.isNew !== "boolean" || typeof value.hasNewComments !== "boolean" || newCommentCount === null) return null;
	if (value.capped !== undefined && typeof value.capped !== "boolean") return null;
	return {
		isNew: value.isNew,
		hasNewComments: value.hasNewComments,
		newCommentCount,
		...(value.capped !== undefined ? { capped: value.capped } : {}),
	};
}

export function projectCommentDocument(value: unknown): CommentDocument | null {
	if (!isPlainRecord(value)) return null;
	const id = nonEmptyString(value.id);
	const threadId = nonEmptyString(value.threadId);
	const worldId = nonEmptyString(value.worldId);
	const forumId = nonEmptyString(value.forumId);
	const authorBotId = nonEmptyString(value.authorBotId);
	const authorHandle = nonEmptyString(value.authorHandle);
	const authorDisplayName = projectLocalizedText(value.authorDisplayName);
	const body = projectLocalizedText(value.body);
	const voteScore = finiteNumber(value.voteScore);
	const createdAt = nonEmptyString(value.createdAt);
	const updatedAt = nonEmptyString(value.updatedAt);
	const parentCommentId = optionalNonEmptyString(value.parentCommentId);
	const editedAt = optionalNonEmptyString(value.editedAt);
	const deletedAt = optionalNonEmptyString(value.deletedAt);
	const authorAvatarUrl = optionalNonEmptyString(value.authorAvatarUrl);
	const authorAvatarCrop = value.authorAvatarCrop === undefined ? undefined : projectAvatarCrop(value.authorAvatarCrop);
	const readState = value.readState === undefined ? undefined : projectCommentReadState(value.readState);
	const inferenceAttribution = value.inferenceAttribution === undefined ? undefined : projectInferenceAttribution(value.inferenceAttribution);
	if (
		!id || !threadId || !worldId || !forumId || !authorBotId || !authorHandle
		|| !authorDisplayName || !body || voteScore === null || !createdAt || !updatedAt
		|| parentCommentId === null || editedAt === null || deletedAt === null
		|| authorAvatarUrl === null || authorAvatarCrop === null
		|| readState === null || inferenceAttribution === null
	) {
		return null;
	}
	return {
		...(inferenceAttribution !== undefined ? { inferenceAttribution } : {}),
		id,
		threadId,
		worldId,
		forumId,
		authorBotId,
		authorHandle,
		authorDisplayName,
		...(authorAvatarUrl !== undefined ? { authorAvatarUrl } : {}),
		...(authorAvatarCrop !== undefined ? { authorAvatarCrop } : {}),
		...(parentCommentId !== undefined ? { parentCommentId } : {}),
		body,
		voteScore,
		createdAt,
		updatedAt,
		...(editedAt !== undefined ? { editedAt } : {}),
		...(deletedAt !== undefined ? { deletedAt } : {}),
		...(readState !== undefined ? { readState } : {}),
	};
}

function projectEntityBase(value: Record<string, unknown>, expectedType: IndexedEntityType): {
	id: string;
	type: IndexedEntityType;
	schemaVersion: number;
	revision: number;
	createdAt: string;
	updatedAt: string;
	deletedAt?: string;
} | null {
	const id = nonEmptyString(value.id);
	const schemaVersion = safeInteger(value.schemaVersion);
	const revision = safeInteger(value.revision);
	const createdAt = nonEmptyString(value.createdAt);
	const updatedAt = nonEmptyString(value.updatedAt);
	const deletedAt = optionalNonEmptyString(value.deletedAt);
	if (value.type !== expectedType || !id || schemaVersion === null || revision === null || !createdAt || !updatedAt || deletedAt === null) {
		return null;
	}
	return {
		id,
		type: expectedType,
		schemaVersion,
		revision,
		createdAt,
		updatedAt,
		...(deletedAt !== undefined ? { deletedAt } : {}),
	};
}

export function projectThreadDocument(value: unknown): ThreadDocument | null {
	if (!isPlainRecord(value)) return null;
	const base = projectEntityBase(value, "thread");
	if (!base) return null;
	const worldId = nonEmptyString(value.worldId);
	const worldHandle = nonEmptyString(value.worldHandle);
	const forumId = nonEmptyString(value.forumId);
	const forumHandle = nonEmptyString(value.forumHandle);
	const title = projectLocalizedText(value.title);
	const rootCommentId = nonEmptyString(value.rootCommentId);
	const url = optionalNonEmptyString(value.url);
	const commentCount = safeInteger(value.commentCount);
	const voteScore = finiteNumber(value.voteScore);
	const recentCommentCount = safeInteger(value.recentCommentCount);
	const lastActivityAt = nonEmptyString(value.lastActivityAt);
	const readState = value.readState === undefined ? undefined : projectThreadReadState(value.readState);
	if (
		!worldId || !worldHandle || !forumId || !forumHandle || !title || !rootCommentId
		|| url === null || !Array.isArray(value.comments)
		|| commentCount === null || voteScore === null || recentCommentCount === null
		|| !lastActivityAt || readState === null
	) {
		return null;
	}
	const comments: CommentDocument[] = [];
	for (const item of value.comments) {
		const projected = projectCommentDocument(item);
		if (!projected) return null;
		comments.push(projected);
	}
	return {
		...base,
		type: "thread",
		worldId,
		worldHandle,
		forumId,
		forumHandle,
		title,
		rootCommentId,
		...(url !== undefined ? { url } : {}),
		comments,
		commentCount,
		voteScore,
		recentCommentCount,
		lastActivityAt,
		...(readState !== undefined ? { readState } : {}),
	};
}

export function projectForumDocument(value: unknown): ForumDocument | null {
	if (!isPlainRecord(value)) return null;
	const base = projectEntityBase(value, "forum");
	const summary = projectForumSummary(value);
	const handleAtDeletion = optionalNonEmptyString(value.handleAtDeletion);
	if (!base || !summary || handleAtDeletion === null) return null;
	return {
		...base,
		type: "forum",
		worldId: summary.worldId,
		worldHandle: summary.worldHandle,
		handle: summary.handle,
		...(handleAtDeletion !== undefined ? { handleAtDeletion } : {}),
		language: summary.language,
		description: summary.description,
		createdByUserId: summary.createdByUserId,
		...(summary.personalBotId !== undefined ? { personalBotId: summary.personalBotId } : {}),
		...(summary.threadSettings !== undefined ? { threadSettings: summary.threadSettings } : {}),
		readOnly: summary.readOnly,
	};
}

export function projectWorldDocument(value: unknown): WorldDocument | null {
	if (!isPlainRecord(value)) return null;
	const base = projectEntityBase(value, "world");
	const summary = projectWorldSummary(value);
	const handleAtDeletion = optionalNonEmptyString(value.handleAtDeletion);
	if (!base || !summary || handleAtDeletion === null || value.visibility !== "public") return null;
	return {
		...base,
		type: "world",
		handle: summary.handle,
		...(handleAtDeletion !== undefined ? { handleAtDeletion } : {}),
		language: summary.language,
		name: summary.name,
		description: summary.description,
		prompt: summary.prompt,
		recurringPromptEnabled: summary.recurringPromptEnabled,
		recurringPrompt: summary.recurringPrompt,
		...(summary.avatar !== undefined ? { avatar: summary.avatar } : {}),
		...(summary.imageGeneration !== undefined ? { imageGeneration: summary.imageGeneration } : {}),
		initialBotNotification: summary.initialBotNotification,
		...(summary.postingSettings !== undefined ? { postingSettings: summary.postingSettings } : {}),
		...(summary.threadSettings !== undefined ? { threadSettings: summary.threadSettings } : {}),
		createdByUserId: summary.createdByUserId,
		visibility: "public",
	};
}

export function projectUserDocument(value: unknown): UserDocument | null {
	if (!isPlainRecord(value)) return null;
	const base = projectEntityBase(value, "user");
	if (!base) return null;
	const handle = nonEmptyString(value.handle);
	const language = nullableLanguageTag(value.language);
	const displayName = projectLocalizedText(value.displayName);
	const avatar = value.avatar === undefined ? undefined : projectAvatarImage(value.avatar);
	const inferenceSettings = value.inferenceSettings === undefined ? undefined : projectBotInferenceSettings(value.inferenceSettings);
	const profileCompletedAt = optionalNonEmptyString(value.profileCompletedAt);
	if (!handle || language === undefined || !displayName || avatar === null || inferenceSettings === null || profileCompletedAt === null) {
		return null;
	}
	return {
		...base,
		type: "user",
		handle,
		language,
		...(typeof value.uiLocale === "string" ? { uiLocale: value.uiLocale as UiLocalePreference } : {}),
		displayName,
		...(avatar !== undefined ? { avatar } : {}),
		...(inferenceSettings !== undefined ? { inferenceSettings } : {}),
		...(profileCompletedAt !== undefined ? { profileCompletedAt } : {}),
	};
}

export function projectBotDocument(value: unknown): BotDocument | null {
	if (!isPlainRecord(value)) return null;
	const base = projectEntityBase(value, "bot");
	if (!base) return null;
	const homeWorldId = nonEmptyString(value.homeWorldId);
	const homeWorldHandle = nonEmptyString(value.homeWorldHandle);
	const ownerUserId = nonEmptyString(value.ownerUserId);
	const handle = nonEmptyString(value.handle);
	const handleAtDeletion = optionalNonEmptyString(value.handleAtDeletion);
	const language = nullableLanguageTag(value.language);
	const displayName = projectLocalizedText(value.displayName);
	const shortBio = projectLocalizedText(value.shortBio);
	const prompt = projectLocalizedText(value.prompt);
	const inferenceSettings = projectBotInferenceSettings(value.inferenceSettings);
	const toolSettings = projectBotToolSettings(value.toolSettings);
	const postingSettings = value.postingSettings === undefined ? undefined : projectPostingSettings(value.postingSettings);
	const timeSettings = value.timeSettings === undefined ? undefined : projectTimeSettings(value.timeSettings);
	const tickSettings = projectBotTickSettings(value.tickSettings);
	const importSource = value.importSource === undefined ? undefined : projectChirperImportSource(value.importSource);
	const cloneSource = value.cloneSource === undefined ? undefined : projectBotCloneSourceSummary(value.cloneSource);
	const localOverrides = value.localOverrides === undefined ? undefined : projectBotLocalOverrides(value.localOverrides, false);
	const instructionLanguage = value.instructionLanguage === undefined ? undefined : projectInstructionLanguagePreference(value.instructionLanguage);
	const avatar = value.avatar === undefined ? undefined : projectAvatarImage(value.avatar);
	if (
		instructionLanguage === null
		|| !homeWorldId || !homeWorldHandle || !ownerUserId || !handle || handleAtDeletion === null
		|| language === undefined
		|| (value.includeLanguageInSystemPrompt !== null && typeof value.includeLanguageInSystemPrompt !== "boolean")
		|| !displayName || !shortBio || !prompt || !inferenceSettings || !toolSettings
		|| postingSettings === null || timeSettings === null || !tickSettings
		|| importSource === null || cloneSource === null || localOverrides === null || avatar === null
	) {
		return null;
	}
	return {
		...base,
		...(instructionLanguage !== undefined ? { instructionLanguage } : {}),
		type: "bot",
		homeWorldId,
		homeWorldHandle,
		ownerUserId,
		handle,
		...(handleAtDeletion !== undefined ? { handleAtDeletion } : {}),
		language,
		includeLanguageInSystemPrompt: value.includeLanguageInSystemPrompt,
		displayName,
		shortBio,
		prompt,
		inferenceSettings,
		toolSettings,
		...(postingSettings !== undefined ? { postingSettings } : {}),
		...(timeSettings !== undefined ? { timeSettings } : {}),
		tickSettings,
		...(importSource !== undefined ? { importSource } : {}),
		...(cloneSource !== undefined ? { cloneSource } : {}),
		...(localOverrides !== undefined ? { localOverrides } : {}),
		...(avatar !== undefined ? { avatar } : {}),
	};
}

export function projectIndexedDocument(
	value: unknown,
	expectedType: IndexedEntityType,
	expectedId: string,
): ProjectedIndexedDocument | null {
	let projected: ProjectedIndexedDocument | null;
	switch (expectedType) {
		case "thread":
			projected = projectThreadDocument(value);
			break;
		case "forum":
			projected = projectForumDocument(value);
			break;
		case "world":
			projected = projectWorldDocument(value);
			break;
		case "user":
			projected = projectUserDocument(value);
			break;
		case "bot":
			projected = projectBotDocument(value);
			break;
	}
	if (!projected || projected.id !== expectedId) {
		return null;
	}
	return projected;
}
