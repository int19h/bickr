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
			message: 'No available provider of google/lyria-4 supports tools. A participant needs tools for its visits. Choose another model or change the provider routing.',
		});
	});
});
