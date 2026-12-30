import type { ToolResultEnvelope } from '@bickr/shared/tool-results';
import type { BotServiceIssueForOutcome } from '@bickr/shared/bot-service-issues';
import type { BotText, RenderedInstructionIssue } from './localization';
import { botText } from './localization';
import type { AgentIssue } from './localization/issues';
import { InputError } from '@bickr/shared/validation';
import type { InstructionText } from '@bickr/shared/instruction-template';
import { RepositoryError } from '@bickr/shared/repository';
import type { BotInferenceSubmissionToolCall } from '@bickr/shared/model';
import { isTypedOverloadError } from '@bickr/shared/d1-errors';
import type {
	CompactionReasoningDecisionProvenance,
	CompactionReasoningProvenance,
	CompactionReasoningRefusal,
	CompactionReasoningSelection,
} from '@bickr/shared/openrouter-model-capabilities';
import {
	compactionReasoningRefusalMessage,
	isRuntimeErrorCause,
	ownerFacingRuntimeErrorMessage,
	type ProviderErrorCause,
	type ProviderRoutingAttempt,
	type RuntimeErrorCause,
} from '@bickr/shared/runtime-errors';
import { ProviderAvatarDescriptionValidationError } from './avatar/provider';
import { providerRailroadNoToolMaxAttempts } from './constants';
import type {
	ProviderResponse,
	ProviderStructuredOutputKind,
	ProviderStructuredOutputValidationIssue,
	ProviderUsage,
	ToolFailurePayload,
} from './types';

export class PersistentToolFailureError extends Error {
	readonly failure: ToolFailurePayload;

	constructor(failure: ToolFailurePayload) {
		super(`Stopped after 5 consecutive failed tool calls. Last error: ${failure.message}`);
		this.name = 'PersistentToolFailureError';
		this.failure = failure;
	}
}

export class PersistentMissingToolCallError extends Error {
	readonly toolNames: string[];

	constructor(toolNames: string[]) {
		super(`Stopped after ${providerRailroadNoToolMaxAttempts} inference responses without a required tool call.`);
		this.name = 'PersistentMissingToolCallError';
		this.toolNames = toolNames;
	}
}

export class SelfCorrectingToolCallError extends Error {
	readonly selfCorrectionMessages: string[];

	constructor(message: string) {
		super(message);
		this.name = 'SelfCorrectingToolCallError';
		this.selfCorrectionMessages = [message];
	}
}

export type RecordedBatchEnvelope = Extract<ToolResultEnvelope, { kind: 'vote_set' | 'profile_followed' | 'profile_unfollowed' }>;
export type ToolBatchOutcomeItem = { targetParticipant?: { id: string; handle: string } } & (
	| { kind: 'recorded'; target: string; envelope: RecordedBatchEnvelope; scope: { related: boolean; unrelated: boolean } }
	| { kind: 'committed'; target: string; issue: BotServiceIssueForOutcome<'committed'>; scope: { related: boolean; unrelated: boolean } }
	| { kind: 'refused'; target: string; error: unknown; args: Record<string, unknown> }
	| { kind: 'unknown'; target: string; error: unknown; scope: { related: boolean; unrelated: boolean } }
	| { kind: 'not_attempted'; target: string });

export class ToolBatchOutcomeError extends Error {
	readonly items: readonly ToolBatchOutcomeItem[];
	readonly selfCorrectionMessages: readonly string[];
	constructor(items: readonly ToolBatchOutcomeItem[], cause: unknown, selfCorrectionMessages: readonly string[] = []) {
		super('A batch tool call stopped before all targets completed.', { cause });
		this.name = 'ToolBatchOutcomeError';
		this.items = items;
		this.selfCorrectionMessages = selfCorrectionMessages;
	}
}

export class ToolCommittedOutcomeError extends Error {
	readonly kind = 'tool_committed_result_unavailable';
	scope: { related: boolean; unrelated: boolean } = { related: false, unrelated: false };
	readonly issue: BotServiceIssueForOutcome<'committed'>;
	constructor(issue: BotServiceIssueForOutcome<'committed'>, ownerMessage: string) {
		super(ownerMessage);
		this.issue = issue;
		this.name = 'ToolCommittedOutcomeError';
	}
}

export class ToolOutcomeUnknownError extends Error {
	readonly kind = 'tool_outcome_unknown';
	scope: { related: boolean; unrelated: boolean } = { related: false, unrelated: false };
	readonly originalError: unknown;
	constructor(originalError: unknown) {
		super('The website action has an unknown outcome. Look at the website before you try again.');
		this.name = 'ToolOutcomeUnknownError';
		this.originalError = originalError;
	}
}

export class ToolPreparationError extends Error {
	readonly kind = 'tool_preparation_failed';
	constructor(cause: unknown) {
		super('The tool call did not start because its configuration was unavailable.', { cause });
		this.name = 'ToolPreparationError';
	}
}

export class RuntimeOperationTimeoutError extends Error {
	readonly kind = 'runtime_operation_timeout';
	readonly operation: string;
	readonly timeoutMs: number;

	constructor(operation: string, timeoutMs: number) {
		super(`${operation} did not finish within ${Math.round(timeoutMs / 1000)} seconds.`);
		this.name = 'RuntimeOperationTimeoutError';
		this.operation = operation;
		this.timeoutMs = timeoutMs;
	}
}

export class CompactionReasoningRefusalError extends Error {
	readonly kind = 'compaction_reasoning_refusal';
	readonly refusal: CompactionReasoningRefusal;
	readonly provenance: CompactionReasoningProvenance;

	constructor(refusal: CompactionReasoningRefusal, provenance: CompactionReasoningProvenance) {
		super(compactionReasoningRefusalMessage(refusal));
		this.name = 'CompactionReasoningRefusalError';
		this.refusal = refusal;
		this.provenance = provenance;
	}
}

export type ToolCallArgumentValidationCode =
	| 'arguments_not_json_object'
	| 'bad_request'
	| 'invalid_arguments_json'
	| 'self_author_annotation_in_handle';

export class ToolCallArgumentValidationError extends Error {
	readonly code: ToolCallArgumentValidationCode;
	readonly issue: AgentIssue;

	constructor(code: ToolCallArgumentValidationCode, issue: AgentIssue, options?: ErrorOptions) {
		super(botText('en').formatDescriptor(issue), options);
		this.name = 'ToolCallArgumentValidationError';
		this.code = code;
		this.issue = issue;
	}
}

export class AgentInputError extends InputError {
	readonly issue: AgentIssue;
	constructor(issue: AgentIssue) {
		super(botText('en').formatDescriptor(issue));
		this.issue = issue;
	}
}

export class AgentRepositoryError extends RepositoryError {
	readonly issue: AgentIssue;
	constructor(code: RepositoryError['code'], issue: AgentIssue, status: number, details?: RepositoryError['details']) {
		super(code, botText('en').formatDescriptor(issue), status, details);
		this.issue = issue;
	}
}

export class ProviderRequestError extends Error {
	readonly kind = 'provider_request';
	readonly status: number;
	readonly body: string;
	readonly retryBody: string;
	readonly transportStatus: number;
	readonly providerError?: ProviderErrorCause;
	routingAttempt?: ProviderRoutingAttempt;
	compactionNativeAccessFields?: { type: unknown; code: unknown };
	readonly rawResponse?: string;
	readonly responseId?: string;
	readonly responseModel?: string;
	readonly usage?: ProviderUsage;

	constructor(
		status: number,
		_model: string,
		_endpoint: string,
		body: string,
		options: { transportStatus?: number; retryBody?: string; providerError?: ProviderErrorCause; rawResponse?: string; responseId?: string; responseModel?: string; usage?: ProviderUsage } = {},
	) {
		const suffix = body ? ` Response: ${body}` : '';
		super(`Inference request failed with status ${status}.${suffix}`);
		this.name = 'ProviderRequestError';
		this.status = status;
		this.body = body;
		this.retryBody = options.retryBody ?? body;
		this.transportStatus = options.transportStatus ?? status;
		this.providerError = options.providerError;
		this.rawResponse = options.rawResponse;
		this.responseId = options.responseId;
		this.responseModel = options.responseModel;
		this.usage = options.usage;
	}
}

export class CompactionFallbackFailure extends Error {
	readonly originalError: unknown;
	readonly disposition: import('@bickr/shared/runtime-errors').CompactionFallbackDisposition;

	constructor(
		originalError: unknown,
		disposition: CompactionFallbackFailure['disposition'],
	) {
		super(ownerFacingRuntimeErrorMessage({ kind: 'provider_compaction_request', cause: runtimeErrorCause(originalError), fallback: disposition }), { cause: originalError });
		this.originalError = originalError;
		this.disposition = disposition;
	}
}

export class ProviderCompactionRequestError extends Error {
	readonly kind = 'provider_compaction_request';
	readonly compactionReasoning: CompactionReasoningDiagnostic;
	readonly originalError: unknown;
	readonly requestBody: string;
	readonly responseBody?: string;

	constructor(
		originalError: unknown,
		requestBody: string,
		compactionReasoning: CompactionReasoningDiagnostic,
		responseBody?: string,
	) {
		super(runtimeErrorText(originalError));
		this.name = 'ProviderCompactionRequestError';
		this.compactionReasoning = compactionReasoning;
		this.originalError = originalError;
		this.requestBody = requestBody;
		this.responseBody = responseBody;
	}
}

export class ProviderLoopRequestError extends Error {
	readonly kind = 'provider_loop_request';
	readonly originalError: unknown;
	readonly requestBody: string;
	readonly responseBody?: string;
	readonly attempts: number;

	constructor(originalError: unknown, requestBody: string, attempts: number, responseBody?: string) {
		super(providerLoopFailureMessage(originalError, attempts));
		this.name = 'ProviderLoopRequestError';
		this.originalError = originalError;
		this.requestBody = requestBody;
		this.responseBody = responseBody;
		this.attempts = attempts;
	}
}

export class ProviderStructuredOutputValidationError extends Error {
	readonly kind = 'provider_structured_output_validation';
	readonly text: BotText;
	readonly structuredOutputKind: ProviderStructuredOutputKind;
	readonly rawResponse?: string;
	readonly toolCalls: BotInferenceSubmissionToolCall[];
	readonly repairMessage: InstructionText;
	readonly ownerRepairMessage: InstructionText;
	readonly requiredToolName: string;
	readonly outputText?: string;
	readonly validationIssue?: ProviderStructuredOutputValidationIssue;
	responseId?: string;
	responseModel?: string;
	usage?: ProviderUsage;

	constructor(
		text: BotText,
		kind: ProviderStructuredOutputKind,
		issue: RenderedInstructionIssue,
		options: {
			rawResponse?: string;
			requiredToolName?: string;
			toolCalls?: BotInferenceSubmissionToolCall[];
			outputText?: string;
			validationIssue?: ProviderStructuredOutputValidationIssue;
			responseId?: string;
			responseModel?: string;
			usage?: ProviderUsage;
		} = {},
	) {
		super(
			`Inference provider returned schema-invalid ${kind} ${options.requiredToolName ? 'tool arguments' : 'structured output'}: ${issue.ownerMessage}`,
		);
		this.name = 'ProviderStructuredOutputValidationError';
		this.text = text;
		this.structuredOutputKind = kind;
		this.repairMessage = issue.message;
		this.ownerRepairMessage = issue.ownerMessage;
		this.requiredToolName = options.requiredToolName ?? '';
		this.rawResponse = options.rawResponse;
		this.toolCalls = options.toolCalls ?? [];
		this.outputText = options.outputText;
		this.validationIssue = options.validationIssue;
		this.responseId = options.responseId;
		this.responseModel = options.responseModel;
		this.usage = options.usage;
	}
}

export class ProviderCompactionOutputLimitError extends Error {
	readonly kind = 'provider_compaction_output_limit';
	readonly rawResponse: string;
	readonly finishReason: string;
	readonly nativeFinishReason: string;
	readonly responseId?: string;
	readonly responseModel?: string;
	readonly usage?: ProviderUsage;

	constructor(
		rawResponse: string,
		finishReason: string,
		nativeFinishReason: string,
		options: { responseId?: string; responseModel?: string; usage?: ProviderUsage } = {},
	) {
		const details = [finishReason, nativeFinishReason].filter(Boolean).join('/');
		super(`Inference provider exhausted the compaction output budget${details ? ` (${details})` : ''}.`);
		this.name = 'ProviderCompactionOutputLimitError';
		this.rawResponse = rawResponse;
		this.finishReason = finishReason;
		this.nativeFinishReason = nativeFinishReason;
		this.responseId = options.responseId;
		this.responseModel = options.responseModel;
		this.usage = options.usage;
	}
}

/**
 * A loop reply stopped at its output limit before it finished. Its tool
 * calls may be cut off and its text is incomplete, so the runtime discards
 * the reply instead of asking the model to call a tool again.
 */
export class ProviderOutputLimitError extends Error {
	readonly kind = 'provider_output_limit';
	readonly maxCompletionTokens: number;
	readonly finishReason: string;
	readonly nativeFinishReason: string;

	constructor(maxCompletionTokens: number, finishReason: string, nativeFinishReason: string) {
		const details = [finishReason, nativeFinishReason].filter(Boolean).join('/');
		super(`Inference provider stopped the reply at the limit of ${maxCompletionTokens} generated tokens per request${details ? ` (${details})` : ''}.`);
		this.name = 'ProviderOutputLimitError';
		this.maxCompletionTokens = maxCompletionTokens;
		this.finishReason = finishReason;
		this.nativeFinishReason = nativeFinishReason;
	}
}

export class ProviderRequestTimeoutError extends Error {
	readonly kind = 'provider_request_timeout';
	readonly timeoutMs: number;

	constructor(timeoutMs: number) {
		super(`Inference request did not respond within ${Math.round(timeoutMs / 1000)} seconds.`);
		this.name = 'ProviderRequestTimeoutError';
		this.timeoutMs = timeoutMs;
	}
}

export class ProviderResponseBodyTimeoutError extends Error {
	readonly kind = 'provider_response_body_timeout';
	readonly timeoutMs: number;

	constructor(timeoutMs: number) {
		super(`Inference response body did not finish within ${Math.round(timeoutMs / 1000)} seconds.`);
		this.name = 'ProviderResponseBodyTimeoutError';
		this.timeoutMs = timeoutMs;
	}
}

export class ResponseBodySizeLimitError extends Error {
	readonly maxBytes: number;

	constructor(maxBytes: number) {
		super(`Response body exceeded ${maxBytes} bytes.`);
		this.name = 'ResponseBodySizeLimitError';
		this.maxBytes = maxBytes;
	}
}

export class ProviderStreamIncompleteError extends Error {
	readonly kind = 'provider_stream_incomplete';
	constructor() {
		super('Inference response ended before the provider completed it.');
		this.name = 'ProviderStreamIncompleteError';
	}
}

export class ProviderEmptyResponseError extends Error {
	readonly kind = 'provider_empty_response';
	readonly rawResponse?: string;
	readonly responseId?: string;
	readonly responseModel?: string;
	readonly usage?: ProviderUsage;

	constructor(rawResponse?: string, options: { responseId?: string; responseModel?: string; usage?: ProviderUsage } = {}) {
		super('Inference provider returned an empty response with no content, reasoning, or tool calls.');
		this.name = 'ProviderEmptyResponseError';
		this.rawResponse = rawResponse;
		this.responseId = options.responseId;
		this.responseModel = options.responseModel;
		this.usage = options.usage;
	}
}

export class ProviderStreamIdleTimeoutError extends Error {
	readonly kind = 'provider_stream_idle_timeout';
	readonly timeoutMs: number;

	constructor(timeoutMs: number) {
		super(`Inference stream stopped responding after ${Math.round(timeoutMs / 1000)} seconds.`);
		this.name = 'ProviderStreamIdleTimeoutError';
		this.timeoutMs = timeoutMs;
	}
}

export class PromptContextBudgetExceededError extends Error {
	readonly kind = 'prompt_context_budget_exceeded';
	readonly allowedPromptTokens: number;
	readonly promptTokens: number;

	constructor(promptTokens: number, allowedPromptTokens: number) {
		super(
			`Prompt context is too large for this participant's configured context budget: ${promptTokens} prompt tokens exceeds the ${allowedPromptTokens} token prompt limit.`,
		);
		this.name = 'PromptContextBudgetExceededError';
		this.promptTokens = promptTokens;
		this.allowedPromptTokens = allowedPromptTokens;
	}
}

export class PromptContextCompactionLimitError extends Error {
	readonly kind = 'prompt_context_compaction_limit';
	readonly allowedPromptTokens: number;
	readonly attempts: number;
	readonly promptTokens: number;

	constructor(promptTokens: number, allowedPromptTokens: number, attempts: number) {
		super(
			`Context compaction did not reduce the provider prompt below the next compaction threshold after ${attempts} attempts: ${promptTokens} prompt tokens still exceeds the ${allowedPromptTokens} token prompt limit. Increase the context budget or reduce the participant prompt, enabled controls, or maximum compacted summary size.`,
		);
		this.name = 'PromptContextCompactionLimitError';
		this.promptTokens = promptTokens;
		this.allowedPromptTokens = allowedPromptTokens;
		this.attempts = attempts;
	}
}

export class CompactionHistoryChangedError extends Error {
	readonly kind = 'compaction_history_changed';

	constructor() {
		super('The selected history kept changing during compaction.');
		this.name = 'CompactionHistoryChangedError';
	}
}

export class CompactionSummaryMissingError extends Error {
	readonly kind = 'missing_compaction_summary';
	constructor() {
		super('Compaction did not produce a summary.');
		this.name = 'CompactionSummaryMissingError';
	}
}

export const repeatedCompactionSummaryMessage = 'The model repeated the previous summary and left out newer activity.';

export class RepeatedCompactionSummaryError extends Error {
	readonly kind = 'repeated_summary';
	constructor() {
		super(repeatedCompactionSummaryMessage);
		this.name = 'RepeatedCompactionSummaryError';
	}
}

export class PersistentCompactionReductionFailureError extends Error {
	readonly kind = 'persistent_compaction_reduction_failure';
	readonly attempts: number;
	readonly compactionReasoning: CompactionReasoningDiagnostic;
	readonly requestBody: string;
	readonly responseBody?: string;

	constructor(
		attempts: number,
		requestBody: string,
		compactionReasoning: CompactionReasoningDiagnostic,
		responseBody?: string,
	) {
		super(
			`Context compaction isolated repair failed to produce a shorter summary after ${attempts} attempts.`,
		);
		this.name = 'PersistentCompactionReductionFailureError';
		this.attempts = attempts;
		this.compactionReasoning = compactionReasoning;
		this.requestBody = requestBody;
		this.responseBody = responseBody;
	}
}

export type CompactionReasoningDiagnostic = {
	decision: CompactionReasoningDecisionProvenance;
	selection: CompactionReasoningSelection;
	provenance: CompactionReasoningProvenance;
};

/**
 * Storage refused a read that tick admission needed. The read came before
 * the claim, or after a claim that D1 refused with zero changed rows. Either
 * way no claim, journal or event exists for the attempt, and the read changed
 * nothing. The tick route uses this type to answer a Spotlight whose queue
 * entry is still owed. Every other caller treats it as its `cause`.
 */
export class TickAdmissionReadRefusedError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = 'TickAdmissionReadRefusedError';
	}
}

export class TickStoppedError extends Error {
	constructor() {
		super('This Bickr visit was stopped.');
		this.name = 'TickStoppedError';
	}
}

/**
 * Runtime storage was erased while a provider usage export waited. The export
 * guard throws it before a D1 batch, so the export stops without sending the
 * batch and without moving its cursor.
 */
export class ProviderUsageExportCancelledError extends Error {
	constructor() {
		super('Runtime storage was erased during the provider usage export.');
		this.name = 'ProviderUsageExportCancelledError';
	}
}

/**
 * An owner notice reached its maximum age before the next D1 attempt. The
 * delivery guard throws it right before a dispatch, and delivery drops the
 * notice with a log instead of sending it.
 */
export class OwnerNoticeExpiredError extends Error {
	constructor() {
		super('The owner notice expired before it could be sent.');
		this.name = 'OwnerNoticeExpiredError';
	}
}

export class ProviderResponseInterruptedError extends Error {
	readonly response: ProviderResponse;
	readonly originalError: unknown;

	constructor(response: ProviderResponse, originalError: unknown) {
		super(originalError instanceof Error ? originalError.message : 'Provider response was interrupted.');
		this.name = 'ProviderResponseInterruptedError';
		this.response = response;
		this.originalError = originalError;
	}
}

export function runtimeErrorCause(error: unknown): RuntimeErrorCause | string {
	if (error instanceof CompactionFallbackFailure) return { kind: 'provider_compaction_request', cause: runtimeErrorCause(error.originalError), fallback: error.disposition };
	if (error instanceof CompactionHistoryChangedError) return { kind: error.kind };
	if (error instanceof ToolOutcomeUnknownError) {
		const original = error.originalError;
		return { kind: error.kind, cause: original instanceof RepositoryError
			? { kind: "service_error", status: original.status, message: original.message } : runtimeErrorCause(original) };
	}
	if (error instanceof CompactionReasoningRefusalError) {
		return {
			kind: error.kind,
			refusal: error.refusal,
			provenance: error.provenance,
		};
	}
	if (error instanceof ProviderRequestError) {
		return {
			kind: error.kind,
			status: error.status,
			...(error.body ? { body: error.body } : {}),
			...(error.providerError ? { providerError: error.providerError } : {}),
			...(error.routingAttempt ? { routingAttempt: error.routingAttempt } : {}),
		};
	}
	if (error instanceof ProviderLoopRequestError) {
		return {
			kind: error.kind,
			attempts: error.attempts,
			cause: runtimeErrorCause(error.originalError),
		};
	}
	if (error instanceof ProviderCompactionRequestError) {
		return {
			kind: error.kind,
			cause: runtimeErrorCause(error.originalError),
		};
	}
	if (error instanceof ProviderStructuredOutputValidationError) {
		return {
			kind: error.kind,
			outputKind: error.structuredOutputKind,
			repairMessage: error.ownerRepairMessage,
			...(error.requiredToolName ? { requiredToolName: error.requiredToolName } : {}),
			...(error.rawResponse ? { rawResponse: error.rawResponse } : {}),
		};
	}
	if (error instanceof ProviderAvatarDescriptionValidationError) {
		return {
			kind: error.kind,
			repairMessage: error.repairMessage,
			...(error.rawResponse ? { rawResponse: error.rawResponse } : {}),
		};
	}
	if (error instanceof ProviderCompactionOutputLimitError) {
		return {
			kind: error.kind,
			finishReason: error.finishReason,
			nativeFinishReason: error.nativeFinishReason,
		};
	}
	if (error instanceof ProviderEmptyResponseError) {
		return {
			kind: error.kind,
			...(error.rawResponse ? { rawResponse: error.rawResponse } : {}),
		};
	}
	if (error instanceof ProviderOutputLimitError) {
		return {
			kind: error.kind,
			maxCompletionTokens: error.maxCompletionTokens,
			finishReason: error.finishReason,
			nativeFinishReason: error.nativeFinishReason,
		};
	}
	if (
		error instanceof ProviderRequestTimeoutError ||
		error instanceof ProviderResponseBodyTimeoutError ||
		error instanceof ProviderStreamIdleTimeoutError
	) {
		return { kind: error.kind, timeoutMs: error.timeoutMs };
	}
	if (error instanceof RuntimeOperationTimeoutError) {
		return { kind: error.kind, timeoutMs: error.timeoutMs, operation: error.operation };
	}
	if (error instanceof PromptContextBudgetExceededError) {
		return {
			kind: error.kind,
			promptTokens: error.promptTokens,
			allowedPromptTokens: error.allowedPromptTokens,
		};
	}
	if (error instanceof PromptContextCompactionLimitError) {
		return {
			kind: error.kind,
			promptTokens: error.promptTokens,
			allowedPromptTokens: error.allowedPromptTokens,
			attempts: error.attempts,
		};
	}
	if (error instanceof PersistentCompactionReductionFailureError) {
		return { kind: error.kind, attempts: error.attempts };
	}
	// The binding boundary types every D1 overload, and internal services
	// forward theirs as `ServiceBusyError`.
	if (isTypedOverloadError(error)) {
		return { kind: 'service_busy' };
	}
	if (isRuntimeErrorCause(error)) {
		return error;
	}
	return runtimeErrorText(error);
}

export function providerLoopFailureMessage(error: unknown, attempts: number): string {
	const lastError = ownerFacingRuntimeErrorMessage(runtimeErrorCause(error)) ?? runtimeErrorText(error);
	if (attempts > 1) {
		const retries = attempts - 1;
		return `Inference failed after ${attempts} provider attempts (${retries} ${retries === 1 ? 'retry' : 'retries'}); last error from provider:\n${lastError}`;
	}
	return `Inference failed before retrying; error from provider:\n${lastError}`;
}

export function runtimeErrorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
