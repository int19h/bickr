import { expect, it, vi } from 'vitest';
import { contextWindowTokensMin, localizedText } from '@bickr/shared/model';
import { defaultTickSettings } from '@bickr/shared/repository';
import { parseLanguageTag } from '@bickr/shared/validation';
import { BotRuntime, runtimeSchema } from './bot-runtime';
import { RuntimeMessageStore } from './message-store';
import { AgentLogStore } from './agent-log-store';
import { createRuntimeTestStorage } from './sqlite-test-helper';
import { testResultContext } from './result-render-context.test-support';
import { botText } from '../localization';
import type { ChatMessage, RuntimeBotDocument } from '../types';

const text = botText('en');
const settings = { text, model: 'meta/muse-ember-1.1', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'fixture', toolCalls: 'at_will' as const, compactionMode: 'structured_output' as const };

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

function hidden(store: RuntimeMessageStore, log: AgentLogStore): void {
	const requestId = log.begin({ runId: 'run', eventSeq: 1, purpose: 'loop' });
	const attempt = log.startAttempt(requestId, '{}');
	log.recordAttribution(attempt, {
		model: 'meta/muse-spark-1.3-contributor', parameters: {},
		source: { botId: 'participant', worldHandle: 'home', botHandle: 'participant', runId: 'run', requestSeq: 1 },
	});
	store.appendLoopMessage(testResultContext, 'run', {
		role: 'assistant', content: null,
		reasoning_details: [{ type: 'reasoning.encrypted', data: 'x'.repeat(24_000), format: 'meta-responses-v1', index: 0 }],
	}, 'provider_response', 'interrupted', { streamSeq: 1 });
}

async function runDeletionCase(betweenBatchAndFirstPlan: boolean): Promise<void> {
	const storage = createRuntimeTestStorage();
	storage.database.exec(runtimeSchema);
	try {
		const store = new RuntimeMessageStore(storage);
		store.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: `Visible: ${'x'.repeat(5_000)}` }, 'provider_response');
		hidden(store, new AgentLogStore(storage));
		const requests: ChatMessage[][] = [];
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, liveness: { progress: vi.fn(), stream: vi.fn() },
			renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(),
			textTokenCalibration: () => ({ tokensPerCharacter: 0.25, sampleCount: 1 }),
			callProviderForCompaction: async (_settings: unknown, messages: ChatMessage[]) => {
				requests.push(messages);
				const visible = store.activeLoopMessageRows().find(row => JSON.parse(row.message_json).content?.startsWith('Visible'));
				if (visible) store.softDeleteLoopMessage(visible.seq);
				return { content: 'Unsupported summary.', compactionReasoning: { selection: { kind: 'none' } } };
			},
		});
		if (betweenBatchAndFirstPlan) {
			const firstPlan = runtime.compactLoopMessageRows.bind(runtime);
			runtime.compactLoopMessageRows = async (...args: unknown[]) => {
				const visible = store.activeLoopMessageRows().find(row => JSON.parse(row.message_json).content?.startsWith('Visible'));
				if (visible) store.softDeleteLoopMessage(visible.seq);
				return firstPlan(...args);
			};
			const retired = await runtime.compactLoopMessageRowsInBatches(testResultContext, bot(), settings, 'run', new AbortController().signal, store.activeLoopMessageRows(), 'manual', {});
			expect(retired).toEqual([]);
		} else {
			await runtime.compactLoopMessageRows(testResultContext, bot(), settings, 'run', new AbortController().signal, store.activeLoopMessageRows(), 'auto', {});
		}
		expect(requests).toHaveLength(betweenBatchAndFirstPlan ? 0 : 1);
		const active = store.activeLoopMessageRows();
		expect(active).toHaveLength(1);
		expect(active[0]!.origin).toBe('provider_response');
		expect(active[0]!.message_json).toContain('reasoning.encrypted');
		const session = new AgentLogStore(storage).session(storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions').one().id);
		expect(session.outcome.kind).toBe('skipped');
	} finally { storage.database.close(); }
}

it('discards a successful response when deletion during the provider call leaves only a removed turn on the replan', async () => {
	await runDeletionCase(false);
});

it('discards a successful response when deletion between batch selection and the first plan leaves only a removed turn', async () => {
	await runDeletionCase(true);
});
