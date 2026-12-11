import { readableReasoningFormat } from '@bickr/shared/model';
import { approximateTextTokens } from '@bickr/shared/text-token-estimate';
import type { ChatMessage } from '../types';
import { sanitizeProviderMessageForRequest } from '../provider/sanitize';

export function estimateLoopMessageTokens(message: ChatMessage): number {
	// Local display fields do not consume provider context. Stored rows have no
	// model, so count the full replay: a model that drops readable reasoning
	// only makes the estimate high, which keeps compaction on the safe side.
	return approximateTextTokens(JSON.stringify(message.reasoning_format === readableReasoningFormat ? sanitizeProviderMessageForRequest(message, { kind: 'replay_all' }) : message));
}
