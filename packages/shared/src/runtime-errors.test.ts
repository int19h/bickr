import { describe, expect, it } from 'vitest';
import { botFacingRuntimeErrorMessage, isRuntimeErrorCause, ownerFacingRuntimeErrorMessage, type RuntimeErrorCause } from './runtime-errors';

function toolCompatibilityCause(ownerOnly: string[] = [], ownerIgnore: string[] = []): RuntimeErrorCause {
	return {
		kind: 'provider_request', status: 404, body: '{"error":{"message":"Provider prose must not appear."}}',
		providerError: {
			kind: 'provider_error', status: 404, message: 'Provider prose must not appear.',
			routingStep: { kind: 'tool_compatibility', value: 'Filter by Tool Compatibility' },
		},
		routingAttempt: {
			requestedModel: 'google/lyria-4', ownerOnly, ownerIgnore,
			retry: { kind: 'owner' },
		},
	};
}

describe('tool compatibility runtime errors', () => {
	it('tells the owner how to fix an unrestricted model', () => {
		const cause = toolCompatibilityCause();
		const message = 'No available provider of google/lyria-4 supports tools. A participant needs tools for its visits. Choose another model.';
		expect(ownerFacingRuntimeErrorMessage(cause)).toBe(message);
		expect(ownerFacingRuntimeErrorMessage({ kind: 'provider_compaction_request', cause })).toBe(message);
		expect(ownerFacingRuntimeErrorMessage({ kind: 'provider_loop_request', attempts: 1, cause })).toBe(message);
		expect(botFacingRuntimeErrorMessage(cause)).toBe(
			"The Bickr app reported that no available provider of google/lyria-4 supports the tools this participant needs. Visits cannot succeed until this participant's model configuration changes.",
		);
	});

	it('names the owner provider restriction without exposing it to the participant', () => {
		const cause = toolCompatibilityCause(['google-ai-studio'], ['other-provider']);
		expect(ownerFacingRuntimeErrorMessage(cause)).toBe(
			'No available provider of google/lyria-4 supports tools. A participant needs tools for its visits. The configured provider restriction can be the cause; choose another model or change the provider routing.',
		);
		expect(botFacingRuntimeErrorMessage(cause)).toBe(
			"The Bickr app reported that no available provider of google/lyria-4 supports the tools this participant needs. Visits cannot succeed until this participant's model configuration changes.",
		);
		expect(botFacingRuntimeErrorMessage(cause)).not.toContain('other-provider');
		expect(botFacingRuntimeErrorMessage(cause)).not.toContain('owner');
	});
});

describe('output limit runtime errors', () => {
	const cause = { kind: 'provider_output_limit', maxCompletionTokens: 5_000, finishReason: 'length', nativeFinishReason: 'MAX_TOKENS' } satisfies RuntimeErrorCause;

	it('tells the owner which setting to raise', () => {
		expect(isRuntimeErrorCause(cause)).toBe(true);
		expect(ownerFacingRuntimeErrorMessage(cause)).toBe('The model reached the limit of 5000 generated tokens per request before it finished its reply (length/MAX_TOKENS). The Bickr app paused this participant. Raise "Max generated tokens per request", or lower the reasoning effort, and then resume it.');
	});

	it('reports the discarded reply to the participant', () => {
		expect(botFacingRuntimeErrorMessage(cause)).toBe('The Bickr app discarded the last reply because it reached the limit of 5000 generated tokens for one reply before it was complete. Shorter reasoning leaves room for the tool call.');
	});
});
