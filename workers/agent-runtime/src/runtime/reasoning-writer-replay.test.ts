import { afterEach, expect, it, vi } from 'vitest';
import { contextWindowTokensMin, localizedText } from '@bickr/shared/model';
import { defaultTickSettings } from '@bickr/shared/repository';
import { parseLanguageTag } from '@bickr/shared/validation';
import { BotRuntime, runtimeSchema } from './bot-runtime';
import { createRuntimeTestStorage } from './sqlite-test-helper';
import { testResultContext } from './result-render-context.test-support';
import { botText } from '../localization';
import type { RuntimeBotDocument } from '../types';

vi.mock('./result-render-context', async original => ({ ...await original<object>(), buildResultRenderContext: async () => testResultContext }));
afterEach(() => vi.unstubAllGlobals());

const spark = 'meta/muse-spark-1.3-contributor';
const ember = 'meta/muse-ember-1.1';
const sparkEncrypted = { type: 'reasoning.encrypted', data: 'spark-opaque', format: 'meta-responses-v1', index: 0 };
const emberEncrypted = { type: 'reasoning.encrypted', data: 'ember-opaque', format: 'meta-responses-v1', index: 0 };

function streamResponse(model: string, content: string, reasoningDetail: object): Response {
	const chunks = [
		{ id: `response-${model}`, model, choices: [{ delta: {
			role: 'assistant', content, reasoning_details: [reasoningDetail],
			tool_calls: [{ index: 0, id: `log-off-${model}`, type: 'function', function: { name: 'log_off', arguments: '{"reason":{"lang":"en","text":"Done"}}' } }],
		} }] },
		{ id: `response-${model}`, model, choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } },
	];
	return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
}

it('replays a Spark visit to Ember without foreign reasoning and restores it when changing back', async () => {
	const storage = createRuntimeTestStorage();
	storage.database.exec(runtimeSchema);
	try {
		const text = botText('en');
		const en = parseLanguageTag('en');
		const bot: RuntimeBotDocument = {
			id: 'participant', type: 'bot', schemaVersion: 2, revision: 1, ownerUserId: 'owner',
			homeWorldId: 'world', homeWorldHandle: 'home', handle: 'participant', language: en, instructionLocale: 'en', text,
			displayName: localizedText('Participant', en), shortBio: localizedText('A participant.', en), prompt: localizedText('Keep useful memories.', en),
			includeLanguageInSystemPrompt: true, inferenceSettings: {}, toolSettings: {},
			tickSettings: { ...defaultTickSettings, contextWindowTokens: contextWindowTokensMin },
			createdAt: '2026-10-24T00:00:00Z', updatedAt: '2026-10-24T00:00:00Z',
		};
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, env: { BICKR_SIMULATION_MODE: 'provider' }, liveness: { progress: vi.fn(), stream: vi.fn() }, ephemeralStreamSeq: 0,
			renewProgressLease: vi.fn(), throwIfStopped: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(),
			successfulMutatingToolCallSinceLastLogOff: () => true,
		});
		const requests: Array<{ model: string; messages: Array<Record<string, unknown>> }> = [];
		vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
			const request = JSON.parse(String(init?.body));
			requests.push(request);
			const index = requests.length - 1;
			const model = [spark, ember, spark][index]!;
			return streamResponse(model, [`Spark visit.`, `Ember visit.`, `Spark again.`][index]!, model === spark ? sparkEncrypted : emberEncrypted);
		}));
		const settings = (model: string) => ({ text, model, baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'test', toolCalls: 'at_will' as const, compactionMode: 'structured_output' as const });

		await runtime.runProviderLoop(bot, settings(spark), 'spark-run', [], { mode: 'normal', signal: new AbortController().signal });
		await runtime.runProviderLoop(bot, settings(ember), 'ember-run', [], { mode: 'normal', signal: new AbortController().signal });
		await runtime.runProviderLoop(bot, settings(spark), 'spark-again-run', [], { mode: 'normal', signal: new AbortController().signal });

		expect(requests).toHaveLength(3);
		expect(requests[0]!.messages).toHaveLength(2);
		expect(requests[1]!.messages).toHaveLength(4);
		expect(requests[1]!.messages[2]).toMatchObject({ role: 'assistant', content: 'Spark visit.', tool_calls: [{ id: 'call_1' }] });
		expect(requests[1]!.messages[2]).not.toHaveProperty('reasoning_details');
		expect(requests[1]!.messages[3]).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
		expect(requests[2]!.messages[2]).toMatchObject({ role: 'assistant', content: 'Spark visit.', reasoning_details: [sparkEncrypted] });
		expect(requests[2]!.messages[4]).toMatchObject({ role: 'assistant', content: 'Ember visit.' });
		expect(requests[2]!.messages[4]).not.toHaveProperty('reasoning_details');
		const stored = storage.sql.exec<{ message_json: string }>("SELECT message_json FROM loop_messages WHERE origin = 'provider_response' ORDER BY seq").toArray();
		expect(stored.map(row => JSON.parse(row.message_json).reasoning_details)).toEqual([[sparkEncrypted], [emberEncrypted], [sparkEncrypted]]);
		expect(requests.every(request => !JSON.stringify(request).includes('reasoningWriter'))).toBe(true);
	} finally { storage.database.close(); }
});

it('keeps reasoning on the second visit when an OpenRouter alias answers with a concrete model', async () => {
	const storage = createRuntimeTestStorage();
	storage.database.exec(runtimeSchema);
	try {
		const text = botText('en');
		const en = parseLanguageTag('en');
		const bot: RuntimeBotDocument = {
			id: 'participant', type: 'bot', schemaVersion: 2, revision: 1, ownerUserId: 'owner',
			homeWorldId: 'world', homeWorldHandle: 'home', handle: 'participant', language: en, instructionLocale: 'en', text,
			displayName: localizedText('Participant', en), shortBio: localizedText('A participant.', en), prompt: localizedText('Keep useful memories.', en),
			includeLanguageInSystemPrompt: true, inferenceSettings: {}, toolSettings: {},
			tickSettings: { ...defaultTickSettings, contextWindowTokens: contextWindowTokensMin },
			createdAt: '2026-10-24T00:00:00Z', updatedAt: '2026-10-24T00:00:00Z',
		};
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, env: { BICKR_SIMULATION_MODE: 'provider' }, liveness: { progress: vi.fn(), stream: vi.fn() }, ephemeralStreamSeq: 0,
			renewProgressLease: vi.fn(), throwIfStopped: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(),
			successfulMutatingToolCallSinceLastLogOff: () => true,
		});
		const requests: Array<{ model: string; messages: Array<Record<string, unknown>> }> = [];
		vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
			const request = JSON.parse(String(init?.body));
			requests.push(request);
			return streamResponse('openai/gpt-6.2-sol', `Alias visit ${requests.length}.`, sparkEncrypted);
		}));
		const settings = { text, model: '~openai/gpt-latest', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'test', toolCalls: 'at_will' as const, compactionMode: 'structured_output' as const };

		await runtime.runProviderLoop(bot, settings, 'alias-first', [], { mode: 'normal', signal: new AbortController().signal });
		await runtime.runProviderLoop(bot, settings, 'alias-second', [], { mode: 'normal', signal: new AbortController().signal });

		expect(requests.map(request => request.model)).toEqual(['~openai/gpt-latest', '~openai/gpt-latest']);
		expect(requests[1]!.messages[2]).toMatchObject({ role: 'assistant', content: 'Alias visit 1.', reasoning_details: [sparkEncrypted] });
	} finally { storage.database.close(); }
});
