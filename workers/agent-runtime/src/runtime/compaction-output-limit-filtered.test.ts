import { expect, it, vi } from 'vitest';
import { contextWindowTokensMin, localizedText } from '@bickr/shared/model';
import { defaultTickSettings } from '@bickr/shared/repository';
import { parseLanguageTag } from '@bickr/shared/validation';
import { BotRuntime, runtimeSchema } from './bot-runtime';
import { RuntimeMessageStore } from './message-store';
import { AgentLogStore } from './agent-log-store';
import { ProviderCompactionOutputLimitError } from '../errors';
import { createRuntimeTestStorage } from './sqlite-test-helper';
import { testResultContext } from './result-render-context.test-support';
import { botText } from '../localization';
import { estimateChatMessagesTokens, type TextTokenCalibration } from '../compaction/limits';
import type { ChatMessage, RuntimeBotDocument } from '../types';

const text = botText('en');
const calibration: TextTokenCalibration = { tokensPerCharacter: 0.25, sampleCount: 1 };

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

async function retryWithDiscardedLength(discardedLength: number): Promise<{ messages: ChatMessage[]; visibleTokens: number }> {
	const storage = createRuntimeTestStorage();
	storage.database.exec(runtimeSchema);
	try {
		const store = new RuntimeMessageStore(storage);
		const log = new AgentLogStore(storage);
		const requestId = log.begin({ runId: 'run', eventSeq: 1, purpose: 'loop' });
		const attempt = log.startAttempt(requestId, '{}');
		log.recordAttribution(attempt, {
			model: 'meta/muse-spark-1.3-contributor', parameters: {},
			source: { botId: 'participant', worldHandle: 'home', botHandle: 'participant', runId: 'run', requestSeq: 1 },
		});
		store.appendLoopMessage(testResultContext, 'run', { role: 'user', content: 'Ready.' }, 'input');
		store.appendLoopMessage(testResultContext, 'run', {
			role: 'assistant', content: 'OK.',
			reasoning_details: [{ type: 'reasoning.encrypted', data: 'x'.repeat(discardedLength), format: 'meta-responses-v1', index: 0 }],
		}, 'provider_response', 'complete', { streamSeq: 1 });
		for (let index = 1; index <= 3; index++) {
			store.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: `Large turn ${index}: ${'x'.repeat(5_000)}` }, 'provider_response');
		}
		const retryMessages: ChatMessage[][] = [];
		const callProviderForCompaction = vi.fn(async (_settings: unknown, messages: ChatMessage[]) => {
			if (callProviderForCompaction.mock.calls.length === 1) throw new ProviderCompactionOutputLimitError('{}', 'length', 'max_output_tokens');
			retryMessages.push(messages);
			return { content: 'Short summary.', compactionReasoning: { selection: { kind: 'none' } } };
		});
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, liveness: { progress: vi.fn(), stream: vi.fn() }, renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(),
			textTokenCalibration: () => calibration, callProviderForCompaction,
		});
		const settings = { text, model: 'meta/muse-ember-1.1', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'fixture', toolCalls: 'at_will' as const, compactionMode: 'structured_output' as const };
		await runtime.compactLoopMessageRows(testResultContext, fixture(), settings, 'run', new AbortController().signal, store.activeLoopMessageRows(), 'auto', {});
		expect(callProviderForCompaction).toHaveBeenCalledTimes(2);
		expect(retryMessages).toHaveLength(1);
		const messages = retryMessages[0]!;
		const visible = messages.filter(message => message.role !== 'system' && !String(message.content).startsWith('META:'));
		return { messages: visible, visibleTokens: estimateChatMessagesTokens(visible, calibration) };
	} finally { storage.database.close(); }
}

it('selects the same minimum-weight retry rows regardless of discarded detail size', async () => {
	const small = await retryWithDiscardedLength(100);
	const large = await retryWithDiscardedLength(24_000);
	expect(large.messages).toEqual(small.messages);
	expect(large.messages.map(message => message.content)).toEqual([
		'Ready.',
		'OK.',
		`Large turn 1: ${'x'.repeat(5_000)}`,
	]);
	expect(small.visibleTokens).toBeGreaterThanOrEqual(1_000);
	expect(large.visibleTokens).toBeGreaterThanOrEqual(1_000);
});
