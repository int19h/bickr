import { ProviderTransportError } from '@bickr/shared/provider-transport';
import {
	CompactionReasoningRefusalError, ProviderCompactionOutputLimitError, ProviderCompactionRequestError,
	ProviderEmptyResponseError, ProviderRequestError, ProviderRequestTimeoutError, ProviderResponseBodyTimeoutError,
	ProviderStructuredOutputValidationError, ResponseBodySizeLimitError, PersistentCompactionReductionFailureError,
} from '../errors';
import type { BotText } from '../localization';
import type { ChatMessage } from '../types';

export function compactionFailureClass(error: unknown): 'summary' | 'provider' | 'access' | 'endpoint' | 'other' {
	const cause = error instanceof ProviderCompactionRequestError ? error.originalError : error;
	if (cause instanceof ProviderRequestError) {
		const accessTypes = ['authentication', 'authentication_error', 'invalid_api_key', 'permission_denied', 'permission_error',
			'payment_required', 'billing_error', 'insufficient_quota'];
		const accessDenied = [cause.status, cause.transportStatus, cause.providerError?.status].some(status => status === 401 || status === 402 || status === 403) ||
			[cause.providerError?.errorType, cause.providerError?.providerErrorCode,
				cause.compactionNativeAccessFields?.type, cause.compactionNativeAccessFields?.code].some(code => typeof code === 'string' && accessTypes.includes(code));
		return accessDenied ? 'access' : 'provider';
	}
	if (cause instanceof ProviderTransportError) return cause.kind === 'connection' || cause.kind === 'redirect' ? 'provider' : 'endpoint';
	if (cause instanceof ProviderRequestTimeoutError || cause instanceof ProviderResponseBodyTimeoutError) return 'provider';
	return cause instanceof CompactionReasoningRefusalError || cause instanceof ProviderCompactionOutputLimitError ||
		cause instanceof ProviderEmptyResponseError || cause instanceof ProviderStructuredOutputValidationError ||
		cause instanceof ResponseBodySizeLimitError || cause instanceof PersistentCompactionReductionFailureError ? 'summary' : 'other';
}

function quotedValue(value: string): unknown {
	try { return JSON.parse(value); } catch { return value; }
}

/** Rendered tool results already have the participant projection. Keep only their text and the matching call. */
export function quotedCompactionHistory(text: BotText, groups: readonly ChatMessage[][]): ChatMessage[] {
	return groups.flatMap(group => {
		const actions = [];
		const narration: ChatMessage[] = [];
		const results = new Map(group.flatMap(message => message.role === 'tool' && message.tool_call_id
			? [[message.tool_call_id, message.content] as const] : []));
		for (const message of group) {
			if (message.role !== 'assistant' && message.role !== 'user') continue;
			if (typeof message.content === 'string' && message.content) narration.push({ role: message.role, content: message.content });
			for (const call of message.tool_calls ?? []) {
				const result = results.get(call.id);
				if (typeof result !== 'string') continue;
				actions.push({ tool: call.function.name, arguments: quotedValue(call.function.arguments), result: quotedValue(result) });
			}
		}
		if (actions.length) narration.push({ role: 'user', content: text.format('compaction.fallback.actions', { actions: JSON.stringify(actions) }) });
		return narration;
	});
}

export const fallbackDispatchLimit = 3;
export type FallbackDispatchBudget = { firstAt: number; sends: number };
export function fallbackDispatchAvailable(budget: FallbackDispatchBudget | undefined, now: number): boolean {
	return !budget || (budget.sends < fallbackDispatchLimit && now - budget.firstAt <= 180_000);
}
