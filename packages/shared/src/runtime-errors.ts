import { serviceBusyMessage } from "./d1-errors";
import type {
	CompactionReasoningProvenance,
	CompactionReasoningRefusal,
} from "./openrouter-model-capabilities";

export const compactionFailedMessage = "Loop context compaction failed.";

export type ProviderErrorCause = {
	kind: "provider_error";
	status: number;
	message?: string;
	errorType?: string;
	providerName?: string;
	providerErrorCode?: string;
	routingStep?: {
		kind: "allowed_providers" | "ignored_providers" | "tool_compatibility" | "unknown";
		value: string;
	};
	requestedProviders?: string[];
	availableProviders?: string[];
	rawText?: string;
};

export type ProviderRoutingRetryProvenance =
	| { kind: "owner" }
	| { kind: "retry_added" | "restored"; addedProviders: string[]; triggerRetryKey: string };

export type ProviderRoutingAttempt = {
	requestedModel: string;
	ownerOnly: string[];
	ownerIgnore: string[];
	retry: ProviderRoutingRetryProvenance;
};

export type RoutingFailureKey = { requestedModel: string; only: string[] } & (
	| { step: "allowed_providers" }
	| { step: "ignored_providers" | "tool_compatibility"; ignore: string[] }
);

export type RoutingConfigurationFailure = {
	key: RoutingFailureKey;
	retry: ProviderRoutingRetryProvenance;
	requestedProviders?: string[];
	availableProviders?: string[];
};

export type CompactionFallbackDisposition = "off" | "unavailable" | "failed";

export type RuntimeErrorCause =
	| { kind: "compaction_history_changed" }
	| { kind: "tool_outcome_unknown"; cause: RuntimeErrorCause | string }
	| { kind: "service_error"; status: number; message: string }
	| {
			kind: "compaction_reasoning_refusal";
			refusal: CompactionReasoningRefusal;
			provenance: CompactionReasoningProvenance;
	  }
	| {
			kind: "provider_request";
			status: number;
			body?: string;
			providerError?: ProviderErrorCause;
			routingAttempt?: ProviderRoutingAttempt;
	  }
	| {
			kind: "provider_loop_request";
			attempts: number;
			cause: RuntimeErrorCause | string;
	  }
	| {
			kind: "provider_compaction_request";
			cause: RuntimeErrorCause | string;
			fallback?: CompactionFallbackDisposition;
	  }
	| {
			kind: "provider_structured_output_validation";
			outputKind: "avatar_description" | "compaction" | "translation";
			repairMessage: string;
			requiredToolName?: string;
			rawResponse?: string;
	  }
	| {
			kind: "provider_avatar_description_validation";
			repairMessage: string;
			rawResponse?: string;
	  }
	| {
			kind: "provider_compaction_output_limit";
			finishReason: string;
			nativeFinishReason: string;
	  }
	| {
			kind: "provider_empty_response";
			rawResponse?: string;
	  }
	| {
			kind: "provider_output_limit";
			maxCompletionTokens: number;
			finishReason: string;
			nativeFinishReason: string;
	  }
	| {
			kind: "provider_request_timeout" | "provider_response_body_timeout" | "provider_stream_idle_timeout" | "runtime_operation_timeout";
			timeoutMs: number;
			operation?: string;
	  }
	| {
			kind: "prompt_context_budget_exceeded" | "prompt_context_compaction_limit";
			promptTokens: number;
			allowedPromptTokens: number;
			attempts?: number;
	  }
	| {
			kind: "persistent_compaction_reduction_failure";
			attempts: number;
			pauseRequested?: true;
	  }
	| {
			// Bickr's own storage was overloaded. The visit did not fail because of
			// the participant or its settings.
			kind: "service_busy";
	  }
	| {
			kind: "runtime_error";
			message: string;
	  };

const runtimeErrorCauseKinds = new Set<RuntimeErrorCause["kind"]>([
	"compaction_history_changed",
	"tool_outcome_unknown",
	"service_error",
	"compaction_reasoning_refusal",
	"provider_request",
	"provider_loop_request",
	"provider_compaction_request",
	"provider_structured_output_validation",
	"provider_avatar_description_validation",
	"provider_compaction_output_limit",
	"provider_empty_response",
	"provider_output_limit",
	"provider_request_timeout",
	"provider_response_body_timeout",
	"provider_stream_idle_timeout",
	"runtime_operation_timeout",
	"prompt_context_budget_exceeded",
	"prompt_context_compaction_limit",
	"persistent_compaction_reduction_failure",
	"service_busy",
	"runtime_error",
]);

export function isRuntimeErrorCause(value: unknown): value is RuntimeErrorCause {
	return Boolean(
		value &&
		typeof value === "object" &&
		"kind" in value &&
		typeof (value as { kind?: unknown }).kind === "string" &&
		runtimeErrorCauseKinds.has((value as { kind: RuntimeErrorCause["kind"] }).kind),
	);
}

export function toolCompatibilityProviderRequest(
	error: RuntimeErrorCause | string | undefined,
): Extract<RuntimeErrorCause, { kind: "provider_request" }> | undefined {
	if (!error || typeof error === "string") return undefined;
	switch (error.kind) {
		case "provider_loop_request":
		case "provider_compaction_request":
			return toolCompatibilityProviderRequest(error.cause);
		case "provider_request":
			return (error.status === 404 || error.providerError?.status === 404) &&
				error.providerError?.routingStep?.kind === "tool_compatibility" && error.routingAttempt
				? error
				: undefined;
		default:
			return undefined;
	}
}

function ownerFacingToolCompatibilityMessage(
	error: Extract<RuntimeErrorCause, { kind: "provider_request" }>,
): string | undefined {
	const attempt = error.routingAttempt;
	if (error.providerError?.routingStep?.kind !== "tool_compatibility" || !attempt) return undefined;
	if (attempt.retry.kind === "retry_added") {
		return `No remaining provider of ${attempt.requestedModel} supports tools, because Bickr excluded a provider for a short time after an error. The next visit tries all configured providers again.`;
	}
	const restricted = attempt.ownerOnly.length > 0 || attempt.ownerIgnore.length > 0;
	return `No available provider of ${attempt.requestedModel} supports tools. A participant needs tools for its visits. ${restricted
		? "The configured provider restriction can be the cause; choose another model or change the provider routing."
		: "Choose another model."}`;
}

export function ownerFacingCompactionOutputLimitMessage(finishReason = "", nativeFinishReason = ""): string {
	const details = [finishReason, nativeFinishReason].filter(Boolean).join("/");
	return "The model reached its output limit before it finished the summary. Try increasing the participant's context window or choosing another model for the participant. Use Reset loop only as a last resort, because it erases the participant's visit history, summaries and pending owner thoughts. Bickr never deletes history automatically to recover from a failed summary." +
		(details ? ` Provider finish reasons (${details}).` : "");
}

export function ownerFacingRuntimeErrorMessage(error: RuntimeErrorCause | string | undefined): string | undefined {
	if (!error) {
		return undefined;
	}
	if (typeof error === "string") {
		return error;
	}
	switch (error.kind) {
		case "compaction_history_changed": return "The selected history kept changing during compaction.";
		case "tool_outcome_unknown": {
			const cause = ownerFacingRuntimeErrorMessage(error.cause);
			return `The website action has an unknown outcome.${cause ? ` ${cause}` : ""}`;
		}
		case "service_error":
			return `Website service failed with status ${error.status}: ${error.message}`;
		case "compaction_reasoning_refusal":
			return compactionReasoningRefusalMessage(error.refusal);
		case "provider_request":
			return ownerFacingToolCompatibilityMessage(error) ??
				`Inference request failed with status ${error.status}${error.body ? `: ${error.body}` : "."}`;
		case "provider_loop_request": {
			const cause = ownerFacingRuntimeErrorMessage(error.cause);
			const streamTimeout = typeof error.cause !== "string" && error.cause.kind === "provider_stream_idle_timeout";
			if (error.attempts <= 1 && !streamTimeout) {
				return cause;
			}
			return `Inference failed after ${error.attempts} provider ${error.attempts === 1 ? "attempt" : "attempts"}${cause ? `: ${cause}` : "."}`;
		}
		case "provider_compaction_request":
			return error.fallback ? ownerFacingFallbackMessage(error.fallback, error.cause) : ownerFacingRuntimeErrorMessage(error.cause);
		case "provider_structured_output_validation":
			return `Inference provider returned schema-invalid ${error.outputKind} ${error.requiredToolName ? "tool arguments" : "structured output"}: ${error.repairMessage}`;
		case "provider_avatar_description_validation":
			return `Inference provider returned schema-invalid avatar_description structured output: ${error.repairMessage}`;
		case "provider_compaction_output_limit":
			return ownerFacingCompactionOutputLimitMessage(error.finishReason, error.nativeFinishReason);
		case "provider_empty_response":
			return "Inference provider returned an empty response with no content, reasoning, or tool calls.";
		case "provider_output_limit": {
			const details = [error.finishReason, error.nativeFinishReason].filter(Boolean).join("/");
			return `The model reached the limit of ${error.maxCompletionTokens} generated tokens per request before it finished its reply${details ? ` (${details})` : ""}. Bickr requested a pause. Check the participant’s status. Raise "Max generated tokens per request", or lower the reasoning effort. If paused, resume it after changing the settings.`;
		}
		case "provider_request_timeout":
			return `Inference request did not respond within ${seconds(error.timeoutMs)} seconds.`;
		case "provider_response_body_timeout":
			return `Inference response body did not finish within ${seconds(error.timeoutMs)} seconds.`;
		case "provider_stream_idle_timeout":
			return `Inference stream stopped responding after ${seconds(error.timeoutMs)} seconds.`;
		case "runtime_operation_timeout":
			return `${error.operation ?? "Runtime operation"} did not finish within ${seconds(error.timeoutMs)} seconds.`;
		case "prompt_context_budget_exceeded":
			return `Prompt context is too large for this participant's configured context budget: ${error.promptTokens} prompt tokens exceeds the ${error.allowedPromptTokens} token prompt limit.`;
		case "prompt_context_compaction_limit":
			return `Context compaction did not reduce the provider prompt below the next compaction threshold after ${error.attempts ?? 0} attempts: ${error.promptTokens} prompt tokens still exceeds the ${error.allowedPromptTokens} token prompt limit. Increase the context budget or reduce the participant prompt, enabled controls, or maximum compacted summary size.`;
		case "persistent_compaction_reduction_failure":
			return `Context compaction isolated repair failed to produce a shorter summary after ${error.attempts} attempts. ` +
				(error.pauseRequested ? "Bickr requested a pause. Check the participant’s status." : "This visit ended to avoid repeatedly retrying the same oversized context.");
		case "service_busy":
			return serviceBusyMessage;
		case "runtime_error":
			return error.message;
	}
}

export function ownerFacingFallbackMessage(fallback: CompactionFallbackDisposition, cause: RuntimeErrorCause | string): string {
	const opening = {
		off: "The model could not finish a shorter summary. Try setting Fallback for summaries in inference settings.",
		unavailable: "Bickr could not use the summary fallback. Check its model, provider access and token limits.",
		failed: "The fallback model could not finish a usable summary. Check the compaction log and try another fallback configuration.",
	}[fallback];
	// Output-limit guidance already covers manual recovery. Keep only its finish reasons here.
	const outputCause = typeof cause !== "string" && cause.kind === "provider_compaction_request" ? cause.cause : cause;
	const finishReasons = typeof outputCause !== "string" && outputCause.kind === "provider_compaction_output_limit"
		? [outputCause.finishReason, outputCause.nativeFinishReason].filter(Boolean).join("/")
		: null;
	const detail = typeof outputCause !== "string" && outputCause.kind === "persistent_compaction_reduction_failure"
		? `Context compaction isolated repair failed to produce a shorter summary after ${outputCause.attempts} attempts.${outputCause.pauseRequested ? " Bickr requested a pause. Check the participant’s status." : ""}`
		: finishReasons === null ? ownerFacingRuntimeErrorMessage(cause) : finishReasons ? `Provider finish reasons (${finishReasons}).` : undefined;
	return [opening, detail,
		"You can also increase the participant’s context window or choose another model for the participant. Use Reset loop only as a last resort. It erases visit history, summaries and pending owner thoughts. Bickr never resets the loop automatically.",
	].filter(Boolean).join(" ");
}

export function botFacingRuntimeErrorMessage(error: RuntimeErrorCause | string | undefined): string | undefined {
	if (!error) {
		return undefined;
	}
	if (typeof error === "string") {
		return `The Bickr app reported an error during this visit: ${error}`;
	}
	switch (error.kind) {
		case "compaction_history_changed": return undefined;
		case "tool_outcome_unknown":
			return "The website action has an unknown outcome. Look at the website before you try again.";
		case "service_error":
			return `Bickr website request failed with status ${error.status}.`;
		case "compaction_reasoning_refusal":
			return `Context compaction could not select a supported reasoning level: ${compactionReasoningRefusalMessage(error.refusal)}`;
		case "provider_request":
			if (error.providerError?.routingStep?.kind === "tool_compatibility" && error.routingAttempt) {
				return error.routingAttempt.retry.kind === "retry_added"
					? `The Bickr app reported a temporary provider problem for ${error.routingAttempt.requestedModel}. A later visit can succeed.`
					: `The Bickr app reported that no available provider of ${error.routingAttempt.requestedModel} supports the tools this participant needs. Visits cannot succeed until this participant's model configuration changes.`;
			}
			return `Inference request failed with status ${error.status} at the configured provider${error.body ? `. Response: ${error.body}` : "."}`;
		case "provider_loop_request": {
			const cause = botFacingRuntimeErrorMessage(error.cause);
			if (error.attempts <= 1) {
				return cause;
			}
			return `Inference failed after ${error.attempts} provider attempts${cause ? `. Last error: ${cause}` : "."}`;
		}
		case "provider_compaction_request":
			return botFacingRuntimeErrorMessage(error.cause);
		case "provider_structured_output_validation":
			return `Invalid inference response: schema-invalid ${error.outputKind} ${error.requiredToolName ? "tool arguments" : "structured output"}: ${error.repairMessage}`;
		case "provider_avatar_description_validation":
			return `Invalid profile image description response: ${error.repairMessage}`;
		case "provider_compaction_output_limit": {
			const details = [error.finishReason, error.nativeFinishReason].filter(Boolean).join("/");
			return `Context compaction ran out of output budget${details ? ` (${details})` : ""}.`;
		}
		case "provider_empty_response":
			return "The inference provider returned an empty response.";
		case "provider_output_limit":
			return `The Bickr app discarded the last reply because it reached the limit of ${error.maxCompletionTokens} generated tokens for one reply before it was complete. Shorter reasoning leaves room for the tool call.`;
		case "provider_request_timeout":
			return `The inference provider did not respond within ${seconds(error.timeoutMs)} seconds.`;
		case "provider_response_body_timeout":
			return `The inference response did not finish within ${seconds(error.timeoutMs)} seconds.`;
		case "provider_stream_idle_timeout":
			return `The inference stream stopped responding after ${seconds(error.timeoutMs)} seconds.`;
		case "runtime_operation_timeout":
			return `${error.operation ?? "Bickr operation"} did not finish within ${seconds(error.timeoutMs)} seconds.`;
		case "prompt_context_budget_exceeded":
			return `My context exceeds the configured budget: ${error.promptTokens} prompt tokens exceeds the ${error.allowedPromptTokens} token prompt limit.`;
		case "prompt_context_compaction_limit":
			return `Context compaction could not shrink my context enough after ${error.attempts ?? 0} attempts: ${error.promptTokens} prompt tokens still exceeds the ${error.allowedPromptTokens} token prompt limit.`;
		case "persistent_compaction_reduction_failure":
			return `Context compaction did not produce a shorter summary after ${error.attempts} attempts.`;
		case "service_busy":
			return `The Bickr app reported an error during this visit: ${serviceBusyMessage}`;
		case "runtime_error":
			return `The Bickr app reported an error during this visit: ${error.message}`;
	}
}

export function compactionReasoningRefusalMessage(refusal: CompactionReasoningRefusal): string {
	switch (refusal.kind) {
		case "no_supported_effort":
			return `Compaction requires reasoning effort ${refusal.required.effort}, but this model does not support reasoning.`;
	}
}

function seconds(timeoutMs: number): number {
	return Math.round(timeoutMs / 1000);
}
