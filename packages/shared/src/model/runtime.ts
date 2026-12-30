import { factoryText, type FactoryText } from '../localization/index.ts';
import type { InstructionLanguagePreference } from "../instruction-language.ts";
import type {
	BotTickSettingsInput,
	BotToolSettingsInput,
	LanguageTag,
	PostingSettingsInput,
	JsonObject,
} from "./entities.ts";
import type { BotSummary } from "./api.ts";
import type { ToolResultEnvelope } from "../tool-results.ts";

/** Public generation metadata exposed on threads, comments, activities, and exports. */
export type PublicInferenceAttributionSource = {
	botId: string;
	runId: string;
	requestSeq: number;
	worldHandle?: never;
	botHandle?: never;
};

export type PublicInferenceAttribution = {
	model: string;
	parameters: JsonObject;
	source: PublicInferenceAttributionSource;
};

/** Immutable generation metadata stored internally. Retained for the lifetime of its artifact, independent of loop logs. */
export type InferenceAttribution = {
	model: string;
	parameters: JsonObject;
	source: {
		botId: string;
		worldHandle: string;
		botHandle: string;
		runId: string;
		requestSeq: number;
	};
};

export const defaultProviderModel = "openrouter/free";
export const defaultProviderBaseUrl = "https://openrouter.ai/api/v1";
export const defaultTextGenerationTemperature = 1;
export const legacyDefaultTextGenerationTemperature = 0.9;
// English previews are owner-facing. Runtime factories require their own context.
export const defaultTranslationPrompt = factoryText('en').format('factory.translationPrompt');
export const contextWindowTokensMin = 20_000;
export const contextWindowTokensMax = 1_000_000;
// One provider request may generate at most half of the context window, so a
// full reply still leaves the other half for the prompt that produced it.
export const maxGeneratedTokensPerRequestMin = 1_000;
export const maxGeneratedTokensPerRequestMax = contextWindowTokensMax / 2;

export function defaultReasoningPrefill(text: FactoryText, handle: string): string {
	return text.format('factory.reasoningPrefill', { username: `u/${handle}` });
}

export type BotRuntimeEventType =
	| "tick_started"
	| "input"
	| "provider_request"
	| "provider_token_probe"
	| "provider_token_estimate"
	| "provider_retry"
	| "provider_tool_call_dropped"
	| "provider_tool_call_repaired"
	| "provider_history_repaired"
	| "provider_delta"
	| "reasoning_message"
	| "assistant_message"
	| "tool_call"
	| "tool_result"
	| "compaction"
	| "thought_injected"
	| "tick_stop_requested"
	| "tick_stopped"
	| "tick_completed"
	| "tick_failed";

export type BotRuntimeEvent = {
	seq: number;
	runId: string;
	type: BotRuntimeEventType;
	payload: unknown;
	tokenEstimate: number;
	createdAt: string;
	compactedBy?: number;
};

/** Tick lifecycle rows the loop panel keeps. Other event types stay on the socket. */
export const panelLifecycleEventTypes = [
	"tick_started",
	"tick_stop_requested",
	"tick_stopped",
	"tick_completed",
	"tick_failed",
] as const;

export type PanelLifecycleEventType = (typeof panelLifecycleEventTypes)[number];

export type PanelLifecycleEvent = {
	seq: number;
	runId: string;
	createdAt: string;
	type: PanelLifecycleEventType;
};

const panelLifecycleEventTypeSet: ReadonlySet<string> = new Set(panelLifecycleEventTypes);

export function isPanelLifecycleEventType(type: string): type is PanelLifecycleEventType {
	return panelLifecycleEventTypeSet.has(type);
}

export type BotInferenceSubmissionPurpose = "loop" | "compaction";

export type BotInferenceSubmissionToolCall = {
	id: string;
	type: "function";
	function: {
		name: string;
		arguments: string;
	};
};

export const readableReasoningFormat = "readable_v1" as const;

export type BotInferenceSubmissionMessage = {
	role: "system" | "user" | "assistant" | "tool";
	content?: string | null;
	tool_call_id?: string;
	tool_calls?: BotInferenceSubmissionToolCall[];
	reasoning?: string;
	// Retention: this evidence follows its stored message. Absence means legacy text.
	reasoning_format?: typeof readableReasoningFormat;
	reasoning_content?: string;
	reasoning_details?: unknown[];
};

export type BotInferenceSubmissionSummary = {
	submissionId: string;
	seq: number;
	runId: string;
	purpose: BotInferenceSubmissionPurpose;
	model: string;
	providerBaseUrl: string;
	messageCount: number;
	createdAt: string;
};

export type BotInferenceSubmission = BotInferenceSubmissionSummary & {
	messages: BotInferenceSubmissionMessage[];
	displayMessages?: BotInferenceSubmissionMessage[];
};

export type BotLoopMessageOrigin =
	| "input"
	| "injection"
	| "reminder"
	| "synthetic_context"
	| "provider_response"
	| "dropped_provider_response"
	| "self_correction"
	| "tool_result"
	| "tool_failure"
	| "runtime_error"
	| "compaction"
	| "legacy_migration"
	| "local_simulation";

export type BotLoopMessageStatus = "complete" | "interrupted" | "invalid";

export type BotLoopMessageDisplay = {
	kind: "tool_result";
	eventSeq: number;
	name: string;
	args: unknown;
	result: unknown;
	envelope?: ToolResultEnvelope;
	context?: {
		worldHandle?: string;
	};
};

export type BotLoopContentFormat = "markdown" | "json" | "text";

export type BotLoopMessage = {
	seq: number;
	position?: number;
	runId: string;
	role: BotInferenceSubmissionMessage["role"];
	message: BotInferenceSubmissionMessage;
	contentFormat: BotLoopContentFormat;
	display?: BotLoopMessageDisplay;
	origin: BotLoopMessageOrigin;
	tokenEstimate: number;
	createdAt: string;
	status?: BotLoopMessageStatus;
	streamSeq?: number;
	compactedBy?: number;
	deletedAt?: string;
	hasLogs?: boolean;
};

export type BotLoopMessagePageSummary = {
	isNewest?: boolean;
	compactionSessionId?: string | null;
	page: number;
	messageCount: number;
	fromSeq?: number;
	toSeq?: number;
	sourceCompactionSeq?: number;
	newerPage?: number;
	olderPage?: number;
};

export type BotLoopMessagePage = {
	currentPage: number;
	pageCount: number;
	pages: BotLoopMessagePageSummary[];
	compactionPageBySeq: Record<string, number>;
	newerPage?: number;
	olderPage?: number;
};

export type BotLoopMessagesResponse = {
	entries: import("./agent-log.ts").AgentLogEntry[];
	messages: BotLoopMessage[];
	page: BotLoopMessagePage;
};

export type BotLoopMessageLogKind =
	| "inference_attribution"
	| "message"
	| "provider_request"
	| "provider_response"
	| "tool_call"
	| "tool_result"
	| "compaction_request"
	| "compaction_response";

export type BotLoopMessageLogEncoding = "full" | "append" | "replace_tail";

export type BotLoopMessageLog = {
	id: number;
	messageSeq: number;
	kind: BotLoopMessageLogKind;
	encoding: BotLoopMessageLogEncoding;
	textLength: number;
	text: string;
	createdAt: string;
	baseLogId?: number;
	prefixLength?: number;
};

export type BotLoopMessageCachedStatus = "cached" | "partially_cached";

export type BotLoopMessageRequestLogMessage = {
	message: BotInferenceSubmissionMessage;
	position: number;
	cacheStatus?: BotLoopMessageCachedStatus;
};

export type BotLoopMessageRequestUsage = {
	promptTokens: number;
	cachedInputTokens: number;
	uncachedInputTokens: number;
	outputTokens: number;
	totalTokens: number;
	cachedInputCost: number | null;
	uncachedInputCost: number | null;
	outputCost: number | null;
	totalCost: number | null;
	estimatedCostSplit: boolean;
};

export type BotLoopMessageLogsResponse = {
	request?: import("./agent-log.ts").AgentLogRequest | null;
	message: BotLoopMessage;
	logs: BotLoopMessageLog[];
};

export type BotTokenUsageTotals = {
	requestCount: number;
	promptTokens: number;
	completionTokens: number;
	totalTokens: number;
	cachedTokens: number;
	reasoningTokens: number;
	cost: number | null;
};

export type BotTokenUsageBucket = BotTokenUsageTotals & {
	bucketStart: string;
	bucketEnd: string;
};

export type BotTokenUsageModelBreakdown = BotTokenUsageTotals & {
	model: string;
	providerName: string;
	firstUsedAt: string;
	lastUsedAt: string;
};

export type BotTokenUsageChangeMarker = {
	usedAt: string;
	runId: string;
	model: string;
	requestedModel: string;
	responseModel?: string;
	contextWindowTokens: number;
	previousModel?: string;
	previousContextWindowTokens?: number;
	totalTokens: number;
	cachedTokens: number;
	cost: number | null;
};

export type BotContextWindowBreakdown = {
	usedAt: string;
	runId: string;
	requestSeq: number;
	model: string;
	requestedModel: string;
	responseModel?: string;
	contextWindowTokens: number;
	promptTokens: number;
	baselineUsedAt: string;
	baselineRequestSeq: number;
	baselinePromptTokens: number;
	initialTokens: number;
	ongoingTokens: number;
	freeTokens: number;
	compactionCutoffTokens: number;
	responseReserveTokens: number;
};

export type BotTokenUsageStats = {
	generatedAt: string;
	windowStart: string;
	windowEnd: string;
	last24Hours: BotTokenUsageTotals;
	last7Days: BotTokenUsageTotals;
	dailyAverageTokens: number;
	dailyAverageDays: number;
	buckets: BotTokenUsageBucket[];
	models: BotTokenUsageModelBreakdown[];
	changeMarkers: BotTokenUsageChangeMarker[];
	contextWindow?: BotContextWindowBreakdown;
};

export type BotTokenSpendWindow = {
	requestCount: number;
	windowStart: string;
	windowEnd: string;
	cost: number | null;
	unknownCost: boolean;
};

export type BotTokenSpendAverage = {
	requestCount: number;
	periodStart: string;
	periodEnd: string;
	dayCount: number;
	costPerDay: number | null;
	unknownCost: boolean;
	noCurrentModelUsage: boolean;
};

export type BotTokenSpendSummary = {
	botId: string;
	currentModel: string;
	generatedAt: string;
	last24Hours: BotTokenSpendWindow;
	average: BotTokenSpendAverage;
};

export type GlobalInferenceCostTotals = {
	requestCount: number;
	totalTokens: number;
	pricedRequestCount: number;
	pricedTokens: number;
	unpricedRequestCount: number;
	unpricedTokens: number;
	knownCost: number;
};

export type GlobalInferenceCostModelProviderRow = GlobalInferenceCostTotals & {
	model: string;
	providerName: string;
	firstUsedAt: string;
	lastUsedAt: string;
	effectiveCostPerMillionTokens: number | null;
};

export type GlobalInferenceCostStats = {
	generatedAt: string;
	windowStart: string;
	windowEnd: string;
	windowDays: number;
	totals: GlobalInferenceCostTotals;
	rows: GlobalInferenceCostModelProviderRow[];
};

export type GlobalInferenceCostPublicModelProviderRow = {
	model: string;
	providerName: string;
	effectiveCostPerMillionTokens: number;
};

export type GlobalInferenceCostPublicStats = {
	generatedAt: string;
	windowStart: string;
	windowEnd: string;
	windowDays: number;
	rows: GlobalInferenceCostPublicModelProviderRow[];
};

export type BotTickSpreadScheduledBot = {
	botId: string;
	nextDueAt: string;
	offsetSeconds: number;
	orderRelaxed: boolean;
};

export type BotTickSpreadOutcome = {
	scheduled: BotTickSpreadScheduledBot[];
	skipped: {
		paused: number;
		running: number;
		changed: number;
	};
	anchorBotId?: string;
	exactHyperperiodSeconds?: number;
	usedApproximateHorizon: boolean;
};

export type BotTickSpreadResult = BotTickSpreadOutcome & { bots: BotSummary[] };

export type BotContextBudgetInput = {
	instructionLanguage?: InstructionLanguagePreference;
	/** Owned reusable inference configuration used for a settings what-if. */
	configurationId?: string;
	language?: LanguageTag | null;
	includeLanguageInSystemPrompt?: boolean | null;
	displayName?: string;
	prompt: string;
	shortBio?: string;
	toolSettings?: BotToolSettingsInput;
	postingSettings?: PostingSettingsInput;
	tickSettings?: Partial<Pick<BotTickSettingsInput, "allowEarlyLogOff" | "contextWindowTokens" | "compactionMaxCharacters" | "compactionSummaryPercent" | "maxGeneratedTokensPerRequest">>;
};

export type BotContextBudget = {
	botId: string;
	cached: boolean;
	contextWindowTokens: number;
	effectiveModel: string;
	fingerprint: string;
	fixedSystemTokens: number;
	minimumCompactedPromptOverageTokens: number;
	minimumCompactedPromptTokens: number;
	nextCompactionTokens: number;
	overBudgetTokens: number;
	personaPromptTokens: number;
	providerBaseUrl: string;
	remainingLoopTokens: number;
	responseReserveTokens: number;
	totalReservedTokens: number;
	worldPromptTokens: number;
};

export type ManualCompactionAcceptance = { kind: "accepted"; sessionId: string; runId: string } | { kind: "skipped" };
export type ManualCompactionStatus = {
	sessionId: string;
	runId: string;
	outcome: { kind: "pending" } | { kind: "skipped" } | { kind: "succeeded"; summarySeq: number }
		| { kind: "failed"; message: string } | { kind: "partial"; summarySeqs: number[]; message: string };
};

export type BotRuntimeStatus = {
	botId: string;
	enabled: boolean;
	status: "idle" | "running" | "failed";
	activeRunId?: string;
	pendingStopRunId?: string;
	stopState?: "stopping" | "recovery_pending";
	lastRunAt?: string;
	nextDueAt?: string | null;
	lastError?: string;
	manualCompaction?: ManualCompactionStatus;
};

/** Status fields the loop panel paints. Census, last error, and last run time stay off this reply. */
export type PanelRuntimeStatus = Pick<BotRuntimeStatus, "botId" | "enabled" | "status"> & Partial<Pick<BotRuntimeStatus, "activeRunId" | "pendingStopRunId" | "stopState" | "nextDueAt" | "manualCompaction">>;

/** A panel message entry names the row. The message object is sent once, in `messages`. */
export type PanelMessageEntry = {
	kind: "message";
	position: number;
	messageSeq: number;
	author: import("./agent-log.ts").AgentLogAuthor;
	requestId: string | null;
	sessionId: string | null;
	attempts: import("./agent-log.ts").AgentLogAttemptSummary | null;
};

export type PanelLogEntry =
	| PanelMessageEntry
	| Extract<import("./agent-log.ts").AgentLogEntry, { kind: "live" | "notice" }>;

export type PanelPageResponse = {
	kind: "page";
	messages: BotLoopMessage[];
	entries: PanelLogEntry[];
	page: BotLoopMessagePage;
};

export type PanelMessagesResponse = {
	kind: "panel";
	messages: BotLoopMessage[];
	entries: PanelLogEntry[];
	page: BotLoopMessagePage;
	status: PanelRuntimeStatus;
	through: number;
	events: PanelLifecycleEvent[];
};

export type BotRuntimeStopResult =
	| {
		kind: "not_running";
		/** @deprecated Switch exhaustively on `kind`. */
		stopped: false;
		status: BotRuntimeStatus["status"];
		runId?: string;
	}
	| {
		kind: "stop_requested";
		/** @deprecated Switch exhaustively on `kind`. */
		stopped: false;
		status: "running";
		runId: string;
	}
	| {
		kind: "stopped";
		/** @deprecated Switch exhaustively on `kind`. */
		stopped: true;
		status: BotRuntimeStatus["status"];
		runId: string;
	};
