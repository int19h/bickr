import { describe, expect, it } from 'vitest';
import { botText } from '../localization';
import { providerCompactionResponseFormat, providerCompactionToolsForMode } from './engine';
import {
	estimateChatMessagesTokens,
	estimateTextTokensWithCalibration,
	providerCompactionLargerCompletionTokens,
} from './limits';
import type { ChatMessage } from '../types';

const text = botText('en');
const calibration = { tokensPerCharacter: 0.44, sampleCount: 1 };
const messages: ChatMessage[] = [
	{ role: 'system', content: 'Write a summary.' },
	{ role: 'user', content: 'Continue.' },
	{ role: 'assistant', content: 'Retained history. '.repeat(50) },
];
const tools = providerCompactionToolsForMode(text, { minLength: 1, maxLength: 4_000 }, [], 'tool_call');
const schema = providerCompactionResponseFormat(text, 4_000, 'structured_output');
const estimate = (value: unknown) => estimateTextTokensWithCalibration(JSON.stringify(value), calibration);
const inputAndMargin = estimateChatMessagesTokens(messages, calibration) + 512;

describe('larger compaction completion budget', () => {
	it('rounds down half the configured window when the model has enough room', () => {
		expect(providerCompactionLargerCompletionTokens(40_001, 1_000_000, messages, [], calibration)).toBe(20_000);
	});

	it('counts complete messages, tool definitions and schema against a small context', () => {
		const context = 8_192;
		expect(providerCompactionLargerCompletionTokens(40_000, context, messages, tools, calibration, schema))
			.toBe(context - inputAndMargin - estimate(tools) - estimate(schema));
	});

	it('uses the configured window as the only context bound for unknown models', () => {
		const room = 92;
		const window = inputAndMargin + estimate([]) + estimate({}) + room;
		expect(providerCompactionLargerCompletionTokens(window, undefined, messages, [], calibration)).toBe(room);
	});

	it.each([1, 0, -1])('cannot raise a one-token limit with %s tokens left', room => {
		const context = inputAndMargin + estimate([]) + estimate({}) + room;
		expect(providerCompactionLargerCompletionTokens(40_000, context, messages, [], calibration)).toBe(1);
	});
});
