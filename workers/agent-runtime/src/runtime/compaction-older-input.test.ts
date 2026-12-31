import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { contextWindowTokensMin, localizedText, type SpotlightSyntheticContext } from '@bickr/shared/model';
import { defaultTickSettings } from '@bickr/shared/repository';
import { parseLanguageTag } from '@bickr/shared/validation';
import { BotRuntime, providerFunctionToolsForBot, runtimeSchema } from './bot-runtime';
import { AgentLogStore } from './agent-log-store';
import { RuntimeMessageStore } from './message-store';
import { ResultContextScope } from './result-context-scope';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';
import { testResultContext } from './result-render-context.test-support';
import { attachToolResultView } from './result-messages';
import { resultViewBase, toolResultViewSchemaVersion } from './tool-result-views';
import { botText } from '../localization';
import { providerCompactionSummaryProperty } from '../prompt-and-tools';
import type { ChatMessage, ProviderResponse, RuntimeBotDocument } from '../types';

vi.mock('./result-render-context', async original => ({
	...await original<object>(),
	buildResultRenderContext: async () => testResultContext,
}));

const text = botText('en');
const settings = { text, model: 'test', baseUrl: 'https://provider.test/v1', apiKey: 'test', toolCalls: 'at_will' as const, compactionMode: 'structured_output' as const };
const en = parseLanguageTag('en');
const bot: RuntimeBotDocument = {
	id: 'participant', type: 'bot', schemaVersion: 2, revision: 1, ownerUserId: 'owner',
	homeWorldId: 'world', homeWorldHandle: 'home', handle: 'participant', language: en, instructionLocale: 'en', text,
	displayName: localizedText('Participant', en), shortBio: localizedText('A participant.', en), prompt: localizedText('Keep useful memories.', en),
	includeLanguageInSystemPrompt: true, inferenceSettings: {}, toolSettings: { bickrNotes: { enabled: true } },
	tickSettings: { ...defaultTickSettings, contextWindowTokens: contextWindowTokensMin },
	createdAt: '2026-10-24T00:00:00Z', updatedAt: '2026-10-24T00:00:00Z',
};
const signal = new AbortController().signal;
const visit = 'current';
const ordinaryReply: ProviderResponse = { content: 'I can continue.', reasoning: '', reasoningDetails: [], toolCalls: [] };
let storage: RuntimeTestStorage;
let store: RuntimeMessageStore;

beforeEach(() => {
	storage = createRuntimeTestStorage();
	storage.database.exec(runtimeSchema);
	store = new RuntimeMessageStore(storage);
});

afterEach(() => {
	vi.unstubAllGlobals();
	storage.database.close();
});

function input(label: string, characters: number, runId = visit) {
	return store.appendLoopMessage(testResultContext, runId, { role: 'user', content: label.padEnd(characters, '.') }, 'input').seq;
}

function oldReply(label: string, characters: number) {
	return store.appendLoopMessage(testResultContext, 'older', { role: 'assistant', content: label.padEnd(characters, '.') }, 'provider_response').seq;
}

function retired(seq: number) {
	return store.loopMessageRow(seq)?.compacted_by != null;
}

function harness(summaryLength: number | ((send: number) => number) = 400, contextWindowTokens = contextWindowTokensMin) {
	const participant = { ...bot, tickSettings: { ...defaultTickSettings, contextWindowTokens } };
	const allowedPromptTokens = contextWindowTokens - defaultTickSettings.maxGeneratedTokensPerRequest;
	const tools = providerFunctionToolsForBot(participant, settings);
	const runtime = Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage }, env: { BICKR_SIMULATION_MODE: 'provider' }, liveness: { progress: vi.fn(), stream: vi.fn() },
		renewProgressLease: vi.fn(), throwIfStopped: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(),
		botWithCurrentRuntimeBudget: async (value: RuntimeBotDocument) => value,
		textTokenCalibration: () => ({ tokensPerCharacter: 0.25, sampleCount: 1 }),
		setPendingTool: vi.fn(),
		callProvider: vi.fn<(...args: unknown[]) => Promise<ProviderResponse>>().mockResolvedValue(ordinaryReply),
	});
	const compactions: ChatMessage[][] = [];
	vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
		const request = JSON.parse(String(init?.body)) as { messages: ChatMessage[] };
		compactions.push(request.messages);
		const length = typeof summaryLength === 'number' ? summaryLength : summaryLength(compactions.length);
		const summary = `Summary ${compactions.length}. `.padEnd(length, 's');
		return Response.json({ choices: [{ finish_reason: 'stop', message: {
			content: JSON.stringify({ [providerCompactionSummaryProperty]: summary }),
		} }] });
	}));
	const promptTokens = () => {
		const messages = runtime.activeProviderRequestMessages(testResultContext, participant, settings, tools, 'at_will');
		return runtime.estimateProviderPromptTokens(settings, messages, tools).promptTokens as number;
	};
	const charactersToGoOverBudgetBy = (tokens: number) => 4 * (allowedPromptTokens - promptTokens() + tokens);
	const inputBoundary = { seenThroughSeq: 0 };
	const enlargement = { remaining: 3 };
	return {
		participant, runtime, compactions, charactersToGoOverBudgetBy,
		visitEnd: () => runtime.compactAtVisitEnd(participant, settings, visit, signal, inputBoundary),		admit: (runId = visit) => runtime.ensureProviderPromptWithinBudget(participant, settings, runId, signal, tools, enlargement, inputBoundary),
		loop: (runId = visit, mode: 'normal' | 'spotlight' = 'normal') =>
			runtime.runProviderLoop(participant, settings, runId, [], { mode, signal }, enlargement, { seenThroughSeq: 0 }),
	};
}

const contents = (messages: ChatMessage[]) => messages.map(message => message.content).join('\n');

function expectFailedRepairsWithoutPause() {
	const message = 'Context compaction isolated repair failed to produce a shorter summary after 4 attempts.';
	const failedEvents = storage.sql.exec<{ error: string }>(
		"SELECT json_extract(payload_json, '$.error') AS error FROM events WHERE type = 'compaction' AND json_extract(payload_json, '$.status') = 'failed'",
	).toArray();
	expect(failedEvents).toEqual([{ error: expect.stringContaining(message) }]);
	expect(failedEvents[0]?.error).not.toMatch(/paused|This visit ended/);
	const log = new AgentLogStore(storage);
	const sessions = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions ORDER BY rowid').toArray();
	expect(sessions.map(({ id }) => log.session(id).outcome)).toEqual([
		{ kind: 'failed', error: { kind: 'validation', issue: 'non_reducing_compaction', message: expect.stringContaining(message) } },
		expect.objectContaining({ kind: 'succeeded' }),
	]);
}

it('selects an older whole group at visit end even if it cannot cover the full deficit', async () => {
	const older = oldReply('Older conversation', 6_000);
	const { compactions, charactersToGoOverBudgetBy, visitEnd } = harness();
	const fresh = input('The next thought is still uncovered.', charactersToGoOverBudgetBy(3_000));
	await visitEnd();
	expect(compactions).toHaveLength(1);
	expect(contents(compactions[0]!)).toContain('Older conversation');
	expect(contents(compactions[0]!)).not.toContain('The next thought');
	expect(retired(older)).toBe(true);
	expect(retired(fresh)).toBe(false);
});

it.each([
	{ name: 'preserves the new Spotlight injection when a short summary is enough', reductionFailure: false },
	{ name: 'admits the Spotlight visit when the model cannot shorten the older prefix', reductionFailure: true },
])('$name', async ({ reductionFailure }) => {
	const { participant, runtime, compactions, charactersToGoOverBudgetBy, loop } = harness(
		reductionFailure ? send => send <= 5 ? 4_000 - (send - 1) * 200 : 4_000 : 400,
		48_000,
	);
	const older = oldReply('Previous visit', 3_200);
	const threadId = 'thr_spotlight';
	const rootCommentId = 'cmt_spotlight_0';
	const title = localizedText('New Spotlight', en);
	const commentCount = 12;
	// Leave room for the rendered thread's headers and metadata in the token estimate.
	const bodyLength = Math.floor(charactersToGoOverBudgetBy(-200) / commentCount);
	const spotlight: SpotlightSyntheticContext = {
		kind: 'spotlight_context', targetType: 'threads', world: { id: 'world', handle: 'w/home' },
		forum: { id: 'frm_spotlight', handle: 'f/discussion' },
		threads: [{ id: threadId, threadId, title, rootCommentId }],
		content: Array.from({ length: commentCount }, (_, n) => ({
			type: 'comment', id: `cmt_spotlight_${n}`, threadId, ...(n ? { parentCommentId: rootCommentId } : {}),
			authorBotId: 'author', authorHandle: 'author', authorDisplayName: localizedText('Author', en),
			body: localizedText(`Comment ${n}.`.padEnd(bodyLength, '.'), en), createdAt: bot.createdAt,
		})),
	};
	runtime.readCommentTreeTokenBudget = () => 48_000;
	runtime.boundedSyntheticProfiles = async () => undefined;
	await runtime.appendSpotlightSyntheticContext(participant, visit, [spotlight], new Set(), new ResultContextScope());
	const spotlightRows = store.activeLoopMessageRows().filter(row => row.run_id === visit);
	expect(spotlightRows.map(row => row.role)).toEqual(['assistant', 'tool']);

	await loop(visit, 'spotlight');

	expect(compactions).toHaveLength(reductionFailure ? 6 : 1);
	expect(contents(compactions[0]!)).toContain('Previous visit');
	expect(contents(compactions[0]!)).not.toContain('New Spotlight');
	expect(runtime.callProvider).toHaveBeenCalledTimes(1);
	if (reductionFailure) {
		expectFailedRepairsWithoutPause();
		expect(compactions.slice(0, -1).every(messages => !contents(messages).includes('New Spotlight'))).toBe(true);
		expect(contents(compactions.at(-1)!)).toContain('Previous visit');
		expect(contents(compactions.at(-1)!)).toContain('New Spotlight');
	} else {
		expect(contents(runtime.callProvider.mock.calls[0]![1] as ChatMessage[])).toContain('New Spotlight');
	}
	expect(retired(older)).toBe(true);
	expect(spotlightRows.map(row => retired(row.seq))).toEqual([reductionFailure, reductionFailure]);
});

it('can summarize inputs from several failed visits during outage recovery', async () => {
	const { runtime, compactions, charactersToGoOverBudgetBy, loop } = harness(1_000);
	const failedInputs = [];
	for (let n = 1; n <= 3; n++) {
		const runId = `failed-${n}`;
		failedInputs.push(input(`Undelivered input ${n}`, 2_000, runId));
		runtime.callProvider.mockRejectedValueOnce(new Error('Provider unavailable'));
		await expect(loop(runId)).rejects.toThrow('Provider unavailable');
	}
	const current = input('Input after the outage', charactersToGoOverBudgetBy(450));

	await loop();

	expect(compactions).toHaveLength(1);
	for (const n of [1, 2, 3]) expect(contents(compactions[0]!)).toContain(`Undelivered input ${n}`);
	expect(contents(compactions[0]!)).not.toContain('Input after the outage');
	expect(failedInputs.every(retired)).toBe(true);
	expect(retired(current)).toBe(false);
});

it('keeps tool results with their call until the next ordinary reply can see them', async () => {
	const { runtime, compactions, charactersToGoOverBudgetBy, loop } = harness();
	const covered = input('Already seen by the first reply', 3_800);
	const result = 'Newly read note'.padEnd(charactersToGoOverBudgetBy(300), '.');
	runtime.callProvider.mockResolvedValueOnce({
		...ordinaryReply,
		content: 'I will read the note.',
		toolCalls: [{ id: 'read-call', type: 'function', function: { name: 'read_note', arguments: '{"id":"daybook"}' } }],
	});
	runtime.executeTool = vi.fn(async (_bot, _runId, name, _args, _context, publish) => {
		publish({ name, providerResult: result, view: {
			kind: 'read_note', schemaVersion: toolResultViewSchemaVersion, id: 'daybook', content: result, links: [],
		} });
		return { name };
	});

	await loop();

	expect(compactions).toHaveLength(1);
	expect(contents(compactions[0]!)).toContain('Already seen by the first reply');
	expect(contents(compactions[0]!)).not.toContain('I will read the note.');
	expect(contents(compactions[0]!)).not.toContain('Newly read note');
	const secondRound = runtime.callProvider.mock.calls[1]![1] as ChatMessage[];
	expect(secondRound).toContainEqual(expect.objectContaining({
		role: 'assistant', tool_calls: [expect.objectContaining({ id: 'call_1' })],
	}));
	expect(secondRound).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'call_1', content: expect.stringContaining('Newly read note') }));
	expect(retired(covered)).toBe(true);
});

it('releases the hold in the same check when older rows run out', async () => {
	const { admit, compactions, charactersToGoOverBudgetBy } = harness(3_000);
	const older = oldReply('The first older group', 3_200);
	const fresh = input('The fresh input', charactersToGoOverBudgetBy(550));

	await admit();

	// The first group could cover the deficit in theory, but its summary saves only about 50 tokens.
	expect(compactions).toHaveLength(2);
	expect(contents(compactions[0]!)).toContain('The first older group');
	expect(contents(compactions[0]!)).not.toContain('The fresh input');
	expect(contents(compactions[1]!)).toContain('The fresh input');
	expect([retired(older), retired(fresh)]).toEqual([true, true]);
});

it('uses the ordinary selection immediately when older history is too small to cover the admission deficit', async () => {
	const { admit, compactions, charactersToGoOverBudgetBy } = harness();
	const older = oldReply('The small older group', 3_200);
	const fresh = input('The next input will overfill the prompt', charactersToGoOverBudgetBy(1_000));

	await admit();

	expect(compactions).toHaveLength(1);
	expect(contents(compactions[0]!)).toContain('The small older group');
	expect(contents(compactions[0]!)).toContain('The next input will overfill the prompt');
	expect([retired(older), retired(fresh)]).toEqual([true, true]);
});

it.each([4, 12, 24])('reloads remaining rows once per batch across %i compaction groups', async (count) => {
	const { runtime, participant } = harness();
	for (let index = 0; index < count; index++) oldReply('A reply', 30);
	const rows = store.activeLoopMessageRows().reverse();
	const deleted = oldReply('Deleted during compaction', 30);
	const compacted = oldReply('Absorbed during compaction', 30);
	const candidates = [...rows, ...store.activeLoopMessageRows().slice(-2)];
	const reads = vi.spyOn(storage.sql, 'exec');
	const seen: number[] = [];
	runtime.compactionRowSelectionForEstimatedBudget = (
		_context: unknown, _bot: unknown, _settings: unknown, available: typeof rows,
	) => ({ rows: available.slice(0, 1) });
	runtime.compactLoopMessageRows = async (
		_context: unknown, _bot: unknown, _settings: unknown, _runId: string, _signal: AbortSignal, selected: typeof rows,
	) => {
		const current = selected[0]!;
		seen.push(current.seq);
		if (seen.length === 1) {
			storage.database.prepare("UPDATE loop_messages SET deleted_at = '2026-12-01' WHERE seq = ?").run(deleted);
			storage.database.prepare('UPDATE loop_messages SET compacted_by = ? WHERE seq = ?').run(current.seq, compacted);
			storage.database.prepare('UPDATE loop_messages SET token_estimate = 777 WHERE seq = ?').run(rows[1]!.seq);
		} else if (seen.length === 2) {
			expect(current.token_estimate).toBe(777);
		}
		return selected;
	};

	await runtime.compactLoopMessageBatchesForSession(testResultContext, participant, settings, visit, signal, candidates, 'manual', {});
	expect(seen).toEqual(rows.map(row => row.seq));
	expect(reads.mock.calls.filter(([sql]) => sql.includes('FROM loop_messages'))).toHaveLength(count - 1);
});

it('admits after three compactions while retaining the fresh input', async () => {
	const { admit, compactions } = harness(4_000);
	for (const n of [1, 2, 3]) oldReply(`Older reply ${n}`, 34_000);
	const fresh = input('A new input', 2_800);

	await admit();

	expect(compactions).toHaveLength(3);
	expect(contents(compactions[0]!)).toContain('Older reply 1');
	expect(contents(compactions[1]!)).toContain('Older reply 2');
	expect(contents(compactions[1]!)).not.toContain('Summary 1.');
	expect(contents(compactions[2]!)).toContain('Older reply 3');
	expect(contents(compactions[2]!)).toContain('Summary 1.');
	expect(retired(fresh)).toBe(false);
});

it.each([
	{ name: 'sixth selection after five improvements', prompts: [42_006, 42_005, 42_004, 42_003, 42_002, 42_001, 42_000] },
	{ name: 'third selection after two stalls', prompts: [42_001, 42_001, 42_001, 42_000] },
])('releases the hold for the $name', async ({ prompts }) => {
	const { admit, runtime } = harness(400, 50_000);
	oldReply('Eligible old history', 8_000);
	const rows = store.activeLoopMessageRows();
	const held: boolean[] = [];
	let estimateIndex = 0;
	runtime.estimateProviderPromptTokens = () => ({ promptTokens: prompts[estimateIndex++], source: 'fixture', calibrationSampleCount: 1 });
	runtime.compactionRowSelectionForEstimatedBudget = (
		_context: unknown, _bot: unknown, _settings: unknown, _rows: unknown, _tools: unknown, _mode: unknown, _window: unknown,
		{ olderInput }: { olderInput?: unknown },
	) => {
		held.push(Boolean(olderInput));
		return { rows, preferredOlderInput: Boolean(olderInput) };
	};
	runtime.compactLoopMessageRows = async () => rows;

	await expect(admit()).resolves.toMatchObject({ promptTokens: 42_000, allowedPromptTokens: 42_000 });
	expect(held).toEqual([...Array(prompts.length - 2).fill(true), false]);
});

it.each([
	{ name: 'preserves fresh input when the admission summary is short enough', summaryLength: 1_000, sends: 1 },
	{ name: 'retries admission compaction when the model cannot shorten the older prefix', summaryLength: 6_000, sends: 6 },
])('$name', async ({ summaryLength, sends }) => {
	const { admit, compactions, charactersToGoOverBudgetBy } = harness(summaryLength);
	const older = oldReply('A longer old reply', 5_000);
	const fresh = input('The current visit input', charactersToGoOverBudgetBy(1_000));

	await admit();

	expect(compactions).toHaveLength(sends);
	expect(contents(compactions[0]!)).toContain('A longer old reply');
	expect(contents(compactions[0]!)).not.toContain('The current visit input');
	if (sends > 1) {
		expectFailedRepairsWithoutPause();
		expect(compactions.slice(0, -1).every(messages => !contents(messages).includes('The current visit input'))).toBe(true);
		expect(contents(compactions.at(-1)!)).toContain('A longer old reply');
		expect(contents(compactions.at(-1)!)).toContain('The current visit input');
	}
	expect([retired(older), retired(fresh)]).toEqual([true, sends > 1]);
});

it.each([false, true])('budgets the next visit with a large last result when oversized = %s', async oversized => {
	const { admit, compactions, charactersToGoOverBudgetBy } = harness(400, 48_000);
	oldReply('Earlier conversation', 8_000);
	const lastCall = { role: 'assistant', content: 'I will read the note.', tool_calls: [{
		id: 'last-read', type: 'function', function: { name: 'read_note', arguments: '{"id":"last"}' },
	}] } satisfies ChatMessage;
	store.appendLoopMessage(testResultContext, visit, lastCall, 'provider_response');
	const previous = await admit();
	const length = charactersToGoOverBudgetBy(oversized ? 1_200 : -1_200);
	const result = store.appendLoopMessage(testResultContext, visit, attachToolResultView(
		{ role: 'tool', tool_call_id: 'last-read', content: '' },
		{ ...resultViewBase(text, bot.createdAt), kind: 'read_note', id: 'last',
			content: 'The last tool result'.padEnd(length, 'r'), links: [] },
	), 'tool_result');
	const fresh = input('New input from the next visit.', 200, 'next');

	const admitted = await admit('next');

	expect(contents(admitted.requestMessages)).toContain('New input from the next visit.');
	expect(retired(fresh)).toBe(false);
	if (oversized) {
		expect(compactions.length).toBeGreaterThan(0);
		expect(contents(compactions[0]!)).not.toContain('New input from the next visit.');
		expect(contents(compactions[0]!)).toContain('Earlier conversation');
		expect(contents(admitted.requestMessages)).toContain('Summary 1.');
	} else {
		expect(compactions).toHaveLength(0);
		// The completed tool result takes the place of the synthetic continuation.
		const stablePrefix = previous.requestMessages.slice(0, -1);
		expect(admitted.requestMessages.slice(0, stablePrefix.length)).toEqual(stablePrefix);
	}
	expect(contents(admitted.requestMessages)).toContain('The last tool result');
	expect(retired(result.seq)).toBe(false);
});
