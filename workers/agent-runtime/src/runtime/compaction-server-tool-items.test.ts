import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localizedText } from '@bickr/shared/model';
import { defaultTickSettings } from '@bickr/shared/repository';
import { parseLanguageTag } from '@bickr/shared/validation';
import { BotRuntime, runtimeSchema } from './bot-runtime';
import { RuntimeMessageStore } from './message-store';
import { AgentLogStore } from './agent-log-store';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';
import { testResultContext } from './result-render-context.test-support';
import { botText } from '../localization';
import { chatMessagesCharacterCount } from '../compaction/limits';
import type { ChatMessage, RuntimeBotDocument } from '../types';

const text = botText('en');
const model = 'test/writer';
const settings = { text, model, baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'fixture', toolCalls: 'at_will' as const, temperature: 0.2 };
const itemMarker = 'openrouter-server-tool.';
const serverToolItem = (length: number, index = 0) => ({ type: 'reasoning.encrypted', data: `${itemMarker}${'x'.repeat(length)}`, format: 'unknown', index });
const modelReasoning = { type: 'reasoning.encrypted', data: 'MODEL_REASONING', format: 'anthropic-claude-v1', index: 9 };

let storage: RuntimeTestStorage;
let store: RuntimeMessageStore;
let log: AgentLogStore;
beforeEach(() => {
	storage = createRuntimeTestStorage();
	storage.database.exec(runtimeSchema);
	store = new RuntimeMessageStore(storage);
	log = new AgentLogStore(storage);
});
afterEach(() => { storage.database.close(); });

function participant(): RuntimeBotDocument {
	const en = parseLanguageTag('en');
	return {
		id: 'participant', type: 'bot', schemaVersion: 2, revision: 1, ownerUserId: 'owner',
		homeWorldId: 'world', homeWorldHandle: 'home', handle: 'participant', language: en, instructionLocale: 'en', text,
		displayName: localizedText('Participant', en), shortBio: localizedText('A participant.', en), prompt: localizedText('Keep useful memories.', en),
		includeLanguageInSystemPrompt: true, inferenceSettings: {}, toolSettings: {},
		tickSettings: { ...defaultTickSettings, contextWindowTokens: 40_000 },
		createdAt: '2026-10-24T00:00:00Z', updatedAt: '2026-10-24T00:00:00Z',
	};
}

const summary = (length = 5_600) => store.appendLoopMessage(testResultContext, 'earlier', { role: 'assistant', content: `Earlier summary. ${'s'.repeat(length)}` }, 'compaction').seq;
const input = (content: string) => store.appendLoopMessage(testResultContext, 'next', { role: 'user', content }, 'input').seq;

/** A reply whose writer is known, so that its encrypted details replay to the same model. */
function reply(message: Omit<ChatMessage, 'role'>, eventSeq = 1): number {
	const attempt = log.startAttempt(log.begin({ runId: 'fetch', eventSeq, purpose: 'loop' }), '{}');
	log.recordAttribution(attempt, { model, parameters: {}, source: { botId: 'participant', worldHandle: 'home', botHandle: 'participant', runId: 'fetch', requestSeq: eventSeq } });
	return store.appendLoopMessage(testResultContext, 'fetch', { role: 'assistant', ...message }, 'provider_response', 'complete', { streamSeq: eventSeq }).seq;
}

function pageGroup(items: object[], resultLength = 20): number[] {
	const call = (id: string) => ({ id, type: 'function' as const, function: { name: 'vote', arguments: `{"id":"${id}"}` } });
	const result = (id: string) => store.appendLoopMessage(testResultContext, 'fetch', { role: 'tool', tool_call_id: id, content: `Result of ${id}. ${'r'.repeat(resultLength)}` }, 'tool_result').seq;
	return [reply({ content: 'I read the page.', reasoning_details: [modelReasoning, ...items], tool_calls: [call('one'), call('two')] }), result('one'), result('two')];
}

function harness() {
	const requests: ChatMessage[][] = [];
	const limits: Array<{ minLength: number; maxCompletionTokens: number; compactedCharacterCount: number }> = [];
	const runtime = Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage }, env: {}, liveness: { progress: vi.fn(), stream: vi.fn() },
		renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(),
		botWithCurrentRuntimeBudget: async (bot: RuntimeBotDocument) => bot,
		textTokenCalibration: () => ({ tokensPerCharacter: 0.25, sampleCount: 1 }),
		callProviderForCompaction: async (_settings: unknown, messages: ChatMessage[], _runId: string, _signal: AbortSignal, limit: typeof limits[number]) => {
			requests.push(messages);
			limits.push(limit);
			return { content: `Summary ${requests.length}.`, compactionReasoning: { selection: { kind: 'none' } } };
		},
	});
	const signal = new AbortController().signal;
	const run = {
		threshold: () => runtime.compactIfNeeded(participant(), settings, 'next', signal),
		prompt_budget: () => runtime.ensureProviderPromptWithinBudget(participant(), settings, 'next', signal, []),
		manual: () => runtime.compactLoopMessageRowsInBatches(testResultContext, participant(), settings, 'next', signal, store.activeLoopMessageRows(), 'manual', {}),
	};
	return { requests, limits, run, runtime };
}

const paths = ['threshold', 'prompt_budget', 'manual'] as const;
const compactedBy = (seq: number) => store.loopMessageRow(seq)?.compacted_by ?? null;

describe('compaction of saved server tool results', () => {
	it.each(paths)('retires an oversized page in the first %s request and keeps the visible exchange', async path => {
		const oldSummary = summary();
		const group = pageGroup([serverToolItem(500_000), serverToolItem(400_000, 1)]);
		store.appendLoopMessage(testResultContext, 'fetch', { role: 'user', content: 'The visit failed.' }, 'runtime_error');
		input('A new visit starts.');
		const { requests, limits, run } = harness();
		await run[path]();
		expect(requests).toHaveLength(1);
		const sent = JSON.stringify(requests[0]);
		for (const visible of ['Earlier summary.', 'I read the page.', '{\\"id\\":\\"one\\"}', 'Result of one.', 'Result of two.', 'MODEL_REASONING']) expect(sent).toContain(visible);
		expect(sent).not.toContain(itemMarker);
		for (const seq of [oldSummary, ...group]) expect(compactedBy(seq)).not.toBeNull();
		// The log keeps the row with its item.
		expect(store.loopMessageRow(group[0]!)?.message_json).toContain(itemMarker);
		// The limits describe the messages that were sent, not the stored rows.
		expect(limits[0]!.compactedCharacterCount).toBeLessThan(chatMessagesCharacterCount(requests[0]!));
		expect(limits[0]!.maxCompletionTokens).toBeGreaterThan(1_000);
	});

	it.each(paths)('keeps the page in a %s request that fits', async path => {
		summary();
		const group = pageGroup([serverToolItem(48_000)]);
		const later = reply({ content: `Later reply. ${'l'.repeat(60_000)}` }, 2);
		input('A new visit starts.');
		const { requests, run } = harness();
		await run[path]();
		expect(JSON.stringify(requests[0])).toContain(itemMarker);
		expect(JSON.stringify(requests[0])).not.toContain('Later reply.');
		expect(compactedBy(group[0]!)).not.toBeNull();
		expect(path === 'manual' || compactedBy(later) === null).toBe(true);
	});

	it('retires a reply that holds only the page', async () => {
		summary();
		const page = reply({ content: null, reasoning_details: [serverToolItem(900_000)] });
		input('A new visit starts.');
		const { requests, run } = harness();
		await run.prompt_budget();
		expect(requests).toHaveLength(1);
		expect(JSON.stringify(requests[0])).not.toContain(itemMarker);
		expect(compactedBy(page)).not.toBeNull();
	});

	it('sends nothing when a later dependency leaves only the summary', async () => {
		const large = 'x' + '\u0001'.repeat(7999);
		const read = (id: string, body: string | undefined, context: string) => {
			store.appendLoopMessage(testResultContext, 'fetch', { role: 'assistant', content: `Read ${id}.`, tool_calls: [{ id, type: 'function', function: { name: 'read_comment_by_id', arguments: '{}' } }] }, 'provider_response');
			store.appendLoopMessage(testResultContext, 'fetch', { role: 'tool', tool_call_id: id, content: JSON.stringify({ content: [{ commentRef: 'c/cmt_first', ...(body === undefined ? {} : { body }) }], context }) }, 'tool_result');
		};
		summary();
		read('source', large, '');
		const selected = store.activeLoopMessageRows();
		read('dependent', undefined, 'y'.repeat(355_000));
		const { requests, runtime } = harness();
		const retired = await runtime.compactLoopMessageRows(testResultContext, participant(), settings, 'next', new AbortController().signal, selected, 'auto', {});
		expect(retired).toEqual([]);
		expect(requests).toEqual([]);
		// Without the dependent row, the same selection retires both.
		for (const row of store.activeLoopMessageRows().slice(3)) store.softDeleteLoopMessage(row.seq);
		expect(await runtime.compactLoopMessageRows(testResultContext, participant(), settings, 'next', new AbortController().signal, selected, 'auto', {})).toHaveLength(3);
		expect(requests).toHaveLength(1);
	});

	it('retires a group with large tool results in the first request', async () => {
		summary();
		const group = pageGroup([], 80_000);
		input('A new visit starts.');
		const { requests, run } = harness();
		await run.prompt_budget();
		expect(requests).toHaveLength(1);
		expect(JSON.stringify(requests[0])).toContain('Result of two.');
		for (const seq of group) expect(compactedBy(seq)).not.toBeNull();
	});
});
