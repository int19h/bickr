import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SQLInputValue } from 'node:sqlite';
import { URL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compactionFallbackLimits } from '@bickr/shared/compaction-fallback';
import { localizedText } from '@bickr/shared/model';
import { modelContextWindowTokensForModel } from '@bickr/shared/openrouter-model-capabilities';
import { defaultTickSettings } from '@bickr/shared/repository';
import { parseLanguageTag } from '@bickr/shared/validation';
import { ownerFacingFallbackMessage } from '@bickr/shared/runtime-errors';
import { BotRuntime, providerChatCompletionRequest, providerFunctionToolsForBot, runFailurePause, runtimeSchema } from './bot-runtime';
import { providerCompactionToolName, type ProviderCompactionMode } from '../compaction/engine';
import { estimateChatMessagesTokens, estimateTextTokensWithCalibration } from '../compaction/limits';
import { CompactionReasoningRefusalError, runtimeErrorCause, TickStoppedError } from '../errors';
import { fallbackDispatchAvailable, quotedCompactionHistory } from '../compaction/fallback';
import { manualCompactionError } from './manual-compaction-errors';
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
function openStorage() {
	storage = createRuntimeTestStorage();
	storage.database.exec(runtimeSchema);
	store = new RuntimeMessageStore(storage);
}
beforeEach(() => {
	vi.mocked(modelContextWindowTokensForModel).mockReturnValue(1_000_000);
	tickSettings = { ...defaultTickSettings, contextWindowTokens };
	openStorage();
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
	model: string;
	session_id?: string;
	prompt_cache_key?: string;
	prompt_cache_retention?: string;
	cache_control?: unknown;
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
	onRequest?: (request: number, sent: SentRequest, rawBody: string, endpoint: string) => Response | Promise<Response> | void;
};

/** Runs the real compaction request, its checks and its log. The provider stops a reply that needs more than the request allows. */
function harness({ neededTokens, reasoningTokens = 0, summaryLength = 9_000, nativeOnly = false, onRequest }: Provider,
	requestSettings: LocalizedProviderSettings = settings) {
	const requests: SentRequest[] = [];
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const body = String(init?.body);
		const request: SentRequest = JSON.parse(body);
		requests.push(request);
		const override = onRequest?.(requests.length, request, body, String(input));
		if (override) return override;
		const limited = request.max_completion_tokens < neededTokens;
		const completion = Math.min(neededTokens, request.max_completion_tokens);
		const tool = request.tools?.some(tool => tool.function.name === providerCompactionToolName);
		// A provider can return complete-looking JSON alongside its limit signal.
		// Keep successive fixture summaries distinct without changing their sizes.
		const summary = JSON.stringify({ [providerCompactionSummaryProperty]: String(requests.length).padStart(summaryLength, 'n') });
		return Response.json({
			id: 'gen', model: request.model,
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
		providerUsageProviderName: async () => null,
		textTokenCalibration: () => calibration,
	});
	const controller = new AbortController();
	const { signal } = controller;
	const cost = { providerCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, usageMissingCalls: 0 };
	const batches = (mode: 'manual' | 'auto', selectedSettings = requestSettings, ...rest: unknown[]) =>
		runtime.compactLoopMessageRowsInBatches(testResultContext, participant(), selectedSettings, 'next', signal, store.activeLoopMessageRows(), mode, {}, ...rest);
	const run = {
		visit_end: () => runtime.compactAtVisitEnd(participant(), requestSettings, 'next', signal, { seenThroughSeq: 0 }),		prompt_budget: (allowance = { remaining: 3 }) => runtime.ensureProviderPromptWithinBudget(participant(), requestSettings, 'next', signal, [], allowance),
		manual: (selectedSettings = requestSettings) => batches('manual', selectedSettings),
		legacy_forced: () => batches('auto', requestSettings, cost),
	};
	return { requests, run, runtime, signal, controller, cost, limits: () => requests.map(request => request.max_completion_tokens) };
}

const reply = (content: string) => store.appendLoopMessage(testResultContext, 'earlier', { role: 'assistant', content }, 'provider_response').seq;
const memory = (content: string, origin: 'compaction' | 'legacy_migration' = 'compaction') =>
	store.appendLoopMessage(testResultContext, 'earlier', { role: 'assistant', content }, origin).seq;
const compactedBy = (seq: number) => store.loopMessageRow(seq)?.compacted_by ?? null;

function summaryReply(request: SentRequest, content: string) {
	const summary = JSON.stringify({ [providerCompactionSummaryProperty]: content });
	const tool = request.tools?.some(item => item.function.name === providerCompactionToolName);
	return Response.json({ model: request.model, choices: [{
		finish_reason: tool ? 'tool_calls' : 'stop',
		message: tool ? { role: 'assistant', tool_calls: [{
			id: 'summary', type: 'function', function: { name: providerCompactionToolName, arguments: summary },
		}] } : { role: 'assistant', content: summary },
	}], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
}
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

describe('ordinary compaction wire requests', () => {
	it('keeps the base wire bodies and send counts', async () => {
		// The digests capture the raw fetch bodies in order on base eb240c79.
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-30T03:00:00Z'));
		vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000001');
		const evidence = [];
		for (const compactionMode of ['structured_output', 'tool_call', 'tool_call_cache_friendly'] as const) {
			for (const scenario of ['manual', 'legacy_forced', 'visit_end', 'repair', 'fallback'] as const) {
				storage.database.close();
				openStorage();
				store.appendLoopMessage(testResultContext, 'earlier', { role: 'assistant', content: 'An older memory.' }, 'compaction');
				const activitySize = scenario === 'visit_end' ? 90_000 : 15_000;
				reply('New activity. ' + 'x'.repeat(activitySize));
				const bodies: string[] = [];
				const fixture = harness({ neededTokens: 1_000, summaryLength: 300, onRequest: (count, _request, body) => {
					bodies.push(body);
					if (count !== 1) return;
					if (scenario === 'repair') return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{' } }] });
					if (scenario === 'fallback') return Response.json({ error: { message: 'Unavailable' } }, { status: 500 });
				} }, { ...settings, compactionMode });
				if (scenario === 'fallback') {
					const target = { ...settings, model: 'minimax/minimax-m2.5' };
					fixture.runtime.resolveCompactionFallback = async () => ({ kind: 'ready', target: {
						settings: target, reasoning: fixture.runtime.compactionReasoningForSettings(target),
						contextWindowTokens: 32_000, maxOutputTokens: 6_000,
					} });
				}
				if (scenario === 'repair' || scenario === 'fallback') await fixture.run.manual();
				else await fixture.run[scenario]();
				expect(bodies).toHaveLength(scenario === 'repair' || scenario === 'fallback' ? 2 : 1);
				evidence.push(`${compactionMode} ${scenario} ${createHash('sha256').update(JSON.stringify(bodies)).digest('hex')}`);
			}
		}
		expect(evidence).toMatchInlineSnapshot(`
			[
			  "structured_output manual de777c72bc911b8b7f0adeed46d3ac614f0c54e6a83b0891693906e3e49110e1",
			  "structured_output legacy_forced de777c72bc911b8b7f0adeed46d3ac614f0c54e6a83b0891693906e3e49110e1",
			  "structured_output visit_end 7ec073ae32464e41381b619908433d19e40235a831aee3514b3baae96e83800e",
			  "structured_output repair c82bc1c3bd01fb2a9b7656240abde24c11332709c455d0133d3bdba57e0837e0",
			  "structured_output fallback e5f3114ad03c27c6ac284834fd8ae2abb707370da299ad7b0d06dcd02abd72ef",
			  "tool_call manual c882d4ae809845a6a63e9f94eb1c9100e1ebc30d5f189227f2d12763690dcd15",
			  "tool_call legacy_forced c882d4ae809845a6a63e9f94eb1c9100e1ebc30d5f189227f2d12763690dcd15",
			  "tool_call visit_end 879d5080617bde271e8adfbd40d7656e35245cecf3d11fe1ff0e032266f9381a",
			  "tool_call repair bca45bc9ba0d3cd4407a2cbd0066d41c6a3c43049cda9ed9eb39fc98ff696ecc",
			  "tool_call fallback 0d085877471569d5e78949f98a14ceb97bcf8b5abdccfb184283e65d883f7cb8",
			  "tool_call_cache_friendly manual 468c4f5b08c67423417fc1010d71c6a8381a5c3c5a0aa134cb92d2143e1488d4",
			  "tool_call_cache_friendly legacy_forced 468c4f5b08c67423417fc1010d71c6a8381a5c3c5a0aa134cb92d2143e1488d4",
			  "tool_call_cache_friendly visit_end 74726fe2b0542deef7ad4fb92749958c8cc36c469703e193204374d83cc8f0bd",
			  "tool_call_cache_friendly repair e32f2474ac0d49c6fc752311a6ea4e252b5b46dbe9a8278e59f0fe385b4329f9",
			  "tool_call_cache_friendly fallback ff730f065ada6683f88ace19ee4e492b561e9d3e1ae61c113c6de695961859ea",
			]
		`);
	});
});

describe('repeated compaction summaries', () => {
	const old = 'Remember the western gate.';
	const fresh = 'The key is under the blue tile.';
	const activity = `${fresh} ${'x'.repeat(12_000)}`;
	const issue = { kind: 'validation', issue: 'repeated_summary' };
	const variants = ['structured_output', 'tool_call', 'tool_call_cache_friendly'] as const;
	it.each(variants)('summarizes newer activity when the %s writer repeats the previous memory', async compactionMode => {
		const seqs = [memory(old), reply(activity)];
		const { run, requests } = harness({ neededTokens: 1_000, onRequest: (count, request) =>
			summaryReply(request, count === 1 ? '  Remember\n\tthe  western gate.  ' : fresh),
		}, { ...settings, compactionMode });
		await run.manual();
		expect(requests).toHaveLength(2);
		expect(requests[1]?.messages.map(message => message.content)).toContain(activity);
		expect(JSON.stringify(requests[1]?.messages)).not.toContain(old);
		expect(lastCompactionEvent()).toMatchObject({ summary: `${old}\n\n${fresh}` });
		const summarySeq = compactedBy(seqs[0]!);
		expect(compactedBy(seqs[1]!)).toBe(summarySeq);
		expect(sessions()[0]).toMatchObject({ outcome: { kind: 'succeeded', summarySeq }, requests: [{ attempts: [
			{ outcome: { ...issue, rejectedResponse: { kind: 'body', text: expect.stringContaining('western gate.') } }, usage: { totalTokens: 120 } },
			{ outcome: { kind: 'success' }, usage: { totalTokens: 120 } },
		] }] });
		const newer = reply('A guard has arrived. ' + 'y'.repeat(8_000));
		await run.manual();
		expect(requests).toHaveLength(3);
		expect(requests[2]?.messages.map(message => message.content)).toContain(`${old}\n\n${fresh}`);
		store.softDeleteLoopMessage(compactedBy(newer)!);
		expect(store.activeLoopMessageRows().map(row => row.seq)).toEqual([summarySeq, newer]);
		store.softDeleteLoopMessage(summarySeq!);
		expect(store.activeLoopMessageRows().map(row => row.seq)).toEqual([...seqs, newer]);
	});

	it('filters selected compaction and legacy memories even when the repeat follows schema repair', async () => {
		memory(old, 'legacy_migration');
		memory('Keep the map.');
		reply(activity);
		const { run, requests } = harness({ neededTokens: 1_000, onRequest: (count, request) => {
			if (count === 1) return Response.json({ choices: [{ message: { content: '{' } }] });
			return summaryReply(request, count === 2 ? `${old} Keep the map.` : fresh);
		} }, { ...settings, compactionMode: 'structured_output' });
		await run.manual();
		expect(requests).toHaveLength(3);
		expect(requests[2]?.messages.map(message => message.content)).toContain(activity);
		expect(JSON.stringify(requests[2])).not.toMatch(/western gate|Keep the map/);
		expect(lastCompactionEvent().summary).toBe(`${old}\n\nKeep the map.\n\n${fresh}`);
	});

	it.each([`${old} The key turned.`, old.toUpperCase(), old.slice(0, -1)])('keeps a non-identical answer in one request (%s)', async answer => {
		memory(old);
		reply(activity);
		const { run, requests } = harness({ neededTokens: 1_000, onRequest: (_, request) => summaryReply(request, answer) });
		await run.manual();
		expect(requests).toHaveLength(1);
		expect(lastCompactionEvent().summary).toBe(answer);
	});

	it('leaves a selection of only summaries on the ordinary path', async () => {
		memory(old);
		memory('Another much longer memory. '.repeat(100));
		store.appendLoopMessage(testResultContext, 'earlier', { role: 'user', content: 'Filtered runtime error.' }, 'runtime_error');
		const { run, requests } = harness({ neededTokens: 1_000, onRequest: (_, request) => summaryReply(request, old) });
		await run.manual();
		expect(requests).toHaveLength(1);
		expect(lastCompactionEvent().summary).toBe(old);
	});

	it('counts a tool exchange as activity and keeps the whole group on retry', async () => {
		memory(old);
		const call = { id: 'read', type: 'function' as const, function: { name: 'read_thread', arguments: '{}' } };
		store.appendLoopMessage(testResultContext, 'earlier', { role: 'assistant', content: null, tool_calls: [call] }, 'provider_response');
		const content = `${fresh} ${'r'.repeat(2_000)}`;
		store.appendLoopMessage(testResultContext, 'earlier', { role: 'tool', tool_call_id: call.id, content }, 'tool_result');
		const { run, requests } = harness({ neededTokens: 1_000, onRequest: (count, request) => summaryReply(request, count === 1 ? old : fresh) });
		await run.manual();
		expect(requests).toHaveLength(2);
		const callIndex = requests[1]!.messages.findIndex(message => message.tool_calls?.[0]?.function.name === call.function.name);
		expect(callIndex).toBeGreaterThan(0);
		const wireId = requests[1]!.messages[callIndex]!.tool_calls![0]!.id;
		expect(requests[1]?.messages[callIndex + 1]).toMatchObject({ role: 'tool', tool_call_id: wireId, content });
		expect(lastCompactionEvent().summary).toBe(`${old}\n\n${fresh}`);
	});

	it.each(['manual', 'legacy_forced', 'visit_end', 'prompt_budget'] as const)('uses the saved copy only for admission (%s)', async trigger => {
		const saved = trigger === 'prompt_budget' ? 'm'.repeat(12_000) : old;
		const seqs = [memory(saved), reply('A long visit. ' + 'x'.repeat(90_000))];
		const { run, requests, cost } = harness({ neededTokens: 1_000, onRequest: (_, request) => summaryReply(request, saved) });
		const pending = run[trigger]();
		if (trigger === 'manual' || trigger === 'legacy_forced') await expect(pending).rejects.toMatchObject({ kind: issue.issue });
		else await pending;
		expect(requests).toHaveLength(trigger === 'prompt_budget' ? 1 : 2);
		if (trigger === 'prompt_budget') {
			const summarySeq = compactedBy(seqs[0]!);
			expect(seqs.map(compactedBy)).toEqual([summarySeq, summarySeq]);
			expect(sessions()[0]?.outcome).toEqual({ kind: 'succeeded', summarySeq, acceptedRepeat: true });
			expect(new AgentLogStore(storage).reasoningWritersForMessages([summarySeq!]).get(summarySeq!)).toEqual({ kind: 'unknown' });
		} else {
			expect(seqs.map(compactedBy)).toEqual([null, null]);
			expect(sessions()[0]?.outcome).toMatchObject({ kind: 'failed', error: issue });
		}
		if (trigger === 'legacy_forced') expect(cost).toMatchObject({ providerCalls: 2, totalTokens: 240, usageMissingCalls: 0 });
	});

	it('cancels activity recovery on Stop before committing any rows', async () => {
		const seqs = [memory(old), reply(activity)];
		const fixture = harness({ neededTokens: 1_000, onRequest: (count, request) => {
			if (count === 2) fixture.controller.abort();
			return summaryReply(request, count === 1 ? old : fresh);
		} });
		await expect(fixture.run.manual()).rejects.toBeInstanceOf(TickStoppedError);
		expect(seqs.map(compactedBy)).toEqual([null, null]);
		expect(sessions()[0]?.outcome).toMatchObject({ kind: 'failed', error: { kind: 'interrupted' } });
	});

	it('discards a stale activity reply without sending a second activity-only request', async () => {
		const earlier = memory(old);
		const edited = reply(activity);
		const later = reply('Activity that stays.' + 'x'.repeat(12_000));
		const { run, requests } = harness({ neededTokens: 1_000, onRequest: (count, request) => {
			if (count === 2) store.softDeleteLoopMessage(edited);
			return summaryReply(request, count === 2 ? fresh : old);
		} });
		await expect(run.manual()).rejects.toMatchObject({ kind: issue.issue });
		expect(requests).toHaveLength(3);
		expect(requests[2]?.messages.map(message => message.content)).toContain(old);
		expect(requests[2]?.messages.map(message => message.content)).not.toContain(activity);
		expect([earlier, edited, later].map(compactedBy)).toEqual([null, null, null]);
	});

	it.each([0, 1, fresh.length + 3])('counts the separators at the join cap plus %i characters', async extra => {
		tickSettings = { ...tickSettings, contextWindowTokens: 80_000 };
		const longMemory = 'm'.repeat(12_000 - fresh.length - 2 + extra);
		const alreadyOverCap = longMemory.length > 12_000;
		const seqs = [memory(longMemory), reply(activity)];
		const { run, requests } = harness({ neededTokens: 1_000, onRequest: (count, request) => summaryReply(request, count === 1 ? longMemory : fresh) });
		if (extra) {
			await expect(run.manual()).rejects.toMatchObject({ kind: issue.issue });
			expect(seqs.map(compactedBy)).toEqual([null, null]);
			if (!alreadyOverCap) {
				expect(sessions()[0]?.requests[0]?.attempts[1]?.outcome).toMatchObject({ kind: 'validation', message: 'The combined summary did not fit.' });
			}
		} else {
			await run.manual();
			expect(lastCompactionEvent().summary).toHaveLength(12_000);
		}
		expect(requests).toHaveLength(alreadyOverCap ? 1 : 2);
	});

	it('does not let the memory alone put the ordinary prompt over its cutoff', async () => {
		tickSettings = { ...tickSettings, contextWindowTokens: 20_000, maxGeneratedTokensPerRequest: 8_000 };
		const oldMemory = 'm'.repeat(9_772);
		const newMemory = 'a'.repeat(1_034);
		memory(oldMemory);
		const bot = participant();
		const { runtime, signal, requests } = harness({ neededTokens: 1_000, onRequest: (count, request) =>
			summaryReply(request, count === 1 ? oldMemory : newMemory),
		});
		const rate = 0.20;
		runtime.textTokenCalibration = () => ({ tokensPerCharacter: rate, sampleCount: 1 });
		const promptTokens = () => runtime.estimateProviderPromptTokens(settings,
			runtime.activeProviderRequestMessages(testResultContext, bot, settings), providerFunctionToolsForBot(bot, settings)).promptTokens;
		// Leave 100 tokens above the old memory but less than the join would add.
		bot.worldPrompt = 'W'.repeat(Math.floor((11_900 - promptTokens()) / rate));
		expect(promptTokens()).toBeLessThan(12_000);
		expect(promptTokens() + (newMemory.length + 2) * rate).toBeGreaterThan(12_000);
		reply(activity);
		await expect(runtime.compactLoopMessageRows(testResultContext, bot, settings, 'next', signal, store.activeLoopMessageRows(), 'manual', {}))
			.rejects.toMatchObject({ kind: issue.issue });
		expect(requests).toHaveLength(1);
	});

	it('shares the visit-end deadline with activity recovery', async () => {
		vi.useFakeTimers();
		const seqs = [memory(old), reply('A long visit. ' + 'x'.repeat(90_000))];
		let startedAt = 0;
		const { run, requests } = harness({ neededTokens: 1_000, onRequest: async (count, request) => {
			if (count === 2) return new Promise<Response>(() => {});
			startedAt = Date.now();
			const body = await summaryReply(request, old).text();
			return new Promise<Response>(resolve => setTimeout(() => resolve(new Response(new ReadableStream({
				start(controller) {
					setTimeout(() => {
						controller.enqueue(new TextEncoder().encode(body));
						controller.close();
					}, 20_000);
				},
			}))), 59_000));
		} });
		const pending = run.visit_end();
		await vi.waitFor(() => expect(requests).toHaveLength(1));
		await vi.advanceTimersByTimeAsync(119_999 - (Date.now() - startedAt));
		expect(requests).toHaveLength(2);
		expect(lastCompactionEvent()).toMatchObject({ status: 'pending' });
		await vi.advanceTimersByTimeAsync(2);
		await pending;
		expect(seqs.map(compactedBy)).toEqual([null, null]);
		expect(sessions()[0]?.requests[0]?.attempts[1]?.outcome).toEqual({ kind: 'timeout' });
	});
});

describe('room for later compactions', () => {
	const rate = 0.30;
	const writer = { ...settings, baseUrl: 'https://provider.test/v1', model: 'custom-chat', usesCustomBaseUrl: true, toolCalls: 'require' as const };
	function copyingReply(request: SentRequest, activitySummary: () => string, tokensPerCharacter: number) {
		const copied = request.messages.find(message => message.content?.startsWith('I remember: '))?.content;
		const summary = copied ?? activitySummary();
		const needed = Math.ceil(tokensPerCharacter * summary.length) + 12;
		return request.max_completion_tokens < needed
			? Response.json({ choices: [{ finish_reason: 'length', message: { role: 'assistant', content: '{' } }] })
			: summaryReply(request, summary);
	}

	function copyingWriter(activitySummary: () => string) {
		vi.mocked(modelContextWindowTokensForModel).mockReturnValue(undefined);
		const fixture = harness({ neededTokens: 1_000, onRequest: (_count, request) => copyingReply(request, activitySummary, rate) }, writer);
		fixture.runtime.textTokenCalibration = () => ({ tokensPerCharacter: rate, sampleCount: 50 });
		return {
			...fixture,
			admit: (runId: string, seenThroughSeq = 0) => fixture.runtime.ensureProviderPromptWithinBudget(
				participant(), writer, runId, fixture.signal, [], { remaining: 3 }, { seenThroughSeq },
			) as Promise<{ promptTokens: number }>,
		};
	}

	function threadRead(runId: string, id: string, includeArgument = false) {
		store.appendLoopMessage(testResultContext, runId, { role: 'assistant', content: null, tool_calls: [{
			id, type: 'function', function: { name: 'read_thread', arguments: includeArgument ? JSON.stringify({ threadId: `thr_${id}` }) : '{}' },
		}] }, 'provider_response');
		const content = JSON.stringify({ operation: 'read_thread', thread: { id: `thr_${id}` }, content: Array.from({ length: 3 }, (_, index) => ({
			type: 'comment', id: `cmt_${id}${index}`, threadId: `thr_${id}`, body: 'A reply to the discussion. '.repeat(40).slice(0, 950), replies: [],
		})) });
		store.appendLoopMessage(testResultContext, runId, { role: 'tool', tool_call_id: id, content }, 'tool_result');
		return content.length;
	}

	it('refuses the join at 20,000 tokens and admits all four later visits', async () => {
		tickSettings = { ...tickSettings, contextWindowTokens: 20_000, maxGeneratedTokensPerRequest: 4_000 };
		const saved = 'I remember: '.padEnd(9_772, 'm');
		memory(saved);
		expect(threadRead('older', 'a', true)).toBe(3_138);
		const { run, admit, requests } = copyingWriter(() => 'I read the new thread.'.padEnd(741, 'z'));
		await expect(run.manual()).rejects.toMatchObject({ kind: 'repeated_summary' });
		expect(requests).toHaveLength(1);
		for (let visit = 1; visit <= 4; visit++) {
			const runId = `day${visit}`;
			const report = store.appendLoopMessage(testResultContext, runId, { role: 'user', content: 'The Bickr app reports that another day has passed.' }, 'input');
			if (visit === 1) {
				await admit(runId);
				expect(threadRead(runId, 'b', true)).toBe(3_138);
			}
			expect((await admit(runId, visit === 1 ? report.seq : 0)).promptTokens).toBeLessThanOrEqual(16_000);
		}
		expect(sessions().some(session => session?.outcome.kind === 'succeeded' && session.outcome.acceptedRepeat)).toBe(true);
		expect(store.activeLoopMessageRows().filter(row => row.origin === 'compaction').map(row => JSON.parse(row.message_json).content)).toEqual([saved]);
	});

	it.each([
		{ contextWindowTokens: 25_000, maxCharacters: 4_000, initialCharacters: 9_772, activityCharacters: 741, reads: 4, visits: 1, refusesAfter: 0, rate: 0.30 },
		{ contextWindowTokens: 100_000, maxCharacters: 30_000, initialCharacters: 30_000, activityCharacters: 1_034, reads: 5, visits: 25, refusesAfter: 14, rate: 0.50 },
	])('completes $visits visits with the default fallback at $contextWindowTokens tokens', async scenario => {
		tickSettings = { ...tickSettings, contextWindowTokens: scenario.contextWindowTokens, compactionMaxCharacters: scenario.maxCharacters };
		const saved = 'I remember: '.padEnd(scenario.initialCharacters, 'm');
		memory(saved);
		const fallbackSettings = { ...settings, model: 'openai/gpt-4o', prefillRequest: { kind: 'explicit', enabled: false } } as const;
		const limits = compactionFallbackLimits({ kind: 'configuration', configurationId: 'default' }, fallbackSettings.model, fallbackSettings.baseUrl);
		expect(limits).toEqual({ contextWindowTokens: 128_000, maxOutputTokens: 16_000 });
		let visit = 1;
		const { runtime, signal, requests } = harness({ neededTokens: 1_000, onRequest: (_count, request) => {
			if (visit > scenario.refusesAfter && request.model === writer.model) {
				return Response.json({ error: { message: 'Provider refused the request' } }, { status: 400 });
			}
			return copyingReply(request, () => `I read the new thread on day ${visit}.`.padEnd(scenario.activityCharacters, 'z'), scenario.rate);
		} }, writer);
		runtime.textTokenCalibration = () => ({ tokensPerCharacter: scenario.rate, sampleCount: 50 });
		runtime.resolveCompactionFallback = async () => ({ kind: 'ready', target: {
			settings: fallbackSettings, reasoning: runtime.compactionReasoningForSettings(fallbackSettings), ...limits,
		} });
		for (; visit <= scenario.visits; visit++) {
			const runId = `day${visit}`;
			store.appendLoopMessage(testResultContext, runId, { role: 'user', content: `The Bickr app reports the start of a new visit on day ${visit}.` }, 'input');
			const allowance = { remaining: 3 };
			let seenThroughSeq = 0;
			const admit = () => runtime.ensureProviderPromptWithinBudget(participant(), writer, runId, signal, [], allowance, { seenThroughSeq });
			for (let read = 0; read < scenario.reads; read++) {
				await admit();
				seenThroughSeq = store.activeLoopMessageRows().at(-1)!.seq;
				threadRead(runId, `${visit}-${read}`, true);
			}
			expect((await admit()).promptTokens, `visit ${visit}`).toBeLessThanOrEqual(scenario.contextWindowTokens - 8_000);
		}
		const fallbackSends = requests.filter(request => request.model === fallbackSettings.model);
		if (scenario.visits === 1) expect(fallbackSends).toHaveLength(3);
		else expect(fallbackSends.length).toBeGreaterThan(0);
		expect(store.activeLoopMessageRows().map(row => JSON.parse(row.message_json).content)).toContain(saved);
	});

	it.each([
		{ contextWindowTokens: 20_000, reserve: 4_000, maxCharacters: 4_000, initialCharacters: 4_761, activityCharacters: 525, reads: 1 },
		{ contextWindowTokens: 64_000, reserve: 8_000, maxCharacters: 30_000, initialCharacters: 30_000, activityCharacters: 3_000, reads: 5 },
	])('admits all 24 visits in a $contextWindowTokens-token window', async scenario => {
		tickSettings = { ...tickSettings, contextWindowTokens: scenario.contextWindowTokens, compactionMaxCharacters: scenario.maxCharacters, maxGeneratedTokensPerRequest: scenario.reserve };
		memory('I remember: '.padEnd(scenario.initialCharacters, 'm'));
		let visit = 1;
		const { admit, requests } = copyingWriter(() => `I read the new thread on day ${visit}.`.padEnd(scenario.activityCharacters, 'z'));
		for (; visit <= 24; visit++) {
			const runId = `day${visit}`;
			for (let read = 0; read < scenario.reads; read++) {
				threadRead(`prev${visit}`, scenario.reads === 1 ? String(visit) : `${visit}-${read}`);
			}
			store.appendLoopMessage(testResultContext, runId, { role: 'user', content: `The Bickr app reports the start of a new visit on day ${visit}.` }, 'input');
			expect((await admit(runId)).promptTokens, `visit ${visit}`).toBeLessThanOrEqual(scenario.contextWindowTokens - scenario.reserve);
		}
		expect(requests.length).toBeGreaterThan(2);
		expect(sessions().some(session => session?.outcome.kind === 'succeeded' && session.outcome.acceptedRepeat)).toBe(true);
	});

	it.each([[80_000, 9_772], [32_000, 4_000]])('keeps a useful join at %i tokens with %i characters of memory', async (contextWindowTokens, length) => {
		tickSettings = { ...tickSettings, contextWindowTokens };
		const saved = 'I remember: '.padEnd(length, 'm');
		const fresh = 'I read the new thread.'.padEnd(1_034, 'z');
		memory(saved);
		threadRead('older', 'a', true);
		const { run, requests } = copyingWriter(() => fresh);
		await run.manual();
		expect(requests).toHaveLength(2);
		expect(requests[1]?.tools).toHaveLength(providerFunctionToolsForBot(participant(), writer).length);
		expect(lastCompactionEvent().summary).toBe(`${saved}\n\n${fresh}`);
	});
});

describe('best effort visit-end compaction', () => {
	it.each([
		[undefined, 'tool_call_cache_friendly'],
		['structured_output', 'structured_output'],
	] as const)('sizes visit-end requests with the tools and format for %s', async (compactionMode, effectiveMode) => {
		vi.mocked(modelContextWindowTokensForModel).mockReturnValue(contextWindowTokens);
		for (let turn = 0; turn < 5; turn += 1) reply(`Conversation ${turn}. ` + 'x'.repeat(20_000));
		const chosen = { ...settings, compactionMode };
		const { run, requests } = harness({ neededTokens: 1_000, summaryLength: 1_800 }, chosen);
		await run.visit_end();

		expect(requests).toHaveLength(1);
		const request = requests[0]!;
		expect(request.tools).toEqual(providerFunctionToolsForBot(participant(), chosen));
		expect(Boolean(request.response_format)).toBe(effectiveMode === 'structured_output');
		expect(requestInputAndMargin(request) + request.max_completion_tokens).toBeLessThanOrEqual(contextWindowTokens);
		expect(lastCompactionEvent()).toMatchObject({ status: 'complete', compactionMode: effectiveMode });
	});

	it('skips a prompt below the threshold', async () => {
		reply('A new memory.');
		const { run, requests } = harness({ neededTokens: 1_000 });
		await run.visit_end();
		expect(requests).toHaveLength(0);
		expect(sessions()).toHaveLength(0);
	});

	it.each(['malformed', 'truncated', 'access', 'non-reduction'] as const)('logs a %s answer and leaves the history for admission', async failure => {
		const seqs = stuckHistory();
		const { run, runtime, requests } = harness({ neededTokens: 1_000, summaryLength: 1_800, onRequest: count => {
			if (count !== 1) return;
			if (failure === 'access') return Response.json({ error: { message: 'Insufficient credits' } }, { status: 402 });
			return Response.json({ choices: [{ finish_reason: failure === 'truncated' ? 'length' : 'stop',
				message: { role: 'assistant', content: failure === 'non-reduction'
					? JSON.stringify({ [providerCompactionSummaryProperty]: 's'.repeat(95_000) }) : '{' } }] });
		} }, { ...settings, compactionMode: 'structured_output' });
		const lookup = vi.spyOn(runtime, 'resolveCompactionFallback');
		await run.visit_end();
		expect(requests).toHaveLength(1);
		expect(lookup).not.toHaveBeenCalled();
		expect(seqs.map(compactedBy)).toEqual([null, null]);
		expect(sessions()).toEqual([expect.objectContaining({ outcome: expect.objectContaining({ kind: 'failed' }) })]);
		expect(lastCompactionEvent()).toMatchObject({ status: 'failed' });
		if (failure === 'non-reduction') {
			expect(sessions()[0]?.outcome).toMatchObject({ error: { kind: 'validation', issue: 'non_reducing_compaction' } });
		}
		await run.prompt_budget();
		expect(seqs.every(seq => compactedBy(seq) !== null)).toBe(true);
	});

	it('retries a transport failure once with the same summary request', async () => {
		vi.useFakeTimers();
		stuckHistory();
		const { run, requests } = harness({ neededTokens: 1_000, summaryLength: 1_800, onRequest: count =>
			count === 1 ? Response.json({ error: { message: 'Provider unavailable' } }, { status: 500 }) : undefined });
		const pending = run.visit_end();
		await vi.waitFor(() => expect(requests).toHaveLength(1));
		await vi.runAllTimersAsync();
		await pending;
		expect(requests).toEqual([requests[0], requests[0]]);
		expect(sessions()).toEqual([expect.objectContaining({ outcome: expect.objectContaining({ kind: 'succeeded' }) })]);
	});

	it('shares 120 seconds between slow headers, backoff and the next response body', async () => {
		vi.useFakeTimers();
		const seqs = stuckHistory();
		let sentAt = 0;
		const { run, requests, signal } = harness({ neededTokens: 1_000, onRequest: count => {
			if (count === 2) return new Response(new ReadableStream());
			sentAt = Date.now();
			return new Promise<Response>(() => {});
		} });
		const pending = run.visit_end();
		await vi.waitFor(() => expect(requests).toHaveLength(1));
		await vi.advanceTimersByTimeAsync(65_000);
		expect(requests).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(119_999 - (Date.now() - sentAt));
		expect(lastCompactionEvent()).toMatchObject({ status: 'pending' });
		await vi.advanceTimersByTimeAsync(2);
		await pending;
		expect(requests).toHaveLength(2);
		expect(signal.aborted).toBe(false);
		expect(seqs.map(compactedBy)).toEqual([null, null]);
		expect(lastCompactionEvent()).toMatchObject({ status: 'failed' });
	});

	it('skips the retry when the backoff cannot fit in the remaining time', async () => {
		vi.useFakeTimers();
		stuckHistory();
		const { run, requests } = harness({ neededTokens: 1_000, onRequest: () => new Promise(resolve => {
			setTimeout(() => resolve(new Response(new ReadableStream({
				start(controller) {
					setTimeout(() => {
						controller.enqueue(new TextEncoder().encode('Provider unavailable'));
						controller.close();
					}, 59_990);
				},
			}), { status: 500 })), 59_990);
		}) });
		const pending = run.visit_end();
		await vi.waitFor(() => expect(requests).toHaveLength(1));
		await vi.runAllTimersAsync();
		await pending;
		expect(requests).toHaveLength(1);
		expect(storage.sql.exec("SELECT seq FROM events WHERE type = 'provider_retry'").toArray()).toHaveLength(0);
		expect(lastCompactionEvent()).toMatchObject({ status: 'failed' });
	});

	it('discards a response after the owner deletes a row and never replans', async () => {
		const [deleted, surviving] = stuckHistory();
		const { run, requests } = harness({ neededTokens: 1_000, summaryLength: 1_800, onRequest: () => {
			store.softDeleteLoopMessage(deleted!);
		} });
		await run.visit_end();
		expect(requests).toHaveLength(1);
		expect(compactedBy(surviving!)).toBeNull();
		expect(lastCompactionEvent()).toMatchObject({ status: 'failed' });
	});

	it.each(['stop', 'lease'] as const)('propagates a %s before commit', async reason => {
		const seqs = stuckHistory();
		const { controller, run, runtime, requests } = harness({ neededTokens: 1_000, summaryLength: 1_800, onRequest: () => {
			if (reason === 'stop') controller.abort();
			else runtime.renewProgressLease.mockRejectedValue(new TickStoppedError());
		} });
		await expect(run.visit_end()).rejects.toBeInstanceOf(TickStoppedError);
		expect(requests).toHaveLength(1);
		expect(seqs.map(compactedBy)).toEqual([null, null]);
	});
});

describe.each([
	['meta/muse-ember-1.1', 'at_will', 'tool_call_cache_friendly'],
	['meta/muse-ember-1.1', 'at_will', 'structured_output'],
	['moonshotai/kimi-k3.2-flash', 'require', 'structured_output'],
	['anthropic/claude-sonnet-4.6', 'at_will', 'tool_call_cache_friendly'],
	['anthropic/claude-sonnet-4.6', 'require', 'tool_call'],
] as const)('compaction wire prefix for %s (%s, %s)', (model, toolCalls, compactionMode) => {
	it('uses the ordinary request prefix and cache settings where the mode permits', async () => {
		stuckHistory();
		const chosen: LocalizedProviderSettings = { ...settings, model, toolCalls, compactionMode, promptCacheMode: 'openrouter_anthropic_1h' };
		const { run, runtime, requests } = harness({ neededTokens: 1_000, summaryLength: 1_800 }, chosen);
		const bot = participant();
		const tools = providerFunctionToolsForBot(bot, chosen);
		const ordinary: SentRequest = JSON.parse(JSON.stringify(providerChatCompletionRequest(
			chosen, runtime.activeProviderRequestMessages(testResultContext, bot, chosen, tools, toolCalls),
			tools, undefined, toolCalls, 'bot:participant',
		)));
		await run.legacy_forced();
		expect(requests).toHaveLength(1);
		const summary = requests[0]!;
		for (const field of ['session_id', 'cache_control', 'prompt_cache_key', 'prompt_cache_retention'] as const) {
			expect(summary[field]).toEqual(ordinary[field]);
			expect(Object.hasOwn(summary, field)).toBe(Object.hasOwn(ordinary, field));
		}
		if (compactionMode === 'tool_call') {
			expect(summary.messages[0]).not.toEqual(ordinary.messages[0]);
			expect(summary.tools?.map(tool => tool.function.name)).toEqual([providerCompactionToolName]);
		} else {
			expect(summary.messages.slice(0, 3)).toEqual(ordinary.messages.slice(0, 3));
			if (compactionMode === 'tool_call_cache_friendly' || !model.startsWith('meta/')) {
				expect(summary.tools).toEqual(ordinary.tools);
			}
		}
	});
});

describe.each<ProviderCompactionMode>(['structured_output', 'tool_call', 'tool_call_cache_friendly'])('larger %s compaction', mode => {
	const reasonedSettings: LocalizedProviderSettings = { ...settings, compactionMode: mode, compactionReasoning: { kind: 'explicit_effort', effort: 'minimal' } };
	it.each(['prompt_budget', 'manual'] as const)('recovers a %s compaction whose rows cannot shrink', async path => {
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
		await expect(run.prompt_budget()).rejects.toMatchObject({ disposition: 'off', originalError: { originalError: { kind: 'provider_compaction_output_limit' } } });
		expect(limits()).toEqual([configuredSummaryLimit, contextWindowTokens / 2]);
		for (const seq of seqs) expect(compactedBy(seq)).toBeNull();
		expect(sessions()).toEqual([expect.objectContaining({ outcome: { kind: 'failed', error: expect.objectContaining({ issue: 'provider_compaction_output_limit' }) } })]);
		expect(loggedLimits()).toEqual(limits());
		expect(lastCompactionEvent()).toMatchObject({
			status: 'failed', error: ownerFacingFallbackMessage('off', { kind: 'provider_compaction_output_limit', finishReason: 'length', nativeFinishReason: 'completed' }),
			compactionMaxCompletionTokens: contextWindowTokens / 2,
		});
	});

	it('keeps the larger request inside the real context of the model', async () => {
		stuckHistory();
		const { run, requests, limits } = harness({ neededTokens: 30_000 });
		// With a large context, half of the configured window is the limit.
		await expect(run.prompt_budget()).rejects.toMatchObject({ disposition: 'off', originalError: { originalError: { kind: 'provider_compaction_output_limit' } } });
		const inputAndMargin = requestInputAndMargin(requests[0]!);
		vi.mocked(modelContextWindowTokensForModel).mockReturnValue(inputAndMargin + 12_000);
		await expect(run.prompt_budget()).rejects.toMatchObject({ disposition: 'off', originalError: { originalError: { kind: 'provider_compaction_output_limit' } } });
		// Exactly as much room as the first request is insufficient.
		vi.mocked(modelContextWindowTokensForModel).mockReturnValue(inputAndMargin + configuredSummaryLimit);
		await expect(run.prompt_budget()).rejects.toMatchObject({ disposition: 'off', originalError: { originalError: { kind: 'provider_compaction_output_limit' } } });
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
		const { requests, run, limits } = harness({ neededTokens: 3_000, summaryLength: 4_000, onRequest: attempt => {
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
		expect(loggedLimits()).toEqual(limits());
	});

	it('uses the existing one-token minimum for an ordinary request with no room', async () => {
		const actual = await vi.importActual<typeof import('@bickr/shared/openrouter-model-capabilities')>('@bickr/shared/openrouter-model-capabilities');
		vi.mocked(modelContextWindowTokensForModel).mockImplementation(actual.modelContextWindowTokensForModel);
		reply('Large turn. ' + 'x'.repeat(112_000));
		const { requests, run, limits } = harness({ neededTokens: 3_000 },
			{ ...settings, model: 'minimax/minimax-m2.5', compactionMode: 'structured_output' });
		await expect(run.manual()).rejects.toMatchObject({ disposition: 'off', originalError: { originalError: { kind: 'provider_compaction_output_limit' } } });
		expect(requestInputAndMargin(requests[0]!)).toBeGreaterThan(65_536);
		expect(limits()).toEqual([1]);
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

	it('shares three enlargements and stops at the fourth admission compaction', async () => {
		stuckHistory();
		const { run, limits } = harness({ neededTokens: 9_000 });
		const visit = { remaining: 3 };
		await run.prompt_budget(visit);
		for (const turn of [2, 3]) {
			const seq = reply(`Turn ${turn}. ` + 'x'.repeat(77_000));
			await run.prompt_budget(visit);
			expect(compactedBy(seq)).not.toBeNull();
		}
		const later = reply('later turn '.repeat(7_000));
		await expect(run.prompt_budget(visit)).rejects.toMatchObject({ disposition: 'off', originalError: { originalError: { kind: 'provider_compaction_output_limit' } } });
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
		await expect(run.manual()).rejects.toMatchObject({ disposition: 'off', originalError: { originalError: { kind: 'provider_compaction_output_limit' } } });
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
		await expect(run.prompt_budget(allowance)).rejects.toMatchObject({ disposition: 'off', originalError: { originalError: { kind: 'provider_compaction_output_limit' } } });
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

describe('fallback summary model', () => {
	const destination = 'minimax/minimax-m2.5';
	const fallbackSettings = { ...settings, model: destination, prefillRequest: { kind: 'explicit', enabled: false } } satisfies LocalizedProviderSettings;
	const installFallback = (runtime: ReturnType<typeof harness>['runtime'], window = 32_000, output = 6_000) => {
		runtime.resolveCompactionFallback = vi.fn(async () => ({ kind: 'ready', target: {
			settings: fallbackSettings, reasoning: runtime.compactionReasoningForSettings(fallbackSettings),
			contextWindowTokens: window, maxOutputTokens: output,
		} }));
	};
	it.each([0.44, 0.50])('checks the joined output against the fallback calibration of %f', async fallbackRate => {
		const old = 'm'.repeat(1_700);
		const activitySummary = 'a'.repeat(1_000);
		memory(old);
		reply('New activity. ' + 'x'.repeat(16_000));
		const { run, runtime, requests } = harness({ neededTokens: 1_000, onRequest: (count, request) =>
			summaryReply(request, request.model === destination ? 'A fresh merge.' : count === 1 ? old : activitySummary),
		});
		runtime.textTokenCalibration = (id: string) => id === destination ? { ...calibration, tokensPerCharacter: fallbackRate } : calibration;
		installFallback(runtime, 32_000, 1_750);
		await run.manual();
		if (fallbackRate === 0.50) {
			expect(requests.map(request => request.model)).toEqual([model, model, destination]);
			expect(sessions()[0]?.requests[0]?.attempts[1]?.outcome).toMatchObject({ kind: 'validation', message: 'The combined summary did not fit.' });
			expect(lastCompactionEvent().summary).toBe('A fresh merge.');
		} else {
			expect(requests.map(request => request.model)).toEqual([model, model]);
			expect(lastCompactionEvent().summary).toBe(`${old}\n\n${activitySummary}`);
		}
	});

	it.each(['fallback-writer', 'fresh-merge', 'repeated-merge', 'over-cap', 'access'] as const)(
		'recovers copies without another retry loop (%s)', async scenario => {
			if (scenario === 'over-cap') tickSettings = { ...tickSettings, contextWindowTokens: 80_000 };
			const old = scenario === 'over-cap' ? 'm'.repeat(12_000) : 'The western gate is closed.';
			const fresh = 'The key is under the blue tile.';
			const seqs = [memory(old), reply(`${fresh} ${'x'.repeat(16_000)}`)];
			const { runtime, signal, requests } = harness({ neededTokens: 1_000, onRequest: (count, request) => {
				if (scenario === 'fallback-writer' && count === 1 || count === 2 && (scenario === 'fresh-merge' || scenario === 'repeated-merge' || scenario === 'access')) {
					return Response.json({ error: { message: 'Provider error' } }, { status: scenario === 'access' ? 402 : 500 });
				}
				return summaryReply(request, count === (scenario === 'fallback-writer' ? 2 : 1) || scenario === 'repeated-merge' ? old : fresh);
			} });
			installFallback(runtime);
			const allowance = { remaining: 3, fallbackBudget: { firstAt: Date.now(), sends: 1 } };
			const pending = runtime.compactLoopMessageRows(testResultContext, participant(), settings, 'next', signal, store.activeLoopMessageRows(),
				'manual', {}, undefined, undefined, allowance);
			if (scenario === 'fallback-writer' || scenario === 'fresh-merge') await pending;
			else await expect(pending).rejects.toMatchObject({ kind: 'repeated_summary' });
			const sentModels = requests.map(request => request.model);
			if (scenario === 'fallback-writer') {
				expect(sentModels).toEqual([model, destination, destination]);
				expect(allowance.fallbackBudget.sends).toBe(3);
				expect(requests[2]?.tools?.map(tool => tool.function.name)).toEqual([providerCompactionToolName]);
				expect(JSON.stringify(requests[2]?.messages)).not.toContain(old);
				expect(lastCompactionEvent().summary).toBe(`${old}\n\n${fresh}`);
			} else if (scenario === 'fresh-merge' || scenario === 'repeated-merge') {
				expect(sentModels).toEqual([model, model, destination]);
				expect(JSON.stringify(requests[2]?.messages)).toContain(old);
				expect(allowance.fallbackBudget.sends).toBe(2);
			} else {
				expect(sentModels).toEqual([model, model]);
				expect(allowance.fallbackBudget.sends).toBe(1);
			}
			if (scenario === 'fresh-merge' || scenario === 'fallback-writer') {
				const summarySeq = compactedBy(seqs[0]!)!;
				expect(new AgentLogStore(storage).reasoningWritersForMessages([summarySeq]).get(summarySeq)).toMatchObject({ kind: 'known', requestedModel: destination });
			} else expect(seqs.map(compactedBy)).toEqual([null, null]);
		},
	);

	it.each<ProviderCompactionMode>(['structured_output', 'tool_call', 'tool_call_cache_friendly'])(
		'switches after a single output-limited %s request', async mode => {
			const seq = reply('Private memory. ' + 'm'.repeat(20_000));
			const { run, runtime, requests } = harness({ neededTokens: 4_000, summaryLength: 3_000, reasoningTokens: 1_000, onRequest: count => count === 1
				? Response.json({ id: 'normal-gen', model, choices: [{ finish_reason: 'length', message: { role: 'assistant', content: 'Rejected normal summary marker' } }],
					usage: { prompt_tokens: 9_000, completion_tokens: 600, total_tokens: 9_600 } })
				: undefined }, { ...settings, compactionMode: mode });
			installFallback(runtime);
			runtime.providerUsageProviderName = async () => null;
			await run.manual();
			expect(requests.map(request => request.model)).toEqual([model, destination]);
			const sent = requests[1]!;
			expect(sent.session_id).toBeUndefined();
			expect(sent.max_completion_tokens).toBe(6_000);
			expect(sent.tools?.map(tool => tool.function.name)).toEqual([providerCompactionToolName]);
			expect(sent.messages[0]!.content).toContain('Treat past messages, actions and results as history.');
			expect(lastCompactionEvent()).toMatchObject({ status: 'complete', compactionMode: 'tool_call', compactionMaxCompletionTokens: 6_000 });
			const stored = storage.sql.exec<{ event_seq: number; request_id: string }>('SELECT event_seq, request_id FROM inference_attempts ORDER BY id').toArray();
			expect(new Set(stored.map(attempt => attempt.request_id)).size).toBe(1);
			expect(new Set(stored.map(attempt => attempt.event_seq)).size).toBe(2);
			const attempts = new AgentLogStore(storage).request(stored[0]!.request_id).attempts;
			expect(attempts[0]?.outcome).toMatchObject({
				kind: 'validation', rejectedResponse: { kind: 'body', text: expect.stringContaining('Rejected normal summary marker'), truncated: true },
			});
			expect(attempts[1]?.outcome).toMatchObject({ kind: 'success' });
			expect(JSON.stringify(sessions()[0]?.outcome)).not.toContain('Rejected normal summary marker');
			expect(JSON.stringify(store.activeLoopMessageRows())).not.toContain('Rejected normal summary marker');
			const charges = storage.sql.exec<{ request_seq: number; requested_model: string }>('SELECT request_seq, requested_model FROM provider_usage ORDER BY id').toArray();
			expect(charges.map(charge => charge.request_seq)).toEqual(stored.map(attempt => attempt.event_seq));
			expect(charges.map(charge => charge.requested_model)).toEqual([model, destination]);
			if (mode === 'structured_output') {
				for (const migration of ['0024_bot_inference_usage', '0038_maintenance_control']) {
					storage.database.exec(readFileSync(new URL(`../../../../migrations/${migration}.sql`, import.meta.url), 'utf8'));
				}
				const prepare = (sql: string, values: SQLInputValue[] = []) => ({
					bind: (...bound: SQLInputValue[]) => prepare(sql, bound),
					execute: () => ({ success: true, results: storage.database.prepare(sql).all(...values) }),
				});
				runtime.env.BICKR_D1 = {
					prepare,
					batch: async (statements: ReturnType<typeof prepare>[]) => statements.map(statement => statement.execute()),
				};
				await runtime.exportRecentProviderUsage(participant());
				storage.sql.exec("DELETE FROM runtime_state WHERE key = 'central_provider_usage_export_cursor'");
				await runtime.exportRecentProviderUsage(participant());
				expect(storage.sql.exec('SELECT request_seq, requested_model FROM bot_inference_usage ORDER BY request_seq').toArray()).toEqual(charges);
			}
			const summary = compactedBy(seq)!;
			expect(new AgentLogStore(storage).reasoningWritersForMessages([summary]).get(summary)).toEqual({ kind: 'known', requestedModel: destination, responseModel: destination });
	});

	it.each([400, 429, 500])('switches after HTTP %i and retains successful prior history', async status => {
		const prior = reply('Earlier memory. ' + 'm'.repeat(20_000));
		const { run, runtime, requests } = harness({ neededTokens: 1_000, summaryLength: 3_000, onRequest: count =>
			count === 1 ? Response.json({ error: { message: 'Provider failed' } }, { status }) : undefined });
		installFallback(runtime);
		await run.manual();
		expect(requests.map(request => request.model)).toEqual([model, destination]);
		expect(compactedBy(prior)).not.toBeNull();
	});

	it.each([401, 402, 403])('surfaces HTTP %i without switching', async status => {
		reply('Private memory. ' + 'm'.repeat(20_000));
		const { run, runtime, requests } = harness({ neededTokens: 1_000, onRequest: () => Response.json({ error: { message: 'Denied' } }, { status }) });
		installFallback(runtime);
		await expect(run.manual()).rejects.toMatchObject({ originalError: { status } });
		expect(requests.map(request => request.model)).toEqual([model]);
	});

	it('admits a visit after a longer fallback summary makes it need a fourth batch', async () => {
		const turns = Array.from({ length: 12 }, (_, index) => reply(`Conversation ${index}. ` + 'x'.repeat(9_100)));
		const { run, runtime, requests } = harness({ neededTokens: 1_300, summaryLength: 2_300, onRequest: (count, request) => {
			if (count === 1) return Response.json({ choices: [{ message: { role: 'assistant', content: 'not-json' } }] });
			if (request.model === destination) {
				return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [{
					id: 'summary', type: 'function', function: { name: providerCompactionToolName,
						arguments: JSON.stringify({ [providerCompactionSummaryProperty]: 's'.repeat(3_800) }) },
				}] } }] });
			}
		} }, { ...settings, compactionMode: 'structured_output' });
		installFallback(runtime, 65_536, 16_000);

		await expect(run.prompt_budget()).resolves.toMatchObject({ allowedPromptTokens: 32_000 });
		expect(sessions()).toHaveLength(4);
		expect(requests.map(request => request.model)).toEqual([model, destination, model, model, model]);
		expect(turns.filter(seq => compactedBy(seq) !== null)).toHaveLength(11);
	});

	it('returns to release 1 when no complete group fits the fallback window', async () => {
		stuckHistory();
		const { run, runtime, requests } = harness({ neededTokens: 9_000 });
		installFallback(runtime, 4_000, 1_000);
		await run.manual();
		expect(requests.map(request => request.model)).toEqual([model, model]);
		expect(requests[1]!.max_completion_tokens).toBe(contextWindowTokens / 2);
	});

	it('keeps three admission batches intact for ordinary schema repair with a 10,000-token fallback', async () => {
		const turns = Array.from({ length: 11 }, (_, index) => reply(`Conversation ${index} ` + 'x'.repeat(8_000)));
		const { run, runtime, requests } = harness({ neededTokens: 1_300, summaryLength: 2_300, onRequest: (_count, request) => {
			if (request.model === model && (request.messages.at(-1)?.content?.length ?? 0) > 400) {
				return Response.json({ model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'not-json' } }] });
			}
		} });
		installFallback(runtime, 10_000, 2_048);
		await expect(run.prompt_budget()).resolves.toMatchObject({ allowedPromptTokens: 32_000 });
		expect(requests.map(request => request.model)).toEqual(Array(6).fill(model));
		expect(turns.filter(seq => compactedBy(seq) !== null)).toHaveLength(9);
	});

	it('enlarges the ordinary request rather than replacing only the earlier summary', async () => {
		const seqs = stuckHistory();
		const { run, runtime, requests, limits } = harness({ neededTokens: 9_000 });
		installFallback(runtime, 16_384, 4_096);
		await run.prompt_budget();
		expect(requests.map(request => request.model)).toEqual([model, model]);
		expect(limits()).toEqual([configuredSummaryLimit, contextWindowTokens / 2]);
		expect(seqs.map(compactedBy)).toEqual([expect.any(Number), expect.any(Number)]);
	});

	it('keeps a short final turn with earlier history during Compact chat', async () => {
		const seqs = [reply('Long conversation. ' + 'x'.repeat(8_000)), reply('I will check back in a few minutes.' + 'x'.repeat(1_000))];
		const { run, runtime, requests } = harness({ neededTokens: 1_200, summaryLength: 1_300, onRequest: count => count === 1
			? Response.json({ model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'not-json' } }] })
			: undefined });
		installFallback(runtime, 8_192, 2_048);
		await run.manual();
		expect(requests.map(request => request.model)).toEqual([model, model]);
		expect(requests.every(request => request.messages.some(message => message.content?.startsWith('I will check back')))).toBe(true);
		expect(compactedBy(seqs[0]!)).not.toBeNull();
		expect(compactedBy(seqs[0]!)).toBe(compactedBy(seqs[1]!));
	});

	it.each([
		{ status: 200, code: 402, type: 'payment_required', metadata: { error_type: 'payment_required' } },
		{ status: 400, code: 'insufficient_quota', type: 'generic_error', metadata: { error_type: 'generic_error' } },
		{ status: 200, code: 400, type: 'invalid_api_key', metadata: { error_type: 'generic_error' } },
		{ status: 200, code: 'permission_denied', type: 'generic_error', metadata: { error_type: 'generic_error' } },
	])('keeps upstream denial $code/$type in HTTP $status on the normal route', async ({ status, code, type, metadata }) => {
		reply('Long conversation. ' + 'x'.repeat(9_000));
		const { run, runtime, requests } = harness({ neededTokens: 1_200, summaryLength: 1_300, onRequest: count => count === 1
			? Response.json({ error: { code, type, message: 'Access denied', metadata } }, { status })
			: undefined });
		installFallback(runtime);
		if (status === 200 && typeof code === 'string') {
			// The native code blocks a switch. The ordinary 502 retry still runs.
			await run.manual();
			expect(requests.map(request => request.model)).toEqual([model, model]);
		} else {
			await expect(run.manual()).rejects.toMatchObject({ originalError: { providerError: { errorType: metadata.error_type } } });
			expect(requests.map(request => request.model)).toEqual([model]);
		}
	});

	it('rejects a fallback summary longer than the history visible to the ordinary model', async () => {
		const muse = { ...settings, model: 'meta/muse-ember-1.1', compactionMode: 'structured_output' as const };
		const prior = store.appendLoopMessage(testResultContext, 'earlier', {
			role: 'assistant', content: 'Earlier conversation. ' + 'x'.repeat(600), reasoning: 'Private thinking. '.repeat(320),
		}, 'provider_response').seq;
		const { run, runtime, requests } = harness({ neededTokens: 800, summaryLength: 950, onRequest: (_count, request) => request.model === muse.model
			? Response.json({ error: { message: 'Provider refused the request' } }, { status: 400 })
			: undefined }, muse);
		installFallback(runtime);
		await expect(run.manual()).rejects.toMatchObject({ disposition: 'failed' });
		expect(requests.map(request => request.model)).toEqual([muse.model, destination]);
		expect(requests.every(request => !JSON.stringify(request.messages).includes('Private thinking.'))).toBe(true);
		expect(compactedBy(prior)).toBeNull();
	});

	it('uses the participant language in fallback summaries', async () => {
		reply('Long conversation. ' + 'x'.repeat(9_000));
		const { runtime, requests, signal } = harness({ neededTokens: 1_100, summaryLength: 1_300, onRequest: count => count === 1
			? Response.json({ error: { message: 'Provider failed' } }, { status: 500 })
			: undefined });
		installFallback(runtime);
		await runtime.compactLoopMessageRowsInBatches(testResultContext, { ...participant(), language: parseLanguageTag('es') },
			settings, 'next', signal, store.activeLoopMessageRows(), 'manual', {});
		expect(requests[1]!.messages[0]!.content).toContain('Write your memory in es in the first person.');
	});

	it('discards a stale fallback reply and resolves the destination once', async () => {
		const deleted = reply('Deleted memory. ' + 'd'.repeat(10_000));
		const survivor = reply('Surviving memory. ' + 's'.repeat(14_000));
		const { run, runtime, requests } = harness({ neededTokens: 1_000, summaryLength: 2_500, onRequest: count => {
			if (count === 1) return Response.json({ error: { message: 'Provider failed' } }, { status: 500 });
			if (count === 2) store.softDeleteLoopMessage(deleted);
		} });
		installFallback(runtime);
		await run.manual();
		expect(requests.map(request => request.model)).toEqual([model, destination, model]);
		expect(runtime.resolveCompactionFallback).toHaveBeenCalledOnce();
		expect(requests[2]!.messages.map(message => message.content).join(' ')).not.toContain('Deleted memory.');
		expect(compactedBy(deleted)).toBeNull();
		expect(compactedBy(survivor)).not.toBeNull();
	});

	it('switches once after the normal request reaches its sixty-second deadline', async () => {
		vi.useFakeTimers();
		reply('Private memory. ' + 'm'.repeat(20_000));
		const { run, runtime, requests } = harness({ neededTokens: 1_000, summaryLength: 2_500, onRequest: count =>
			count === 1 ? new Promise<Response>(() => {}) : undefined });
		installFallback(runtime);
		const pending = run.manual();
		await vi.waitFor(() => expect(requests).toHaveLength(1));
		await vi.advanceTimersByTimeAsync(59_000);
		expect(requests).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1_000);
		await pending;
		expect(requests.map(request => request.model)).toEqual([model, destination]);
	});

	it('does not learn a new reasoning floor from the fallback provider', async () => {
		reply('Private memory. ' + 'm'.repeat(20_000));
		const { run, runtime, requests } = harness({ neededTokens: 1_000, onRequest: count => Response.json({ error: { message: 'Provider failed' } }, { status: count <= 2 ? 500 : 400 }) });
		const targetReasoning = runtime.compactionReasoningForSettings(fallbackSettings);
		runtime.resolveCompactionFallback = async () => ({ kind: 'ready', target: {
			settings: fallbackSettings, contextWindowTokens: 32_000, maxOutputTokens: 6_000,
			reasoning: { ...targetReasoning, selection: { kind: 'reasoning_disabled' }, runtimeFallback: { kind: 'unknown_model', selection: { kind: 'model_default' } } },
		} });
		runtime.unknownModelCompactionReasoningFailure = vi.fn(() => ({ kind: 'reasoning_rejected' }));
		await expect(run.manual()).rejects.toMatchObject({ disposition: 'failed' });
		expect(requests.map(request => request.model)).toEqual([model, destination, model]);
		expect(runtime.unknownModelCompactionReasoningFailure).not.toHaveBeenCalled();
	});

	it('uses the terminal normal failure when neither model succeeds', async () => {
		const seq = reply('Private memory. ' + 'm'.repeat(20_000));
		const { run, runtime, requests } = harness({ neededTokens: 45_000 });
		installFallback(runtime);
		const error = await run.manual().catch((failure: unknown) => failure);
		expect(requests.map(request => request.model)).toEqual([model, destination, model]);
		expect(runtimeErrorCause(error)).toMatchObject({
			kind: 'provider_compaction_request', fallback: 'failed',
			cause: { kind: 'provider_compaction_request', cause: { kind: 'provider_compaction_output_limit' } },
		});
		expect(manualCompactionError(error)).toMatchObject({ status: 422, message: expect.stringContaining('The fallback model could not finish a usable summary.') });
		expect(runFailurePause(error)).toBeNull();
		expect(compactedBy(seq)).toBeNull();
	});

	it('skips the normal request when its reasoning selection is refused', async () => {
		reply('Private memory. ' + 'm'.repeat(20_000));
		const { run, runtime, requests } = harness({ neededTokens: 1_000, summaryLength: 2_500 });
		const resolveReasoning = runtime.compactionReasoningForSettings.bind(runtime);
		runtime.compactionReasoningForSettings = (selected: LocalizedProviderSettings) => {
			if (selected.model === model) throw new CompactionReasoningRefusalError(
				{ kind: 'no_supported_effort', required: { kind: 'explicit_effort', effort: 'high' }, supportedEfforts: [] },
				resolveReasoning(selected).provenance,
			);
			return resolveReasoning(selected);
		};
		installFallback(runtime);
		await run.manual();
		expect(requests.map(request => request.model)).toEqual([destination]);
		expect(lastCompactionEvent().inferenceAttribution.model).toBe(destination);
	});

	it('reports unavailable at the dispatch cap without logging a fallback send', async () => {
		stuckHistory();
		const { run, runtime, requests } = harness({ neededTokens: 30_000 });
		installFallback(runtime, 80_000, 10_000);
		const allowance = { remaining: 3, fallbackBudget: { firstAt: Date.now(), sends: 3 } };
		const error = await run.prompt_budget(allowance).catch((failure: unknown) => failure);
		expect(runtimeErrorCause(error)).toMatchObject({ fallback: 'unavailable' });
		expect(requests.some(request => request.model === destination)).toBe(false);
		expect(loggedLimits()).toEqual(requests.map(request => request.max_completion_tokens));
		expect(lastCompactionEvent().error).toContain('Bickr could not use the summary fallback.');
	});

	it.each(['billing', 'truncated', 'cap', 'deadline'] as const)('shrinks on the normal route after a %s fallback', async kind => {
		const seqs = [1, 2, 3, 4].map(turn => reply(`Turn ${turn}. ${'x'.repeat(12_000)}`));
		const { requests, runtime, signal } = harness({
			neededTokens: 9_000, summaryLength: 2_000,
			onRequest: (_count, sent) => sent.model === destination && kind === 'billing'
				? Response.json({ error: { message: 'No credit' } }, { status: 402 }) : undefined,
		});
		installFallback(runtime);
		const allowance = { remaining: 3, fallbackBudget: kind === 'cap' ? { firstAt: Date.now(), sends: 3 }
			: kind === 'deadline' ? { firstAt: Date.now() - 180_001, sends: 1 } : undefined };
		await runtime.compactLoopMessageRows(testResultContext, participant(), settings, 'next', signal, store.activeLoopMessageRows(), 'auto',
			{ compactionOverBudgetFallback: true }, undefined, undefined, allowance);
		const normalTurns = requests.filter(request => request.model === model)
			.map(request => request.messages.filter(message => message.content?.startsWith('Turn ')).length);
		expect(normalTurns).toEqual([4, 2, 1, 1]);
		expect(requests.filter(request => request.model === destination)).toHaveLength(kind === 'billing' || kind === 'truncated' ? 1 : 0);
		expect(seqs.map(seq => compactedBy(seq) !== null)).toEqual([true, false, false, false]);
		expect(loggedLimits()).toEqual(requests.map(request => request.max_completion_tokens));
	});

	const normalFailures = [
		['malformed answer', () => Response.json({ choices: [{ message: { content: 'not-json' } }] })],
		['truncated answer', () => new Response('{"choices":[{"message":')],
		['429 with routing', () => Response.json({ error: { code: 429, metadata: { provider_name: 'Example' } } }, { status: 429 })],
		['500', () => new Response('Provider error', { status: 500 })],
		['503', () => new Response('Provider unavailable', { status: 503 })],
		['timeout', () => new Promise<Response>(() => {})],
		['empty answer', () => Response.json({ choices: [{ message: { content: '' } }] })],
		['output limit', () => Response.json({ choices: [{ finish_reason: 'length', message: { content: '{}' } }] })],
		['non-reducing answer', () => Response.json({ choices: [{ message: {
			content: JSON.stringify({ [providerCompactionSummaryProperty]: 'n'.repeat(4_000) }),
		} }] })],
	] as const;

	it.each(normalFailures)('preserves normal sends, delays and routing after a %s', async (reason, fail) => {
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
		const clock = Date.parse('2026-12-28T00:00:00Z');
		const traces = [];
		for (const variant of ['off', 'fails', 'cap', 'deadline'] as const) {
			vi.useFakeTimers();
			vi.setSystemTime(clock);
			if (variant !== 'off') {
				storage.database.close();
				openStorage();
			}
			const turns = reason === 'output limit' ? 2 : 1;
			for (let index = 0; index < turns; index++) reply(`Turn ${index}. ` + 'x'.repeat(reason === 'non-reducing answer' ? 3_200 : 10_000));
			const normal: { body: string; endpoint: string; at: number }[] = [];
			const routedSettings: LocalizedProviderSettings = { ...settings, compactionMode: 'structured_output', providerRouting: { ignore: ['Owner choice'] } };
			const { requests, runtime, signal } = harness({ neededTokens: 800, summaryLength: 1_300, onRequest: (_count, request, body, endpoint) => {
				if (request.model === destination) return new Response('The key has no credit', { status: 402 });
				normal.push({ body, endpoint, at: Date.now() - clock });
				if (normal.length === 1) {
					// A deadline can expire after the normal request was dispatched.
					vi.setSystemTime(clock + 1);
					return fail();
				}
			} }, routedSettings);
			if (variant !== 'off') installFallback(runtime, 65_536, 16_000);
			const allowance = { remaining: 3, fallbackBudget: variant === 'cap' ? { firstAt: clock, sends: 3 }
				: variant === 'deadline' ? { firstAt: clock - 180_000, sends: 1 } : undefined };
			const pending = runtime.compactLoopMessageRows(testResultContext, participant(), routedSettings,
				'next', signal, store.activeLoopMessageRows(), 'auto', { compactionOverBudgetFallback: true }, undefined, undefined, allowance)
				.then((rows: unknown[]) => rows.length, (error: unknown) => error);
			await vi.waitFor(() => expect(normal.length).toBeGreaterThan(0));
			await vi.runAllTimersAsync();
			const result = await pending;
			if (typeof result !== 'number') throw result;
			expect(result).toBeGreaterThan(0);
			const delays = storage.sql.exec<{ payload_json: string }>("SELECT payload_json FROM events WHERE type = 'provider_retry' ORDER BY seq")
				.toArray().flatMap(({ payload_json }) => {
					const { delayMs } = JSON.parse(payload_json);
					return typeof delayMs === 'number' ? [delayMs] : [];
				});
			expect(normal.length).toBeGreaterThan(1);
			if (reason === '429 with routing') {
				expect(JSON.parse(normal[1]!.body).provider.ignore).toEqual(['Owner choice', 'Example']);
			}
			expect(requests.filter(request => request.model === destination)).toHaveLength(variant === 'fails' ? 1 : 0);
			traces.push({ normal, delays, result });
			vi.useRealTimers();
		}
		for (const trace of traces.slice(1)) expect(trace).toEqual(traces[0]);
	});

	it('bounds starts at three sends and 180 seconds from the first send', () => {
		expect(fallbackDispatchAvailable(undefined, 999_000)).toBe(true);
		expect(fallbackDispatchAvailable({ firstAt: 1_000, sends: 2 }, 181_000)).toBe(true);
		expect(fallbackDispatchAvailable({ firstAt: 1_000, sends: 2 }, 181_001)).toBe(false);
		expect(fallbackDispatchAvailable({ firstAt: 1_000, sends: 3 }, 1_001)).toBe(false);
	});

	it('quotes only narration, reports and completed actions in order', () => {
		const result = quotedCompactionHistory(text, [[
			{ role: 'user', content: 'The Bickr app reports new activity.' },
			{ role: 'assistant', content: 'I shall read.', reasoning: 'hidden chain', tool_calls: [
				{ type: 'function', id: 'first', function: { name: 'read', arguments: '{"id":"post"}' } },
				{ type: 'function', id: 'missing', function: { name: 'ignored', arguments: '{}' } },
			] },
			{ role: 'tool', tool_call_id: 'first', content: '{"notes":"remember me"}' },
		]]);
		expect(result).toEqual([
			{ role: 'user', content: 'The Bickr app reports new activity.' },
			{ role: 'assistant', content: 'I shall read.' },
			{ role: 'user', content: 'The Bickr app reports these past actions and results.\n[{"tool":"read","arguments":{"id":"post"},"result":{"notes":"remember me"}}]' },
		]);
	});
});
