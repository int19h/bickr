import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localizedText } from '@bickr/shared/model';
import { modelContextWindowTokensForModel } from '@bickr/shared/openrouter-model-capabilities';
import { defaultTickSettings } from '@bickr/shared/repository';
import { parseLanguageTag } from '@bickr/shared/validation';
import { ownerFacingCompactionOutputLimitMessage } from '@bickr/shared/runtime-errors';
import { BotRuntime, runFailurePause, runtimeSchema } from './bot-runtime';
import { providerCompactionToolName, type ProviderCompactionMode } from '../compaction/engine';
import { estimateChatMessagesTokens, estimateTextTokensWithCalibration } from '../compaction/limits';
import { runtimeErrorCause } from '../errors';
import { providerCompactionSummaryProperty } from '../prompt-and-tools';
import type { LocalizedProviderSettings } from '../provider-requests';
import { RuntimeMessageStore } from './message-store';
import { AgentLogStore } from './agent-log-store';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';
import { testResultContext } from './result-render-context.test-support';
import { botText } from '../localization';
import type { ChatMessage, RuntimeBotDocument } from '../types';

vi.mock('@bickr/shared/openrouter-model-capabilities', async original => ({
	...await original<typeof import('@bickr/shared/openrouter-model-capabilities')>(), modelContextWindowTokensForModel: vi.fn(),
}));

const text = botText('en');
const model = 'openai/gpt-5.4-mini';
const settings: LocalizedProviderSettings = { text, model, baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'fixture', toolCalls: 'at_will', temperature: 0.2 };
const contextWindowTokens = 40_000;
const calibration = { tokensPerCharacter: 0.44, sampleCount: 1 };
// Four thousand characters at the calibrated rate, and the safety margin.
const configuredSummaryLimit = 1_760 + 512;

let storage: RuntimeTestStorage;
let store: RuntimeMessageStore;
let tickSettings: NonNullable<RuntimeBotDocument['tickSettings']>;
beforeEach(() => {
	vi.mocked(modelContextWindowTokensForModel).mockReturnValue(1_000_000);
	tickSettings = { ...defaultTickSettings, contextWindowTokens };
	storage = createRuntimeTestStorage();
	storage.database.exec(runtimeSchema);
	store = new RuntimeMessageStore(storage);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); storage.database.close(); });

function participant(): RuntimeBotDocument {
	const en = parseLanguageTag('en');
	return {
		id: 'participant', type: 'bot', schemaVersion: 2, revision: 1, ownerUserId: 'owner',
		homeWorldId: 'world', homeWorldHandle: 'home', handle: 'participant', language: en, instructionLocale: 'en', text,
		displayName: localizedText('Participant', en), shortBio: localizedText('A participant.', en), prompt: localizedText('Keep useful memories.', en),
		includeLanguageInSystemPrompt: true, inferenceSettings: {}, toolSettings: {}, tickSettings,
		createdAt: '2026-12-28T00:00:00Z', updatedAt: '2026-12-28T00:00:00Z',
	};
}

type SentRequest = {
	messages: ChatMessage[];
	max_completion_tokens: number;
	reasoning?: { effort: string; exclude: boolean };
	response_format?: unknown;
	tools?: { function: { name: string } }[];
};
type Provider = {
	neededTokens: number;
	reasoningTokens?: number;
	summaryLength?: number;
	nativeOnly?: boolean;
	onRequest?: (request: number) => Response | Promise<Response> | void;
};

/** Runs the real compaction request, its checks and its log. The provider stops a reply that needs more than the request allows. */
function harness({ neededTokens, reasoningTokens = 0, summaryLength = 9_000, nativeOnly = false, onRequest }: Provider,
	requestSettings: LocalizedProviderSettings = settings) {
	const requests: SentRequest[] = [];
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
		const request: SentRequest = JSON.parse(String(init?.body));
		requests.push(request);
		const override = onRequest?.(requests.length);
		if (override) return override;
		const limited = request.max_completion_tokens < neededTokens;
		const completion = Math.min(neededTokens, request.max_completion_tokens);
		const tool = request.tools?.some(tool => tool.function.name === providerCompactionToolName);
		// A provider can return complete-looking JSON alongside its limit signal.
		const summary = JSON.stringify({ [providerCompactionSummaryProperty]: 'n'.repeat(summaryLength) });
		return Response.json({
			id: 'gen', model,
			choices: [{
				finish_reason: limited && !nativeOnly ? 'length' : tool ? 'tool_calls' : 'stop',
				native_finish_reason: limited && nativeOnly ? 'max_output_tokens' : 'completed',
				message: tool ? { role: 'assistant', content: null, tool_calls: [
					{ id: 'summary', type: 'function', function: { name: providerCompactionToolName, arguments: summary } },
				] } : { role: 'assistant', content: summary },
			}],
			...(reasoningTokens ? { usage: {
				prompt_tokens: 30_000, completion_tokens: completion, total_tokens: 30_000 + completion,
				completion_tokens_details: { reasoning_tokens: Math.min(reasoningTokens, completion) },
			} } : {}),
		});
	});
	const runtime = Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage }, env: {}, liveness: { progress: vi.fn(), stream: vi.fn() },
		renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(), beforeProviderDispatch: (dispatch?: () => void) => dispatch?.(),
		botWithCurrentRuntimeBudget: async (bot: RuntimeBotDocument) => bot,
		textTokenCalibration: () => calibration,
	});
	const controller = new AbortController();
	const { signal } = controller;
	const cost = { providerCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, usageMissingCalls: 0 };
	const batches = (mode: 'manual' | 'auto', selectedSettings = requestSettings, ...rest: unknown[]) =>
		runtime.compactLoopMessageRowsInBatches(testResultContext, participant(), selectedSettings, 'next', signal, store.activeLoopMessageRows(), mode, {}, ...rest);
	const run = {
		threshold: (allowance = { remaining: 3 }) => runtime.compactIfNeeded(participant(), requestSettings, 'next', signal, allowance),
		prompt_budget: (allowance = { remaining: 3 }) => runtime.ensureProviderPromptWithinBudget(participant(), requestSettings, 'next', signal, [], allowance),
		manual: (selectedSettings = requestSettings) => batches('manual', selectedSettings),
		legacy_forced: () => batches('auto', requestSettings, cost),
	};
	return { requests, run, runtime, signal, controller, cost, limits: () => requests.map(request => request.max_completion_tokens) };
}

const reply = (content: string) => store.appendLoopMessage(testResultContext, 'earlier', { role: 'assistant', content }, 'provider_response').seq;
const compactedBy = (seq: number) => store.loopMessageRow(seq)?.compacted_by ?? null;
/** A long summary and one large turn. Together they leave less output room than the model needs, and they cannot be split. */
function stuckHistory(): number[] {
	const summary = store.appendLoopMessage(testResultContext, 'earlier', { role: 'assistant', content: `Earlier summary. ${'s'.repeat(14_000)}` }, 'compaction').seq;
	return [summary, reply(`Large turn. ${'x'.repeat(77_000)}`)];
}
function sessions() {
	const log = new AgentLogStore(storage);
	return storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions ORDER BY rowid').toArray().map(({ id }) => log.session(id));
}
function loggedLimits(): number[] {
	const log = new AgentLogStore(storage);
	return storage.sql.exec<{ id: number }>('SELECT a.id FROM inference_attempts a JOIN inference_requests r ON r.id = a.request_id WHERE r.session_id IS NOT NULL ORDER BY a.id')
		.toArray().map(({ id }) => JSON.parse(log.body(id)!).max_completion_tokens);
}
function lastCompactionEvent() {
	return JSON.parse(storage.sql.exec<{ payload_json: string }>("SELECT payload_json FROM events WHERE type = 'compaction' ORDER BY seq DESC LIMIT 1").one().payload_json);
}

function requestInputAndMargin({ messages, tools, response_format }: SentRequest): number {
	return estimateChatMessagesTokens(messages, calibration) +
		estimateTextTokensWithCalibration(JSON.stringify(tools ?? []), calibration) +
		estimateTextTokensWithCalibration(JSON.stringify(response_format ?? {}), calibration) + 512;
}

describe.each<ProviderCompactionMode>(['structured_output', 'tool_call', 'tool_call_cache_friendly'])('larger %s compaction', mode => {
	const reasonedSettings: LocalizedProviderSettings = { ...settings, compactionMode: mode, compactionReasoning: { kind: 'explicit_effort', effort: 'minimal' } };
	it.each(['threshold', 'prompt_budget', 'manual'] as const)('recovers a %s compaction whose rows cannot shrink', async path => {
		const seqs = stuckHistory();
		const { requests, run, limits } = harness({ neededTokens: 9_000, nativeOnly: mode !== 'structured_output' }, reasonedSettings);
		await run[path]();
		expect(limits()).toEqual([configuredSummaryLimit, contextWindowTokens / 2]);
		expect(requests[1]).toEqual({ ...requests[0], max_completion_tokens: contextWindowTokens / 2 });
		expect(requests[0]!.reasoning).toEqual({ effort: 'none', exclude: false });
		expect(Boolean(requests[0]!.response_format)).toBe(mode === 'structured_output');
		const names = requests[0]!.tools?.map(tool => tool.function.name) ?? [];
		expect(names.filter(name => name === providerCompactionToolName)).toHaveLength(mode === 'structured_output' ? 0 : 1);
		if (mode === 'tool_call') expect(names).toEqual([providerCompactionToolName]);
		if (mode === 'tool_call_cache_friendly') expect(names.length).toBeGreaterThan(1);
		for (const seq of seqs) expect(compactedBy(seq)).not.toBeNull();
		// The log shows both requests of one session with the limits that were sent.
		expect(loggedLimits()).toEqual(limits());
		expect(sessions()).toEqual([expect.objectContaining({ outcome: expect.objectContaining({ kind: 'succeeded' }) })]);
		expect(lastCompactionEvent()).toMatchObject({ status: 'complete', compactionMaxCompletionTokens: contextWindowTokens / 2 });
	});

	it('does not enlarge an irreducible forced migration batch', async () => {
		const seqs = stuckHistory();
		const { run, limits, requests, cost } = harness({ neededTokens: 9_000 }, reasonedSettings);
		await expect(run.legacy_forced()).rejects.toMatchObject({ kind: 'provider_compaction_output_limit' });
		expect(limits()).toEqual([configuredSummaryLimit]);
		expect(requests[0]!.reasoning).toEqual({ effort: 'none', exclude: false });
		expect(cost.providerCalls).toBe(1);
		for (const seq of seqs) expect(compactedBy(seq)).toBeNull();
	});
});

describe('compaction enlargement lifecycle', () => {
	it('gives a reasoning model room after it spent the first limit on reasoning', async () => {
		const seqs = stuckHistory();
		const { run, runtime, limits } = harness({ neededTokens: 9_400, reasoningTokens: 8_600, summaryLength: 1_800 });
		runtime.recordProviderUsage = async (_usage: unknown, publish: () => void) => publish();
		await run.prompt_budget();
		expect(limits()).toEqual([configuredSummaryLimit, contextWindowTokens / 2]);
		for (const seq of seqs) expect(compactedBy(seq)).not.toBeNull();
	});

	it('sends one larger request only and then fails', async () => {
		const seqs = stuckHistory();
		const { run, limits } = harness({ neededTokens: 30_000 });
		await expect(run.prompt_budget()).rejects.toMatchObject({ originalError: { kind: 'provider_compaction_output_limit' } });
		expect(limits()).toEqual([configuredSummaryLimit, contextWindowTokens / 2]);
		for (const seq of seqs) expect(compactedBy(seq)).toBeNull();
		expect(sessions()).toEqual([expect.objectContaining({ outcome: { kind: 'failed', error: expect.objectContaining({ issue: 'provider_compaction_output_limit' }) } })]);
		expect(loggedLimits()).toEqual(limits());
		expect(lastCompactionEvent()).toMatchObject({
			status: 'failed', error: ownerFacingCompactionOutputLimitMessage('length', 'completed'),
			compactionMaxCompletionTokens: contextWindowTokens / 2,
		});
	});

	it('keeps the larger request inside the real context of the model', async () => {
		stuckHistory();
		const { run, requests, limits } = harness({ neededTokens: 30_000 });
		// With a large context, half of the configured window is the limit.
		await expect(run.prompt_budget()).rejects.toMatchObject({ originalError: { kind: 'provider_compaction_output_limit' } });
		const inputAndMargin = requestInputAndMargin(requests[0]!);
		vi.mocked(modelContextWindowTokensForModel).mockReturnValue(inputAndMargin + 12_000);
		await expect(run.prompt_budget()).rejects.toMatchObject({ originalError: { kind: 'provider_compaction_output_limit' } });
		// Exactly as much room as the first request is insufficient.
		vi.mocked(modelContextWindowTokensForModel).mockReturnValue(inputAndMargin + configuredSummaryLimit);
		await expect(run.prompt_budget()).rejects.toMatchObject({ originalError: { kind: 'provider_compaction_output_limit' } });
		expect(limits()).toEqual([configuredSummaryLimit, contextWindowTokens / 2, configuredSummaryLimit, 12_000, configuredSummaryLimit]);
	});

	it.each([
		{ mode: 'structured_output', model: 'minimax/minimax-m2.5', context: 65_536, capped: true },
		{ mode: 'tool_call_cache_friendly', model: 'minimax/minimax-m2.5', context: 65_536, capped: true },
		{ mode: 'structured_output', model: 'meta/muse-ember-1.1', context: 1_048_576, capped: false },
	] as const)('fits an enlarged $mode repair to $model', async ({ mode, model, context, capped }) => {
		const actual = await vi.importActual<typeof import('@bickr/shared/openrouter-model-capabilities')>('@bickr/shared/openrouter-model-capabilities');
		vi.mocked(modelContextWindowTokensForModel).mockImplementation(actual.modelContextWindowTokensForModel);
		expect(modelContextWindowTokensForModel(model, true)).toBe(context);
		stuckHistory();
		const transcript = JSON.stringify({
			[providerCompactionSummaryProperty]: 'Action: read the thread\nResult: I learned something important.\n' +
				'The exchange concerned a difficult question of translation. '.repeat(59),
		});
		let eventLimitAtRepair: number | undefined;
		const { requests, run, limits } = harness({ neededTokens: 3_000, summaryLength: 4_000, onRequest: attempt => {
			if (attempt === 3) eventLimitAtRepair = lastCompactionEvent().compactionMaxCompletionTokens;
			if (attempt !== 2) return;
			return Response.json({ choices: [mode === 'structured_output'
				? { finish_reason: 'stop', message: { role: 'assistant', content: transcript } }
				: { finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
						{ id: 'summary', type: 'function', function: { name: providerCompactionToolName, arguments: transcript } },
					] } }] });
		} }, { ...settings, model, compactionMode: mode });

		await run.prompt_budget();
		expect(requests).toHaveLength(3);
		const [, enlarged, repair] = requests;
		const room = context - requestInputAndMargin(repair!);
		expect(repair!.messages.length).toBeGreaterThan(enlarged!.messages.length);
		expect(room < enlarged!.max_completion_tokens).toBe(capped);
		const expectedLimit = Math.min(enlarged!.max_completion_tokens, room);
		expect(repair!.max_completion_tokens).toBe(expectedLimit);
		expect(eventLimitAtRepair).toBe(expectedLimit);
		expect(lastCompactionEvent()).toMatchObject({ status: 'complete', compactionMaxCompletionTokens: expectedLimit });
		expect(loggedLimits()).toEqual(limits());
	});

	it('uses the existing one-token minimum and records the last ordinary limit when the request fails', async () => {
		const actual = await vi.importActual<typeof import('@bickr/shared/openrouter-model-capabilities')>('@bickr/shared/openrouter-model-capabilities');
		vi.mocked(modelContextWindowTokensForModel).mockImplementation(actual.modelContextWindowTokensForModel);
		reply('Large turn. ' + 'x'.repeat(112_000));
		const { requests, run, limits } = harness({ neededTokens: 3_000 },
			{ ...settings, model: 'minimax/minimax-m2.5', compactionMode: 'structured_output' });
		await expect(run.manual()).rejects.toMatchObject({ originalError: { kind: 'provider_compaction_output_limit' } });
		expect(requestInputAndMargin(requests[0]!)).toBeGreaterThan(65_536);
		expect(limits()).toEqual([1]);
		expect(lastCompactionEvent()).toMatchObject({ status: 'failed', compactionMaxCompletionTokens: 1 });
	});

	it('stays inside the configured window when the context of the model is unknown', async () => {
		vi.mocked(modelContextWindowTokensForModel).mockReturnValue(undefined);
		const custom = { ...settings, baseUrl: 'https://provider.example/v1' };
		// The input is over the size limit of one compaction, but the window has room.
		tickSettings = { ...tickSettings, contextWindowTokens: 200_000 };
		reply('x'.repeat(290_000));
		const { requests, run, limits } = harness({ neededTokens: 9_000 });
		await run.manual(custom);
		expect(modelContextWindowTokensForModel).toHaveBeenCalledWith(model, false);
		expect(limits()).toHaveLength(2);
		expect(limits()[0]).toBe(configuredSummaryLimit);
		const inputTokens = JSON.stringify(requests[1]!.messages).length * calibration.tokensPerCharacter;
		expect(limits()[1]! + inputTokens).toBeLessThanOrEqual(200_000);
		expect(limits()[1]).toBeGreaterThan(9_000);
		// Here the input already fills the window, so no larger request is possible.
		tickSettings = { ...tickSettings, contextWindowTokens };
		stuckHistory();
		await expect(run.manual(custom)).rejects.toThrow();
		expect(limits()).toHaveLength(3);
	});

	it('shrinks the rows first and sends the larger request only for rows that cannot shrink', async () => {
		const seqs = [1, 2, 3, 4].map(turn => reply(`Turn ${turn}. ${'x'.repeat(12_000)}`));
		const { requests, runtime, signal, limits } = harness({ neededTokens: 9_000, summaryLength: 2_000 });
		await runtime.compactLoopMessageRows(testResultContext, participant(), settings, 'next', signal, store.activeLoopMessageRows(), 'auto',
			{ compactionOverBudgetFallback: true }, undefined, undefined, { remaining: 3 });
		const turns = requests.map(request => request.messages.filter(message => message.content?.startsWith('Turn ')).length);
		expect(turns).toEqual([4, 2, 1, 1]);
		expect(limits()).toEqual([configuredSummaryLimit, configuredSummaryLimit, configuredSummaryLimit, contextWindowTokens / 2]);
		expect(seqs.map(seq => compactedBy(seq) !== null)).toEqual([true, false, false, false]);
	});

	it('uses the larger reply when only later history changed during the request', async () => {
		const seqs = stuckHistory();
		const later = store.appendLoopMessage(testResultContext, 'next', { role: 'user', content: 'A later note.' }, 'input').seq;
		const { run, limits } = harness({ neededTokens: 9_000, onRequest: request => { if (request === 2) store.softDeleteLoopMessage(later); } });
		await run.prompt_budget();
		expect(limits()).toEqual([configuredSummaryLimit, contextWindowTokens / 2]);
		for (const seq of seqs) expect(compactedBy(seq)).not.toBeNull();
	});

	it.each(['prompt_budget', 'threshold'] as const)('shares three enlargements and stops at the fourth %s compaction', async path => {
		stuckHistory();
		const { run, limits } = harness({ neededTokens: 9_000 });
		const visit = { remaining: 3 };
		await run.prompt_budget(visit);
		for (const earlierPath of ['prompt_budget', 'threshold'] as const) {
			const seq = reply(`${earlierPath} ` + 'x'.repeat(77_000));
			await run[earlierPath](visit);
			expect(compactedBy(seq)).not.toBeNull();
		}
		const later = reply('later turn '.repeat(7_000));
		await expect(run[path](visit)).rejects.toMatchObject({ originalError: { kind: 'provider_compaction_output_limit' } });
		expect(limits()).toEqual([
			configuredSummaryLimit, contextWindowTokens / 2,
			configuredSummaryLimit, contextWindowTokens / 2,
			configuredSummaryLimit, contextWindowTokens / 2,
			configuredSummaryLimit,
		]);
		expect(visit.remaining).toBe(0);
		expect(compactedBy(later)).toBeNull();
		await run.prompt_budget();
		expect(limits().slice(7)).toEqual([configuredSummaryLimit, contextWindowTokens / 2]);
		expect(compactedBy(later)).not.toBeNull();
	});

	it('allows three manual enlargements and keeps the committed summaries when the fourth batch fails', async () => {
		const seqs = [1, 2, 3, 4].map(turn => reply(`turn ${turn} ` + 'x'.repeat(88_000)));
		const { run, limits } = harness({ neededTokens: 9_000 });
		await expect(run.manual()).rejects.toMatchObject({ originalError: { kind: 'provider_compaction_output_limit' } });
		expect(limits()).toEqual([
			configuredSummaryLimit, contextWindowTokens / 2,
			configuredSummaryLimit, contextWindowTokens / 2,
			configuredSummaryLimit, contextWindowTokens / 2,
			configuredSummaryLimit,
		]);
		expect(seqs.map(seq => compactedBy(seq) !== null)).toEqual([true, true, true, false]);
		expect(sessions()).toEqual([expect.objectContaining({ outcome: expect.objectContaining({ kind: 'partial' }) })]);
	});

	it('charges one enlargement when its reply becomes stale and replans at the ordinary limit', async () => {
		const [summary, turn] = stuckHistory();
		const { run, limits } = harness({ neededTokens: 9_000, onRequest: request => {
			if (request === 2) store.softDeleteLoopMessage(summary!);
		} });
		const allowance = { remaining: 3 };
		await expect(run.prompt_budget(allowance)).rejects.toMatchObject({ originalError: { kind: 'provider_compaction_output_limit' } });
		expect(limits()).toEqual([configuredSummaryLimit, contextWindowTokens / 2, configuredSummaryLimit]);
		expect(allowance.remaining).toBe(2);
		expect(compactedBy(turn!)).toBeNull();
	});

	it('stops before dispatching the enlargement', async () => {
		const seqs = stuckHistory();
		const { run, runtime, controller, limits } = harness({ neededTokens: 9_000 });
		runtime.renewProgressLease.mockImplementation(async () => {
			if (limits().length === 1) controller.abort();
		});
		const allowance = { remaining: 3 };
		await expect(run.prompt_budget(allowance)).rejects.toThrow();
		expect(limits()).toEqual([configuredSummaryLimit]);
		expect(allowance.remaining).toBe(2);
		for (const seq of seqs) expect(compactedBy(seq)).toBeNull();
	});

	it('starts from the initial messages after repair exhaustion and can repair the larger response', async () => {
		stuckHistory();
		const invalidSummary = () => Response.json({
			choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{}' } }],
		});
		const { requests, run, limits } = harness({ neededTokens: 9_000, onRequest: request => {
			if (request === 1 || request === 3) return invalidSummary();
		} });
		await run.prompt_budget();
		expect(limits()).toEqual([configuredSummaryLimit, configuredSummaryLimit, contextWindowTokens / 2, contextWindowTokens / 2]);
		expect(requests[1]!.messages.length).toBeGreaterThan(requests[0]!.messages.length);
		expect(requests[2]!.messages).toEqual(requests[0]!.messages);
		expect(requests[3]!.messages).toEqual(requests[1]!.messages);
		expect(loggedLimits()).toEqual(limits());
	});

	it('surfaces a larger attempt timeout and leaves the visit unpaused', async () => {
		vi.useFakeTimers();
		const seqs = stuckHistory();
		const { run, limits } = harness({ neededTokens: 9_000, onRequest: request => {
			if (request > 1) return new Promise<Response>(() => {});
		} });
		const allowance = { remaining: 3 };
		const pending = run.prompt_budget(allowance).catch((error: unknown) => error);
		await vi.waitFor(() => expect(limits()).toHaveLength(2));
		await vi.runAllTimersAsync();
		const error: unknown = await pending;
		expect(runtimeErrorCause(error)).toMatchObject({ kind: 'provider_compaction_request', cause: { kind: 'provider_request_timeout' } });
		expect(lastCompactionEvent().error).not.toContain('Reset loop');
		expect(allowance.remaining).toBe(2);
		expect(runFailurePause(error)).toBeNull();
		for (const seq of seqs) expect(compactedBy(seq)).toBeNull();
	});

	it('does not enlarge after an HTTP error that mentions an output limit', async () => {
		stuckHistory();
		const { run, limits } = harness({ neededTokens: 9_000, onRequest: () =>
			Response.json({ error: { message: 'The model reached its output limit (length).' } }, { status: 400 }),
		});
		await expect(run.prompt_budget()).rejects.toMatchObject({ originalError: { kind: 'provider_request', status: 400 } });
		expect(limits()).toEqual([configuredSummaryLimit]);
		expect(lastCompactionEvent().error).not.toContain('Reset loop');
	});
});
