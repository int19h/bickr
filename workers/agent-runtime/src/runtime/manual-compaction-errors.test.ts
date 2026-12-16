import { describe, expect, it } from 'vitest';
import { ProviderCompactionRequestError, ProviderRequestError, type CompactionReasoningDiagnostic } from '../errors';
import { manualCompactionError } from './manual-compaction-errors';

const diagnostic: CompactionReasoningDiagnostic = {
	decision: { kind: 'baseline', selection: { kind: 'model_default' } },
	selection: { kind: 'model_default' },
	provenance: {
		configuration: null, modelDefault: { kind: 'absent' }, safetyFloor: { kind: 'model_default' },
		learnedFloor: null, baselineSelection: { kind: 'model_default' }, support: 'unknown', policySource: 'custom_provider',
	},
};

describe('manual compaction tool compatibility errors', () => {
	it('returns the structured owner message instead of a generic HTTP failure', () => {
		const error = new ProviderRequestError(404, 'google/lyria-4', 'https://provider.test', 'Provider prose', {
			providerError: {
				kind: 'provider_error', status: 404,
				routingStep: { kind: 'tool_compatibility', value: 'Filter by Tool Compatibility' },
			},
		});
		error.routingAttempt = {
			requestedModel: 'google/lyria-4', ownerOnly: [], ownerIgnore: [], retry: { kind: 'owner' },
		};
		const wrapped = new ProviderCompactionRequestError(error, '{}', diagnostic);
		expect(manualCompactionError(wrapped)).toMatchObject({
			status: 502,
			message: 'No available provider of google/lyria-4 supports tools. A participant needs tools for its visits. Choose another model.',
		});
	});

	it('reports a retry-added exclusion as temporary', () => {
		const error = new ProviderRequestError(404, 'meta-llama/llama-3.1-8b-instruct', 'https://provider.test', 'Provider prose', {
			providerError: {
				kind: 'provider_error', status: 404,
				routingStep: { kind: 'tool_compatibility', value: 'Filter by Tool Compatibility' },
			},
		});
		error.routingAttempt = {
			requestedModel: 'meta-llama/llama-3.1-8b-instruct', ownerOnly: ['groq', 'deepinfra/fp8'], ownerIgnore: [],
			retry: { kind: 'retry_added', addedProviders: ['Groq'], triggerRetryKey: 'private-retry-key' },
		};
		const wrapped = new ProviderCompactionRequestError(error, '{}', diagnostic);
		expect(manualCompactionError(wrapped)).toMatchObject({
			status: 502,
			message: 'No remaining provider of meta-llama/llama-3.1-8b-instruct supports tools, because Bickr excluded a provider for a short time after an error. The next visit tries all configured providers again.',
		});
	});
});
