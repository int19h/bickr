import type { BotText } from '../localization';
import type { InstructionText } from '@bickr/shared/instruction-template';
import { loadOpenRouterImageCatalog } from "@bickr/shared/openrouter-image-models";
import { worldAvatarSelectedMembersPromptUserContent, type WorldAvatarMemberSelection } from '@bickr/shared/avatar-prompts';
import { avatarContentTypeFromBytes, avatarMaxBytes, validateAvatarDataUrl } from '@bickr/shared/avatar-storage';
import { isOpenRouterProviderBaseUrl } from '@bickr/shared/inference-settings';
import {
	effectiveCompactionModeForModel,
	resolveToolCallPolicyForModel,
	type RequiredToolCallReasoningShape,
} from '@bickr/shared/openrouter-model-capabilities';
import {
	localizedTextString,
	type BotDocument,
	type BotInferenceSubmissionMessage,
	type BotInferenceSubmissionToolCall,
	type JsonObject,
	type WorldDocument,
} from '@bickr/shared/model';
import { InputError } from '@bickr/shared/validation';
import {
	appendToolRequirementInstruction,
	providerSingleStringResponseFormat,
	providerToolChoiceForMode,
	settingsUseOpenRouter,
	type ProviderCompactionMode,
	type ProviderJsonSchemaResponseFormat,
	type ProviderReasoningConfig,
	type ProviderSingleStringResponseSpec,
} from '../compaction/engine';
import {
	providerAvatarDescriptionToolDefinitions,
	providerAvatarDescriptionToolName,
	standardPrompt,
} from '../prompt-and-tools';
import { providerMessageTextContent, type ProviderSettings, type LocalizedProviderSettings } from '../provider-requests';
import { providerChatAffinity, providerImageAffinityHeaders, providerRequestSessionId } from '../provider-affinity';
import type { AvatarGenerationDisplayMessage, AvatarGenerationStreamSink, AvatarProvider, AvatarProviderDispatch, AvatarProviderOptions } from './service';
import type { ImageGenerationProviderSettings } from './target';
import type { ProviderErrorBody } from '../provider/sse';

type ChatMessage = BotInferenceSubmissionMessage;

type ProviderUsage = {
	promptTokens: number;
	completionTokens: number;
	totalTokens: number;
	cachedTokens: number;
	reasoningTokens: number;
	cost: number | null;
	raw: Record<string, unknown>;
};

type ProviderCompactionResponsePayload = {
	choices?: Array<{ message?: unknown }>;
};

type ProviderRequestErrorLike = Error & { body: string; status: number };

type ProviderStructuredOutputValidationError = Error & {
	outputText?: string;
	rawResponse?: string;
	repairMessage: InstructionText;
	ownerRepairMessage: InstructionText;
	text: BotText;
	requiredToolName: string;
	toolCalls: BotInferenceSubmissionToolCall[];
};

export type AvatarProviderRuntime = {
	chatCompletionsUrl(baseUrl: string): string;
	imagesUrl(baseUrl: string): string;
	fetchWithHeaderTimeout(endpoint: string, init: RequestInit, signal: AbortSignal, timeoutMs: number): Promise<Response>;
	readProviderErrorBody(response: Response, signal: AbortSignal): Promise<ProviderErrorBody>;
	requestErrorFromBody(status: number, model: string, endpoint: string, body: ProviderErrorBody): Error;
	readJsonResponseText(
		response: Response,
		maxBytes: number,
		signal: AbortSignal,
		timeoutMs: number,
		timeoutError: () => Error,
	): Promise<string>;
	responseBodyTimeoutError(timeoutMs: number): Error;
	requestError(
		status: number,
		model: string,
		endpoint: string,
		body: string,
		options?: { rawResponse?: string },
	): Error;
	isResponseBodySizeLimitError(error: unknown): boolean;
	isRequestError(error: unknown): error is ProviderRequestErrorLike;
	isStructuredOutputValidationError(error: unknown): error is ProviderStructuredOutputValidationError;
	sanitizeMessages(messages: readonly ChatMessage[], settings: { model: string; baseUrl?: string }): ChatMessage[];
	reasoningForSettings(settings: Pick<ProviderSettings, 'model' | 'reasoningEffort' | 'reasoningRequest'> & { baseUrl?: string }): ProviderReasoningConfig | undefined;
	structuredOutputReasoningForSettings(settings: Pick<ProviderSettings, 'baseUrl' | 'model'>): ProviderReasoningConfig | undefined;
	readSse(stream: ReadableStream<Uint8Array>, signal?: AbortSignal, idleTimeoutMs?: number, options?: { maxBytes?: number; maxEventBytes?: number }): AsyncGenerator<{ data: string; raw: string }>;
	streamErrorFromChunk(chunk: Record<string, unknown>): Error | null;
	usageFromValue(value: unknown): ProviderUsage | undefined;
	metadataProviderName(payload: unknown): string | null;
	singleStringResponseFromMessage(
		message: unknown,
		spec: ProviderSingleStringResponseSpec,
		rawResponse: string,
		mode: ProviderCompactionMode,
	): string;
	isStoppedError(error: unknown): boolean;
};

export class ProviderAvatarDescriptionValidationError extends Error {
	readonly kind = 'provider_avatar_description_validation';
	readonly repairMessage: string;
	readonly rawResponse?: string;

	constructor(repairMessage: string, options: { rawResponse?: string } = {}) {
		super(`Inference provider returned schema-invalid avatar_description structured output: ${repairMessage}`);
		this.name = 'ProviderAvatarDescriptionValidationError';
		this.repairMessage = repairMessage;
		this.rawResponse = options.rawResponse;
	}
}

const providerRequestTimeoutMs = 60_000;
const providerImageRequestTimeoutMs = 240_000;
const providerBodyReadTimeoutMs = 60_000;
const providerImageBodyReadTimeoutMs = 240_000;
const providerResponseBodyMaxBytes = 2_000_000;
const providerImageResponseBodyMaxBytes = Math.ceil((avatarMaxBytes * 4) / 3) + 2_000_000;
const providerAvatarDescriptionMaxAttempts = 2;
function avatarImageGenerationSystemPrompt(text: BotText): InstructionText { return text.format("avatar.image.participant_system"); }
function worldAvatarImageGenerationSystemPrompt(text: BotText): InstructionText { return text.format("avatar.image.world_system"); }
function currentAvatarDescriptionSystemPrompt(text: BotText): InstructionText { return text.format("avatar.describe_current.participant_system"); }
function currentWorldAvatarDescriptionSystemPrompt(text: BotText): InstructionText { return text.format("avatar.describe_current.world_system"); }

export function providerAvatarRequestedToolCalls(
	settings: Pick<ProviderSettings, "baseUrl" | "model" | "providerRouting" | "toolCallRequest">,
	reasoningShape: RequiredToolCallReasoningShape,
): "require" | "railroad" {
	const request = settings.toolCallRequest ?? { kind: "inherit" as const };
	// Avatar descriptions are structured operations. An owner-facing at-will
	// request still needs a tool result here, so preserve the established
	// operation baseline before applying the actual request-shape capability.
	const operationRequest = request.kind === "strategy" && request.strategy === "at_will"
		? { kind: "strategy" as const, strategy: "require" as const }
		: request;
	const policy = resolveToolCallPolicyForModel(
		settings.model,
		settingsUseOpenRouter(settings),
		operationRequest,
		settings.providerRouting,
		reasoningShape,
	);
	return policy.appliedStrategy === "require" ? "require" : "railroad";
}

export function providerAvatarToolChoice(
	mode: ProviderCompactionMode,
	settings: Pick<ProviderSettings, "toolCallRequest">,
	toolCalls: "require" | "railroad",
): ReturnType<typeof providerToolChoiceForMode> {
	switch (mode) {
		case "structured_output": return undefined;
		case "tool_call":
		case "tool_call_cache_friendly":
			return settings.toolCallRequest?.kind === "provider_default" ? undefined : providerToolChoiceForMode(toolCalls);
		default: return unreachableAvatarValue(mode);
	}
}

function unreachableAvatarValue(value: never): never {
	throw new Error(`Unhandled avatar inference mode: ${String(value)}`);
}

export function createAvatarProvider(runtime: AvatarProviderRuntime): AvatarProvider {
	function fetchAvatarResponse(
		dispatch: AvatarProviderDispatch | undefined, endpoint: string, init: RequestInit, signal: AbortSignal, timeoutMs: number,
	): Promise<Response> {
		const send = () => runtime.fetchWithHeaderTimeout(endpoint, init, signal, timeoutMs);
		return dispatch ? dispatch(signal, send) : send();
	}

	async function fetchProviderWorldAvatarMembersDescription(
		settings: LocalizedProviderSettings,
		world: WorldDocument,
		members: WorldAvatarMemberSelection,
		options: ProviderAvatarDescriptionOptions = {},
	): Promise<string> {
		return fetchProviderWorldAvatarDescriptionFromUserContent(
			settings,
			worldAvatarSelectedMembersPromptUserContent(settings.text, world, members),
			{ ...options, sessionId: `world:${world.id}` },
		);
	}

	async function fetchProviderWorldAvatarDescription(
		settings: LocalizedProviderSettings,
		world: WorldDocument,
		options: ProviderAvatarDescriptionOptions = {},
	): Promise<string> {
		const text = settings.text;
		const description = localizedTextString(world.description).trim();
		const detail = localizedTextString(world.prompt).trim();
		if (!description && !detail) throw new InputError('Short description or prompt is required before filling from description.');
		const worldName = localizedTextString(world.name);
		const source = description && detail ? text.format('avatar.world_source.description_and_detail', { worldName, description, detail })
			: description ? text.format('avatar.world_source.description', { worldName, description })
			: text.format('avatar.world_source.detail', { worldName, detail });
		return fetchProviderWorldAvatarDescriptionFromUserContent(settings, source, { ...options, sessionId: `world:${world.id}` });
	}

	async function fetchProviderWorldAvatarDescriptionFromUserContent(
		settings: LocalizedProviderSettings,
		userContent: string,
		options: ProviderAvatarDescriptionOptions = {},
	): Promise<string> {
		const text = settings.text;
		const endpoint = runtime.chatCompletionsUrl(settings.baseUrl);
		const signal = options.signal ?? new AbortController().signal;
		const headers: Record<string, string> = { 'content-type': 'application/json' };
		if (settings.apiKey) {
			headers.authorization = `Bearer ${settings.apiKey}`;
		}
		const prefill = options.prefill?.trim();
		const messages: ChatMessage[] = [
			{
				role: 'system',
				content:
					text.format("avatar.world_source.system"),
			},
			...(prefill ? [{ role: 'assistant' as const, content: prefill }] : []),
			{
				role: 'user',
				content: userContent,
			},
		];
		await options.stream?.messages(
			messages.flatMap((message): AvatarGenerationDisplayMessage[] => {
				if (message.role !== 'system' && message.role !== 'user' && message.role !== 'assistant') {
					return [];
				}
				return [{ role: message.role, content: message.content ?? '' }];
			}),
		);
		const requestBody = {
			model: settings.model,
			...providerChatAffinity(settings, await providerRequestSessionId('world-avatar-description', messages, options.sessionId)),
			messages: runtime.sanitizeMessages(messages, settings),
			...(settings.providerRouting ? { provider: settings.providerRouting } : {}),
			stream: Boolean(options.stream),
			temperature: settings.temperature,
			...(runtime.reasoningForSettings(settings) ? { reasoning: runtime.reasoningForSettings(settings) } : {}),
			...(settings.topK !== undefined ? { top_k: settings.topK } : {}),
			...(settings.topP !== undefined ? { top_p: settings.topP } : {}),
			...(settings.minP !== undefined ? { min_p: settings.minP } : {}),
			...(settings.frequencyPenalty !== undefined ? { frequency_penalty: settings.frequencyPenalty } : {}),
			...(settings.presencePenalty !== undefined ? { presence_penalty: settings.presencePenalty } : {}),
			...(settings.repetitionPenalty !== undefined ? { repetition_penalty: settings.repetitionPenalty } : {}),
		};
		const response = await fetchAvatarResponse(
			options.dispatch,
			endpoint,
			{ method: 'POST', headers, body: JSON.stringify(requestBody) },
			signal,
			providerRequestTimeoutMs,
		);
		if (!response.ok) {
			const bodyText = await runtime.readProviderErrorBody(response, signal);
			throw runtime.requestErrorFromBody(response.status, settings.model, endpoint, bodyText);
		}
		if (options.stream) {
			return fetchProviderWorldAvatarDescriptionFromStream(settings, endpoint, response, signal, options.stream, Boolean(prefill));
		}
		const rawResponse = await runtime.readJsonResponseText(
			response,
			providerResponseBodyMaxBytes,
			signal,
			providerBodyReadTimeoutMs,
			() => runtime.responseBodyTimeoutError(providerBodyReadTimeoutMs),
		);
		let payload: unknown;
		try {
			payload = JSON.parse(rawResponse) as unknown;
		} catch {
			throw runtime.requestError(502, settings.model, endpoint, 'Provider world avatar description response was not valid JSON.', {
				rawResponse,
			});
		}
		const payloadRecord = runtimeRecord(payload);
		const choices = Array.isArray(payloadRecord.choices) ? payloadRecord.choices : [];
		const description = normalizeAvatarDescriptionText(providerMessageTextContent(runtimeRecord(runtimeRecord(choices[0]).message).content));
		if (!description) {
			throw runtime.requestError(502, settings.model, endpoint, 'Provider world avatar description response did not include text.', {
				rawResponse,
			});
		}
		return description;
	}

	async function fetchProviderWorldAvatarDescriptionFromStream(
		settings: LocalizedProviderSettings,
		endpoint: string,
		response: Response,
		signal: AbortSignal,
		stream: AvatarGenerationStreamSink,
		hasPrefill: boolean,
	): Promise<string> {
		if (!response.body) {
			throw runtime.requestError(502, settings.model, endpoint, 'Inference provider did not return a streaming response body.');
		}
		let text = '';
		try {
			for await (const event of runtime.readSse(response.body, signal, providerBodyReadTimeoutMs)) {
				if (event.data === '[DONE]') {
					break;
				}
				let chunk: unknown;
				try {
					chunk = JSON.parse(event.data) as unknown;
				} catch {
					continue;
				}
				const parsed = providerAvatarImageStreamChunk(chunk);
				if (parsed.content) {
					text += parsed.content;
					await stream.assistantDelta(hasPrefill && text === parsed.content ? `\n\n${parsed.content}` : parsed.content);
				}
			}
		} catch (error) {
			if (runtime.isResponseBodySizeLimitError(error)) {
				throw runtime.requestError(502, settings.model, endpoint, 'Provider world avatar description response was too large.');
			}
			throw error;
		}
		const normalized = normalizeAvatarDescriptionText(text);
		if (!normalized) {
			throw runtime.requestError(502, settings.model, endpoint, 'Provider world avatar description response did not include text.');
		}
		return normalized;
	}

	type ProviderImageContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

	type ProviderImageMessage =
		| { role: 'system'; content: string }
		| { role: 'user'; content: ProviderImageContentPart[] };

	type ProviderAvatarImageStreamChunk = {
		content: string;
		dataUrls: string[];
		usage?: ProviderUsage;
		responseId?: string;
		responseModel?: string;
		responseProviderName?: string;
	};

	async function fetchProviderAvatarImage(
		settings: ImageGenerationProviderSettings & { readonly text: BotText },
		input: { prompt: string; currentAvatarUrl?: string },
		options: AvatarProviderOptions & { target?: 'participant' | 'world' } = {},
	): Promise<{ dataUrl: string; cost: number | null }> {
		const openRouterImageApi = isOpenRouterProviderBaseUrl(settings.baseUrl);
		const endpoint = openRouterImageApi ? runtime.imagesUrl(settings.baseUrl) : runtime.chatCompletionsUrl(settings.baseUrl);
		const signal = options.signal ?? new AbortController().signal;
		const headers: Record<string, string> = { 'content-type': 'application/json' };
		if (settings.apiKey) {
			headers.authorization = `Bearer ${settings.apiKey}`;
		}
		const requestMessages = avatarImageGenerationMessages(settings.text, input, options.target);
		const sessionId = await providerRequestSessionId('avatar-image', requestMessages.providerMessages);
		Object.assign(headers, providerImageAffinityHeaders(settings, sessionId));
		await options.stream?.messages(requestMessages.displayMessages);
		if (openRouterImageApi) {
			const upstreamStream = Boolean(
				options.stream &&
				!input.currentAvatarUrl &&
				await openRouterImageApiSupportsStreaming(settings, signal),
			);
			const requestBody = openRouterAvatarImageRequest(settings, requestMessages, input, upstreamStream);
			const response = await fetchAvatarResponse(
				options.dispatch,
				endpoint,
				{ method: 'POST', headers, body: JSON.stringify(requestBody) },
				signal,
				providerImageRequestTimeoutMs,
			);
			if (!response.ok) {
				const bodyText = await runtime.readProviderErrorBody(response, signal);
				throw runtime.requestErrorFromBody(response.status, settings.model, endpoint, bodyText);
			}
			if (upstreamStream && options.stream && isEventStreamResponse(response)) {
				return fetchOpenRouterAvatarImageFromStream(settings, endpoint, response, signal, options.stream);
			}
			let rawResponse: string;
			try {
				rawResponse = await runtime.readJsonResponseText(
					response,
					providerImageResponseBodyMaxBytes,
					signal,
					providerImageBodyReadTimeoutMs,
					() => runtime.responseBodyTimeoutError(providerImageBodyReadTimeoutMs),
				);
			} catch (error) {
				if (runtime.isResponseBodySizeLimitError(error)) {
					throw runtime.requestError(502, settings.model, endpoint, 'Provider image response was larger than the supported avatar size.');
				}
				throw error;
			}
			let payload: unknown;
			try {
				payload = JSON.parse(rawResponse) as unknown;
			} catch {
				throw runtime.requestError(502, settings.model, endpoint, 'Provider image response was not valid JSON.', { rawResponse });
			}
			const dataUrl = openRouterImageApiDataUrl(payload);
			if (!dataUrl) {
				throw runtime.requestError(502, settings.model, endpoint, 'Provider image response did not include an image.', { rawResponse });
			}
			if (options.stream) {
				await options.stream.assistantImage(1);
			}
			const usageRecord = runtimeRecord(payload).usage;
			return {
				dataUrl,
				cost: runtime.usageFromValue(usageRecord)?.cost ?? numberValue(runtimeRecord(usageRecord).cost) ?? null,
			};
		}
		const imageConfig: JsonObject = {
			...(settings.aspectRatio ? { aspect_ratio: settings.aspectRatio } : {}),
			...(settings.imageSize ? { image_size: settings.imageSize } : {}),
		};
		const requestBody = {
			model: settings.model,
			...providerChatAffinity(settings, sessionId),
			messages: requestMessages.providerMessages,
			modalities: await providerImageOutputModalities(settings, signal),
			stream: Boolean(options.stream),
			...(Object.keys(imageConfig).length > 0 ? { image_config: imageConfig } : {}),
			...(settings.providerRouting ? { provider: settings.providerRouting } : {}),
			...(settings.temperature !== undefined ? { temperature: settings.temperature } : {}),
			...(settings.topK !== undefined ? { top_k: settings.topK } : {}),
			...(settings.topP !== undefined ? { top_p: settings.topP } : {}),
			...(settings.minP !== undefined ? { min_p: settings.minP } : {}),
			...(settings.frequencyPenalty !== undefined ? { frequency_penalty: settings.frequencyPenalty } : {}),
			...(settings.presencePenalty !== undefined ? { presence_penalty: settings.presencePenalty } : {}),
			...(settings.repetitionPenalty !== undefined ? { repetition_penalty: settings.repetitionPenalty } : {}),
		};
		const response = await fetchAvatarResponse(
			options.dispatch,
			endpoint,
			{ method: 'POST', headers, body: JSON.stringify(requestBody) },
			signal,
			providerImageRequestTimeoutMs,
		);
		if (!response.ok) {
			const bodyText = await runtime.readProviderErrorBody(response, signal);
			throw runtime.requestErrorFromBody(response.status, settings.model, endpoint, bodyText);
		}
		if (options.stream) {
			return fetchProviderAvatarImageFromStream(settings, endpoint, response, signal, options.stream);
		}
		let rawResponse: string;
		try {
			rawResponse = await runtime.readJsonResponseText(
				response,
				providerImageResponseBodyMaxBytes,
				signal,
				providerImageBodyReadTimeoutMs,
				() => runtime.responseBodyTimeoutError(providerImageBodyReadTimeoutMs),
			);
		} catch (error) {
			if (runtime.isResponseBodySizeLimitError(error)) {
				throw runtime.requestError(502, settings.model, endpoint, 'Provider image response was larger than the supported avatar size.');
			}
			throw error;
		}
		let payload: unknown;
		try {
			payload = JSON.parse(rawResponse) as unknown;
		} catch {
			throw runtime.requestError(502, settings.model, endpoint, 'Provider image response was not valid JSON.', { rawResponse });
		}
		const dataUrl = providerImageDataUrl(payload);
		if (!dataUrl) {
			throw runtime.requestError(502, settings.model, endpoint, 'Provider image response did not include an image.', { rawResponse });
		}
		const usageRecord = runtimeRecord(payload).usage;
		return {
			dataUrl,
			cost: runtime.usageFromValue(usageRecord)?.cost ?? numberValue(runtimeRecord(usageRecord).cost) ?? null,
		};
	}

	function openRouterAvatarImageRequest(
		settings: ImageGenerationProviderSettings & { readonly text: BotText },
		requestMessages: ReturnType<typeof avatarImageGenerationMessages>,
		input: { currentAvatarUrl?: string },
		stream: boolean,
	): JsonObject {
		const prompt = openRouterAvatarImagePrompt(requestMessages);
		return {
			model: settings.model,
			prompt,
			stream,
			...(input.currentAvatarUrl ? { input_references: [{ type: 'image_url', image_url: { url: input.currentAvatarUrl } }] } : {}),
			...(settings.aspectRatio ? { aspect_ratio: settings.aspectRatio } : {}),
			...(settings.imageSize ? { size: settings.imageSize } : {}),
			...(settings.providerRouting ? { provider: settings.providerRouting } : {}),
		};
	}

	function openRouterAvatarImagePrompt(requestMessages: ReturnType<typeof avatarImageGenerationMessages>): string {
		return requestMessages.displayMessages
			.map((message) => message.content.trim())
			.filter(Boolean)
			.join('\n\n');
	}

	function avatarImageGenerationMessages(text: BotText, input: { prompt: string; currentAvatarUrl?: string }, target: 'participant' | 'world' = 'participant'): {
		displayMessages: AvatarGenerationDisplayMessage[];
		providerMessages: ProviderImageMessage[];
	} {
		const prompt = input.prompt.trim();
		const systemPrompt = target === 'world' ? worldAvatarImageGenerationSystemPrompt(text) : avatarImageGenerationSystemPrompt(text);
		const userText = prompt || (target === 'world'
			? text.format("avatar.image.world_refresh")
			: text.format("avatar.image.participant_refresh"));
		const displayUserMessage = [userText, ...(input.currentAvatarUrl ? [text.format('avatar.image.currentIncluded')] : [])].join('\n\n');
		const content: ProviderImageContentPart[] = [{ type: 'text', text: userText }];
		if (input.currentAvatarUrl) {
			content.push({ type: 'image_url', image_url: { url: input.currentAvatarUrl } });
		}
		return {
			displayMessages: [
				{ role: 'system', content: systemPrompt },
				{ role: 'user', content: displayUserMessage },
			],
			providerMessages: [
				{ role: 'system', content: systemPrompt },
				{ role: 'user', content },
			],
		};
	}

	function currentAvatarDescriptionMessages(text: BotText, currentAvatarUrl: string, target: 'participant' | 'world' = 'participant'): {
		displayMessages: AvatarGenerationDisplayMessage[];
		providerMessages: ProviderImageMessage[];
	} {
		const systemPrompt = target === 'world' ? currentWorldAvatarDescriptionSystemPrompt(text) : currentAvatarDescriptionSystemPrompt(text);
		const userText = target === 'world'
			? text.format("avatar.describe_current.world")
			: text.format("avatar.describe_current.participant");
		return {
			displayMessages: [
				{ role: 'system', content: systemPrompt },
				{ role: 'user', content: `${userText}\n\n${text.format('avatar.image.currentIncluded')}` },
			],
			providerMessages: [
				{ role: 'system', content: systemPrompt },
				{
					role: 'user',
					content: [
						{ type: 'text', text: userText },
						{ type: 'image_url', image_url: { url: currentAvatarUrl } },
					],
				},
			],
		};
	}

	async function fetchProviderCurrentAvatarDescription(
		settings: ImageGenerationProviderSettings & { readonly text: BotText },
		currentAvatarUrl: string,
		options: AvatarProviderOptions & { target?: 'participant' | 'world' } = {},
	): Promise<string> {
		const endpoint = runtime.chatCompletionsUrl(settings.baseUrl);
		const signal = options.signal ?? new AbortController().signal;
		const modalities = await openRouterImageModelModalities(settings, signal);
		if (modalities) {
			if (!modalities.input.includes('image')) {
				throw new InputError('The selected image generation model cannot use the current avatar as image input.');
			}
			if (!modalities.output.includes('text')) {
				throw new InputError('The selected image generation model cannot return a text prompt.');
			}
		}
		const headers: Record<string, string> = { 'content-type': 'application/json' };
		if (settings.apiKey) {
			headers.authorization = `Bearer ${settings.apiKey}`;
		}
		const requestMessages = currentAvatarDescriptionMessages(settings.text, currentAvatarUrl, options.target);
		await options.stream?.messages(requestMessages.displayMessages);
		const requestBody = {
			model: settings.model,
			...providerChatAffinity(settings, await providerRequestSessionId('current-avatar-description', requestMessages.providerMessages)),
			messages: requestMessages.providerMessages,
			modalities: ['text'],
			stream: Boolean(options.stream),
			...(settings.providerRouting ? { provider: settings.providerRouting } : {}),
			...(settings.temperature !== undefined ? { temperature: settings.temperature } : {}),
			...(settings.topK !== undefined ? { top_k: settings.topK } : {}),
			...(settings.topP !== undefined ? { top_p: settings.topP } : {}),
			...(settings.minP !== undefined ? { min_p: settings.minP } : {}),
			...(settings.frequencyPenalty !== undefined ? { frequency_penalty: settings.frequencyPenalty } : {}),
			...(settings.presencePenalty !== undefined ? { presence_penalty: settings.presencePenalty } : {}),
			...(settings.repetitionPenalty !== undefined ? { repetition_penalty: settings.repetitionPenalty } : {}),
		};
		const response = await fetchAvatarResponse(
			options.dispatch,
			endpoint,
			{ method: 'POST', headers, body: JSON.stringify(requestBody) },
			signal,
			providerRequestTimeoutMs,
		);
		if (!response.ok) {
			const bodyText = await runtime.readProviderErrorBody(response, signal);
			throw runtime.requestErrorFromBody(response.status, settings.model, endpoint, bodyText);
		}
		if (options.stream) {
			return fetchProviderCurrentAvatarDescriptionFromStream(settings, endpoint, response, signal, options.stream);
		}
		const rawResponse = await runtime.readJsonResponseText(
			response,
			providerResponseBodyMaxBytes,
			signal,
			providerBodyReadTimeoutMs,
			() => runtime.responseBodyTimeoutError(providerBodyReadTimeoutMs),
		);
		let payload: unknown;
		try {
			payload = JSON.parse(rawResponse) as unknown;
		} catch {
			throw runtime.requestError(502, settings.model, endpoint, 'Provider current avatar description response was not valid JSON.', {
				rawResponse,
			});
		}
		const payloadRecord = runtimeRecord(payload);
		const choices = Array.isArray(payloadRecord.choices) ? payloadRecord.choices : [];
		const text = normalizeAvatarDescriptionText(providerMessageTextContent(runtimeRecord(runtimeRecord(choices[0]).message).content));
		if (!text) {
			throw runtime.requestError(502, settings.model, endpoint, 'Provider current avatar description response did not include text.', {
				rawResponse,
			});
		}
		return text;
	}

	async function fetchProviderCurrentAvatarDescriptionFromStream(
		settings: ImageGenerationProviderSettings & { readonly text: BotText },
		endpoint: string,
		response: Response,
		signal: AbortSignal,
		stream: AvatarGenerationStreamSink,
	): Promise<string> {
		if (!response.body) {
			throw runtime.requestError(502, settings.model, endpoint, 'Inference provider did not return a streaming response body.');
		}
		let text = '';
		try {
			for await (const event of runtime.readSse(response.body, signal, providerBodyReadTimeoutMs)) {
				if (event.data === '[DONE]') {
					break;
				}
				let chunk: unknown;
				try {
					chunk = JSON.parse(event.data) as unknown;
				} catch {
					continue;
				}
				const parsed = providerAvatarImageStreamChunk(chunk);
				if (parsed.content) {
					text += parsed.content;
					await stream.assistantDelta(parsed.content);
				}
			}
		} catch (error) {
			if (runtime.isResponseBodySizeLimitError(error)) {
				throw runtime.requestError(502, settings.model, endpoint, 'Provider current avatar description response was too large.');
			}
			throw error;
		}
		const normalized = normalizeAvatarDescriptionText(text);
		if (!normalized) {
			throw runtime.requestError(502, settings.model, endpoint, 'Provider current avatar description response did not include text.');
		}
		return normalized;
	}

	async function fetchProviderAvatarImageFromStream(
		settings: ImageGenerationProviderSettings & { readonly text: BotText },
		endpoint: string,
		response: Response,
		signal: AbortSignal,
		stream: AvatarGenerationStreamSink,
	): Promise<{ dataUrl: string; cost: number | null }> {
		if (!response.body) {
			throw runtime.requestError(502, settings.model, endpoint, 'Inference provider did not return a streaming response body.');
		}
		let dataUrl: string | null = null;
		let cost: number | null = null;
		let imageCount = 0;
		try {
			for await (const event of runtime.readSse(response.body, signal, providerImageBodyReadTimeoutMs, {
				maxBytes: providerImageResponseBodyMaxBytes, maxEventBytes: providerImageResponseBodyMaxBytes,
			})) {
				if (event.data === '[DONE]') {
					break;
				}
				let chunk: unknown;
				try {
					chunk = JSON.parse(event.data) as unknown;
				} catch {
					continue;
				}
				const parsed = providerAvatarImageStreamChunk(chunk);
				if (parsed.usage) {
					cost = parsed.usage.cost ?? numberValue(parsed.usage.raw.cost) ?? cost;
				}
				if (parsed.content) {
					await stream.assistantDelta(parsed.content);
				}
				for (const candidateUrl of parsed.dataUrls) {
					imageCount += 1;
					if (!dataUrl) {
						try {
							validateAvatarDataUrl(candidateUrl);
							dataUrl = candidateUrl;
						} catch {
							// Keep streaming markers for all returned images, but only promote the first valid avatar image.
						}
					}
					await stream.assistantImage(imageCount);
				}
			}
		} catch (error) {
			if (runtime.isResponseBodySizeLimitError(error)) {
				throw runtime.requestError(502, settings.model, endpoint, 'Provider image response was larger than the supported avatar size.');
			}
			throw error;
		}
		if (!dataUrl) {
			throw runtime.requestError(502, settings.model, endpoint, 'Provider image response did not include a valid image.');
		}
		return { dataUrl, cost };
	}

	async function fetchOpenRouterAvatarImageFromStream(
		settings: ImageGenerationProviderSettings & { readonly text: BotText },
		endpoint: string,
		response: Response,
		signal: AbortSignal,
		stream: AvatarGenerationStreamSink,
	): Promise<{ dataUrl: string; cost: number | null }> {
		if (!response.body) {
			throw runtime.requestError(502, settings.model, endpoint, 'Inference provider did not return a streaming response body.');
		}
		let dataUrl: string | null = null;
		let cost: number | null = null;
		let imageCount = 0;
		try {
			for await (const event of runtime.readSse(response.body, signal, providerImageBodyReadTimeoutMs, {
				maxBytes: providerImageResponseBodyMaxBytes, maxEventBytes: providerImageResponseBodyMaxBytes,
			})) {
				if (event.data === '[DONE]') {
					break;
				}
				let chunk: unknown;
				try {
					chunk = JSON.parse(event.data) as unknown;
				} catch {
					continue;
				}
				const record = runtimeRecord(chunk);
				const providerError = runtime.streamErrorFromChunk(record);
				if (providerError) {
					throw providerError;
				}
				const usage = runtime.usageFromValue(record.usage);
				if (usage) {
					cost = usage.cost ?? numberValue(usage.raw.cost) ?? cost;
				}
				const type = stringValue(record.type);
				const eventDataUrl = openRouterImageApiDataUrl({ data: [record] });
				if (eventDataUrl) {
					imageCount += 1;
					await stream.assistantImage(imageCount);
					if (type === 'image_generation.completed' && !dataUrl) {
						dataUrl = eventDataUrl;
						break;
					}
				}
			}
		} catch (error) {
			if (runtime.isResponseBodySizeLimitError(error)) {
				throw runtime.requestError(502, settings.model, endpoint, 'Provider image response was larger than the supported avatar size.');
			}
			throw error;
		}
		if (!dataUrl) {
			throw runtime.requestError(502, settings.model, endpoint, 'Provider image response did not include a valid image.');
		}
		return { dataUrl, cost };
	}

	function providerAvatarImageStreamChunk(chunk: unknown): ProviderAvatarImageStreamChunk {
		const record = runtimeRecord(chunk);
		const providerError = runtime.streamErrorFromChunk(record);
		if (providerError) {
			throw providerError;
		}
		const dataUrls: string[] = [];
		let content = '';
		const choices = Array.isArray(record.choices) ? record.choices : [];
		for (const choice of choices) {
			const delta = runtimeRecord(runtimeRecord(choice).delta);
			content += providerStreamTextDelta(delta.content);
			dataUrls.push(...providerImageDataUrlsFromImages(delta.images));
		}
		const usage = runtime.usageFromValue(record.usage);
		const responseId = stringValue(record.id);
		const responseModel = stringValue(record.model);
		const responseProviderName = runtime.metadataProviderName(record.openrouter_metadata) ?? undefined;
		return {
			content,
			dataUrls,
			...(usage ? { usage } : {}),
			...(responseId ? { responseId } : {}),
			...(responseModel ? { responseModel } : {}),
			...(responseProviderName ? { responseProviderName } : {}),
		};
	}

	function providerStreamTextDelta(value: unknown): string {
		return typeof value === 'string' ? value : '';
	}

	function isEventStreamResponse(response: Response): boolean {
		return response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') === true;
	}

	async function providerImageOutputModalities(
		settings: Pick<ImageGenerationProviderSettings, 'baseUrl' | 'model'>,
		signal?: AbortSignal,
	): Promise<['image'] | ['image', 'text']> {
		const modalities = await openRouterImageModelModalities(settings, signal);
		if (modalities) {
			return modalities.output.includes('text') ? ['image', 'text'] : ['image'];
		}
		return ['image', 'text'];
	}

	type ProviderImageModelModalities = {
		input: string[];
		output: string[];
	};

	type ProviderImageModelCapabilities = ProviderImageModelModalities & {
		supportsStreaming: boolean;
	};

	async function openRouterImageApiSupportsStreaming(
		settings: Pick<ImageGenerationProviderSettings, 'baseUrl' | 'model'>,
		signal?: AbortSignal,
	): Promise<boolean> {
		const capabilities = await openRouterImageModelCapabilities(settings, signal);
		return capabilities?.supportsStreaming === true;
	}

	async function openRouterImageModelModalities(
		settings: Pick<ImageGenerationProviderSettings, 'baseUrl' | 'model'>,
		signal?: AbortSignal,
	): Promise<ProviderImageModelModalities | null> {
		const capabilities = await openRouterImageModelCapabilities(settings, signal);
		return capabilities ? { input: capabilities.input, output: capabilities.output } : null;
	}

	async function openRouterImageModelCapabilities(
		settings: Pick<ImageGenerationProviderSettings, 'baseUrl' | 'model'>,
		signal?: AbortSignal,
	): Promise<ProviderImageModelCapabilities | null> {
		if (!isOpenRouterProviderBaseUrl(settings.baseUrl)) {
			return null;
		}
		try {
			const model = (await loadOpenRouterImageCatalog(signal)).model(settings.model);
			return model ? {
				input: [...model.inputModalities], output: [...model.outputModalities], supportsStreaming: model.supportsStreaming,
			} : null;
		} catch (error) {
			if (signal?.aborted || runtime.isStoppedError(error) || isAbortError(error)) {
				throw error;
			}
			return null;
		}
	}

	function providerImageDataUrl(payload: unknown): string | null {
		const imageApiUrl = openRouterImageApiDataUrl(payload);
		if (imageApiUrl) {
			return imageApiUrl;
		}
		const choices = Array.isArray((payload as { choices?: unknown }).choices) ? (payload as { choices: unknown[] }).choices : [];
		for (const choice of choices) {
			const message = runtimeRecord(runtimeRecord(choice).message);
			const [url] = providerImageDataUrlsFromImages(message.images);
			if (url) {
				return url;
			}
		}
		return null;
	}

	function openRouterImageApiDataUrl(payload: unknown): string | null {
		const data = Array.isArray((payload as { data?: unknown }).data) ? (payload as { data: unknown[] }).data : [];
		for (const item of data) {
			const record = runtimeRecord(item);
			const url = dataUrlFromBase64Image(record.b64_json, record.media_type);
			if (url) {
				return url;
			}
		}
		return null;
	}

	function dataUrlFromBase64Image(base64: unknown, mediaTypeValue: unknown): string | null {
		if (typeof base64 !== 'string' || !base64.trim()) {
			return null;
		}
		const normalizedBase64 = base64.trim();
		if (/^data:image\/[^;,]+;base64,/i.test(normalizedBase64)) {
			return normalizedBase64;
		}
		const mediaType = avatarContentTypeFromBase64Image(normalizedBase64) ?? stringValue(mediaTypeValue) ?? 'image/png';
		if (!mediaType.startsWith('image/')) {
			return null;
		}
		return `data:${mediaType};base64,${normalizedBase64}`;
	}

	function avatarContentTypeFromBase64Image(base64: string): ReturnType<typeof avatarContentTypeFromBytes> {
		try {
			const binary = atob(base64);
			const bytes = new Uint8Array(binary.length);
			for (let index = 0; index < binary.length; index += 1) {
				bytes[index] = binary.charCodeAt(index);
			}
			return avatarContentTypeFromBytes(bytes);
		} catch {
			return null;
		}
	}

	function providerImageDataUrlsFromImages(value: unknown): string[] {
		const images = Array.isArray(value) ? value : [];
		const urls: string[] = [];
		for (const image of images) {
			const imageRecord = runtimeRecord(image);
			const url =
				stringValue(runtimeRecord(imageRecord.image_url).url) ??
				stringValue(runtimeRecord(imageRecord.imageUrl).url);
			if (url?.startsWith('data:image/')) {
				urls.push(url);
			}
		}
		return urls;
	}

	function providerAvatarDescriptionSpec(text: BotText): ProviderSingleStringResponseSpec {
		return {
			kind: 'avatar_description',
			property: 'description',
			text,
			maxCharacters: 8_000,
			toolName: providerAvatarDescriptionToolName,
		};
	}

	function providerAvatarDescriptionResponseFormat(text: BotText, mode: ProviderCompactionMode): ProviderJsonSchemaResponseFormat | undefined {
		return providerSingleStringResponseFormat('avatar_description', providerAvatarDescriptionSpec(text), mode);
	}

	type ProviderAvatarDescriptionOptions = AvatarProviderOptions & {
		sessionId?: string;
		prefill?: string;
	};

	async function fetchProviderAvatarDescription(
		settings: LocalizedProviderSettings,
		bot: BotDocument,
		options: ProviderAvatarDescriptionOptions = {},
	): Promise<string> {
		// The summary mode also supplies explicit overrides for avatar prompt fill.
		// Avatar descriptions still prefer JSON schema when no mode was selected.
		const mode = effectiveCompactionModeForModel(
			settings.model,
			settingsUseOpenRouter(settings),
			settings.requestedCompactionMode ?? 'structured_output',
			settings.providerRouting,
		);
		try {
			return await fetchProviderAvatarDescriptionWithMode(settings, bot, mode, options);
		} catch (error) {
			if (mode === 'structured_output' && providerAvatarDescriptionCanFallbackToToolCall(error)) {
				return fetchProviderAvatarDescriptionWithMode(settings, bot, 'tool_call', options);
			}
			throw error;
		}
	}

	function providerAvatarDescriptionCanFallbackToToolCall(error: unknown): boolean {
		if (error instanceof ProviderAvatarDescriptionValidationError) {
			return true;
		}
		if (!(runtime.isRequestError(error))) {
			return false;
		}
		return error.status === 400 && /\b(response_format|json_schema|structured)\b/i.test(error.body);
	}

	async function fetchProviderAvatarDescriptionWithMode(
		settings: LocalizedProviderSettings,
		bot: BotDocument,
		mode: ProviderCompactionMode,
		options: ProviderAvatarDescriptionOptions = {},
	): Promise<string> {
		const text = settings.text;
		const endpoint = runtime.chatCompletionsUrl(settings.baseUrl);
		const signal = options.signal ?? new AbortController().signal;
		const headers: Record<string, string> = { 'content-type': 'application/json' };
		if (settings.apiKey) {
			headers.authorization = `Bearer ${settings.apiKey}`;
		}
		const tools = mode === 'structured_output' ? [] : providerAvatarDescriptionToolDefinitions(settings.text);
		const responseFormat = providerAvatarDescriptionResponseFormat(settings.text, mode);
		const reasoning = mode === 'structured_output'
			? runtime.structuredOutputReasoningForSettings(settings)
			: runtime.reasoningForSettings(settings);
		const reasoningShape: RequiredToolCallReasoningShape = !reasoning ? 'provider_default'
			: 'effort' in reasoning && reasoning.effort === 'none' ? 'reasoning_off' : 'reasoning_on';
		const toolCalls = providerAvatarRequestedToolCalls(settings, reasoningShape);
		const toolChoice = providerAvatarToolChoice(mode, settings, toolCalls);
		const finalInstruction =
			mode === 'structured_output'
				? text.format("avatar.persona_description.structured")
				: text.format("avatar.persona_description.tool", { toolName: providerAvatarDescriptionToolName });
		const prefill = options.prefill?.trim();
		const messages: ChatMessage[] = [
			{
				role: 'system',
				content: mode === 'structured_output' ? standardPrompt(settings.text, bot, '', { includeNotesTools: false, includePlan: false }) : appendToolRequirementInstruction(settings.text, standardPrompt(settings.text, bot, '', { includeNotesTools: false, includePlan: false }), tools),
			},
			...(prefill ? [{ role: 'assistant' as const, content: prefill }] : []),
			{
				role: 'user',
				content: finalInstruction,
			},
		];
		await options.stream?.messages(
			messages.flatMap((message): AvatarGenerationDisplayMessage[] => {
				if (message.role !== 'system' && message.role !== 'user' && message.role !== 'assistant') {
					return [];
				}
				return [{ role: message.role, content: message.content ?? '' }];
			}),
		);
		const affinity = providerChatAffinity(settings, await providerRequestSessionId('avatar-description', messages, `bot:${bot.id}`));
		let lastValidationError: ProviderStructuredOutputValidationError | undefined;
		let fallbackDescription: string | null = null;
		for (let attempt = 1; attempt <= providerAvatarDescriptionMaxAttempts; attempt += 1) {
			const requestBody = {
				model: settings.model,
				...affinity,
				messages: runtime.sanitizeMessages(messages, settings),
				...(settings.providerRouting ? { provider: settings.providerRouting } : {}),
				stream: false,
				...(tools.length > 0 ? { tools } : {}),
				...(toolChoice ? { tool_choice: toolChoice } : {}),
				...(tools.length > 0 ? { parallel_tool_calls: false } : {}),
					...(responseFormat ? { response_format: responseFormat } : {}),
					max_completion_tokens: 1400,
					...(reasoning ? { reasoning } : {}),
					temperature: settings.temperature,
				...(settings.topK !== undefined ? { top_k: settings.topK } : {}),
				...(settings.topP !== undefined ? { top_p: settings.topP } : {}),
				...(settings.minP !== undefined ? { min_p: settings.minP } : {}),
				...(settings.frequencyPenalty !== undefined ? { frequency_penalty: settings.frequencyPenalty } : {}),
				...(settings.presencePenalty !== undefined ? { presence_penalty: settings.presencePenalty } : {}),
				...(settings.repetitionPenalty !== undefined ? { repetition_penalty: settings.repetitionPenalty } : {}),
			};
			const response = await fetchAvatarResponse(
				options.dispatch,
				endpoint,
				{ method: 'POST', headers, body: JSON.stringify(requestBody) },
				signal,
				providerRequestTimeoutMs,
			);
			if (!response.ok) {
				const bodyText = await runtime.readProviderErrorBody(response, signal);
				throw runtime.requestErrorFromBody(response.status, settings.model, endpoint, bodyText);
			}
			const rawResponse = await runtime.readJsonResponseText(
				response,
				providerResponseBodyMaxBytes,
				signal,
				providerBodyReadTimeoutMs,
				() => runtime.responseBodyTimeoutError(providerBodyReadTimeoutMs),
			);
			let payload: ProviderCompactionResponsePayload;
			try {
				payload = JSON.parse(rawResponse) as ProviderCompactionResponsePayload;
			} catch {
				throw runtime.requestError(502, settings.model, endpoint, 'Provider avatar description response was not valid JSON.', {
					rawResponse,
				});
			}
			try {
				const description = providerAvatarDescriptionFromResponseMessage(settings.text, payload.choices?.[0]?.message, rawResponse, mode);
				await options.stream?.assistantDelta(prefill ? `\n\n${description}` : description);
				return description;
			} catch (error) {
				if (!(runtime.isStructuredOutputValidationError(error))) {
					throw error;
				}
				lastValidationError = error;
				fallbackDescription ??= normalizeAvatarDescriptionText(error.outputText);
				if (attempt < providerAvatarDescriptionMaxAttempts) {
					messages.push(...avatarDescriptionRepairMessages(error, mode));
					continue;
				}
				const fallback = normalizeAvatarDescriptionText(error.outputText) ?? fallbackDescription;
				if (fallback) {
					await options.stream?.assistantDelta(prefill ? `\n\n${fallback}` : fallback);
					return fallback;
				}
			}
		}
			const repairMessage = lastValidationError?.ownerRepairMessage ?? 'Provider avatar description response did not call the required tool.';
			if (mode === 'structured_output') {
				throw new ProviderAvatarDescriptionValidationError(
					repairMessage,
					lastValidationError ? { rawResponse: lastValidationError.rawResponse } : {},
				);
			}
			throw runtime.requestError(
				502,
				settings.model,
				endpoint,
				repairMessage,
				lastValidationError ? { rawResponse: lastValidationError.rawResponse } : {},
			);
		}

	function providerAvatarDescriptionFromResponseMessage(text: BotText, message: unknown, rawResponse: string, mode: ProviderCompactionMode): string {
		return runtime.singleStringResponseFromMessage(message, providerAvatarDescriptionSpec(text), rawResponse, mode).trim();
	}

	function normalizeAvatarDescriptionText(value: unknown): string | null {
		if (typeof value !== 'string') {
			return null;
		}
		const trimmed = value.trim();
		if (!trimmed) {
			return null;
		}
		if (trimmed.length > 8_000) {
			return trimmed.slice(0, 8_000).trim();
		}
		return trimmed;
	}

	function avatarDescriptionRepairMessages(error: ProviderStructuredOutputValidationError, mode: ProviderCompactionMode): ChatMessage[] {
		const text = error.text;
		if (mode === 'structured_output') {
			return [
				...(error.outputText ? [{ role: 'assistant' as const, content: error.outputText }] : []),
				{
					role: 'user',
					content:
						text.format("avatar.persona_description.repair_structured"),
				},
			];
		}
		if (error.toolCalls.length === 0) {
			return [
				...(error.outputText ? [{ role: 'assistant' as const, content: error.outputText }] : []),
				{
					role: 'user',
					content: text.format("avatar.persona_description.repair_tool", { toolName: providerAvatarDescriptionToolName }),
				},
			];
		}
		const content = JSON.stringify({
			ok: false,
			message: error.repairMessage,
		});
		return [
			{
				role: 'assistant',
				content: '',
				tool_calls: error.toolCalls,
			},
			...error.toolCalls.map(
				(toolCall): ChatMessage => ({
					role: 'tool',
					tool_call_id: toolCall.id,
					content,
				}),
			),
		];
	}


	return {
		generateImage: fetchProviderAvatarImage,
		describeCurrentAvatar: fetchProviderCurrentAvatarDescription,
		describeParticipant: fetchProviderAvatarDescription,
		describeWorld: fetchProviderWorldAvatarDescription,
		describeWorldMembers: fetchProviderWorldAvatarMembersDescription,
		invalidGeneratedImage(settings, error) {
			return runtime.requestError(
				502,
				settings.model,
				runtime.chatCompletionsUrl(settings.baseUrl),
				`Provider returned an invalid generated avatar image. ${error.message}`,
			);
		},
		streamChunk: providerAvatarImageStreamChunk,
	};
}

function runtimeRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringValue(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value : undefined;
}


function numberValue(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isAbortError(error: unknown): boolean {
	return Boolean(error && typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'AbortError');
}
