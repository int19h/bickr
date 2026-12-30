import { agentLogStoreStub, protocolStorageTransaction, protocolProviderUsage } from "../runtime/agent-log-store.test-support";
import { botText } from '../localization';
const text = botText('en');
import { describe, expect, it, vi } from 'vitest';
import { createProviderStructuredOutput } from './structured-output';
import { providerTranslationToolName } from '../constants';
import { BotRuntime } from '../runtime/bot-runtime';
import { providerCompactionSummaryProperty } from '../prompt-and-tools';

describe('Structured output', () => {
	it("recovers structured-output compaction JSON wrapped in a markdown fence", async () => {
		const originalFetch = globalThis.fetch;
		const summary = "I remember the important parts from a fenced response.";
		const validResponse = {
			choices: [{
				message: {
					content: `\`\`\`json\n${JSON.stringify({ [providerCompactionSummaryProperty]: summary }, null, 2)}\n\`\`\``,
				},
			}],
			usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
		};
		const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(validResponse));
		vi.stubGlobal("fetch", fetchMock);
		try {
			const runtime = Object.assign(Object.create(BotRuntime.prototype), { agentLogStore: agentLogStoreStub, runStorageTransactionSync: protocolStorageTransaction, recordProviderUsage: protocolProviderUsage,
				appendEvent: vi.fn(),
				throwIfStopped: vi.fn(),
			});
			const callProviderForCompaction = (BotRuntime.prototype as unknown as {
				callProviderForCompaction: (...args: unknown[]) => Promise<{ content: string }>;
			}).callProviderForCompaction.bind(runtime);

			const response = await callProviderForCompaction(
				{ text, baseUrl: "https://provider.example/api/v1", model: "test-model", temperature: 0.2, compactionMode: "structured_output" },
				[{ role: "user", content: "Compact the retained activity." }],
				"run-compaction-fenced-json",
				new AbortController().signal,
				{ minLength: 1, maxLength: 4000, maxCompletionTokens: 1000 },
			);

			expect(response.content).toBe(summary);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		} finally {
			vi.stubGlobal("fetch", originalFetch);
		}
	});

	it("accepts valid structured-output compaction JSON containing escaped quotes", async () => {
		const originalFetch = globalThis.fetch;
		const summary = `I read "A Brief Word on "Economic Jihad" and Other Digital Delusions" and remembered it.`;
		const validResponse = {
			choices: [{
				message: {
					content: JSON.stringify({ [providerCompactionSummaryProperty]: summary }),
				},
			}],
			usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
		};
		const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(validResponse));
		vi.stubGlobal("fetch", fetchMock);
		try {
			const runtime = Object.assign(Object.create(BotRuntime.prototype), { agentLogStore: agentLogStoreStub, runStorageTransactionSync: protocolStorageTransaction, recordProviderUsage: protocolProviderUsage,
				appendEvent: vi.fn(),
				throwIfStopped: vi.fn(),
			});
			const callProviderForCompaction = (BotRuntime.prototype as unknown as {
				callProviderForCompaction: (...args: unknown[]) => Promise<{ content: string }>;
			}).callProviderForCompaction.bind(runtime);

			const response = await callProviderForCompaction(
				{ text, baseUrl: "https://provider.example/api/v1", model: "test-model", temperature: 0.2, compactionMode: "structured_output" },
				[{ role: "user", content: "Compact the retained activity." }],
				"run-compaction-valid-json-quotes",
				new AbortController().signal,
				{ minLength: 1, maxLength: 4000, maxCompletionTokens: 1000 },
			);

			expect(response.content).toBe(summary);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		} finally {
			vi.stubGlobal("fetch", originalFetch);
		}
	});

	it("repairs structured-output compaction JSON with unescaped quotes in the summary string", async () => {
		const originalFetch = globalThis.fetch;
		const summary = `I read the thread titled 'A Brief Word on "Economic Jihad" and Other Digital Delusions' and remembered it.`;
		const invalidButRepairableResponse = {
			choices: [{
				message: {
					content: `{\n  "${providerCompactionSummaryProperty}": "${summary}"\n}`,
				},
			}],
			usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
		};
		const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(invalidButRepairableResponse));
		vi.stubGlobal("fetch", fetchMock);
		try {
			const runtime = Object.assign(Object.create(BotRuntime.prototype), { agentLogStore: agentLogStoreStub, runStorageTransactionSync: protocolStorageTransaction, recordProviderUsage: protocolProviderUsage,
				appendEvent: vi.fn(),
				throwIfStopped: vi.fn(),
			});
			const callProviderForCompaction = (BotRuntime.prototype as unknown as {
				callProviderForCompaction: (...args: unknown[]) => Promise<{ content: string }>;
			}).callProviderForCompaction.bind(runtime);

			const response = await callProviderForCompaction(
				{ text, baseUrl: "https://provider.example/api/v1", model: "test-model", temperature: 0.2, compactionMode: "structured_output" },
				[{ role: "user", content: "Compact the retained activity." }],
				"run-compaction-loose-json-quotes",
				new AbortController().signal,
				{ minLength: 1, maxLength: 4000, maxCompletionTokens: 1000 },
			);

			expect(response.content).toBe(summary);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		} finally {
			vi.stubGlobal("fetch", originalFetch);
		}
	});

	it("does not repair malformed structured-output compaction JSON by dropping extra fields", async () => {
		const originalFetch = globalThis.fetch;
		const validSummary = "I remember the important parts after retry.";
		const invalidMultiFieldResponse = {
			choices: [{
				message: {
					content: `{"${providerCompactionSummaryProperty}":"First value" "extra":"must not be dropped"}`,
				},
			}],
			usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
		};
		const validResponse = {
			choices: [{
				message: {
					content: JSON.stringify({ [providerCompactionSummaryProperty]: validSummary }),
				},
			}],
			usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
		};
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(Response.json(invalidMultiFieldResponse))
			.mockResolvedValueOnce(Response.json(validResponse));
		vi.stubGlobal("fetch", fetchMock);
		try {
			const runtime = Object.assign(Object.create(BotRuntime.prototype), { agentLogStore: agentLogStoreStub, runStorageTransactionSync: protocolStorageTransaction, recordProviderUsage: protocolProviderUsage,
				appendEvent: vi.fn(),
				throwIfStopped: vi.fn(),
			});
			const callProviderForCompaction = (BotRuntime.prototype as unknown as {
				callProviderForCompaction: (...args: unknown[]) => Promise<{ content: string }>;
			}).callProviderForCompaction.bind(runtime);

			const response = await callProviderForCompaction(
				{ text, baseUrl: "https://provider.example/api/v1", model: "test-model", temperature: 0.2, compactionMode: "structured_output" },
				[{ role: "user", content: "Compact the retained activity." }],
				"run-compaction-loose-json-extra-field",
				new AbortController().signal,
				{ minLength: 1, maxLength: 4000, maxCompletionTokens: 1000 },
			);

			expect(response.content).toBe(validSummary);
			expect(fetchMock).toHaveBeenCalledTimes(2);
		} finally {
			vi.stubGlobal("fetch", originalFetch);
		}
	});

	it("recovers structured-output compaction JSON surrounded by ordinary text", async () => {
		const originalFetch = globalThis.fetch;
		const summary = "I remember the important parts from a text-wrapped response.";
		const validResponse = {
			choices: [{
				message: {
					content: `Here is the compacted memory:\n${JSON.stringify({ [providerCompactionSummaryProperty]: summary })}\nDone.`,
				},
			}],
			usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
		};
		const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(validResponse));
		vi.stubGlobal("fetch", fetchMock);
		try {
			const runtime = Object.assign(Object.create(BotRuntime.prototype), { agentLogStore: agentLogStoreStub, runStorageTransactionSync: protocolStorageTransaction, recordProviderUsage: protocolProviderUsage,
				appendEvent: vi.fn(),
				throwIfStopped: vi.fn(),
			});
			const callProviderForCompaction = (BotRuntime.prototype as unknown as {
				callProviderForCompaction: (...args: unknown[]) => Promise<{ content: string }>;
			}).callProviderForCompaction.bind(runtime);

			const response = await callProviderForCompaction(
				{ text, baseUrl: "https://provider.example/api/v1", model: "test-model", temperature: 0.2, compactionMode: "structured_output" },
				[{ role: "user", content: "Compact the retained activity." }],
				"run-compaction-text-wrapped-json",
				new AbortController().signal,
				{ minLength: 1, maxLength: 4000, maxCompletionTokens: 1000 },
			);

			expect(response.content).toBe(summary);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		} finally {
			vi.stubGlobal("fetch", originalFetch);
		}
	});

	it("regenerates a compaction summary that uses transcript labels", async () => {
		const originalFetch = globalThis.fetch;
		const invalidSummary = "Action: read the thread\nResult: I learned something important.";
		const validSummary = "I read the thread and learned something important.";
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(Response.json({
				choices: [{ message: { content: JSON.stringify({ [providerCompactionSummaryProperty]: invalidSummary }) } }],
			}))
			.mockResolvedValueOnce(Response.json({
				choices: [{ message: { content: JSON.stringify({ [providerCompactionSummaryProperty]: validSummary }) } }],
			}));
		vi.stubGlobal("fetch", fetchMock);
		try {
			const runtime = Object.assign(Object.create(BotRuntime.prototype), { agentLogStore: agentLogStoreStub, runStorageTransactionSync: protocolStorageTransaction, recordProviderUsage: protocolProviderUsage,
				appendEvent: vi.fn(),
				throwIfStopped: vi.fn(),
			});
			const callProviderForCompaction = (BotRuntime.prototype as unknown as {
				callProviderForCompaction: (...args: unknown[]) => Promise<{ content: string }>;
			}).callProviderForCompaction.bind(runtime);

			const response = await callProviderForCompaction(
				{ text, baseUrl: "https://provider.example/api/v1", model: "test-model", temperature: 0.2, compactionMode: "structured_output" },
				[{ role: "user", content: "Compact the retained activity." }],
				"run-compaction-transcript-repair",
				new AbortController().signal,
				{ minLength: 1, maxLength: 4000, maxCompletionTokens: 1000 },
			);

			expect(response.content).toBe(validSummary);
			expect(fetchMock).toHaveBeenCalledTimes(2);
			const retryBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as { messages: Array<{ content?: string }> };
			expect(retryBody.messages.map((message) => message.content).join("\n")).toContain("Do not write lines labeled Action:");
		} finally {
			vi.stubGlobal("fetch", originalFetch);
		}
	});
});


describe('single-text tool repairs', () => {
	const parser = createProviderStructuredOutput({
		clampNumber: (value, min, max) => Math.max(min, Math.min(max, value)),
		runtimeRecord: (value) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {},
		storedCompactionSummary: (value) => value,
		stringValue: (value) => typeof value === 'string' ? value : undefined,
	});
	it.each([
		['{', 'Escape special characters in strings'],
		['[]', 'Put translation and its text value inside {}'],
		['{"translation":"hello","extra":1}', 'Remove that argument. Give only translation'],
		['{"translation":""}', 'Put the text in translation'],
	])('repairs invalid translation arguments %s', (args, repair) => {
		const message = { tool_calls: [{ id: 'call', type: 'function', function: { name: providerTranslationToolName, arguments: args } }] };
		expect(() => parser.providerTranslationFromToolMessage(text, message, '{}')).toThrow(repair);
	});
	it('names the required tool when there is no call', () => {
		expect(() => parser.providerTranslationFromToolMessage(text, { content: 'hello' }, '{}')).toThrow(`Call ${providerTranslationToolName} once`);
	});
});
