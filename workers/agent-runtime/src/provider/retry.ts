import type { JsonObject } from '@bickr/shared/model';
import type { ProviderErrorCause } from '@bickr/shared/runtime-errors';
import { providerMaxAttempts, providerRetryBaseDelayMs } from '../constants';
import {
	ProviderRequestError,
	ProviderRequestTimeoutError,
	ProviderResponseBodyTimeoutError,
	ProviderStreamIdleTimeoutError,
} from '../errors';

type ProviderTimeout = ProviderRequestTimeoutError | ProviderResponseBodyTimeoutError | ProviderStreamIdleTimeoutError;
type RoutingError = ProviderRequestError & {
	providerError: ProviderErrorCause & { routingStep: NonNullable<ProviderErrorCause['routingStep']> };
};
type ProviderRetryClass =
	| { kind: 'stop' }
	| { kind: 'routing'; error: RoutingError }
	| { kind: 'timeout'; error: ProviderTimeout }
	| { kind: 'retry'; error: ProviderRequestError }
	| { kind: 'ignore'; error: ProviderRequestError; providerName: string };

function isRetryableProviderStatus(status: number): boolean {
	return (
		status === 408 ||
		status === 409 ||
		status === 425 ||
		status === 429 ||
		status === 500 ||
		status === 502 ||
		status === 503 ||
		status === 504 ||
		status === 529
	);
}

export function providerRouting404(error: unknown): error is RoutingError {
	return error instanceof ProviderRequestError && Boolean(error.providerError?.routingStep) &&
		(error.status === 404 || error.providerError?.status === 404);
}

function classifyProviderRetry(error: unknown): ProviderRetryClass {
	if (
		error instanceof ProviderRequestTimeoutError ||
		error instanceof ProviderResponseBodyTimeoutError ||
		error instanceof ProviderStreamIdleTimeoutError
	) {
		return { kind: 'timeout', error };
	}
	if (!(error instanceof ProviderRequestError)) return { kind: 'stop' };
	if (providerRouting404(error)) return { kind: 'routing', error };
	const providerName = error.providerError?.providerName;
	if (providerName && (error.status === 429 || error.providerError?.status === 429)) {
		return { kind: 'ignore', error, providerName };
	}
	return isRetryableProviderStatus(error.status) ? { kind: 'retry', error } : { kind: 'stop' };
}

function requestRetryKey(error: ProviderRequestError): string {
	const { transportStatus, providerError, status, retryBody } = error;
	const providerStatus = providerError?.status ?? status;
	const { errorType, providerName, providerErrorCode } = providerError ?? {};
	return errorType || providerName || providerErrorCode
		? JSON.stringify(['provider_error', { transportStatus, providerStatus, errorType: errorType ?? null, providerName: providerName ?? null, providerErrorCode: providerErrorCode ?? null }])
		: JSON.stringify(['provider_body', { transportStatus, providerStatus, body: retryBody }]);
}

function retryKeyForClass(action: ProviderRetryClass): string | null {
	switch (action.kind) {
		case 'timeout': return JSON.stringify([action.error.kind, action.error.timeoutMs]);
		case 'ignore':
		case 'retry': return requestRetryKey(action.error);
		case 'routing':
		case 'stop': return null;
	}
}

export function providerRetryKey(error: unknown): string | null {
	return retryKeyForClass(classifyProviderRetry(error));
}

function providerRetryReason(error: unknown): string {
	if (error instanceof ProviderRequestError) return `${error.status}:${error.body}`;
	return error instanceof Error ? error.message : 'Provider request failed.';
}

export function providerRetryDelayMsForAttempt(attempt: number): number {
	return jitteredDelay(providerRetryBaseDelayMs * 3 ** Math.max(0, attempt - 2));
}

function providerRoutingWithIgnoredProvider(
	providerRouting: JsonObject | undefined,
	providerName: string,
): { providerRouting: JsonObject; changed: boolean } {
	const trimmedProviderName = providerName.trim();
	const existingIgnore = Array.isArray(providerRouting?.ignore)
		? providerRouting.ignore.filter((value): value is string => typeof value === 'string').filter((value) => value.trim().length > 0)
		: [];
	const existingNames = new Set(existingIgnore.map((value) => value.trim().toLowerCase()));
	if (existingNames.has(trimmedProviderName.toLowerCase())) {
		return {
			providerRouting: { ...(providerRouting ?? {}), ignore: existingIgnore },
			changed: false,
		};
	}
	return {
		providerRouting: { ...(providerRouting ?? {}), ignore: [...existingIgnore, trimmedProviderName] },
		changed: true,
	};
}

export type ProviderRetryInstruction = {
	previousRetryKey: string | null;
	delayMs: number;
	reason: string;
};

type AddedIgnore = { addedProviders: string[]; triggerRetryKey: string };
type RoutingState =
	| { kind: 'owner' }
	| ({ kind: 'retry_added'; providerRouting: JsonObject } & AddedIgnore)
	| ({ kind: 'restored' } & AddedIgnore);

function providerList(value: unknown): string[] {
	if (typeof value === 'string') return [value];
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** Routing belongs to the logical request. Each schema attempt or loop replay
 * supplies its own transport counter and previous ordinary retry key. */
export class ProviderRoutingRetry {
	private readonly ownerRouting: JsonObject | undefined;
	private routing: RoutingState = { kind: 'owner' };
	constructor(ownerRouting: JsonObject | undefined) {
		this.ownerRouting = ownerRouting;
	}

	settings<T extends { providerRouting?: JsonObject }>(settings: T): T {
		return this.routing.kind === 'retry_added' ? { ...settings, providerRouting: this.routing.providerRouting } : settings;
	}

	beginLoopReplay(): void {
		// A malformed-output replay starts with owner routing. Any lock from a
		// restored request still applies to this logical request.
		if (this.routing.kind === 'retry_added') this.routing = { kind: 'owner' };
	}

	recordFailure(error: unknown, requestedModel: string): void {
		if (!providerRouting404(error)) return;
		const routing = this.routing;
		error.routingAttempt = {
			requestedModel,
			ownerOnly: providerList(this.ownerRouting?.only),
			ownerIgnore: providerList(this.ownerRouting?.ignore),
			retry: routing.kind === 'owner' ? { kind: 'owner' } : {
				kind: routing.kind,
				addedProviders: routing.addedProviders,
				triggerRetryKey: routing.triggerRetryKey,
			},
		};
	}

	retry(error: unknown, attempt: number, previousRetryKey: string | null): ProviderRetryInstruction | undefined {
		if (attempt >= providerMaxAttempts) return;
		const routing = this.routing;
		const action = classifyProviderRetry(error);
		if (action.kind === 'routing') {
			const step = action.error.providerError.routingStep.kind;
			if (routing.kind !== 'retry_added' || (step !== 'ignored_providers' && step !== 'tool_compatibility')) return;
			this.routing = { kind: 'restored', addedProviders: routing.addedProviders, triggerRetryKey: routing.triggerRetryKey };
			return {
				previousRetryKey: routing.triggerRetryKey,
				delayMs: providerRetryDelayMsForAttempt(attempt + 1),
				reason: step === 'tool_compatibility'
					? 'Restoring owner routing after retry-added provider ignores left no tool-compatible providers.'
					: 'Restoring owner routing after retry-added provider ignores excluded every provider.',
			};
		}
		if (action.kind === 'ignore' && routing.kind !== 'restored') {
			const { providerRouting, changed } = providerRoutingWithIgnoredProvider(
				routing.kind === 'retry_added' ? routing.providerRouting : this.ownerRouting, action.providerName,
			);
			if (!changed) return;
			this.routing = {
				kind: 'retry_added',
				providerRouting,
				addedProviders: [...(routing.kind === 'retry_added' ? routing.addedProviders : []), action.providerName],
				triggerRetryKey: requestRetryKey(action.error),
			};
			return { previousRetryKey: null, delayMs: 0, reason: `${providerRetryReason(error)}; ignoring upstream provider ${action.providerName}` };
		}
		const key = retryKeyForClass(action);
		if (!key || (previousRetryKey !== null && previousRetryKey !== key)) return;
		return { previousRetryKey: key, delayMs: providerRetryDelayMsForAttempt(attempt + 1), reason: providerRetryReason(error) };
	}
}

function jitteredDelay(baseMs: number): number {
	const factor = 1 + (Math.random() * 2 - 1) / 3;
	return Math.max(0, Math.round(baseMs * factor));
}
