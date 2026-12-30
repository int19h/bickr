import { describe, expect, it, vi } from 'vitest';
import { contextWindowTokensMin, localizedText } from '@bickr/shared/model';
import { defaultTickSettings } from '@bickr/shared/repository';
import { parseLanguageTag } from '@bickr/shared/validation';
import { BotRuntime, runtimeSchema } from './bot-runtime';
import { RuntimeMessageStore } from './message-store';
import { AgentLogStore } from './agent-log-store';
import { ProviderCompactionOutputLimitError } from '../errors';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';
import { testResultContext } from './result-render-context.test-support';
import { botText } from '../localization';
import { loopMessageCompactionGroups } from '../compaction/selection';
import type { ChatMessage, LoopMessageRow, RuntimeBotDocument } from '../types';

const text = botText('en');
const settings = { text, model: 'meta/muse-ember-1.1', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'fixture', toolCalls: 'at_will' as const, compactionMode: 'structured_output' as const };
type VisibleGroupSettings = typeof settings;

function bot(): RuntimeBotDocument {
	const en = parseLanguageTag('en');
	return {
		id: 'participant', type: 'bot', schemaVersion: 2, revision: 1, ownerUserId: 'owner',
		homeWorldId: 'world', homeWorldHandle: 'home', handle: 'participant', language: en, instructionLocale: 'en', text,
		displayName: localizedText('Participant', en), shortBio: localizedText('A participant.', en), prompt: localizedText('Keep useful memories.', en),
		includeLanguageInSystemPrompt: true, inferenceSettings: {}, toolSettings: {},
		tickSettings: { ...defaultTickSettings, contextWindowTokens: contextWindowTokensMin },
		createdAt: '2026-10-24T00:00:00Z', updatedAt: '2026-10-24T00:00:00Z',
	};
}

function hidden(store: RuntimeMessageStore, log: AgentLogStore, eventSeq: number): void {
	const requestId = log.begin({ runId: 'run', eventSeq, purpose: 'loop' });
	const attempt = log.startAttempt(requestId, '{}');
	log.recordAttribution(attempt, {
		model: 'meta/muse-spark-1.2', parameters: {},
		source: { botId: 'participant', worldHandle: 'home', botHandle: 'participant', runId: 'run', requestSeq: eventSeq },
	});
	store.appendLoopMessage(testResultContext, 'run', {
		role: 'assistant', content: null,
		reasoning_details: [{ type: 'reasoning.encrypted', data: 'x'.repeat(24_000), format: 'meta-responses-v1', index: 0 }],
	}, 'provider_response', 'interrupted', { streamSeq: eventSeq });
}

function makeRuntime(storage: RuntimeTestStorage, callProviderForCompaction?: unknown) {
	return Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage }, env: {}, liveness: { progress: vi.fn(), stream: vi.fn() },
		renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(),
		beforeProviderDispatch: (dispatch?: () => void) => dispatch?.(),
		textTokenCalibration: () => ({ tokensPerCharacter: 0.25, sampleCount: 1 }),
		...(callProviderForCompaction ? { callProviderForCompaction } : {}),
	});
}

function visibleRows(store: RuntimeMessageStore, groups: number): void {
	for (let index = 1; index <= groups; index++) {
		store.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: `Visible ${index}: ${'x'.repeat(5_000)}` }, 'provider_response');
	}
}

describe('visible compaction groups', () => {
	it.each(['start', 'middle', 'end'])('retires a removed turn at the %s with its visible neighbor', position => {
		const storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		try {
			const store = new RuntimeMessageStore(storage);
			const log = new AgentLogStore(storage);
			const rows = [
				...(position === 'start' ? ['hidden', 'visible', 'visible'] : position === 'middle' ? ['visible', 'hidden', 'visible'] : ['visible', 'visible', 'hidden']),
			];
			let hiddenSeq = 0;
			for (const kind of rows) {
				if (kind === 'hidden') hidden(store, log, ++hiddenSeq);
				else store.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Visible.' }, 'provider_response');
			}
			const runtime = runtimeForGroups(storage);
			const history = runtime.filteredProviderHistoryRowsForSelection(testResultContext, store.activeLoopMessageRows(), settings, { tokensPerCharacter: 0.25, sampleCount: 1 });
			const groups = loopMessageCompactionGroups(history.estimates);
			const expected = position === 'start'
				? [['hidden', 'visible'], ['visible']]
				: position === 'middle'
					? [['visible', 'hidden'], ['visible']]
					: [['visible'], ['visible', 'hidden']];
			expect(groups.map(group => group.rows.map(row => row.role === 'assistant' && !JSON.parse(row.message_json).content ? 'hidden' : 'visible'))).toEqual(expected);
			expect(groups.every(group => group.contextTokens > 0)).toBe(true);
		} finally { storage.database.close(); }
	});

	it('keeps several removed turns with real neighbors and never emits empty groups', () => {
		const storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		try {
			const store = new RuntimeMessageStore(storage);
			const log = new AgentLogStore(storage);
			hidden(store, log, 1);
			hidden(store, log, 2);
			store.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Visible A.' }, 'provider_response');
			hidden(store, log, 3);
			hidden(store, log, 4);
			store.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Visible B.' }, 'provider_response');
			hidden(store, log, 5);
			const runtime = runtimeForGroups(storage);
			const history = runtime.filteredProviderHistoryRowsForSelection(testResultContext, store.activeLoopMessageRows(), settings, { tokensPerCharacter: 0.25, sampleCount: 1 });
			const groups = loopMessageCompactionGroups(history.estimates);
			expect(groups).toHaveLength(2);
			expect(groups.every(group => group.contextTokens > 0)).toBe(true);
			expect(groups[0]!.rows).toHaveLength(5);
			expect(groups[1]!.rows).toHaveLength(2);
		} finally { storage.database.close(); }
	});

	it.each([false, true])('keeps the visible input when enlarging after exhaustion (trailing removed turn: %s)', async trailing => {
		const storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		try {
			const store = new RuntimeMessageStore(storage);
			visibleRows(store, 1);
			if (trailing) hidden(store, new AgentLogStore(storage), 1);
			const requests: { messages: ChatMessage[]; max_completion_tokens: number }[] = [];
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
				requests.push(JSON.parse(String(init?.body)));
				return Response.json({ choices: [{ native_finish_reason: 'max_output_tokens' }] });
			});
			const runtime = makeRuntime(storage);
			await expect(runtime.compactLoopMessageRows(testResultContext, bot(), settings, 'next', new AbortController().signal, store.activeLoopMessageRows(), 'auto',
				{ compactionOverBudgetFallback: true }, undefined, undefined, { remaining: 3 }))
				.rejects.toMatchObject({ disposition: 'off', originalError: { originalError: { kind: 'provider_compaction_output_limit' } } });
			expect(requests.map(request => request.max_completion_tokens)).toEqual([1_512, contextWindowTokensMin / 2]);
			expect(requests[1]!.messages).toEqual(requests[0]!.messages);
			expect(store.activeLoopMessageRows()).toHaveLength(trailing ? 2 : 1);
		} finally { vi.restoreAllMocks(); storage.database.close(); }
	});

	it('does not send an empty batch after a large visible batch with a trailing removed turn', async () => {
		const storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		try {
			const store = new RuntimeMessageStore(storage);
			store.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'x'.repeat(39_000) }, 'provider_response');
			hidden(store, new AgentLogStore(storage), 1);
			const requests: ChatMessage[][] = [];
			const runtime = makeRuntime(storage, async (_settings: unknown, messages: ChatMessage[]) => {
				requests.push(messages);
				return { content: 'Short summary.', compactionReasoning: { selection: { kind: 'none' } } };
			});
			await runtime.compactLoopMessageRowsInBatches(testResultContext, bot(), settings, 'run', new AbortController().signal, store.activeLoopMessageRows(), 'manual', {});
			expect(requests).toHaveLength(1);
		} finally { storage.database.close(); }
	});

	it('sends nothing when a replan loses the last visible group', async () => {
		const storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		try {
			const store = new RuntimeMessageStore(storage);
			visibleRows(store, 1);
			hidden(store, new AgentLogStore(storage), 1);
			const requests: ChatMessage[][] = [];
			const runtime = makeRuntime(storage, async (_settings: unknown, messages: ChatMessage[]) => {
				requests.push(messages);
				const visible = store.activeLoopMessageRows().find(row => JSON.parse(row.message_json).content?.startsWith('Visible'));
				if (visible) store.softDeleteLoopMessage(visible.seq);
				if (requests.length === 1) throw new ProviderCompactionOutputLimitError('{}', 'length', 'max_output_tokens');
				return { content: 'Unsupported summary.', compactionReasoning: { selection: { kind: 'none' } } };
			});
			expect(await runtime.compactLoopMessageRows(testResultContext, bot(), settings, 'run', new AbortController().signal, store.activeLoopMessageRows(), 'auto',
				{}, undefined, undefined, { remaining: 3 })).toEqual([]);
			expect(requests).toHaveLength(1);
			expect(store.activeLoopMessageRows()).toHaveLength(1);
			expect(store.activeLoopMessageRows()[0]!.origin).toBe('provider_response');
		} finally { storage.database.close(); }
	});

	it('skips a manual compaction with only removed turns and leaves rows unchanged', async () => {
		const storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		try {
			const store = new RuntimeMessageStore(storage);
			hidden(store, new AgentLogStore(storage), 1);
			const before = store.activeLoopMessageRows().map(row => row.seq);
			const callProviderForCompaction = vi.fn(async () => ({ content: 'Unsupported summary.', compactionReasoning: { selection: { kind: 'none' } } }));
			const runtime = makeRuntime(storage, callProviderForCompaction);
			const retired = await runtime.compactLoopMessageRowsInBatches(testResultContext, bot(), settings, 'run', new AbortController().signal, store.activeLoopMessageRows(), 'manual', {});
			expect(retired).toEqual([]);
			expect(callProviderForCompaction).not.toHaveBeenCalled();
			expect(store.activeLoopMessageRows().map(row => row.seq)).toEqual(before);
			const session = new AgentLogStore(storage).session(storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions').one().id);
			expect(session.outcome.kind).toBe('skipped');
		} finally { storage.database.close(); }
	});
});

function runtimeForGroups(storage: RuntimeTestStorage) {
	return makeRuntime(storage, vi.fn()) as unknown as {
		filteredProviderHistoryRowsForSelection(context: typeof testResultContext, rows: LoopMessageRow[], settings: VisibleGroupSettings, calibration: { tokensPerCharacter: number; sampleCount: number }): {
			estimates: Array<{ row: LoopMessageRow; contextTokens: number }>;
		};
	};
}
