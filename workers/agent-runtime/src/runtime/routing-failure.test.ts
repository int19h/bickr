import { describe, expect, it } from 'vitest';
import type { RuntimeErrorCause } from '@bickr/shared/runtime-errors';
import { routingConfigurationFailure } from './routing-failure';

function cause(retry: 'owner' | 'retry_added' = 'owner'): Extract<RuntimeErrorCause, { kind: 'provider_compaction_request' }> {
	return {
		kind: 'provider_compaction_request',
		cause: {
			kind: 'provider_request', status: 404,
			providerError: {
				kind: 'provider_error', status: 404,
				routingStep: { kind: 'tool_compatibility', value: 'Filter by Tool Compatibility' },
			},
			routingAttempt: {
				requestedModel: 'google/lyria-4',
				ownerOnly: ['google-vertex/global', 'google-ai-studio', 'google-ai-studio'],
				ownerIgnore: ['other-provider', 'another-provider'],
				retry: retry === 'owner'
					? { kind: 'owner' }
					: { kind: 'retry_added', addedProviders: ['rate-limited-provider'], triggerRetryKey: '429' },
			},
		},
	};
}

describe('tool compatibility routing failures', () => {
	it('keys the persistent failure by the requested model and both owner provider sets', () => {
		expect(routingConfigurationFailure(cause())).toMatchObject({
			key: {
				requestedModel: 'google/lyria-4', step: 'tool_compatibility',
				only: ['google-ai-studio', 'google-vertex/global'],
				ignore: ['another-provider', 'other-provider'],
			},
			retry: { kind: 'owner' },
		});
	});

	it('preserves the normal model routing failure after a failed fallback', () => {
		expect(routingConfigurationFailure({ ...cause(), fallback: 'failed' })).toEqual(routingConfigurationFailure(cause()));
	});

	it('does not attribute a retry-added ignored provider to the owner configuration', () => {
		expect(routingConfigurationFailure(cause('retry_added'))).toBeUndefined();
	});
});
