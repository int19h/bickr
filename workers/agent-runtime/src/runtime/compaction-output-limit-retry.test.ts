import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localizedText } from '@bickr/shared/model';
import { modelContextWindowTokensForModel } from '@bickr/shared/openrouter-model-capabilities';
import { defaultTickSettings } from '@bickr/shared/repository';
import { parseLanguageTag } from '@bickr/shared/validation';
import { BotRuntime, runtimeSchema } from './bot-runtime';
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
const settings = { text, model, baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'fixture', toolCalls: 'at_will' as const, temperature: 0.2 };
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
afterEach(() => { vi.restoreAllMocks(); storage.database.close(); });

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

type SentRequest = { messages: ChatMessage[]; max_completion_tokens: number };
type Provider = { neededTokens: number; reasoningTokens?: number; summaryLength?: number; onRequest?: (request: number) => void };

/** Runs the real compaction request, its checks and its log. The provider stops a reply that needs more than the request allows. */
function harness({ neededTokens, reasoningTokens = 0, summaryLength = 9_000, onRequest }: Provider) {
	const requests: SentRequest[] = [];
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
		const request: SentRequest = JSON.parse(String(init?.body));
		requests.push(request);
		onRequest?.(requests.length);
		const limited = request.max_completion_tokens < neededTokens;
		const completion = Math.min(neededTokens, request.max_completion_tokens);
		return Response.json({
			id: 'gen', model,
			choices: [{
				finish_reason: limited ? 'length' : 'stop', native_finish_reason: limited ? 'max_output_tokens' : 'completed',
				message: { role: 'assistant', content: limited ? '' : JSON.stringify({ detailedFirstPersonSummary: 'n'.repeat(summaryLength) }) },
			}],
			...(reasoningTokens ? { usage: {
				prompt_tokens: 30_000, completion_tokens: completion, total_tokens: 30_000 + completion,
				completion_tokens_details: { reasoning_tokens: Math.min(reasoningTokens, completion) },
			} } : {}),
		});
	});
	const runtime = Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage }, env: {}, liveness: { progress: vi.fn(), stream: vi.fn() },
		renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(), beforeProviderDispatch: vi.fn(),
		botWithCurrentRuntimeBudget: async (bot: RuntimeBotDocument) => bot,
		textTokenCalibration: () => calibration,
	});
	const signal = new AbortController().signal;
	const cost = { providerCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, usageMissingCalls: 0 };
	const batches = (mode: 'manual' | 'auto', requestSettings = settings, ...rest: unknown[]) =>
		runtime.compactLoopMessageRowsInBatches(testResultContext, participant(), requestSettings, 'next', signal, store.activeLoopMessageRows(), mode, {}, ...rest);
	const run = {
		threshold: () => runtime.compactIfNeeded(participant(), settings, 'next', signal),
		prompt_budget: () => runtime.ensureProviderPromptWithinBudget(participant(), settings, 'next', signal, []),
		manual: (requestSettings = settings) => batches('manual', requestSettings),
		legacy_forced: () => batches('auto', settings, cost),
	};
	return { requests, run, runtime, signal, cost, limits: () => requests.map(request => request.max_completion_tokens) };
}

const reply = (content: string) => store.appendLoopMessage(testResultContext, 'earlier', { role: 'assistant', content }, 'provider_response').seq;
const compactedBy = (seq: number) => store.loopMessageRow(seq)?.compacted_by ?? null;
/** A long summary and one large turn. Together they leave less output room than the model needs, and they cannot be split. */
function stuckHistory(): number[] {
	const summary = store.appendLoopMessage(testResultContext, 'earlier', { role: 'assistant', content: `Earlier summary. ${'s'.repeat(14_000)}` }, 'compaction').seq;
	return [summary, reply(`Large turn. ${'x'.repeat(60_000)}`)];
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

describe('the larger request after a compaction output limit', () => {
	it.each(['threshold', 'prompt_budget', 'manual', 'legacy_forced'] as const)('recovers a %s compaction whose rows cannot shrink', async path => {
		const seqs = stuckHistory();
		const { requests, run, limits, cost } = harness({ neededTokens: 9_000 });
		await run[path]();
		expect(limits()).toEqual([configuredSummaryLimit, contextWindowTokens / 2]);
		expect(requests[1]!.messages).toEqual(requests[0]!.messages);
		for (const seq of seqs) expect(compactedBy(seq)).not.toBeNull();
		// The log shows both requests of one session with the limits that were sent.
		expect(loggedLimits()).toEqual(limits());
		expect(sessions()).toEqual([expect.objectContaining({ outcome: expect.objectContaining({ kind: 'succeeded' }) })]);
		const event = JSON.parse(storage.sql.exec<{ payload_json: string }>("SELECT payload_json FROM events WHERE type = 'compaction'").one().payload_json);
		expect(event).toMatchObject({ status: 'complete', compactionMaxCompletionTokens: contextWindowTokens / 2 });
		if (path === 'legacy_forced') expect(cost.providerCalls).toBe(2);
	});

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
	});

	it('keeps the larger request inside the real context of the model', async () => {
		stuckHistory();
		const { run, limits } = harness({ neededTokens: 30_000 });
		// With a large context, half of the configured window is the limit.
		await expect(run.prompt_budget()).rejects.toThrow();
		// Less room than half of the window is left.
		vi.mocked(modelContextWindowTokensForModel).mockReturnValue(60_000);
		await expect(run.prompt_budget()).rejects.toThrow();
		// The context leaves no more room than the first request had.
		vi.mocked(modelContextWindowTokensForModel).mockReturnValue(contextWindowTokens);
		await expect(run.prompt_budget()).rejects.toThrow();
		const [first, large, firstAgain, capped, only, ...rest] = limits();
		expect([first, large, firstAgain, only]).toEqual([configuredSummaryLimit, contextWindowTokens / 2, configuredSummaryLimit, configuredSummaryLimit]);
		expect(rest).toEqual([]);
		expect(capped).toBeGreaterThan(configuredSummaryLimit);
		expect(capped).toBeLessThan(contextWindowTokens / 2);
	});

	it('stays inside the configured window when the context of the model is unknown', async () => {
		vi.mocked(modelContextWindowTokensForModel).mockReturnValue(undefined);
		const custom = { ...settings, baseUrl: 'https://provider.example/v1' };
		// The input is over the size limit of one compaction, but the window has room.
		tickSettings = { ...tickSettings, contextWindowTokens: 200_000 };
		reply('x'.repeat(290_000));
		const { requests, run, limits } = harness({ neededTokens: 9_000 });
		await run.manual(custom);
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
		await runtime.compactLoopMessageRows(testResultContext, participant(), settings, 'next', signal, store.activeLoopMessageRows(), 'auto', { compactionOverBudgetFallback: true });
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
});
