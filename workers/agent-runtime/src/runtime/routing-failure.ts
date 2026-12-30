import type { RoutingConfigurationFailure, RoutingFailureKey, RuntimeErrorCause } from '@bickr/shared/runtime-errors';

function providerSet(providers: string[]): string[] {
	return [...new Set(providers)].sort();
}

export function routingConfigurationFailure(cause: RuntimeErrorCause | string): RoutingConfigurationFailure | undefined {
	if (typeof cause === 'string' || (cause.kind === 'provider_compaction_request' && cause.fallback === 'failed')) return;
	if (cause.kind === 'provider_loop_request' || cause.kind === 'provider_compaction_request') {
		return routingConfigurationFailure(cause.cause);
	}
	if (cause.kind !== 'provider_request' || !cause.providerError || !cause.routingAttempt) return;
	const { providerError, routingAttempt } = cause;
	if (cause.status !== 404 && providerError.status !== 404) return;
	const step = providerError.routingStep?.kind;
	if (step !== 'allowed_providers' && step !== 'ignored_providers' && step !== 'tool_compatibility') return;
	if ((step === 'ignored_providers' || step === 'tool_compatibility') && routingAttempt.retry.kind === 'retry_added') return;
	const requestedModel = routingAttempt.requestedModel;
	const only = providerSet(routingAttempt.ownerOnly);
	const key: RoutingFailureKey = step === 'allowed_providers'
		? { requestedModel, only, step }
		: { requestedModel, only, step, ignore: providerSet(routingAttempt.ownerIgnore) };
	return {
		key,
		retry: routingAttempt.retry,
		...(providerError.requestedProviders ? { requestedProviders: providerError.requestedProviders } : {}),
		...(providerError.availableProviders ? { availableProviders: providerError.availableProviders } : {}),
	};
}
