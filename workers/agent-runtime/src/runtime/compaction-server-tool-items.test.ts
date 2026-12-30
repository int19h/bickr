import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localizedText } from '@bickr/shared/model';
import { defaultTickSettings } from '@bickr/shared/repository';
import { parseLanguageTag } from '@bickr/shared/validation';
import { BotRuntime, runtimeSchema } from './bot-runtime';
import { loopMessageFromRow, RuntimeMessageStore } from './message-store';
import { AgentLogStore } from './agent-log-store';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';
import { testResultContext } from './result-render-context.test-support';
import { botText } from '../localization';
import { PersistentCompactionReductionFailureError } from '../errors';
import type { ChatMessage, RuntimeBotDocument } from '../types';

const text = botText('en');
const model = 'openai/gpt-5.4-mini';
const settings = { text, model, baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'fixture', compactionMode: 'structured_output' as const, toolCalls: 'at_will' as const, temperature: 0.2 };
const itemMarker = 'openrouter-server-tool.';
const serverToolItem = (length: number, index = 0) => ({ type: 'reasoning.encrypted', data: `${itemMarker}${'x'.repeat(length)}`, format: 'unknown', index });
const modelReasoning = { type: 'reasoning.encrypted', data: 'MODEL_REASONING', format: 'anthropic-claude-v1', index: 9 };

let storage: RuntimeTestStorage;
let store: RuntimeMessageStore;
let log: AgentLogStore;
let tickSettings: NonNullable<RuntimeBotDocument['tickSettings']>;
beforeEach(() => {
	tickSettings = { ...defaultTickSettings, contextWindowTokens: 40_000 };
	storage = createRuntimeTestStorage();
	storage.database.exec(runtimeSchema);
	store = new RuntimeMessageStore(storage);
	log = new AgentLogStore(storage);
});
afterEach(() => { vi.restoreAllMocks(); storage.database.close(); });

function participant(): RuntimeBotDocument {
	const en = parseLanguageTag('en');
	return {
		id: 'participant', type: 'bot', schemaVersion: 2, revision: 1, ownerUserId: 'owner',
		homeWorldId: 'world', homeWorldHandle: 'home', handle: 'participant', language: en, instructionLocale: 'en', text,
		displayName: localizedText('Participant', en), shortBio: localizedText('A participant.', en), prompt: localizedText('Keep useful memories.', en),
		includeLanguageInSystemPrompt: true, inferenceSettings: {}, toolSettings: {},
		tickSettings,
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

type SentRequest = { messages: ChatMessage[] };

/** Runs the real compaction request and its checks. Only the network is replaced. */
function harness(summaryLength: (request: number) => number = request => request === 0 ? 2_100 : 5) {
	const requests: SentRequest[] = [];
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
		const content = JSON.stringify({ detailedFirstPersonSummary: String(requests.length).padStart(summaryLength(requests.length), 'n') });
		requests.push(JSON.parse(String(init?.body)));
		return Response.json({ id: 'gen', model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] });
	});
	const runtime = Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage }, env: {}, liveness: { progress: vi.fn(), stream: vi.fn() },
		renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(), beforeProviderDispatch: vi.fn(),
		botWithCurrentRuntimeBudget: async (bot: RuntimeBotDocument) => bot,
		textTokenCalibration: () => ({ tokensPerCharacter: 0.25, sampleCount: 1 }),
	});
	const signal = new AbortController().signal;
	const run = {
		visit_end: () => runtime.compactAtVisitEnd(participant(), settings, 'next', signal, { seenThroughSeq: 0 }),		prompt_budget: () => runtime.ensureProviderPromptWithinBudget(participant(), settings, 'next', signal, []),
		manual: () => runtime.compactLoopMessageRowsInBatches(testResultContext, participant(), settings, 'next', signal, store.activeLoopMessageRows(), 'manual', {}),
	};
	return { requests, run, runtime };
}

const paths = ['prompt_budget', 'manual'] as const;
const sentText = (request: SentRequest | undefined) => JSON.stringify(request?.messages);
const compactedBy = (seq: number) => store.loopMessageRow(seq)?.compacted_by ?? null;
const activeSeqs = () => store.activeLoopMessageRows().map(row => row.seq);

it('propagates the first failure when releasing the hold selects the same rows', async () => {
	const older = store.appendLoopMessage(testResultContext, 'earlier', {
		role: 'assistant', content: 'Older text'.padEnd(5_000, '.'),
	}, 'provider_response').seq;
	const fresh = reply({ content: 'I read the page.', reasoning_details: [serverToolItem(160_000)] });
	const { runtime, requests } = harness(() => 6_000);
	runtime.beforeProviderDispatch = (dispatch?: () => void) => dispatch?.();
	const compact = vi.spyOn(runtime, 'compactLoopMessageRows');
	const result = runtime.ensureProviderPromptWithinBudget(participant(), settings, 'fetch', new AbortController().signal, [], { remaining: 3 }, { seenThroughSeq: older });

	const failure = await result.catch((error: unknown) => error);
	expect(failure).toMatchObject({ originalError: expect.any(PersistentCompactionReductionFailureError) });
	expect(compact).toHaveBeenCalledTimes(1);
	await expect(compact.mock.results[0]!.value).rejects.toBe(failure);
	expect(requests).toHaveLength(5);
	expect(sentText(requests[0])).toContain('Older text');
	expect(sentText(requests[0])).not.toContain('I read the page.');
	expect(activeSeqs()).toEqual([older, fresh]);
});

/** Manual compaction retires all history. The other paths must leave the current visit alone. */
function expectCurrentVisit(path: typeof paths[number] | 'visit_end', seqs: number[]) {
	if (path === 'manual') for (const seq of seqs) expect(compactedBy(seq)).not.toBeNull();
	else expect(activeSeqs()).toEqual(expect.arrayContaining(seqs));
}

describe('compaction of saved server tool results', () => {
	it.each([...paths, 'visit_end' as const])('retires an oversized page in the first %s request and keeps the visible exchange', async path => {
		const oldSummary = summary(1_500);
		const group = pageGroup([serverToolItem(500_000), serverToolItem(400_000, 1)]);
		store.appendLoopMessage(testResultContext, 'fetch', { role: 'user', content: 'The visit failed.' }, 'runtime_error');
		const visit = [input('A new visit starts.')];
		const { requests, run } = harness();
		await run[path]();
		const sent = sentText(requests[0]);
		for (const visible of ['Earlier summary.', 'I read the page.', '{\\"id\\":\\"one\\"}', 'Result of one.', 'Result of two.', 'MODEL_REASONING']) expect(sent).toContain(visible);
		expect(sent).not.toContain(itemMarker);
		expect(sent).not.toContain('A new visit starts.');
		for (const seq of [oldSummary, ...group]) expect(compactedBy(seq)).not.toBeNull();
		// The log keeps the row with its item.
		expect(store.loopMessageRow(group[0]!)?.message_json).toContain(itemMarker);
		// The summary can be longer than the short exchange that was sent, because it
		// replaces the page too. But the page does not force a long summary.
		const limits = JSON.parse(storage.sql.exec<{ payload_json: string }>("SELECT payload_json FROM events WHERE type = 'compaction' ORDER BY seq LIMIT 1").one().payload_json);
		expect(limits.compactionMinCharacters).toBeLessThan(400);
		expect(limits.compactionMaxCharacters).toBe(4_000);
		expect(sent).toContain(text.format('compaction.length.range', { minCharacters: limits.compactionMinCharacters, maxCharacters: 4_000 }));
		expect(requests).toHaveLength(path === 'manual' ? 2 : 1);
		expectCurrentVisit(path, visit);
	});

	it.each(paths)('leaves a later page that fits and the current visit out of the %s request without items', async path => {
		summary();
		const huge = reply({ content: 'Fetched a huge page.', reasoning_details: [serverToolItem(900_000)] });
		const small = reply({ content: 'Fetched a small page.', reasoning_details: [serverToolItem(16_000)] }, 2);
		const visit = [
			input('Elapsed time: 2h. A new reply arrived.'),
			store.appendLoopMessage(testResultContext, 'next', { role: 'assistant', content: 'Reply to it.' }, 'injection').seq,
			store.appendLoopMessage(testResultContext, 'next', { role: 'assistant', content: 'My checklist.' }, 'synthetic_context', 'complete', { source: 'recurring_prompt' }).seq,
		];
		const { requests, run } = harness();
		const admitted = await run[path]();
		expect(compactedBy(huge)).not.toBeNull();
		expect(sentText(requests[0])).not.toContain('Fetched a small page.');
		expectCurrentVisit(path, [small, ...visit]);
		if (path === 'manual') expect(sentText(requests[1])).toContain(itemMarker);
		if (path === 'prompt_budget') for (const text of [itemMarker, 'A new reply arrived.', 'Reply to it.', 'My checklist.']) expect(JSON.stringify(admitted.requestMessages)).toContain(text);
	});

	it.each(paths)('keeps the page in a %s request that fits', async path => {
		summary();
		const group = pageGroup([serverToolItem(48_000)]);
		const later = reply({ content: `Later reply. ${'l'.repeat(60_000)}` }, 2);
		input('A new visit starts.');
		const { requests, run } = harness();
		await run[path]();
		expect(sentText(requests[0])).toContain(itemMarker);
		expect(sentText(requests[0])).not.toContain('Later reply.');
		expect(compactedBy(group[0]!)).not.toBeNull();
		expect(path === 'manual' || compactedBy(later) === null).toBe(true);
	});

	it.each(paths)('retires pages behind little visible text on the %s path', async path => {
		input('Elapsed time: 1h.');
		const pages = reply({ content: 'Nothing worth a post today.', reasoning_details: [0, 1, 2, 3].map(index => serverToolItem(40_000, index)) });
		const { requests, run } = harness();
		await run[path]();
		expect(requests).toHaveLength(1);
		expect(compactedBy(pages)).not.toBeNull();
	});

	it.each(paths)('retires a reply that holds only a page without a request on the %s path', async path => {
		const page = reply({ content: null, reasoning_details: [serverToolItem(900_000)] });
		const { requests, run } = harness();
		if (path === 'manual') await run.manual();
		else {
			const visit = input('A new visit starts.');
			const admitted = await run[path]();
			expectCurrentVisit(path, [visit]);
			// The empty summary is not a message in later requests.
			if (admitted) expect(admitted.requestMessages.map((message: ChatMessage) => message.content)).not.toContain('');
		}
		expect(requests).toHaveLength(0);
		expect(compactedBy(page)).not.toBeNull();
		// The log still shows the summary, which leads to the retired reply.
		const summaryRow = store.activeLoopMessageRows().find(row => row.seq === compactedBy(page))!;
		expect(log.entries([loopMessageFromRow(summaryRow, testResultContext)], null))
			.toContainEqual(expect.objectContaining({ kind: 'message', message: expect.objectContaining({ seq: summaryRow.seq, origin: 'compaction' }) }));
	});

	it('reports a context change when the owner deletes an empty summary', async () => {
		const page = reply({ content: null, reasoning_details: [serverToolItem(900_000)] });
		const { run, runtime } = harness();
		await run.manual();
		const deleted = await Object.assign(runtime, { readStatus: async () => ({ status: 'idle' }) }).deleteLoopMessage('participant', compactedBy(page));
		expect(deleted).toMatchObject({ origin: 'compaction', changedContext: true });
		expect(activeSeqs()).toEqual([page]);
	});

	describe.each([['one summary', [15_400]], ['a run of summaries', [7_700, 7_700]]] as const)('after %s that reaches the selection target', (_case, lengths) => {
		it.each(paths)('retires the page in the first %s request', async path => {
			// The owner allows long summaries and then lowers the context window.
			tickSettings = { ...tickSettings, contextWindowTokens: 20_000, compactionMaxCharacters: 16_000, maxGeneratedTokensPerRequest: 2_000 };
			const summaries = lengths.map(length => summary(length));
			const page = reply({ content: 'I read four articles.', reasoning_details: [0, 1, 2, 3].map(index => serverToolItem(40_000, index)) });
			const visit = input('A new visit starts.');
			// Each reply is shorter than the last one, so it passes the reduction check
			// even when the request holds only the summary.
			const { requests, run } = harness(request => path === 'manual' && request > 0 ? 5 : 15_000 - request * 100);
			await run[path]();
			expect(sentText(requests[0])).toContain('I read four articles.');
			for (const seq of [...summaries, page]) expect(compactedBy(seq)).not.toBeNull();
			expect(requests).toHaveLength(path === 'manual' ? 2 : 1);
			expectCurrentVisit(path, [visit]);
		});
	});

	it('reaches a page behind many short messages when the summary uses most of the budget', async () => {
		tickSettings = { ...tickSettings, contextWindowTokens: 20_000, compactionMaxCharacters: 16_000, maxGeneratedTokensPerRequest: 2_000 };
		const lastSummary = summary(15_400);
		const notes = Array.from({ length: 8 }, (_, index) => reply({ content: `Short note ${index}.` }, index + 1));
		const page = reply({ content: 'I read four articles.', reasoning_details: [0, 1, 2, 3].map(index => serverToolItem(40_000, index)) }, 9);
		const { requests, run } = harness(request => 15_000 - request * 100);
		const visit = input('A new visit starts.');
		await run.prompt_budget();
		for (const seq of [lastSummary, ...notes, page]) expect(compactedBy(seq)).not.toBeNull();
		expect(requests).toHaveLength(2);
		expectCurrentVisit('prompt_budget', [visit]);
	});

	it('leaves a new owner instruction for the first request when older history is enough', async () => {
		tickSettings = { ...tickSettings, contextWindowTokens: 34_000 };
		const older = [summary(3_880), ...Array.from({ length: 8 }, (_, index) => reply({ content: `Story ${index}. ${'p'.repeat(7_260)}` }, index + 1))];
		input('Elapsed time: 2h.');
		const instruction = 'Remember to ask about the timetable before you reply.';
		for (const content of [instruction, `My reference. ${'a'.repeat(6_000)}`]) store.appendLoopMessage(testResultContext, 'next', { role: 'assistant', content }, 'injection');
		const { requests, run } = harness(() => 3_900);
		const admitted = await run.prompt_budget();
		expect(requests).toHaveLength(1);
		expect(compactedBy(older[0]!)).not.toBeNull();
		expect(admitted.requestMessages.map((message: ChatMessage) => message.content)).toContain(instruction);
	});

	it('retires as many oversized replies in one request as the context needs', async () => {
		summary();
		const pages = [1, 2, 3, 4, 5].flatMap(event => [
			reply({ content: `Fetched page ${event}.`, reasoning_details: [serverToolItem(900_000)] }, event * 2),
			reply({ content: `Wrote about page ${event}.` }, event * 2 + 1),
		]);
		const lastNote = pages.pop()!;
		const visit = input('A new visit starts.');
		const { requests, run } = harness();
		await run.prompt_budget();
		expect(requests).toHaveLength(1);
		expect(sentText(requests[0])).not.toContain(itemMarker);
		for (const seq of pages) expect(compactedBy(seq)).not.toBeNull();
		expectCurrentVisit('prompt_budget', [lastNote, visit]);
	});

	it('takes another request when the visible text of oversized replies does not fit one', async () => {
		summary();
		const pages = [1, 2, 3].map(event => reply({ content: `Page ${event}. ${'v'.repeat(50_000)}`, reasoning_details: [serverToolItem(900_000)] }, event));
		const visit = input('A new visit starts.');
		const { requests, run } = harness(() => 2_100);
		await run.prompt_budget();
		expect(requests).toHaveLength(2);
		for (const seq of pages) expect(compactedBy(seq)).not.toBeNull();
		expectCurrentVisit('prompt_budget', [visit]);
	});

	function heldBackSource() {
		const large = 'x' + '\u0001'.repeat(7999);
		const read = (id: string, body: string | undefined, context: string) => {
			store.appendLoopMessage(testResultContext, 'fetch', { role: 'assistant', content: `Read ${id}.`, tool_calls: [{ id, type: 'function', function: { name: 'read_comment_by_id', arguments: '{}' } }] }, 'provider_response');
			store.appendLoopMessage(testResultContext, 'fetch', { role: 'tool', tool_call_id: id, content: JSON.stringify({ content: [{ commentRef: 'c/cmt_first', ...(body === undefined ? {} : { body }) }], context }) }, 'tool_result');
		};
		read('source', large, '');
		const selected = store.activeLoopMessageRows();
		read('dependent', undefined, 'y'.repeat(355_000));
		return selected;
	}
	const compactSelected = (runtime: ReturnType<typeof harness>['runtime'], selected: ReturnType<typeof heldBackSource>, metrics = {}) =>
		runtime.compactLoopMessageRows(testResultContext, participant(), settings, 'next', new AbortController().signal, selected, 'auto', metrics);

	it('sends nothing when a later dependency leaves only the summary', async () => {
		summary();
		const selected = heldBackSource();
		const { requests, runtime } = harness();
		expect(await compactSelected(runtime, selected)).toEqual([]);
		expect(requests).toEqual([]);
		// Without the dependent row, the same selection retires both.
		for (const row of store.activeLoopMessageRows().slice(3)) store.softDeleteLoopMessage(row.seq);
		expect(await compactSelected(runtime, selected)).toHaveLength(3);
		expect(requests).toHaveLength(1);
	});

	it('retires a page beside the summary when a later dependency holds back the rest', async () => {
		const oldSummary = summary();
		const page = reply({ content: null, reasoning_details: [serverToolItem(900_000)] });
		const selected = heldBackSource();
		const { requests, runtime } = harness();
		const retired = await compactSelected(runtime, selected, { compactionOmitsServerToolItems: true });
		expect(retired.map((row: { seq: number }) => row.seq)).toEqual([oldSummary, page]);
		expect(requests).toHaveLength(1);
	});

	it('retires a group with large tool results in the first request', async () => {
		summary();
		const group = pageGroup([], 80_000);
		const visit = input('A new visit starts.');
		const { requests, run } = harness();
		await run.prompt_budget();
		expect(requests).toHaveLength(1);
		expect(sentText(requests[0])).toContain('Result of two.');
		for (const seq of group) expect(compactedBy(seq)).not.toBeNull();
		expectCurrentVisit('prompt_budget', [visit]);
	});
});
