import { reasoningTextForReplay } from '../provider/reasoning-stream';
import { approximateTextTokens } from '@bickr/shared/text-token-estimate';
import { effectiveTickSettings } from '@bickr/shared/repository';
import { defaultCompactionMode, type BotEffectiveTickSettings, type BotInferenceSubmissionMessage, type BotInferenceToolCalls } from '@bickr/shared/model';
import { toolDefinitionsForProviderRound, type ProviderToolDefinition } from '../prompt-and-tools';
import type { RuntimeBotDocument, ProviderCompactionSummaryLimits } from '../types';
import {
	providerCompactionMessages,
	providerCompactionResponseFormat,
	providerCompactionToolsForMode,
	type ProviderCompactionMode,
	type ProviderJsonSchemaResponseFormat,
} from './engine';

type ChatMessage = BotInferenceSubmissionMessage;

export type TextTokenCalibration = {
	tokensPerCharacter: number;
	sampleCount: number;
};

export const compactionRowTokenFraction = 0.7;
export const providerPromptEstimateSafetyTokens = 512;
export const providerCompactionMaxPromptEstimateTokens = 120_000;
export const fallbackTokensPerCharacter = 0.25;
export const minCalibratedTokensPerCharacter = 1 / 12;
export const maxCalibratedTokensPerCharacter = 1;

export function providerCompactionSummaryLimitsForChat(
	bot: RuntimeBotDocument,
	requestHistory: readonly ChatMessage[],
	calibration: TextTokenCalibration,
	providerTools?: ProviderToolDefinition[],
	mode: ProviderCompactionMode = defaultCompactionMode,
	contextWindowTokensOverride?: number,
	toolCalls?: BotInferenceToolCalls,
): ProviderCompactionSummaryLimits {
	const tickSettings = effectiveTickSettings(bot.tickSettings);
	const contextWindowTokens = Math.max(
		1,
		Math.floor(contextWindowTokensOverride === undefined ? tickSettings.contextWindowTokens : contextWindowTokensOverride),
	);
	const responseReserveTokens = providerResponseReserveTokens(tickSettings, contextWindowTokens);
	const tokensPerCharacter = Math.max(minCalibratedTokensPerCharacter, calibration.tokensPerCharacter || fallbackTokensPerCharacter);
	const configuredMaxCharacters = Math.max(1, Math.floor(tickSettings.compactionMaxCharacters));
	const requestCharacterCount = chatMessagesCharacterCount(requestHistory);
	const compactionSummaryPercent = Math.max(1, Math.min(50, Math.floor(tickSettings.compactionSummaryPercent)));
	let maxLength = configuredMaxCharacters;
	let minLength = Math.min(maxLength, Math.max(1, Math.ceil((requestCharacterCount * compactionSummaryPercent) / 100)));
	let anticipatedSummaryTokens = Math.max(1, Math.ceil(minLength * tokensPerCharacter));
	let maxSummaryTokens = Math.max(1, Math.ceil(configuredMaxCharacters * tokensPerCharacter));
	let compactionRequestOverheadTokens = providerPromptEstimateSafetyTokens;
	let maxCompletionTokens = Math.max(1, contextWindowTokens - compactionRequestOverheadTokens);
	let compactionInputTokens = Math.max(1, contextWindowTokens - anticipatedSummaryTokens - compactionRequestOverheadTokens);
	let nextCompactionTokens = providerPromptCompactionCutoffTokens(contextWindowTokens, anticipatedSummaryTokens, responseReserveTokens);

	for (let iteration = 0; iteration < 3; iteration += 1) {
		maxLength = configuredMaxCharacters;
		minLength = Math.min(maxLength, Math.max(1, Math.ceil((requestCharacterCount * compactionSummaryPercent) / 100)));
		const effectiveProviderTools = providerCompactionToolsForMode(bot.text, { minLength, maxLength }, providerTools, mode);
		anticipatedSummaryTokens = Math.max(1, Math.ceil(minLength * tokensPerCharacter));
		maxSummaryTokens = Math.max(1, Math.ceil(maxLength * tokensPerCharacter));
		compactionRequestOverheadTokens = providerCompactionRequestOverheadTokens(
			bot,
			{ minLength, maxLength },
			calibration,
			providerTools,
			mode,
			toolCalls,
		);
		const messages = providerCompactionMessages(bot.text, bot, [...requestHistory], { minLength, maxLength }, providerTools, mode, undefined, toolCalls);
		maxCompletionTokens = providerCompactionMaxCompletionTokensForRequest(
			contextWindowTokens,
			messages,
			effectiveProviderTools,
			calibration,
			providerCompactionResponseFormat(bot.text, maxLength, mode),
		);
		compactionInputTokens = Math.max(1, contextWindowTokens - anticipatedSummaryTokens - compactionRequestOverheadTokens);
		nextCompactionTokens = providerPromptCompactionCutoffTokens(contextWindowTokens, anticipatedSummaryTokens, responseReserveTokens);
	}

	return {
		minLength,
		maxLength,
		maxCompletionTokens,
		compactionInputTokens,
		nextCompactionTokens,
		compactionRequestOverheadTokens,
		anticipatedSummaryTokens,
		maxSummaryTokens,
		tokensPerCharacter,
		configuredMaxCharacters,
		compactionSummaryPercent,
	};
}

/**
 * Tokens that one loop reply may generate, and so the share of the context
 * window that stays free for it. Writers keep the stored limit at most half
 * of the configured window. The window for one request can still be smaller,
 * because a model's own context length caps the configured budget, so the
 * limit is capped again to half of that window.
 */
export function providerResponseReserveTokens(
	tickSettings: Pick<BotEffectiveTickSettings, 'maxGeneratedTokensPerRequest'>,
	contextWindowTokens: number,
): number {
	return Math.max(1, Math.min(tickSettings.maxGeneratedTokensPerRequest, Math.floor(Math.max(1, contextWindowTokens) / 2)));
}

function providerPromptCompactionCutoffTokens(
	contextWindowTokens: number,
	anticipatedSummaryTokens: number,
	responseReserveTokens: number,
): number {
	const summaryAllowanceTokens = Math.max(1, Math.ceil(anticipatedSummaryTokens));
	// The normal loop response and the future compaction summary are separate provider requests,
	// so the cutoff reserves whichever one needs more room. That keeps loop max_completion_tokens
	// at the completion reserve exactly at the cutoff boundary without prematurely summing both.
	return Math.max(
		1,
		Math.floor(contextWindowTokens) - Math.max(responseReserveTokens, summaryAllowanceTokens),
	);
}

function providerCompactionRequestOverheadTokens(
	bot: RuntimeBotDocument,
	limits: Pick<ProviderCompactionSummaryLimits, 'minLength' | 'maxLength'>,
	calibration: TextTokenCalibration,
	providerTools: ProviderToolDefinition[] = toolDefinitionsForProviderRound(bot.text, limits.maxLength),
	mode: ProviderCompactionMode = defaultCompactionMode,
	toolCalls?: BotInferenceToolCalls,
): number {
	const tools = providerCompactionToolsForMode(bot.text, limits, providerTools, mode);
	const overheadMessages = providerCompactionMessages(bot.text, bot, [], limits, providerTools, mode, undefined, toolCalls);
	const responseFormat = providerCompactionResponseFormat(bot.text, limits.maxLength, mode);
	return (
		estimateChatMessagesTokens(overheadMessages, calibration) +
		estimateTextTokensWithCalibration(JSON.stringify(tools), calibration) +
		estimateTextTokensWithCalibration(JSON.stringify(responseFormat ?? {}), calibration) +
		providerPromptEstimateSafetyTokens
	);
}

export function providerCompactionMaxCompletionTokensForRequest(
	contextWindowTokens: number,
	messages: readonly ChatMessage[],
	providerTools: readonly ProviderToolDefinition[],
	calibration: TextTokenCalibration,
	responseFormat?: ProviderJsonSchemaResponseFormat,
): number {
	return Math.max(
		1,
		Math.floor(contextWindowTokens) -
			estimateChatMessagesTokens(messages, calibration) -
			estimateTextTokensWithCalibration(JSON.stringify(providerTools), calibration) -
			estimateTextTokensWithCalibration(JSON.stringify(responseFormat ?? {}), calibration) -
			providerPromptEstimateSafetyTokens,
	);
}

/**
 * The output limit for the one larger request that follows an output limit.
 * The first limit can come from the configured summary length, but a model can
 * write a longer summary or reason first. The configured window is a budget, so
 * this request can go over it, but only within the real context of the model.
 * If that context is unknown, the configured window is the only safe bound.
 */
export function providerCompactionLargerCompletionTokens(
	configuredContextWindowTokens: number,
	modelContextWindowTokens: number | undefined,
	messages: readonly ChatMessage[],
	providerTools: readonly ProviderToolDefinition[],
	calibration: TextTokenCalibration,
	responseFormat?: ProviderJsonSchemaResponseFormat,
): number {
	return Math.min(
		Math.max(1, Math.floor(configuredContextWindowTokens / 2)),
		providerCompactionMaxCompletionTokensForRequest(
			modelContextWindowTokens ?? configuredContextWindowTokens,
			messages,
			providerTools,
			calibration,
			responseFormat,
		),
	);
}

export function providerCompactionRequiredCompletionTokens(limits: Pick<ProviderCompactionSummaryLimits, 'maxSummaryTokens'>): number {
	return Math.max(1, Math.ceil(limits.maxSummaryTokens + providerPromptEstimateSafetyTokens));
}

export function estimateTextTokensWithCalibration(text: string, calibration: TextTokenCalibration): number {
	return approximateTextTokens(text, calibration.tokensPerCharacter);
}

export function estimateChatMessageTokens(message: ChatMessage, calibration: TextTokenCalibration): number {
	return estimateChatMessagesTokens([message], calibration);
}

export function estimateChatMessagesTokens(messages: readonly ChatMessage[], calibration: TextTokenCalibration): number {
	const characters = chatMessagesCharacterCount(messages);
	return characters <= 0 ? 0 : Math.max(1, Math.ceil(characters * calibration.tokensPerCharacter));
}

export function chatMessagesCharacterCount(messages: readonly ChatMessage[]): number {
	return messages.reduce((total, message) => {
		const toolCallCharacters = (message.tool_calls ?? []).reduce((sum, toolCall) => {
			return sum + toolCall.id.length + toolCall.function.name.length + toolCall.function.arguments.length;
		}, 0);
		return (
			total +
			message.role.length +
			textLength(message.content) +
			textLength(message.tool_call_id) +
			textLength(reasoningTextForReplay(message)) +
			textLength(message.reasoning_content) +
			(message.reasoning_details ? JSON.stringify(message.reasoning_details).length : 0) +
			toolCallCharacters
		);
	}, 0);
}

function textLength(value: string | null | undefined): number {
	return value?.length ?? 0;
}
