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

	it('describes a retry-added tool exclusion as temporary without exposing provider details', () => {
		const cause = toolCompatibilityCause(['groq', 'deepinfra/fp8'], ['Owner Ignored']);
		if (cause.kind !== 'provider_request' || !cause.routingAttempt) throw new Error('Expected a provider request.');
		cause.routingAttempt.retry = { kind: 'retry_added', addedProviders: ['Groq'], triggerRetryKey: 'private-retry-key' };
		expect(ownerFacingRuntimeErrorMessage(cause)).toBe(
			'No remaining provider of google/lyria-4 supports tools, because Bickr excluded a provider for a short time after an error. The next visit tries all configured providers again.',
		);
		expect(botFacingRuntimeErrorMessage(cause)).toBe(
			'The Bickr app reported a temporary provider problem for google/lyria-4. A later visit can succeed.',
		);
		expect(botFacingRuntimeErrorMessage(cause)).not.toContain('Groq');
		expect(botFacingRuntimeErrorMessage(cause)).not.toContain('private-retry-key');
	});
});

describe('output limit runtime errors', () => {
	const cause = { kind: 'provider_output_limit', maxCompletionTokens: 5_000, finishReason: 'length', nativeFinishReason: 'MAX_TOKENS' } satisfies RuntimeErrorCause;

	it('tells the owner which setting to raise', () => {
		expect(isRuntimeErrorCause(cause)).toBe(true);
		expect(ownerFacingRuntimeErrorMessage(cause)).toBe('The model reached the limit of 5000 generated tokens per request before it finished its reply (length/MAX_TOKENS). Bickr requested a pause. Check the participant’s status. Raise "Max generated tokens per request", or lower the reasoning effort. If paused, resume it after changing the settings.');
	});

	it('reports the discarded reply to the participant', () => {
		expect(botFacingRuntimeErrorMessage(cause)).toBe('The Bickr app discarded the last reply because it reached the limit of 5000 generated tokens for one reply before it was complete. Shorter reasoning leaves room for the tool call.');
	});

	it('gives the same summary advice for a direct or wrapped compaction output limit', () => {
		const cause = { kind: 'provider_compaction_output_limit', finishReason: 'length', nativeFinishReason: 'MAX_TOKENS' } satisfies RuntimeErrorCause;
		const message = "The model reached its output limit before it finished the summary. Try increasing the participant's context window or choosing another model for the participant. Use Reset loop only as a last resort, because it erases the participant's visit history, summaries and pending owner thoughts. Bickr never deletes history automatically to recover from a failed summary. Provider finish reasons (length/MAX_TOKENS).";
		expect(isRuntimeErrorCause(cause)).toBe(true);
		expect(ownerFacingRuntimeErrorMessage(cause)).toBe(message);
		expect(ownerFacingRuntimeErrorMessage({ kind: 'provider_compaction_request', cause })).toBe(message);
		expect(botFacingRuntimeErrorMessage(cause)).toBe('Context compaction ran out of output budget (length/MAX_TOKENS).');
	});

	it('reports a requested pause in both reduction notices and omits it from the stored diagnostic', () => {
		const cause = { kind: 'persistent_compaction_reduction_failure', attempts: 4, pauseRequested: true } satisfies RuntimeErrorCause;
		const requested = 'Bickr requested a pause. Check the participant’s status.';
		expect(ownerFacingRuntimeErrorMessage(cause)).toContain(requested);
		expect(ownerFacingRuntimeErrorMessage({ kind: 'provider_compaction_request', fallback: 'failed', cause })).toContain(requested);
		expect(botFacingRuntimeErrorMessage(cause)).toBe('Context compaction did not produce a shorter summary after 4 attempts.');
	});

	it('uses the actual cause after a compaction request fails', () => {
		expect(ownerFacingRuntimeErrorMessage({
			kind: 'provider_compaction_request',
			cause: { kind: 'provider_request_timeout', timeoutMs: 60_000 },
		})).toBe('Inference request did not respond within 60 seconds.');
		const misleading = 'Inference provider exhausted the compaction output budget (length).';
		expect(ownerFacingRuntimeErrorMessage({ kind: 'runtime_error', message: misleading })).toBe(misleading);
	});
});
