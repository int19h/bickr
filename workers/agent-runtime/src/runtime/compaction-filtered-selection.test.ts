import { describe, expect, it, vi } from 'vitest';
import { contextWindowTokensMin, localizedText } from '@bickr/shared/model';
import { defaultTickSettings } from '@bickr/shared/repository';
import { parseLanguageTag } from '@bickr/shared/validation';
import { BotRuntime, runtimeSchema } from './bot-runtime';
import { RuntimeMessageStore } from './message-store';
import { AgentLogStore } from './agent-log-store';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';
import { testResultContext } from './result-render-context.test-support';
import { botText } from '../localization';
import { estimateChatMessageTokens, type TextTokenCalibration } from '../compaction/limits';
import type { RuntimeBotDocument } from '../types';

const text = botText('en');
const calibration: TextTokenCalibration = { tokensPerCharacter: 0.25, sampleCount: 1 };
const settings = { text, model: 'meta/muse-ember-1.1', baseUrl: 'https://openrouter.ai/api/v1', toolCalls: 'at_will' as const, compactionMode: 'structured_output' as const };
type SelectionSettings = typeof settings;

function fixture(): RuntimeBotDocument {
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

function runtime(storage: RuntimeTestStorage) {
	return Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage },
		textTokenCalibration: () => calibration,
	});
}

describe('filtered compaction selection', () => {
	it('reads writers once for a selection over 300 candidate groups', () => {
		const storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		try {
			const store = new RuntimeMessageStore(storage);
			for (let index = 0; index < 300; index++) {
				store.appendLoopMessage(testResultContext, 'run', { role: 'user', content: `Remember item ${index}.` }, 'input');
			}
			const queries: string[] = [];
			const exec = storage.sql.exec.bind(storage.sql);
			vi.spyOn(storage.sql, 'exec').mockImplementation(((query: string, ...bindings: unknown[]) => {
				queries.push(query);
				return exec(query, ...bindings);
			}) as typeof storage.sql.exec);
			const runtime = runtimeForSelection(storage);

			const selection = runtime.compactionRowSelectionForEstimatedBudget(testResultContext, fixture(), settings, runtime.activeProviderHistoryLoopMessageRows(), [], 'structured_output', contextWindowTokensMin);

			expect(selection.rows.length).toBeGreaterThan(100);
			expect(queries.filter(query => query.includes('json_extract(a.attribution_json'))).toHaveLength(1);
		} finally { storage.database.close(); }
	});

	it('estimates and selects from filtered history when a foreign encrypted detail is large', () => {
		const storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		try {
			const store = new RuntimeMessageStore(storage);
			const log = new AgentLogStore(storage);
			const requestId = log.begin({ runId: 'run', eventSeq: 1, purpose: 'loop' });
			const attempt = log.startAttempt(requestId, '{}');
			log.recordAttribution(attempt, {
				model: 'meta/muse-spark-1.2', parameters: {},
				source: { botId: 'participant', worldHandle: 'home', botHandle: 'participant', runId: 'run', requestSeq: 1 },
			});
			store.appendLoopMessage(testResultContext, 'run', { role: 'user', content: 'Before.' }, 'input');
			const foreign = store.appendLoopMessage(testResultContext, 'run', {
				role: 'assistant', content: 'Foreign response.',
				reasoning_details: [{ type: 'reasoning.encrypted', data: 'x'.repeat(80_000), format: 'meta-responses-v1', index: 0 }],
			}, 'provider_response', 'complete', { streamSeq: 1 });
			store.appendLoopMessage(testResultContext, 'run', { role: 'user', content: 'After.' }, 'input');
			const runtime = runtimeForSelection(storage);
			const rows = runtime.activeProviderHistoryLoopMessageRows();

			const history = runtime.filteredProviderHistoryRowsForSelection(testResultContext, rows, settings, calibration);
			const largeEstimate = history.estimates.find(item => item.row.seq === foreign.seq)!;
			const rawEstimate = estimateChatMessageTokens(JSON.parse(store.loopMessageRow(foreign.seq)!.message_json), calibration);
			expect(largeEstimate.contextTokens).toBe(estimateChatMessageTokens({ role: 'assistant', content: 'Foreign response.' }, calibration));
			expect(rawEstimate).toBeGreaterThan(largeEstimate.contextTokens + 10_000);
			const selection = runtime.compactionRowSelectionForEstimatedBudget(testResultContext, fixture(), settings, rows, [], 'structured_output', contextWindowTokensMin);
			expect(selection.rows.map(row => row.seq)).toEqual(rows.map(row => row.seq));
		} finally { storage.database.close(); }
	});
});

function runtimeForSelection(storage: RuntimeTestStorage) {
	return runtime(storage) as unknown as {
		activeProviderHistoryLoopMessageRows(): import('../types').LoopMessageRow[];
		filteredProviderHistoryRowsForSelection(context: typeof testResultContext, rows: import('../types').LoopMessageRow[], settings: SelectionSettings, calibration: TextTokenCalibration): {
			estimates: Array<{ row: import('../types').LoopMessageRow; contextTokens: number }>;
		};
		compactionRowSelectionForEstimatedBudget(context: typeof testResultContext, bot: RuntimeBotDocument, settings: SelectionSettings, rows: import('../types').LoopMessageRow[], tools: [], mode: 'structured_output', contextWindow: number): {
			rows: import('../types').LoopMessageRow[];
		};
	};
}
