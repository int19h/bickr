import { readableReasoningFormat } from '@bickr/shared/model';
import type { AgentLogStreamDelta } from '@bickr/shared/model';
import { reasoningDetailForStream } from './reasoning-stream';
import { fetchProviderResponse, ProviderTransportError } from '@bickr/shared/provider-transport';
import {
	providerBodyReadTimeoutMs,
	providerResponseBodyMaxBytes,
	providerFailureRawResponseMaxCharacters,
	providerStreamIdleTimeoutMs,
	providerStreamOutputTimeoutMs,
} from '../constants';
import {
	ProviderEmptyResponseError,
	ProviderRequestTimeoutError,
	ProviderResponseBodyTimeoutError,
	ProviderResponseInterruptedError,
	ProviderStreamIncompleteError,
	ProviderStreamIdleTimeoutError,
	ResponseBodySizeLimitError,
	RuntimeOperationTimeoutError,
	TickStoppedError,
} from '../errors';
import { StreamReasoningDetails } from './reasoning-stream';
import { SseFrameBuffer } from './sse-frames';
import { providerFinish } from './finish-reason';
import type { ProviderResponse, ProviderUsage, ReasoningDetail, ToolCall } from '../types';

type ReadTextOptions = {
	signal?: AbortSignal;
	timeoutMs?: number;
	timeoutError?: () => Error;
};

type ReadTextResult = {
	text: string;
	truncated: boolean;
};

export type ProviderErrorBody = ReadTextResult & { excerpt: string };
const providerErrorParseMaxBytes = 16 * 1024;
const providerErrorExcerptMaxBytes = 1_200;

export function providerErrorExcerpt(text: string, truncated = false): string {
	return boundedProviderErrorText(text, providerErrorExcerptMaxBytes, truncated);
}

export function providerErrorRetryBody(text: string, truncated = false): string {
	return boundedProviderErrorText(text, providerErrorParseMaxBytes, truncated);
}

function boundedProviderErrorText(text: string, maxBytes: number, truncated: boolean): string {
	const bytes = new Uint8Array(Math.min(maxBytes, text.length * 3));
	const { read, written } = new TextEncoder().encodeInto(text, bytes);
	if (read < text.length) return `${new TextDecoder().decode(bytes.subarray(0, written)).trim()}...`;
	return truncated ? `${text.trim()}...` : text.trim();
}

type SseEvent = { data: string; raw: string };

type ProviderSseChunk = {
	id?: unknown;
	model?: unknown;
	usage?: unknown;
	error?: unknown;
	openrouter_metadata?: unknown;
	choices?: Array<{
		finish_reason?: unknown;
		native_finish_reason?: unknown;
		delta?: {
			content?: string;
			reasoning?: string;
			reasoning_content?: string;
			reasoning_details?: ReasoningDetail[];
			tool_calls?: Array<{
				index: number;
				id?: string;
				type?: 'function';
				function?: { name?: string; arguments?: string };
			}>;
		};
	}>;
};

export type ProviderSseRuntime = {
	stringValue(value: unknown): string | undefined;
	usageFromValue(value: unknown): ProviderUsage | undefined;
	metadataProviderName(value: unknown): string | null;
	streamErrorFromChunk(chunk: ProviderSseChunk): Error | null;
	normalizeReasoningDetails(details: readonly unknown[]): ReasoningDetail[];
	repairInvalidUnicodeText(text: string): string;
	repairInvalidUnicodeValue<T>(value: T): { value: T };
	isAbortError(error: unknown): boolean;
	throwIfStopped(runId: string, signal: AbortSignal): void;
	broadcastProviderDelta(runId: string, streamSeq: number, payload: AgentLogStreamDelta): void;
};

export async function readProviderErrorBody(response: Response, signal: AbortSignal): Promise<ProviderErrorBody> {
	try {
		const result = await readTextFromStream(response.body, providerErrorParseMaxBytes, {
			signal,
			timeoutMs: providerBodyReadTimeoutMs,
			timeoutError: () => new ProviderResponseBodyTimeoutError(providerBodyReadTimeoutMs),
		});
		return { ...result, excerpt: providerErrorExcerpt(result.text, result.truncated) };
	} catch (error) {
		if (error instanceof TickStoppedError || isAbortError(error) || error instanceof ProviderTransportError || error instanceof ProviderResponseBodyTimeoutError) {
			throw error;
		}
		const text = 'Failed to read the provider error response.';
		return { text: '', excerpt: text, truncated: false };
	}
}

export async function readJsonResponse(
	response: Response,
	maxBytes: number,
	signal: AbortSignal,
	timeoutMs: number,
	timeoutError: () => Error,
): Promise<unknown> {
	return JSON.parse(await readJsonResponseText(response, maxBytes, signal, timeoutMs, timeoutError));
}

export async function readJsonResponseText(
	response: Response,
	maxBytes: number,
	signal: AbortSignal,
	timeoutMs: number,
	timeoutError: () => Error,
): Promise<string> {
	const result = await readTextFromStream(response.body, maxBytes, {
		signal,
		timeoutMs,
		timeoutError,
	});
	if (result.truncated) {
		throw new ResponseBodySizeLimitError(maxBytes);
	}
	return result.text;
}

export async function readLimitedText(
	stream: ReadableStream<Uint8Array> | null,
	maxBytes: number,
	options: ReadTextOptions = {},
): Promise<string> {
	const result = await readTextFromStream(stream, maxBytes, options);
	const trimmed = result.text.trim();
	return result.truncated ? `${trimmed}...` : trimmed;
}

export async function readTextFromStream(
	stream: ReadableStream<Uint8Array> | null,
	maxBytes: number,
	options: ReadTextOptions = {},
): Promise<ReadTextResult> {
	if (!stream) {
		return { text: '', truncated: false };
	}
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = '';
	let bytesRead = 0;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	let abortListener: (() => void) | undefined;
	const cancelReader = (reason: string) => {
		void reader.cancel(reason).catch(() => {
			// The stream may already have completed or been canceled by the peer.
		});
	};
	const timeoutMs = options.timeoutMs;
	const timeoutPromise =
		timeoutMs === undefined
			? undefined
			: new Promise<never>((_, reject) => {
					timeout = setTimeout(() => {
						const error = options.timeoutError ? options.timeoutError() : new RuntimeOperationTimeoutError('Response body read', timeoutMs);
						// Reject first: cancellation can resolve the pending read as EOF.
						reject(error);
						cancelReader(error.message);
					}, timeoutMs);
				});
	let abortPromise: Promise<never> | undefined;
	if (options.signal) {
		if (options.signal.aborted) {
			cancelReader('This Bickr visit was stopped.');
			throw new TickStoppedError();
		}
		abortPromise = new Promise<never>((_, reject) => {
			abortListener = () => {
				reject(new TickStoppedError());
				cancelReader('This Bickr visit was stopped.');
			};
			options.signal?.addEventListener('abort', abortListener, { once: true });
		});
	}
	const read = () => Promise.race([reader.read(), ...(timeoutPromise ? [timeoutPromise] : []), ...(abortPromise ? [abortPromise] : [])]);
	try {
		while (true) {
			if (bytesRead >= maxBytes) {
				const { done } = await read();
				if (done) {
					text += decoder.decode();
					return { text, truncated: false };
				}
				cancelReader('Response body byte limit reached.');
				return { text, truncated: true };
			}
			const { done, value } = await read();
			if (done) {
				text += decoder.decode();
				return { text, truncated: false };
			}
			const remaining = maxBytes - bytesRead;
			const chunk = value.byteLength > remaining ? value.slice(0, remaining) : value;
			bytesRead += chunk.byteLength;
			const truncated = value.byteLength > remaining;
			text += decoder.decode(chunk, { stream: !truncated });
			if (value.byteLength > remaining) {
				cancelReader('Response body byte limit reached.');
				return { text, truncated: true };
			}
		}
	} finally {
		if (timeout !== undefined) {
			clearTimeout(timeout);
		}
		if (options.signal && abortListener) {
			options.signal.removeEventListener('abort', abortListener);
		}
		try {
			reader.releaseLock();
		} catch {
			// A canceled read can still be settling after the caller has moved on.
		}
	}
}

export function isAbortError(error: unknown): boolean {
	return Boolean(error && typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'AbortError');
}

function sseEventData(raw: string): string {
	return raw
		.split(/\r?\n/)
		.filter((line) => line.startsWith('data:'))
		.map((line) => line.slice(5).trim())
		.join('\n');
}

export type SseReadOptions = {
	maxBytes?: number;
	maxEventBytes?: number;
	outputDeadline?: { at: () => number; error: Error };
};

export async function* readSse(
	stream: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	idleTimeoutMs = providerStreamIdleTimeoutMs,
	options: SseReadOptions = {},
): AsyncGenerator<SseEvent> {
	const reader = stream.getReader();
	let bytesRead = 0;
	let ended = false;
	const maxBytes = options.maxBytes ?? providerResponseBodyMaxBytes;
	const maxEventBytes = options.maxEventBytes ?? maxBytes;
	const frames = new SseFrameBuffer(maxEventBytes);
	try {
		while (true) {
			if (signal?.aborted) {
				throw new TickStoppedError();
			}
			// Each read gets a fresh transport budget. Only published output moves the visit deadline.
			const deadline = options.outputDeadline;
			const remaining = deadline ? deadline.at() - Date.now() : Infinity;
			if (deadline && remaining <= 0) throw deadline.error;
			const { done, value } = deadline && remaining <= idleTimeoutMs
				? await readStreamChunk(reader, remaining, () => deadline.error, signal)
				: await readStreamChunk(reader, idleTimeoutMs, () => new ProviderStreamIdleTimeoutError(idleTimeoutMs), signal);
			if (signal?.aborted) {
				throw new TickStoppedError();
			}
			if (done) {
				ended = true;
				const raw = frames.finish();
				const data = sseEventData(raw);
				if (data) yield { data, raw };
				break;
			}
			bytesRead += value.byteLength;
			if (bytesRead > maxBytes) throw new ResponseBodySizeLimitError(maxBytes);
			for (const raw of frames.push(value)) {
				const data = sseEventData(raw);
				if (data) yield { data, raw };
			}
		}
	} finally {
		if (!ended) void reader.cancel('Provider stream consumer finished.').catch(() => {});
		try {
			reader.releaseLock();
		} catch {
			// A timed-out read can still be settling after we have rejected the provider stream.
		}
	}
}

async function readStreamChunk(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	idleTimeoutMs: number,
	timeoutError: () => Error = () => new ProviderStreamIdleTimeoutError(idleTimeoutMs),
	signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
	if (signal?.aborted) {
		void reader.cancel('This Bickr visit was stopped.').catch(() => {
			// The stream may already be closed or aborted by the provider.
		});
		throw new TickStoppedError();
	}
	let timeout: ReturnType<typeof setTimeout> | undefined;
	let abortListener: (() => void) | undefined;
	const cancelReader = (reason: string) => {
		void reader.cancel(reason).catch(() => {
			// The stream may already be closed or aborted by the provider.
		});
	};
	const abortPromise = signal
		? new Promise<never>((_, reject) => {
				abortListener = () => {
					reject(new TickStoppedError());
					cancelReader('This Bickr visit was stopped.');
				};
				signal.addEventListener('abort', abortListener, { once: true });
			})
		: undefined;
	try {
		return await Promise.race([
			reader.read(),
			...(abortPromise ? [abortPromise] : []),
			new Promise<never>((_, reject) => {
				timeout = setTimeout(() => {
					const error = timeoutError();
					reject(error);
					cancelReader(error.message);
				}, idleTimeoutMs);
			}),
		]);
	} finally {
		if (timeout !== undefined) {
			clearTimeout(timeout);
		}
		if (signal && abortListener) {
			signal.removeEventListener('abort', abortListener);
		}
	}
}

export async function providerFetchWithHeaderTimeout(
	endpoint: string,
	init: RequestInit,
	signal: AbortSignal,
	timeoutMs: number,
	onDispatch?: () => void,
): Promise<Response> {
	return withAbortableTimeout(
		signal,
		timeoutMs,
		() => new ProviderRequestTimeoutError(timeoutMs),
		(timeoutSignal) => fetchProviderResponse(endpoint, { ...init, signal: timeoutSignal }, onDispatch),
	);
}

export async function withStandaloneTimeout<T>(operation: string, timeoutMs: number, run: () => Promise<T>): Promise<T> {
	const parent = new AbortController();
	return withAbortableTimeout(
		parent.signal,
		timeoutMs,
		() => new RuntimeOperationTimeoutError(operation, timeoutMs),
		() => run(),
	);
}

export async function withAbortableTimeout<T>(
	signal: AbortSignal,
	timeoutMs: number,
	timeoutError: () => Error,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	if (signal.aborted) {
		throw new TickStoppedError();
	}
	const controller = new AbortController();
	let timedOut = false;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	let abortFromParent: (() => void) | undefined;
	const abortPromise = new Promise<never>((_, reject) => {
		abortFromParent = () => {
			reject(new TickStoppedError());
			controller.abort();
		};
		signal.addEventListener('abort', abortFromParent, { once: true });
	});
	const timeoutPromise = new Promise<never>((_, reject) => {
		timeout = setTimeout(() => {
			timedOut = true;
			// An abort listener can settle the operation synchronously.
			reject(timeoutError());
			controller.abort();
		}, timeoutMs);
	});
	try {
		return await Promise.race([run(controller.signal), abortPromise, timeoutPromise]);
	} catch (error) {
		if (timedOut) {
			throw timeoutError();
		}
		if (signal.aborted) {
			throw new TickStoppedError();
		}
		throw error;
	} finally {
		if (timeout !== undefined) {
			clearTimeout(timeout);
		}
		if (abortFromParent) {
			signal.removeEventListener('abort', abortFromParent);
		}
	}
}

export function providerResponseIsEmpty(response: Pick<ProviderResponse, 'content' | 'reasoning' | 'reasoningDetails' | 'toolCalls'>): boolean {
	return providerResponsePartsAreEmpty(response.content, response.reasoning, response.reasoningDetails, response.toolCalls);
}

function providerResponsePartsAreEmpty(
	content: unknown,
	reasoning: unknown,
	reasoningDetails: readonly unknown[],
	toolCalls: readonly unknown[],
): boolean {
	return !hasProviderHistoryText(content) && !hasProviderHistoryText(reasoning) && reasoningDetails.length === 0 && toolCalls.length === 0;
}

export function hasProviderHistoryText(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

function appendRawResponsePreview(current: string, next: string): string {
	if (current.length >= providerFailureRawResponseMaxCharacters) {
		return current;
	}
	return `${current}${next}`.slice(0, providerFailureRawResponseMaxCharacters);
}

export async function consumeProviderResponse(
	runId: string,
	streamSeq: number,
	stream: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	runtime: ProviderSseRuntime,
	generationResponseId?: string,
	dispatchedAt = Date.now(),
): Promise<ProviderResponse> {
	let content = '';
	let hasContentText = false;
	const reasoningStream = new StreamReasoningDetails();
	let completed = false;
	const toolCalls = new Map<number, ToolCall>();
	let usage: ProviderUsage | undefined;
	let responseId: string | undefined = generationResponseId;
	let responseModel: string | undefined;
	let responseProviderName: string | undefined;
	let finishReason = '';
	let nativeFinishReason = '';
	let rawResponse = '';
	let skippedRawResponse = '';
	let lastOutputAt = dispatchedAt;
	const outputTimeout = new ProviderStreamIdleTimeoutError(providerStreamOutputTimeoutMs);
	const outputDeadline = { at: () => lastOutputAt + providerStreamOutputTimeoutMs, error: outputTimeout };
	const publish = (delta: AgentLogStreamDelta) => {
		lastOutputAt = Date.now();
		runtime.broadcastProviderDelta(runId, streamSeq, delta);
	};
	try {
		for await (const event of readSse(stream, signal, providerStreamIdleTimeoutMs, { outputDeadline })) {
			runtime.throwIfStopped(runId, signal);
			const rawPreviewCaptured = (!hasContentText && !reasoningStream.hasReadableText && reasoningStream.empty && toolCalls.size === 0);
			if (rawPreviewCaptured) {
				rawResponse = appendRawResponsePreview(rawResponse, event.raw);
			}
			if (event.data === '[DONE]') {
				completed = true;
				break;
			}
			let chunk: ProviderSseChunk;
			try {
				chunk = JSON.parse(event.data) as typeof chunk;
			} catch {
				if (!rawPreviewCaptured) {
					rawResponse = appendRawResponsePreview(rawResponse, event.raw);
				}
				skippedRawResponse = appendRawResponsePreview(skippedRawResponse, event.raw);
				continue;
			}
			responseId = responseId ?? runtime.stringValue(chunk.id);
			responseModel = runtime.stringValue(chunk.model) ?? responseModel;
			usage = runtime.usageFromValue(chunk.usage) ?? usage;
			responseProviderName = runtime.metadataProviderName(chunk.openrouter_metadata) ?? responseProviderName;
			const providerError = runtime.streamErrorFromChunk(chunk);
			if (providerError) {
				throw providerError;
			}
			const choice = chunk.choices?.[0];
			// The final chunk usually carries the finish reason, sometimes with an empty delta.
			finishReason = runtime.stringValue(choice?.finish_reason) ?? finishReason;
			nativeFinishReason = runtime.stringValue(choice?.native_finish_reason) ?? nativeFinishReason;
			const delta = choice?.delta;
			if (!delta) {
				continue;
			}
			if (typeof delta.content === 'string' && delta.content) {
				content += delta.content;
				hasContentText ||= delta.content.trim().length > 0;
				publish({ kind: 'content', text: delta.content });
			}
			// Structured details are authoritative within a chunk. Select once for the stream and the final reply.
			if (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0) {
				reasoningStream.append(delta.reasoning_details);
				for (const detail of delta.reasoning_details) {
					const part = reasoningDetailForStream(detail);
					publish(part.kind === 'readable'
						? { kind: 'reasoning', source: 'detail', part, text: part.text }
						: { kind: 'reasoning', source: 'detail', part });
				}
			} else {
				const plainReasoning = delta.reasoning ?? delta.reasoning_content;
				if (typeof plainReasoning === 'string' && plainReasoning) {
					reasoningStream.appendPlain(plainReasoning);
					publish({ kind: 'reasoning', source: 'plain', text: plainReasoning });
				}
			}
			for (const part of delta.tool_calls ?? []) {
				const current =
					toolCalls.get(part.index) ??
					({
						id: part.id ?? `tool-${part.index}`,
						type: 'function',
						function: { name: '', arguments: '' },
					} satisfies ToolCall);
				if (part.id) {
					current.id = part.id;
				}
				if (part.function?.name) {
					current.function.name += part.function.name;
				}
				if (part.function?.arguments) {
					current.function.arguments += part.function.arguments;
				}
				toolCalls.set(part.index, current);
				publish({ kind: 'tool_call', part: {
					index: part.index,
					...(part.id === undefined ? {} : { id: part.id }),
					...(part.type === undefined ? {} : { type: part.type }),
					...(part.function === undefined ? {} : { function: {
						...(part.function.name === undefined ? {} : { name: part.function.name }),
						...(part.function.arguments === undefined ? {} : { arguments: part.function.arguments }),
					} }),
				} });
			}
		}
		if (!completed) throw new ProviderStreamIncompleteError();
	} catch (error) {
		// The provider may still bill for generation at the output deadline. Use the
		// interrupted-response path to keep the reply and usage without replaying it.
		if (error === outputTimeout || error instanceof TickStoppedError || runtime.isAbortError(error) || error instanceof ProviderStreamIncompleteError) {
			throw new ProviderResponseInterruptedError(
				{
					content,
					reasoning: reasoningStream.readableText(),
					reasoningFormat: readableReasoningFormat,
					reasoningDetails: reasoningStream.finish(runtime.normalizeReasoningDetails),
					toolCalls: [...toolCalls.values()].filter((tool) => tool.function.name),
					...(rawResponse ? { rawResponse } : {}),
					...(skippedRawResponse ? { skippedRawResponse } : {}),
					...(usage ? { usage } : {}),
					...(responseId ? { responseId } : {}),
					...(responseModel ? { responseModel } : {}),
					...(responseProviderName ? { responseProviderName } : {}),
				},
				error,
			);
		}
		throw error;
	}
	const finish = providerFinish(finishReason, nativeFinishReason);
	const response = {
		content: runtime.repairInvalidUnicodeText(content),
		reasoning: runtime.repairInvalidUnicodeText(reasoningStream.readableText()),
		reasoningFormat: readableReasoningFormat,
		reasoningDetails: runtime.repairInvalidUnicodeValue(reasoningStream.finish(runtime.normalizeReasoningDetails)).value,
		toolCalls: [...toolCalls.values()].filter((tool) => tool.function.name),
		...(rawResponse ? { rawResponse } : {}),
		...(skippedRawResponse ? { skippedRawResponse } : {}),
		...(usage ? { usage } : {}),
		...(responseId ? { responseId } : {}),
		...(responseModel ? { responseModel } : {}),
		...(responseProviderName ? { responseProviderName } : {}),
		...(finish ? { finish } : {}),
	};
	// A model can spend the whole output limit on reasoning that it does not
	// expose. That reply is cut off, not empty, and the loop reports the limit.
	if (finish?.kind !== 'output_limit' && providerResponseIsEmpty(response)) {
		throw new ProviderEmptyResponseError(response.rawResponse, {
			...(responseId ? { responseId } : {}),
			...(responseModel ? { responseModel } : {}),
			...(usage ? { usage } : {}),
		});
	}
	return response;
}
