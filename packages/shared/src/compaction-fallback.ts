import { isOpenRouterProviderBaseUrl } from "./inference-settings";
import { modelContextWindowTokensForModel } from "./openrouter-model-capabilities";

export type CompactionFallback =
	| { kind: "off" }
	| { kind: "configuration"; configurationId: string; contextWindowTokens?: number; maxOutputTokens?: number };

export const compactionFallbackMaxContext = 1_000_000;
export const compactionFallbackMaxOutput = compactionFallbackMaxContext / 2;

export function compactionFallbackLimits(
	fallback: Extract<CompactionFallback, { kind: "configuration" }>,
	model: string,
	baseUrl: string,
): { contextWindowTokens: number; maxOutputTokens: number } | undefined {
	const knownContext = modelContextWindowTokensForModel(model, isOpenRouterProviderBaseUrl(baseUrl));
	const contextWindowTokens = fallback.contextWindowTokens ?? (knownContext === undefined ? undefined : Math.min(knownContext, 128_000));
	if (contextWindowTokens === undefined || !Number.isSafeInteger(contextWindowTokens) ||
		contextWindowTokens <= 0 || contextWindowTokens > Math.min(knownContext ?? Infinity, compactionFallbackMaxContext)) return undefined;
	const maxOutputTokens = fallback.maxOutputTokens ?? Math.min(16_000, Math.floor(contextWindowTokens / 4));
	if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0 ||
		maxOutputTokens > contextWindowTokens / 2 || contextWindowTokens <= maxOutputTokens + 512) return undefined;
	return { contextWindowTokens, maxOutputTokens };
}

export const compactionFallbackDisclosure = "If a summary fails, Bickr can send your participant’s profile, world instructions, private memories, owner messages and tool results, including notes, to this provider. Its routing and data policies apply. It cannot act on Bickr. Up to three fallback requests per visit or Compact chat may cost money even if they fail.";
