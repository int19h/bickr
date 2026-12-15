import { tryProjectInferenceAttribution, tryProjectPublicInferenceAttribution } from "./inference-attribution";
import { instructionLanguageNames, type InstructionLanguagePreference, type InstructionLocale } from "./instruction-language";
import type { IndexedEntityType } from "./index-versions";
import {
	localizedTextFromStored,
	publicParticipantSummary,
	schemaVersion as currentSchemaVersion,
	type AvatarCrop,
	type AvatarImage,
	type AvatarImageSource,
	type BotCloneSourceSummary,
	type BotDocument,
	type BotEffectivePostingSettings,
	type BotEffectiveTickSettings,
	type BotGroupSummary,
	type BotImageGenerationSettings,
	type BotInferenceSettings,
	type BotLocalOverrides,
	type BotSummary,
	type BotTickSettings,
	type BotToolSettings,
	type ChirperImportSource,
	type CommentDocument,
	type CommentReadState,
	type ForumDocument,
	type ForumSummary,
	type JsonObject,
	type LanguageTag,
	type LocalizedText,
	type OpenRouterSearchContextSize,
	type OpenRouterServerToolSettings,
	type OpenRouterWebFetchEngine,
	type OpenRouterWebFetchToolSettings,
	type OpenRouterWebSearchEngine,
	type OpenRouterWebSearchToolSettings,
	type OpenRouterWebSearchUserLocation,
	type ParticipantTimeSettings,
	type PostingSettings,
	type PublicBotInferenceSettings,
	type PublicBotLocalOverrides,
	type PublicBotSummary,
	type PublicParticipantCloneSource,
	type PublicParticipantImportSource,
	type PublicParticipantOwner,
	type PublicParticipantTickSettings,
	type PublicUser,
	type ThreadDocument,
	type ThreadReadState,
	type ThreadSettings,
	type UiLocalePreference,
	type UserDocument,
	type WorldDocument,
	type WorldSummary,
} from "./model";
import {
	normalizeBotDefaults,
	normalizeForumDefaults,
	normalizeUserDefaults,
	normalizeWorldDefaults,
} from "./repository";
import { normalizeThreadDefaults } from "./social";
import { parseProviderRouting } from "./validation";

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

// Stable identifiers are always nonblank; non-identifier strings (such as
// uploaded avatar filenames) follow their own writer contracts via nonEmptyString.
function nonBlankId(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function optionalNonBlankId(value: unknown): string | undefined | null {
	if (value === undefined) return undefined;
	return nonBlankId(value);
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

function isStoredLocalizedTextInput(value: unknown): boolean {
	if (typeof value === "string") return true;
	return isPlainRecord(value)
		&& typeof value.text === "string"
		&& (value.lang === undefined || value.lang === null || typeof value.lang === "string");
}

function projectProviderRouting(value: unknown): JsonObject | null {
	try {
		return parseProviderRouting(value);
	} catch {
		return null;
	}
}

function projectStringArray(value: unknown): string[] | null {
	if (!Array.isArray(value)) return null;
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") return null;
		out.push(item);
	}
	return out;
}

export function projectLocalizedText(
	value: unknown,
	fallbackLang: LanguageTag | null = null,
): LocalizedText | null {
	if (!isPlainRecord(value)) return null;
	if (typeof value.text !== "string") return null;
	if (value.lang !== undefined && value.lang !== null && typeof value.lang !== "string") {
		return null;
	}
	return localizedTextFromStored(value, fallbackLang);
}

function projectResolvedLocalizedText(value: unknown): LocalizedText | null {
	if (!isPlainRecord(value) || typeof value.text !== "string") return null;
	const lang = nullableLanguageTag(value.lang);
	return lang === undefined ? null : { text: value.text, lang };
}

function projectStoredLocalizedText(
	value: unknown,
	fallbackLang: LanguageTag | null,
): LocalizedText | null {
	if (!isStoredLocalizedTextInput(value)) {
		return null;
	}
	return localizedTextFromStored(value, fallbackLang);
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

function projectBotImageGenerationSettings(
	value: unknown,
	options: { allowLegacyText?: boolean; fallbackLang?: LanguageTag | null } = {},
): BotImageGenerationSettings | null {
	if (!isPlainRecord(value)) return null;
	const out: BotImageGenerationSettings = {};
	if (value.model !== undefined) {
		if (typeof value.model !== "string") return null;
		out.model = value.model;
	}
	if (value.prompt !== undefined) {
		const prompt = options.allowLegacyText
			? projectStoredLocalizedText(value.prompt, options.fallbackLang ?? null)
			: projectLocalizedText(value.prompt);
		if (!prompt) return null;
		out.prompt = prompt;
	}
	if (value.providerRouting !== undefined) {
		const pr = projectProviderRouting(value.providerRouting);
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

function projectBotInferenceSettings(
	value: unknown,
	options: { omitApiKey?: boolean; allowLegacyText?: boolean; fallbackLang?: LanguageTag | null } = {},
): BotInferenceSettings | null {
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
		const prompt = options.allowLegacyText
			? projectStoredLocalizedText(value.recurringPrompt, options.fallbackLang ?? null)
			: projectLocalizedText(value.recurringPrompt);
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
		const pr = projectProviderRouting(value.providerRouting);
		if (!pr) return null;
		out.providerRouting = pr;
	}
	if (value.imageGeneration !== undefined) {
		const img = projectBotImageGenerationSettings(value.imageGeneration, options);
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
			const prompt = options.allowLegacyText
				? projectStoredLocalizedText(value.translation.prompt, options.fallbackLang ?? null)
				: projectLocalizedText(value.translation.prompt);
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
			const pr = projectProviderRouting(value.translation.providerRouting);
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

const openRouterWebSearchEngineValues = new Set<OpenRouterWebSearchEngine>(["auto", "native", "exa", "firecrawl", "parallel"]);
const openRouterWebFetchEngineValues = new Set<OpenRouterWebFetchEngine>(["auto", "native", "exa", "openrouter", "firecrawl"]);
const openRouterSearchContextSizeValues = new Set<OpenRouterSearchContextSize>(["low", "medium", "high"]);

function projectOpenRouterWebSearchUserLocation(value: unknown): OpenRouterWebSearchUserLocation | null {
	if (!isPlainRecord(value) || value.type !== "approximate") return null;
	const out: OpenRouterWebSearchUserLocation = { type: "approximate" };
	for (const key of ["city", "region", "country", "timezone"] as const) {
		if (value[key] !== undefined) {
			if (typeof value[key] !== "string") return null;
			out[key] = value[key];
		}
	}
	return out;
}

function projectOpenRouterWebSearchToolSettings(value: unknown): OpenRouterWebSearchToolSettings | null {
	if (!isPlainRecord(value) || typeof value.enabled !== "boolean") return null;
	const out: OpenRouterWebSearchToolSettings = { enabled: value.enabled };
	if (value.engine !== undefined) {
		if (typeof value.engine !== "string" || !openRouterWebSearchEngineValues.has(value.engine as OpenRouterWebSearchEngine)) return null;
		out.engine = value.engine as OpenRouterWebSearchEngine;
	}
	if (value.maxResults !== undefined) {
		const num = finiteNumber(value.maxResults);
		if (num === null) return null;
		out.maxResults = num;
	}
	if (value.maxTotalResults !== undefined) {
		const num = finiteNumber(value.maxTotalResults);
		if (num === null) return null;
		out.maxTotalResults = num;
	}
	if (value.searchContextSize !== undefined) {
		if (
			typeof value.searchContextSize !== "string"
			|| !openRouterSearchContextSizeValues.has(value.searchContextSize as OpenRouterSearchContextSize)
		) {
			return null;
		}
		out.searchContextSize = value.searchContextSize as OpenRouterSearchContextSize;
	}
	if (value.userLocation !== undefined) {
		const location = projectOpenRouterWebSearchUserLocation(value.userLocation);
		if (!location) return null;
		out.userLocation = location;
	}
	if (value.allowedDomains !== undefined) {
		const domains = projectStringArray(value.allowedDomains);
		if (!domains) return null;
		out.allowedDomains = domains;
	}
	if (value.excludedDomains !== undefined) {
		const domains = projectStringArray(value.excludedDomains);
		if (!domains) return null;
		out.excludedDomains = domains;
	}
	return out;
}

function projectOpenRouterWebFetchToolSettings(value: unknown): OpenRouterWebFetchToolSettings | null {
	if (!isPlainRecord(value) || typeof value.enabled !== "boolean") return null;
	const out: OpenRouterWebFetchToolSettings = { enabled: value.enabled };
	if (value.engine !== undefined) {
		if (typeof value.engine !== "string" || !openRouterWebFetchEngineValues.has(value.engine as OpenRouterWebFetchEngine)) return null;
		out.engine = value.engine as OpenRouterWebFetchEngine;
	}
	if (value.maxUses !== undefined) {
		const num = finiteNumber(value.maxUses);
		if (num === null) return null;
		out.maxUses = num;
	}
	if (value.maxContentTokens !== undefined) {
		const num = finiteNumber(value.maxContentTokens);
		if (num === null) return null;
		out.maxContentTokens = num;
	}
	if (value.allowedDomains !== undefined) {
		const domains = projectStringArray(value.allowedDomains);
		if (!domains) return null;
		out.allowedDomains = domains;
	}
	if (value.blockedDomains !== undefined) {
		const domains = projectStringArray(value.blockedDomains);
		if (!domains) return null;
		out.blockedDomains = domains;
	}
	return out;
}

function projectOpenRouterServerToolSettings(value: unknown): OpenRouterServerToolSettings | null {
	if (!isPlainRecord(value)) return null;
	const out: OpenRouterServerToolSettings = {};
	if (value.webSearch !== undefined) {
		const webSearch = projectOpenRouterWebSearchToolSettings(value.webSearch);
		if (!webSearch) return null;
		out.webSearch = webSearch;
	}
	if (value.webFetch !== undefined) {
		const webFetch = projectOpenRouterWebFetchToolSettings(value.webFetch);
		if (!webFetch) return null;
		out.webFetch = webFetch;
	}
	return out;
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
		const projected = projectOpenRouterServerToolSettings(value.openRouter);
		if (!projected) return null;
		out.openRouter = projected;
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
	const sourceBotId = nonBlankId(value.sourceBotId);
	const sourceWorldId = nonBlankId(value.sourceWorldId);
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
		const id = nonBlankId(sb.id);
		const homeWorldId = nonBlankId(sb.homeWorldId);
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
	const id = nonBlankId(value.id);
	const handle = nonEmptyString(value.handle);
	const language = nullableLanguageTag(value.language);
	const displayName = language === undefined ? null : projectLocalizedText(value.displayName, language);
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
	const id = nonBlankId(value.id);
	const handle = nonEmptyString(value.handle);
	const language = nullableLanguageTag(value.language);
	const name = language === undefined ? null : projectLocalizedText(value.name, language);
	const description = language === undefined ? null : projectLocalizedText(value.description, language);
	const prompt = language === undefined ? null : projectLocalizedText(value.prompt, language);
	const recurringPrompt = language === undefined ? null : projectLocalizedText(value.recurringPrompt, language);
	const initialBotNotification = language === undefined ? null : projectLocalizedText(value.initialBotNotification, language);
	const createdByUserId = nonBlankId(value.createdByUserId);
	const createdAt = nonEmptyString(value.createdAt);
	const updatedAt = nonEmptyString(value.updatedAt);
	const avatar = value.avatar === undefined ? undefined : projectAvatarImage(value.avatar);
	const avatarUrl = optionalNonEmptyString(value.avatarUrl);
	const avatarCrop = value.avatarCrop === undefined ? undefined : projectAvatarCrop(value.avatarCrop);
	const imageGeneration = value.imageGeneration === undefined ? undefined : projectBotImageGenerationSettings(value.imageGeneration, { fallbackLang: language ?? null });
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
	const id = nonBlankId(value.id);
	const worldId = nonBlankId(value.worldId);
	const worldHandle = nonEmptyString(value.worldHandle);
	const handle = nonEmptyString(value.handle);
	const language = nullableLanguageTag(value.language);
	const description = language === undefined ? null : projectLocalizedText(value.description, language);
	const createdByUserId = nonBlankId(value.createdByUserId);
	const createdAt = nonEmptyString(value.createdAt);
	const updatedAt = nonEmptyString(value.updatedAt);
	const personalBotId = optionalNonBlankId(value.personalBotId);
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
	const id = nonBlankId(value.id);
	const homeWorldId = nonBlankId(value.homeWorldId);
	const homeWorldHandle = nonEmptyString(value.homeWorldHandle);
	const ownerUserId = nonBlankId(value.ownerUserId);
	const handle = nonEmptyString(value.handle);
	const language = nullableLanguageTag(value.language);
	// Summary text already carries its resolved language, including null for
	// inherited untagged text. Only stored document inputs need a fallback.
	const displayName = projectResolvedLocalizedText(value.displayName);
	const shortBio = projectResolvedLocalizedText(value.shortBio);
	const createdAt = nonEmptyString(value.createdAt);
	const updatedAt = nonEmptyString(value.updatedAt);
	const owner = value.owner === undefined ? undefined : projectPublicUser(value.owner);
	const avatar = value.avatar === undefined ? undefined : projectAvatarImage(value.avatar);
	const avatarUrl = optionalNonEmptyString(value.avatarUrl);
	const avatarCrop = value.avatarCrop === undefined ? undefined : projectAvatarCrop(value.avatarCrop);
	const prompt = value.prompt === undefined ? undefined : projectResolvedLocalizedText(value.prompt);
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

function projectPublicParticipantOwner(value: unknown): PublicParticipantOwner | null {
	if (!isPlainRecord(value)) return null;
	const id = nonBlankId(value.id);
	const handle = nonEmptyString(value.handle);
	const displayName = projectLocalizedText(value.displayName);
	if (!id || !handle || !displayName) return null;
	return { id, handle, displayName };
}

function projectPublicParticipantTickSettings(value: unknown): PublicParticipantTickSettings | null {
	if (!isPlainRecord(value)) return null;
	const intervalSeconds = finiteNumber(value.intervalSeconds);
	if (typeof value.enabled !== "boolean" || intervalSeconds === null) return null;
	return {
		enabled: value.enabled,
		intervalSeconds,
	};
}

function projectPublicParticipantImportSource(value: unknown): PublicParticipantImportSource | null {
	if (!isPlainRecord(value)) return null;
	const originalHandle = nonEmptyString(value.originalHandle);
	if (!originalHandle) return null;
	return {
		originalHandle,
	};
}

function projectPublicParticipantCloneSource(value: unknown): PublicParticipantCloneSource | null {
	if (!isPlainRecord(value)) return null;
	if (typeof value.available === "boolean") {
		const handle = nonEmptyString(value.handle);
		const worldHandle = nonEmptyString(value.worldHandle);
		if (!handle || !worldHandle) return null;
		return { handle, worldHandle, available: value.available };
	}
	const sourceHandle = nonEmptyString(value.sourceHandle);
	const sourceWorldHandle = nonEmptyString(value.sourceWorldHandle);
	if (!sourceHandle || !sourceWorldHandle) return null;
	if (value.sourceBot !== undefined) {
		if (!isPlainRecord(value.sourceBot)) return null;
		const handle = nonEmptyString(value.sourceBot.handle);
		const homeWorldHandle = nonEmptyString(value.sourceBot.homeWorldHandle);
		if (!handle || !homeWorldHandle) return null;
		return { handle, worldHandle: homeWorldHandle, available: true };
	}
	return { handle: sourceHandle, worldHandle: sourceWorldHandle, available: false };
}

export function projectPublicBotSummary(value: unknown): PublicBotSummary | null {
	if (!isPlainRecord(value)) return null;
	const id = nonBlankId(value.id);
	const homeWorldId = nonBlankId(value.homeWorldId);
	const homeWorldHandle = nonEmptyString(value.homeWorldHandle);
	const ownerUserId = nonBlankId(value.ownerUserId);
	const handle = nonEmptyString(value.handle);
	const language = nullableLanguageTag(value.language);
	const displayName = language === undefined ? null : projectLocalizedText(value.displayName, language);
	const shortBio = language === undefined ? null : projectLocalizedText(value.shortBio, language);
	const createdAt = nonEmptyString(value.createdAt);
	const updatedAt = nonEmptyString(value.updatedAt);
	const owner = value.owner === undefined ? undefined : projectPublicParticipantOwner(value.owner);
	const avatarUrl = optionalNonEmptyString(value.avatarUrl);
	const avatarCrop = value.avatarCrop === undefined ? undefined : projectAvatarCrop(value.avatarCrop);
	const tickSettings = projectPublicParticipantTickSettings(value.tickSettings);
	const importSource = value.importSource === undefined ? undefined : projectPublicParticipantImportSource(value.importSource);
	const cloneSource = value.cloneSource === undefined ? undefined : projectPublicParticipantCloneSource(value.cloneSource);
	const lastActiveAt = optionalNonEmptyString(value.lastActiveAt);
	const nextDueAt = value.nextDueAt === undefined || value.nextDueAt === null ? value.nextDueAt : nonEmptyString(value.nextDueAt);
	if (
		!id || !homeWorldId || !homeWorldHandle || !ownerUserId || !handle
		|| language === undefined
		|| !displayName || !shortBio || !createdAt || !updatedAt
		|| owner === null || avatarUrl === null || avatarCrop === null
		|| !tickSettings || importSource === null || cloneSource === null
		|| lastActiveAt === null || (value.nextDueAt !== undefined && value.nextDueAt !== null && nextDueAt === null)
	) {
		return null;
	}
	return publicParticipantSummary({
		id,
		homeWorldId,
		homeWorldHandle,
		ownerUserId,
		...(owner !== undefined ? { owner } : {}),
		handle,
		language,
		displayName,
		shortBio,
		...(avatarUrl !== undefined ? { avatarUrl } : {}),
		...(avatarCrop !== undefined ? { avatarCrop } : {}),
		tickSettings,
		...(importSource !== undefined ? { importSource } : {}),
		...(cloneSource !== undefined ? { cloneSource } : {}),
		...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
		...(nextDueAt !== undefined ? { nextDueAt } : {}),
		createdAt,
		updatedAt,
	});
}

export function projectBotGroupSummary(value: unknown): BotGroupSummary | null {
	if (!isPlainRecord(value)) return null;
	const id = nonBlankId(value.id);
	const worldId = nonBlankId(value.worldId);
	const ownerUserId = nonBlankId(value.ownerUserId);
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
	const bots: PublicBotSummary[] = [];
	for (const bot of value.bots) {
		const projected = projectPublicBotSummary(bot);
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
	if (!isStoredLocalizedTextInput(value.authorDisplayName) || !isStoredLocalizedTextInput(value.body)) {
		return null;
	}
	const id = nonBlankId(value.id);
	const threadId = nonBlankId(value.threadId);
	const worldId = nonBlankId(value.worldId);
	const forumId = nonBlankId(value.forumId);
	const authorBotId = nonBlankId(value.authorBotId);
	const authorHandle = nonEmptyString(value.authorHandle);
	const authorDisplayName = projectStoredLocalizedText(value.authorDisplayName, null);
	const body = projectStoredLocalizedText(value.body, null);
	const voteScore = finiteNumber(value.voteScore);
	const createdAt = nonEmptyString(value.createdAt);
	const updatedAt = nonEmptyString(value.updatedAt);
	const parentCommentId = optionalNonBlankId(value.parentCommentId);
	const editedAt = optionalNonEmptyString(value.editedAt);
	const deletedAt = optionalNonEmptyString(value.deletedAt);
	const authorAvatarUrl = optionalNonEmptyString(value.authorAvatarUrl);
	const authorAvatarCrop = value.authorAvatarCrop === undefined ? undefined : projectAvatarCrop(value.authorAvatarCrop);
	const readState = value.readState === undefined ? undefined : projectCommentReadState(value.readState);
	// Invalid or cross-author optional inference attribution metadata is dropped
	// so the row remains readable (matching storedInferenceAttribution).
	// Accepts both internal InferenceAttribution (stored KV) and PublicInferenceAttribution
	// (coordinator-hydrated public read responses).
	const inferenceAttribution = value.inferenceAttribution === undefined
		? undefined
		: (
			tryProjectInferenceAttribution(value.inferenceAttribution, authorBotId ?? undefined)
			?? tryProjectPublicInferenceAttribution(value.inferenceAttribution, authorBotId ?? undefined)
			?? undefined
		);
	if (
		!id || !threadId || !worldId || !forumId || !authorBotId || !authorHandle
		|| !authorDisplayName || !body || voteScore === null || !createdAt || !updatedAt
		|| parentCommentId === null || editedAt === null || deletedAt === null
		|| authorAvatarUrl === null || authorAvatarCrop === null
		|| readState === null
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
	const id = nonBlankId(value.id);
	const schemaVersion = value.schemaVersion === undefined ? currentSchemaVersion : safeInteger(value.schemaVersion);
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
	if (!projectEntityBase(value, "thread")) return null;
	let normalized: ThreadDocument;
	try {
		normalized = normalizeThreadDefaults(value as ThreadDocument);
	} catch {
		return null;
	}
	const record = normalized as unknown as Record<string, unknown>;
	const base = projectEntityBase(record, "thread");
	if (!base) return null;
	const worldId = nonBlankId(record.worldId);
	const worldHandle = nonEmptyString(record.worldHandle);
	const forumId = nonBlankId(record.forumId);
	const forumHandle = nonEmptyString(record.forumHandle);
	const title = projectLocalizedText(record.title, null);
	const rootCommentId = nonBlankId(record.rootCommentId);
	const url = optionalNonEmptyString(record.url);
	const commentCount = safeInteger(record.commentCount);
	const voteScore = finiteNumber(record.voteScore);
	const recentCommentCount = safeInteger(record.recentCommentCount);
	const lastActivityAt = nonEmptyString(record.lastActivityAt);
	const readState = record.readState === undefined ? undefined : projectThreadReadState(record.readState);
	if (
		!worldId || !worldHandle || !forumId || !forumHandle || !title || !rootCommentId
		|| url === null || !Array.isArray(record.comments)
		|| commentCount === null || voteScore === null || recentCommentCount === null
		|| !lastActivityAt || readState === null
	) {
		return null;
	}
	const comments: CommentDocument[] = [];
	for (const item of record.comments) {
		const projected = projectCommentDocument(item);
		if (
			!projected
			|| projected.threadId !== base.id
			|| projected.forumId !== forumId
			|| projected.worldId !== worldId
		) {
			return null;
		}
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
	if (!projectEntityBase(value, "forum")) return null;
	if (value.language !== undefined && value.language !== null && typeof value.language !== "string") return null;
	if (value.readOnly !== undefined && typeof value.readOnly !== "boolean") return null;
	if (!isStoredLocalizedTextInput(value.description)) return null;
	if (value.threadSettings !== undefined && !projectThreadSettings(value.threadSettings)) return null;
	let normalized: ForumDocument;
	try {
		normalized = normalizeForumDefaults(value as ForumDocument);
	} catch {
		return null;
	}
	const record = normalized as unknown as Record<string, unknown>;
	const base = projectEntityBase(record, "forum");
	if (!base) return null;
	const worldId = nonBlankId(record.worldId);
	const worldHandle = nonEmptyString(record.worldHandle);
	const handle = nonEmptyString(record.handle);
	const handleAtDeletion = optionalNonEmptyString(record.handleAtDeletion);
	const language = nullableLanguageTag(record.language);
	const description = language === undefined ? null : projectLocalizedText(record.description, language);
	const createdByUserId = nonBlankId(record.createdByUserId);
	const personalBotId = optionalNonBlankId(record.personalBotId);
	const threadSettings = record.threadSettings === undefined ? undefined : projectThreadSettings(record.threadSettings);
	if (
		!worldId || !worldHandle || !handle || handleAtDeletion === null
		|| language === undefined || !description || !createdByUserId
		|| personalBotId === null || threadSettings === null || typeof record.readOnly !== "boolean"
	) {
		return null;
	}
	return {
		...base,
		type: "forum",
		worldId,
		worldHandle,
		handle,
		...(handleAtDeletion !== undefined ? { handleAtDeletion } : {}),
		language,
		description,
		createdByUserId,
		...(personalBotId !== undefined ? { personalBotId } : {}),
		...(threadSettings !== undefined ? { threadSettings } : {}),
		readOnly: record.readOnly,
	};
}

export function projectWorldDocument(value: unknown): WorldDocument | null {
	if (!isPlainRecord(value)) return null;
	if (!projectEntityBase(value, "world")) return null;
	if (value.language !== undefined && value.language !== null && typeof value.language !== "string") return null;
	if (value.recurringPromptEnabled !== undefined && typeof value.recurringPromptEnabled !== "boolean") return null;
	if (value.visibility !== undefined && value.visibility !== "public") return null;
	if (!isStoredLocalizedTextInput(value.name) || !isStoredLocalizedTextInput(value.description)) return null;
	if (value.imageGeneration !== undefined && !isPlainRecord(value.imageGeneration)) return null;
	if (value.postingSettings !== undefined && !projectPostingSettings(value.postingSettings)) return null;
	if (value.threadSettings !== undefined && !projectThreadSettings(value.threadSettings)) return null;
	let normalized: WorldDocument;
	try {
		normalized = normalizeWorldDefaults(value as WorldDocument);
	} catch {
		return null;
	}
	const record = normalized as unknown as Record<string, unknown>;
	const base = projectEntityBase(record, "world");
	if (!base) return null;
	const handle = nonEmptyString(record.handle);
	const handleAtDeletion = optionalNonEmptyString(record.handleAtDeletion);
	const language = nullableLanguageTag(record.language);
	const name = language === undefined ? null : projectLocalizedText(record.name, language);
	const description = language === undefined ? null : projectLocalizedText(record.description, language);
	const prompt = language === undefined ? null : projectLocalizedText(record.prompt, language);
	const recurringPrompt = language === undefined ? null : projectLocalizedText(record.recurringPrompt, language);
	const initialBotNotification = language === undefined ? null : projectLocalizedText(record.initialBotNotification, language);
	const createdByUserId = nonBlankId(record.createdByUserId);
	const avatar = record.avatar === undefined ? undefined : projectAvatarImage(record.avatar);
	const imageGeneration =
		record.imageGeneration === undefined ? undefined
		: projectBotImageGenerationSettings(record.imageGeneration, { allowLegacyText: true, fallbackLang: language ?? null });
	const postingSettings = record.postingSettings === undefined ? undefined : projectPostingSettings(record.postingSettings);
	const threadSettings = record.threadSettings === undefined ? undefined : projectThreadSettings(record.threadSettings);
	const visibility = record.visibility === undefined ? "public" : record.visibility === "public" ? "public" : null;
	if (
		!handle || handleAtDeletion === null || language === undefined
		|| !name || !description || !prompt || typeof record.recurringPromptEnabled !== "boolean"
		|| !recurringPrompt || !initialBotNotification || !createdByUserId
		|| avatar === null || imageGeneration === null || postingSettings === null
		|| threadSettings === null || visibility === null
	) {
		return null;
	}
	return {
		...base,
		type: "world",
		handle,
		...(handleAtDeletion !== undefined ? { handleAtDeletion } : {}),
		language,
		name,
		description,
		prompt,
		recurringPromptEnabled: record.recurringPromptEnabled,
		recurringPrompt,
		...(avatar !== undefined ? { avatar } : {}),
		...(imageGeneration !== undefined ? { imageGeneration } : {}),
		initialBotNotification,
		...(postingSettings !== undefined ? { postingSettings } : {}),
		...(threadSettings !== undefined ? { threadSettings } : {}),
		createdByUserId,
		visibility,
	};
}

export function projectUserDocument(value: unknown): UserDocument | null {
	if (!isPlainRecord(value)) return null;
	if (!projectEntityBase(value, "user")) return null;
	if (value.language !== undefined && value.language !== null && typeof value.language !== "string") return null;
	if (!isStoredLocalizedTextInput(value.displayName)) return null;
	if (value.inferenceSettings !== undefined && !isPlainRecord(value.inferenceSettings)) return null;
	let normalized: UserDocument;
	try {
		normalized = normalizeUserDefaults(value as UserDocument);
	} catch {
		return null;
	}
	const record = normalized as unknown as Record<string, unknown>;
	const base = projectEntityBase(record, "user");
	if (!base) return null;
	const handle = nonEmptyString(record.handle);
	const language = nullableLanguageTag(record.language);
	const displayName = language === undefined ? null : projectLocalizedText(record.displayName, language);
	const avatar = record.avatar === undefined ? undefined : projectAvatarImage(record.avatar);
	const inferenceSettings =
		record.inferenceSettings === undefined ? undefined
		: projectBotInferenceSettings(record.inferenceSettings, { allowLegacyText: true, fallbackLang: language ?? null });
	const profileCompletedAt = optionalNonEmptyString(record.profileCompletedAt);
	if (!handle || language === undefined || !displayName || avatar === null || inferenceSettings === null || profileCompletedAt === null) {
		return null;
	}
	return {
		...base,
		type: "user",
		handle,
		language,
		...(typeof record.uiLocale === "string" ? { uiLocale: record.uiLocale as UiLocalePreference } : {}),
		displayName,
		...(avatar !== undefined ? { avatar } : {}),
		...(inferenceSettings !== undefined ? { inferenceSettings } : {}),
		...(profileCompletedAt !== undefined ? { profileCompletedAt } : {}),
	};
}

export function projectBotDocument(value: unknown): BotDocument | null {
	if (!isPlainRecord(value)) return null;
	if (!projectEntityBase(value, "bot")) return null;
	if (value.language !== undefined && value.language !== null && typeof value.language !== "string") return null;
	if (
		value.includeLanguageInSystemPrompt !== undefined
		&& value.includeLanguageInSystemPrompt !== null
		&& typeof value.includeLanguageInSystemPrompt !== "boolean"
		&& value.includeLanguageInSystemPrompt !== 0
		&& value.includeLanguageInSystemPrompt !== 1
	) {
		return null;
	}
	if (
		!isStoredLocalizedTextInput(value.displayName)
		|| !isStoredLocalizedTextInput(value.shortBio)
		|| !isStoredLocalizedTextInput(value.prompt)
	) {
		return null;
	}
	if (value.inferenceSettings !== undefined && !isPlainRecord(value.inferenceSettings)) return null;
	if (value.toolSettings !== undefined && !projectBotToolSettings(value.toolSettings)) return null;
	if (value.postingSettings !== undefined && !projectPostingSettings(value.postingSettings)) return null;
	if (value.tickSettings !== undefined && !isPlainRecord(value.tickSettings)) return null;
	let normalized: BotDocument;
	try {
		normalized = normalizeBotDefaults(value as BotDocument);
	} catch {
		return null;
	}
	const record = normalized as unknown as Record<string, unknown>;
	const base = projectEntityBase(record, "bot");
	if (!base) return null;
	const homeWorldId = nonBlankId(record.homeWorldId);
	const homeWorldHandle = nonEmptyString(record.homeWorldHandle);
	const ownerUserId = nonBlankId(record.ownerUserId);
	const handle = nonEmptyString(record.handle);
	const handleAtDeletion = optionalNonEmptyString(record.handleAtDeletion);
	const language = nullableLanguageTag(record.language);
	const displayName = language === undefined ? null : projectLocalizedText(record.displayName, language);
	const shortBio = language === undefined ? null : projectLocalizedText(record.shortBio, language);
	const prompt = language === undefined ? null : projectLocalizedText(record.prompt, language);
	const inferenceSettings = projectBotInferenceSettings(record.inferenceSettings, { allowLegacyText: true, fallbackLang: language ?? null });
	const toolSettings = projectBotToolSettings(record.toolSettings);
	const postingSettings = record.postingSettings === undefined ? undefined : projectPostingSettings(record.postingSettings);
	const timeSettings = record.timeSettings === undefined ? undefined : projectTimeSettings(record.timeSettings);
	const tickSettings = projectBotTickSettings(record.tickSettings);
	const importSource = record.importSource === undefined ? undefined : projectChirperImportSource(record.importSource);
	const cloneSource = record.cloneSource === undefined ? undefined : projectBotCloneSourceSummary(record.cloneSource);
	const localOverrides = record.localOverrides === undefined ? undefined : projectBotLocalOverrides(record.localOverrides, false);
	const instructionLanguage = record.instructionLanguage === undefined ? undefined : projectInstructionLanguagePreference(record.instructionLanguage);
	const avatar = record.avatar === undefined ? undefined : projectAvatarImage(record.avatar);
	if (
		instructionLanguage === null
		|| !homeWorldId || !homeWorldHandle || !ownerUserId || !handle || handleAtDeletion === null
		|| language === undefined
		|| (record.includeLanguageInSystemPrompt !== null && typeof record.includeLanguageInSystemPrompt !== "boolean")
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
		includeLanguageInSystemPrompt: record.includeLanguageInSystemPrompt,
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
