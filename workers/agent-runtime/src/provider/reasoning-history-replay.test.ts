import { describe, expect, it } from 'vitest';
import { readableReasoningFormat } from '@bickr/shared/model';
import { botText } from '../localization';
import { providerChatCompletionRequest, providerCompactionRequest, providerTokenProbeRequest } from '../runtime/bot-runtime';
import { syntheticToolCallMessage } from '../runtime/synthetic-tool-calls';
import type { ChatMessage, ProviderHistoryMessage } from '../types';
import { sanitizeProviderMessagesForRequest } from './sanitize';

const text = botText('en');
const encrypted = { type: 'reasoning.encrypted', data: 'opaque', format: 'unknown', index: 0 };
const readableDetail = { type: 'reasoning.text', text: 'I read the page.', format: 'unknown', index: 1 };

// The visit-start shape that OpenRouter rejected for Muse with web fetch on:
// a Bickr-authored tool call with readable reasoning, then Muse's own turn with
// encrypted details, then a turn that another model wrote.
function history(): ChatMessage[] {
	return [
		{ role: 'system', content: 'System.' },
		{ role: 'user', content: 'Ready.' },
		syntheticToolCallMessage(text, { id: 'synthetic_run_0', type: 'function', function: { name: 'check_notifications', arguments: '{}' } }, null),
		{ role: 'tool', tool_call_id: 'synthetic_run_0', content: 'No notifications.' },
		{ role: 'assistant', content: 'Replying.', reasoning_details: [encrypted], tool_calls: [{ id: 'provider_1', type: 'function', function: { name: 'log_off', arguments: '{}' } }] },
		{ role: 'tool', tool_call_id: 'provider_1', content: 'Logged off.' },
		{ role: 'assistant', content: 'Other model.', reasoning: 'Thinking aloud.', reasoning_content: 'Thinking aloud.', reasoning_details: [readableDetail, encrypted] },
		{ role: 'assistant', content: null, reasoning: 'Only thoughts.', reasoning_format: readableReasoningFormat, reasoning_details: [readableDetail] },
		{ role: 'user', content: 'Next.' },
	];
}

function readableReasoningIn(messages: readonly ChatMessage[]): unknown[] {
	return messages.flatMap(message => [
		message.reasoning,
		message.reasoning_content,
		...(message.reasoning_details ?? []).filter(detail => (detail as { type?: unknown }).type !== 'reasoning.encrypted'),
	]).filter(value => value !== undefined);
}

describe('reasoning history replay', () => {
	it('keeps only encrypted details and drops turns left empty', () => {
		const messages = sanitizeProviderMessagesForRequest(history(), { kind: 'encrypted_details_only' });
		expect(readableReasoningIn(messages)).toEqual([]);
		expect(messages.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'tool', 'assistant', 'user']);
		expect(messages[2]).toEqual({ role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'check_notifications', arguments: '{}' } }] });
		expect(messages[3]).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
		expect(messages[4]).toMatchObject({ reasoning_details: [encrypted], tool_calls: [{ id: 'call_2' }] });
		expect(messages[5]).toMatchObject({ role: 'tool', tool_call_id: 'call_2' });
		expect(messages[6]).toEqual({ role: 'assistant', content: 'Other model.', reasoning_details: [encrypted] });
	});

	it('keeps an assistant turn that was already empty', () => {
		const messages: ChatMessage[] = [{ role: 'user', content: 'a' }, { role: 'assistant', content: '' }, { role: 'user', content: 'b' }];
		expect(sanitizeProviderMessagesForRequest(messages, { kind: 'encrypted_details_only' })).toEqual(messages);
	});

	it('replays all reasoning for other models', () => {
		const messages = sanitizeProviderMessagesForRequest(history(), { kind: 'replay_all' });
		expect(messages).toHaveLength(9);
		expect(messages[2]?.reasoning).toBe(text.format('synthetic.reasoning.check_notifications'));
		expect(messages[6]).toMatchObject({ reasoning: 'Thinking aloud.', reasoning_content: 'Thinking aloud.', reasoning_details: [readableDetail, encrypted] });
	});

	const openRouter = 'https://openrouter.ai/api/v1';
	const muse = { text, model: 'meta/muse-spark-1.3-contributor', temperature: 0.2, baseUrl: openRouter };
	const fetchTools = [{ type: 'openrouter:web_fetch' as const }];

	it.each([
		['loop', () => providerChatCompletionRequest(muse, history(), fetchTools).messages],
		['compaction', () => providerCompactionRequest(muse, history(), undefined, fetchTools, 'tool_call_cache_friendly').messages],
		['token probe', () => providerTokenProbeRequest(muse, history(), fetchTools).messages],
	])('the %s request for Muse through OpenRouter sends no readable reasoning', (_name, messages) => {
		expect(readableReasoningIn(messages())).toEqual([]);
	});

	it('keeps readable reasoning for the same model on another provider', () => {
		const messages = providerChatCompletionRequest({ ...muse, baseUrl: 'https://provider.test/v1' }, history(), []).messages;
		expect(readableReasoningIn(messages)).not.toEqual([]);
	});
});

describe('encrypted reasoning writer attribution', () => {
	const googleEncrypted = { ...encrypted, format: 'google-vertex-meta-responses-v1' };
	const target = (model: string) => ({ model, openRouter: true });
	const written = (message: ChatMessage, writer: ProviderHistoryMessage['writer']): ProviderHistoryMessage => ({
		kind: 'provider_history', message, writer,
	});
	const replay = (messages: ProviderHistoryMessage[], model: string) =>
		sanitizeProviderMessagesForRequest(messages, { kind: 'replay_all' }, target(model));

	it.each([
		['meta/muse-spark-1.3-contributor', 'meta/muse-ember-1.1'],
		['meta/muse-ember-1.1', 'meta/muse-wonder'],
	])('drops encrypted reasoning written by %s when replaying to %s', (writer, model) => {
		const messages = replay([written({ role: 'assistant', content: 'Earlier.', reasoning_details: [googleEncrypted] }, { kind: 'known', requestedModel: writer, responseModel: null })], model);
		expect(messages).toEqual([{ role: 'assistant', content: 'Earlier.' }]);
		expect(JSON.stringify(messages)).not.toContain('writer');
	});

	it('replays encrypted reasoning when changing back to its writer', () => {
		const message = written({ role: 'assistant', content: 'Spark thought.', reasoning_details: [encrypted] }, { kind: 'known', requestedModel: 'meta/muse-spark-1.3-contributor', responseModel: null });
		expect(replay([message], 'meta/muse-ember-1.1')[0]?.reasoning_details).toBeUndefined();
		expect(replay([message], 'meta/muse-spark-1.3-contributor')[0]?.reasoning_details).toEqual([encrypted]);
	});

	it('treats dated and undated writer slugs as the same model', () => {
		const message = written({ role: 'assistant', content: 'Dated.', reasoning_details: [encrypted] }, { kind: 'known', requestedModel: 'meta/muse-spark-1.3-20260902', responseModel: null });
		expect(replay([message], '~meta/muse-spark-1.3:nitro')[0]?.reasoning_details).toEqual([encrypted]);
	});

	it.each(['google-vertex-meta-responses-v1', 'meta-responses-v1', 'unknown-future-format'])('drops every encrypted format when the writer is unknown: %s', (format) => {
		const detail = { ...encrypted, format };
		expect(replay([written({ role: 'assistant', content: 'Legacy.', reasoning_details: [detail] }, { kind: 'unknown' })], 'openai/gpt-6.1-terra'))
			.toEqual([{ role: 'assistant', content: 'Legacy.' }]);
	});

	it('drops an assistant message left empty by foreign encrypted reasoning', () => {
		const message = written({ role: 'assistant', content: null, reasoning_details: [googleEncrypted] }, { kind: 'known', requestedModel: 'meta/muse-ember-1.1', responseModel: null });
		expect(replay([message], 'meta/muse-wonder')).toEqual([]);
	});

	it('keeps a tool call and its result when dropping foreign reasoning', () => {
		const assistant = written({
			role: 'assistant', content: null, reasoning_details: [googleEncrypted],
			tool_calls: [{ id: 'original', type: 'function', function: { name: 'log_off', arguments: '{}' } }],
		}, { kind: 'known', requestedModel: 'meta/muse-ember-1.1', responseModel: null });
		const result = written({ role: 'tool', tool_call_id: 'original', content: 'Logged off.' }, { kind: 'unknown' });
		expect(replay([assistant, result], 'meta/muse-wonder')).toEqual([
			{ role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'log_off', arguments: '{}' } }] },
			{ role: 'tool', tool_call_id: 'call_1', content: 'Logged off.' },
		]);
	});
});

describe('requested and response model identities', () => {
	const replay = (requestedModel: string, responseModel: string, targetModel: string) => {
		const history: ProviderHistoryMessage = {
			kind: 'provider_history',
			message: { role: 'assistant', content: 'Alias thought.', reasoning_details: [encrypted] },
			writer: { kind: 'known', requestedModel, responseModel },
		};
		return sanitizeProviderMessagesForRequest([history], { kind: 'replay_all' }, { model: targetModel, openRouter: true })[0];
	};

	it('keeps reasoning when an alias stays on the same participant setting', () => {
		expect(replay('~openai/gpt-latest', 'openai/gpt-6.2-sol', '~openai/gpt-latest')?.reasoning_details).toEqual([encrypted]);
	});

	it('keeps reasoning when changing an alias to the concrete model that answered', () => {
		expect(replay('~openai/gpt-latest', 'openai/gpt-6.2-sol', 'openai/gpt-6.2-sol')?.reasoning_details).toEqual([encrypted]);
	});

	it('drops reasoning when changing an alias to another model', () => {
		expect(replay('~openai/gpt-latest', 'openai/gpt-6.2-sol', 'openai/gpt-6.1-terra')?.reasoning_details).toBeUndefined();
	});

	it('accepts both the dated OpenAI request and its undated response identity', () => {
		expect(replay('openai/gpt-5-mini-2025-08-07', 'openai/gpt-5-mini', 'openai/gpt-5-mini')?.reasoning_details).toEqual([encrypted]);
		expect(replay('openai/gpt-5-mini-2025-08-07', 'openai/gpt-5-mini', 'openai/gpt-5-mini-2025-08-07')?.reasoning_details).toEqual([encrypted]);
	});

	it('keeps reasoning when openrouter/auto stays selected', () => {
		expect(replay('openrouter/auto', 'openai/gpt-6-luna', 'openrouter/auto')?.reasoning_details).toEqual([encrypted]);
	});
});
