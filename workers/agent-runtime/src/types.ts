import type {
	BotCompactionMode,
	BotContextBudget,
	EffectiveBotDocument,
	BotEffectivePostingSettings,
	BotInferenceSubmissionMessage,
	BotInferenceSubmissionPurpose,
	BotInferenceSubmissionToolCall,
	BotInferenceToolCallIntent,
	BotLoopMessageLogEncoding,
	BotLoopMessageLogKind,
	BotLoopMessageOrigin,
	BotLoopMessageStatus,
	BotProfileRelationshipSummary,
	BotProfileFollowerFilter,
	BotProfileListSort,
	BotPublicProfile,
	BotRuntimeEventType,
	BotSearchResult,
	BotStructuredToolCalls,
	ForumWriteErrorCause,
	JsonObject,
	NotificationCommentRef,
	NotificationProfileRef,
	NotificationThreadRef,
	StoredNotificationEvent,
	RequiredLocalizedText,
	SpotlightSyntheticContext,
} from '@bickr/shared/model';
import type { SeenContentItem } from '@bickr/shared/social';
import type { RuntimeErrorCause } from '@bickr/shared/runtime-errors';
import type { SpotlightTickDetail } from '@bickr/shared/spotlight-delivery-protocol';
import type { ToolResultEnvelope, ToolResultProfileAction } from '@bickr/shared/tool-results';
import type { ProviderToolDefinition } from './prompt-and-tools';
import type { ProviderSettings, LocalizedProviderSettings } from './provider-requests';
import type { BotText } from './localization';

export interface Env {
	BICKR_D1: D1Database;
	BICKR_KV: KVNamespace;
	BOT_RUNTIME: DurableObjectNamespace;
	USER_BOTS: DurableObjectNamespace;
	FORUM_COORDINATOR_SERVICE: Fetcher;
	AI?: Ai;
	BICKR_R2?: R2Bucket;
	BICKR_R2_PUBLIC_BASE_URL?: string;
	BICKR_SEARCH_VECTORIZE?: Vectorize;
	INTERNAL_SERVICE_SECRET?: string;
	OPENROUTER_API_KEY?: string;
	OPENROUTER_BASE_URL?: string;
	OPENROUTER_MODEL?: string;
	BICKR_SIMULATION_MODE?: string;
}

export type RuntimeBotDocument = EffectiveBotDocument & {
	text: BotText;
	effectivePostingSettings?: BotEffectivePostingSettings;
	worldPrompt?: string;
	worldRecurringPrompt?: string;
};

export type RuntimeRow = {
	seq: number;
	run_id: string;
	type: BotRuntimeEventType;
	payload_json: string;
	token_estimate: number;
	created_at: string;
	compacted_by: number | null;
};

export type CompactionMetrics = {
	allowedPromptTokens?: number;
	compactionMaxCharacters?: number;
	compactionMaxCompletionTokens?: number;
	compactionOverBudgetFallback?: boolean;
	/** The request leaves out the saved results of OpenRouter server tools. */
	compactionOmitsServerToolItems?: boolean;
	estimatedContextTokens?: number;
	estimatedPromptTokens?: number;
	exactPromptTokens?: number;
	overBudgetTokens?: number;
	threshold?: number;
};

export type InferenceSubmissionRow = {
	id: string;
	event_seq: number;
	run_id: string;
	purpose: BotInferenceSubmissionPurpose;
	model: string;
	provider_base_url: string;
	message_count: number;
	messages_json: string;
	display_messages_json: string | null;
	created_at: string;
};

export type LoopMessageRow = import("./runtime/result-messages").StoredResultViewColumns & {
	seq: number;
	position: number;
	run_id: string;
	role: ChatMessage['role'];
	message_json: string;
	origin: BotLoopMessageOrigin;
	status: BotLoopMessageStatus | null;
	token_estimate: number;
	stream_seq: number | null;
	display_event_seq?: number | null;
	display_event_type?: BotRuntimeEventType | null;
	display_tool_name?: string | null;
	display_event_payload_json?: string | null;
	compacted_by: number | null;
	deleted_at: string | null;
	// Projected only where the ledger-prune provenance matters (§2.4): a
	// compaction summary carrying this stamp has had absorbed children physically
	// deleted, so it can no longer be un-compacted back into readable history.
	ledger_pruned_at?: string | null;
	created_at: string;
	has_logs?: number;
};

export type LoopMessageRetentionResult = {
	deletedMessages: number;
	deletedLogs: number;
	stampedSummaries: number;
	/** Expired rows remained beyond this pass's batch allowance. */
	pendingMore: boolean;
};

export type InjectionRetentionResult = {
	deletedInjections: number;
	droppedQueueEntries: number;
};

/**
 * Keyset position in the retention scan's `(created_at, seq)` order.
 *
 * The scan is deterministic, so a batch that could delete none of what it
 * selected would otherwise be re-selected forever. Resuming strictly after the
 * last row it looked at is what lets a multi-batch pass step past candidates it
 * had to withhold and reach the deletable rows behind them.
 */
export type LoopMessageRetentionCursor = { createdAt: string; seq: number };

export type SweepLoopMessageRetentionResult = {
	loopMessages: LoopMessageRetentionResult;
	/** The batches stopped at their wall-clock budget rather than at a bound of their own. */
	timeBudgetExhausted: boolean;
	/**
	 * Where the next pass over this object should resume, or null to restart from
	 * the bottom of the scan.
	 *
	 * Non-null only when the pass left its scan unfinished for a reason other
	 * than having nothing left — the wall-clock budget or `shouldContinue`. A
	 * pass that reached the end of the expired range, or that spent its whole row
	 * allowance on real deletions, answers null: restarting at the bottom is then
	 * both correct and necessary, because rows that became deletable below the
	 * cursor are only reachable after that wrap.
	 *
	 * The caller owns persistence; this loop never writes it, so nothing about
	 * the cursor lands inside a batch transaction.
	 */
	scanCursor: LoopMessageRetentionCursor | null;
};

export type RuntimeStorageRetentionResult = {
	events: number;
	providerUsage: number;
	loopMessages: LoopMessageRetentionResult;
	injections: InjectionRetentionResult;
	/**
	 * Present only on a sweep pass the wall-clock budget stopped, which is a
	 * partial visit rather than a failed one: `pendingMore` keeps its own meaning
	 * of expired rows remaining, whichever bound ended the pass.
	 */
	timeBudgetExhausted?: boolean;
};

export type LoopMessagePageDescriptor = {
	page: number;
	sourceCompactionSeq: number | null;
	newerPage?: number;
};

export type LoopMessagePageIndex = {
	descriptors: LoopMessagePageDescriptor[];
	compactionPageBySeq: Map<number, number>;
};

export type LoopMessageLogRow = {
	id: number;
	message_seq: number;
	kind: BotLoopMessageLogKind;
	encoding: BotLoopMessageLogEncoding;
	base_log_id: number | null;
	prefix_length: number | null;
	text_length: number;
	chunk_count: number;
	created_at: string;
};

export type RuntimeFailureLogKind = Extract<
	BotLoopMessageLogKind,
	'provider_request' | 'provider_response' | 'compaction_request' | 'compaction_response'
>;

export type RuntimeFailureLog = {
	kind: RuntimeFailureLogKind;
	text: string;
};

export type LoopMessageAppendLog = {
	kind: BotLoopMessageLogKind;
	text: string;
};

export type LoopMessageGroupEntry = {
	runId: string;
	message: ChatMessage;
	origin: BotLoopMessageOrigin;
	status?: BotLoopMessageStatus;
	options?: { streamSeq?: number; requestId?: string; displayEventSeq?: number; source?: import('@bickr/shared/model').AgentLogSource };
	extraLogs?: LoopMessageAppendLog[];
};

export type ProviderCompactionResponsePayload = {
	error?: unknown;
	id?: unknown;
	model?: unknown;
	usage?: unknown;
	openrouter_metadata?: unknown;
	choices?: Array<{
		finish_reason?: unknown;
		native_finish_reason?: unknown;
		message?: {
			content?: unknown;
			tool_calls?: BotInferenceSubmissionToolCall[];
		};
	}>;
};

export type LoopMessageLogChunkRow = {
	log_id: number;
	chunk_index: number;
	text: string;
};

export type ChatMessage = BotInferenceSubmissionMessage;

export type ProviderReasoningWriter =
	| { kind: 'known'; requestedModel: string; responseModel: string | null }
	| { kind: 'unknown' };

export type ProviderHistoryMessage = {
	kind: 'provider_history';
	message: ChatMessage;
	writer: ProviderReasoningWriter;
};

export type ReasoningDetail = Record<string, unknown>;

export type ToolCall = BotInferenceSubmissionToolCall;

export type ToolResult = {
	bookkeeping?: { seenItems: SeenContentItem[]; spotlightId?: string };
	name: string;
	result: unknown;
	providerResult: unknown;
	view?: import("./runtime/tool-result-views").ToolResultView;
	envelope: ToolResultEnvelope;
	displayEventSeq?: number;
	effectiveArgs?: Record<string, unknown>;
	selfCorrectionMessages?: string[];
	spotlightMutation?: boolean;
	spotlightTickTerminator?: boolean;
};

export type VoteToolTarget = {
	commentId: string;
	value: -1 | 0 | 1;
};

export type FollowToolTarget = {
	username: string;
	reason: RequiredLocalizedText;
};

export type FollowToolHistoryTarget = {
	username: string;
	reason?: string;
};

export type FollowToolSkipReason = 'already_following' | 'not_following' | 'self_follow' | 'profile_not_found';

export type FollowToolTargetSkip = {
	username: string;
	reason: FollowToolSkipReason;
};

export type FollowToolTargetPlan = {
	validProfiles: BotPublicProfile[];
	skipped: FollowToolTargetSkip[];
};

export type FollowProfilesToolResult = {
	results: ToolResultProfileAction[];
	effectiveTargets: FollowToolTarget[];
	selfCorrectionMessages: string[];
	spotlightMutation: SpotlightMutationScope;
};

export type ProviderUsage = {
	promptTokens: number;
	completionTokens: number;
	totalTokens: number;
	cachedTokens: number;
	reasoningTokens: number;
	cost: number | null;
	raw: Record<string, unknown>;
};

export type ProviderResponse = {
	inferenceAttemptId?: number;
	inferenceAttribution?: import('@bickr/shared/model').InferenceAttribution;
	content: string;
	reasoning: string;
	reasoningFormat?: ChatMessage['reasoning_format'];
	reasoningDetails: ReasoningDetail[];
	toolCalls: ToolCall[];
	requestBody?: string;
	rawResponse?: string;
	skippedRawResponse?: string;
	usage?: ProviderUsage;
	responseId?: string;
	responseModel?: string;
	responseProviderName?: string;
	/** Absent when the provider did not report why the reply ended. */
	finish?: import('./provider/finish-reason').ProviderFinish;
};

export type ProviderStreamFetchResponse =
	| Readonly<{
			stream: ReadableStream<Uint8Array>;
			responseId?: string;
			transportStatus?: number;
	  }>
	| ReadableStream<Uint8Array>;

export type ProviderPromptBudgetCheck = {
	renderContext: import('./runtime/tool-result-views').ResultRenderContext;
	allowedPromptTokens: number;
	contextWindowTokens?: number;
	maxCompletionTokens: number;
	promptTokens: number;
	providerTools: ProviderToolDefinition[];
	requestMessages: ChatMessage[];
};

export type ProviderPromptTokenEstimate = {
	promptTokens: number;
	source: 'baseline_plus_delta' | 'full_estimate';
	baselinePromptTokens?: number;
	baselineMessageCount?: number;
	estimatedDeltaTokens?: number;
	calibrationSampleCount: number;
};

export type ProviderUsageRow = {
	created_at: string;
	run_id: string;
	model: string;
	requested_model: string;
	response_model: string | null;
	provider_name: string | null;
	context_window_tokens: number;
	prompt_tokens: number;
	completion_tokens: number;
	total_tokens: number;
	cached_tokens: number;
	reasoning_tokens: number;
	cost: number | null;
};

export type ProviderUsageExportRow = ProviderUsageRow & {
	id: number;
	request_seq: number;
	provider_base_url: string;
	/** 1 when the provider name changed after an earlier export sent the row. */
	central_name_pending: number;
};

export type ProviderTokenCalibrationSampleRow = {
	id: number;
	run_id: string;
	request_seq: number;
	attempt: number;
	purpose: BotInferenceSubmissionPurpose;
	requested_model: string;
	response_model: string | null;
	provider_base_url: string;
	prompt_tokens: number;
	request_characters: number;
	created_at: string;
};

export type ProviderUsageLogRow = ProviderUsageRow & {
	usage_json: string;
};

export type ProviderLoopUsageRow = ProviderUsageRow & {
	request_seq: number;
	provider_base_url: string;
};

export type PromptTokenCalibrationRow = {
	event_seq: number;
	run_id: string;
	purpose: BotInferenceSubmissionPurpose;
	messages_json: string;
	prompt_tokens: number;
};

export type ProviderTokenCalibrationLegacyBackfillRow = PromptTokenCalibrationRow & {
	requested_model: string;
	response_model: string | null;
	provider_base_url: string;
	created_at: string;
};

export type PromptTokenBaselineRow = PromptTokenCalibrationRow & {
	model: string;
	provider_base_url: string;
};

export type ToolFailurePayload = {
	ok: false;
	code: string;
	message: string;
	toolName: string;
	args: Record<string, unknown>;
	guidance?: string;
	/**
	 * Typed cause when the forum coordinator refused an authored content write.
	 * Carried through so participant-facing wording is composed from the cause
	 * rather than sniffed out of the failure message.
	 */
	forumWriteCause?: ForumWriteErrorCause;
	followCause?: "self_follow" | "batch_rolled_back";
	existingUrlPath?: string;
	existingThreadId?: string;
	existingThreadRef?: string;
	existingThreadTitle?: string;
	existingWorldHandle?: string;
	existingForumHandle?: string;
	existingCommentId?: string;
	existingCommentRef?: string;
	targetCommentId?: string;
	targetCommentRef?: string;
	existingReplies?: Array<Omit<PriorReply, 'commentId'> & { commentId?: string; commentRef?: string }>;
};

export type DuplicateReply = {
	threadId: string;
	commentId: string;
	urlPath: string;
	seq: number;
};

export type PriorReply = {
	commentId: string;
	body: string;
	urlPath: string;
	createdAt: string;
};

export type PriorTargetReplies = {
	threadId: string;
	targetCommentId?: string;
	targetDescription: string;
	replies: PriorReply[];
};

export type TickRunResult = {
	runId: string;
	status: 'already_running' | 'completed' | 'failed' | 'paused' | 'queued' | 'started' | 'stopped';
	error?: string;
	/**
	 * The structured cause of a failed admission. It stays inside the runtime:
	 * the tick route decides from it whether a refused Spotlight start left its
	 * queue entry owed, and never sends it on the wire.
	 */
	failureCause?: RuntimeErrorCause | string;
};

/**
 * The wire form of a tick answer. A Spotlight no-visit answer has no `runId`.
 * `spotlightDelivery` rides on an outer status that older senders understand.
 */
export type TickReply = {
	runId?: string;
	status: TickRunResult['status'];
	error?: string;
	spotlightDelivery?: SpotlightTickDetail;
};

/** Why a Spotlight request needs no visit. */
export type SpotlightNoVisitDisposition = 'already_read' | 'missing';

/**
 * The answer to a tick request. A `run` names the run that started, ended or
 * was refused. A Spotlight that no visit needs has no run, so it gives journal
 * and event code no run ID.
 */
export type TickRequestResult =
	| { kind: 'run'; run: TickRunResult }
	| { kind: 'spotlight_no_visit'; disposition: SpotlightNoVisitDisposition };

export type TickMode = 'normal' | 'spotlight';

export type LoopSetupMode = 'new_iteration' | 'continuation' | 'spotlight';

export type RuntimeReleaseStatus = 'idle' | 'failed';

/**
 * Why a run was admitted. Recorded on the runtime index row for as long as the
 * run holds the lease, because the paths that release a run — the tick's own
 * completion, an out-of-band stop, the stale-run reaper — can run long after the
 * request that knew why the run started, and a spotlight visit has to leave the
 * participant's standing schedule alone where an ordinary visit reschedules it.
 */
export type RuntimeRunTrigger = 'cron' | 'manual' | 'spotlight';

export type ActiveMaintenanceOperation = 'clear_history' | 'clear_storage' | 'manual_compaction' | 'note_newlines_migration';

export type RuntimeStorageClearResult = {
	deletedRowsByTable: Record<string, number>;
	deletedRows: number;
	/** When the object recorded its terminal cleared tombstone. */
	clearedAt: string;
};

export type TickOptions = {
	mode?: TickMode;
	injectionIds?: string[];
	spotlightId?: string;
	background?: boolean;
	/**
	 * Queue the spotlight visit durably instead of starting one now. The
	 * participant's next completed visit drains it. Without this, an injection
	 * whose sender asked for no immediate visit would never be read at all:
	 * ordinary visits deliberately skip spotlight injections.
	 */
	deferred?: boolean;
	/**
	 * This background visit is one of many started together, so it waits a
	 * random part of `visitStartSpreadMs` after admission before its setup.
	 */
	spreadStart?: boolean;
};

export type AdmittedTick = {
	bot: RuntimeBotDocument;
	providerSettings: LocalizedProviderSettings;
	runId: string;
	abortController: AbortController;
	mode: TickMode;
	setupMode: LoopSetupMode;
};

export type TickAdmission =
	| {
			admitted: true;
			tick: AdmittedTick;
		}
	| {
			admitted: false;
			result: TickRequestResult;
		};

/**
 * A notification as the loop sees it: current per-recipient payloads plus the
 * legacy shape stored documents may still hold.
 */
export type LoopNotification = StoredNotificationEvent;

export type LoopInput = {
	notifications: LoopNotification[];
	injections: string[];
	spotlightContexts: SpotlightSyntheticContext[];
	ping: boolean;
	toolUseReminder?: string;
};

export type RuntimeLoopInputBuild = {
	input: LoopInput;
	notificationSeenItemsById: Record<string, SeenContentItem[]>;
};

export type InjectionMetadata = {
	kind?: string;
	sourceId?: string;
	spotlightId?: string;
};

export type InjectionRow = {
	id: string;
	text: string;
	kind: string;
	sourceId: string | null;
	spotlightId: string | null;
};

export type QueuedSpotlightTick = {
	injectionId: string;
	spotlightId: string;
	createdAt: string;
};

export type PendingSpotlightTick = {
	spotlightId: string;
	injectionIds: string[];
};

export type RunContext = {
	/** Finalization receives the latest context from this run. */
	onResultRenderContext?: (context: import('./runtime/tool-result-views').ResultRenderContext) => void;
	/** Stable within one provider request and tool call, including transport retries. */
	toolInvocationId?: string;
	/** Exact journal identity, separate from the transport idempotency key. */
	toolCallId?: string;
	inferenceAttribution?: import('@bickr/shared/model').InferenceAttribution;
	mode: TickMode;
	setupMode: LoopSetupMode;
	spotlightId?: string;
	spotlightActionScope?: SpotlightActionScope;
	signal: AbortSignal;
};

export type ProviderMessageStatus = 'complete' | 'interrupted';

export type ReadContentItem = import("@bickr/shared/tool-results").ToolResultReadContentItem;

export type ReadPruneResult = {
	content: ReadContentItem[];
	tokenEstimate: number;
	omittedReplyCount: number;
	trimmedBodyCount: number;
};

export type ProviderNotificationPruneResult = {
	events: Array<{ notificationIds: string[]; payload: Record<string, unknown> }>;
	/**
	 * Notifications, not rendered events: one dropped event can carry several
	 * merged or coalesced notifications, and what stays pending is the count the
	 * recipient is told about.
	 */
	omittedNotificationCount: number;
	tokenEstimate: number;
};

export type ProviderNotificationPayloadResult = {
	payload: Record<string, unknown>;
	includedEventIds: string[];
};

/**
 * Several slim comment notices from one actor, rendered as one event that
 * enumerates the comments. This shape exists only between delivery-time
 * coalescing and serialization: nothing stores it, and no reader of stored
 * documents ever sees it. Coalescing at delivery rather than mutating the stored
 * documents at creation is deliberate — a creation-time merge races the delivery
 * that is reading those documents.
 */
export type CoalescedCommentNoticeEvent = {
	kind: 'coalesced_comment_notice';
	createdAt: string;
	type: 'comment_created';
	actor: NotificationProfileRef;
	notices: Array<{ createdAt: string; thread: NotificationThreadRef; comment: NotificationCommentRef }>;
};

/** What the provider serializer renders: a stored event, or a coalesced group of them. */
export type DeliveredNotificationEvent = StoredNotificationEvent | CoalescedCommentNoticeEvent;

export type ProviderNotificationEventGroup = {
	event: DeliveredNotificationEvent;
	/** Reasons of every notification merged into this group, in stored order. */
	deliveryReasons: string[];
	notificationIds: string[];
};

export type ProviderToolResultPayloadOptions = {
	tokenBudget?: number;
};

export type ProviderToolArrayPruneResult<T> = {
	items: T[];
	omittedCount: number;
	tokenEstimate: number;
};

export type ContextBudgetPromptParts = {
	text: BotText;
	baseUrl: string;
	fixedSystemMessage: string;
	fullSystemMessage: string;
	model: string;
	personaSystemMessage: string;
	reasoningPrefill?: string;
	providerTools: ProviderToolDefinition[];
	supportsPrefill: boolean;
};

export type ProfileRelationshipFields = Pick<BotProfileRelationshipSummary, 'isFollowedByMe' | 'isFollowingMe' | 'followers'>;

export type ProfileRelationshipSearchResult = BotSearchResult & ProfileRelationshipFields;

export type ListProfilesToolArgs = BotProfileFollowerFilter & (
	| { mode: 'window'; limit: number; offset: number; sort: BotProfileListSort }
	| { mode: 'random'; limit: number }
);

export type QueryFollowersToolArgs =
	| { direction: 'followers'; username: string; usernameGlob?: string }
	| { direction: 'following'; username: string; usernameGlob?: string };

export type ProviderPromptCacheControl =
	| { type: 'ephemeral' }
	| { type: 'ephemeral'; ttl: '1h' };

export type PromptContextBudgetCounts = Pick<
	BotContextBudget,
	'fixedSystemTokens' | 'personaPromptTokens' | 'responseReserveTokens' | 'contextWindowTokens'
> & {
	worldPromptTokens?: number;
};

export type PromptContextBudgetFingerprintParts = {
	botId: string;
	compactionMode: BotCompactionMode;
	effectiveModel: string;
	fixedSystemFingerprint: string;
	personaPromptFingerprint: string;
	providerBaseUrl: string;
	providerRouting?: JsonObject;
	supportsPrefill: boolean;
	worldPromptFingerprint?: string;
};

/**
 * `toolCallRequest` is the requested typed intent and `toolCalls` is the
 * structured-role value a translation-aware resolver already applied. The
 * request is required here so the translation request builder never has to
 * reconstruct intent from an applied value: both production resolvers carry the
 * typed request, and a caller that cannot state one has no requested intent to
 * honour.
 */
export type TranslationProviderSettings = Omit<Pick<ProviderSettings,
	'apiKey' | 'baseUrl' | 'model' | 'providerRouting' | 'reasoningEffort' | 'reasoningRequest' |
	'toolCalls' | 'toolCallRequest' | 'temperature' | 'topK' | 'topP' | 'minP' |
	'frequencyPenalty' | 'presencePenalty' | 'repetitionPenalty'
>, 'toolCalls' | 'toolCallRequest'> & {
	text: BotText;
	toolCalls?: BotStructuredToolCalls;
	toolCallRequest: BotInferenceToolCallIntent;
	prompt: string;
};

export type ProviderLoopOutcome = {
	spotlightOutcomeUncertain?: boolean;
	unknownOutcomeCount?: number;
	toolCallCount: number;
	logOffCalled: boolean;
	spotlightMutationCount: number;
};

export type SpotlightActionScope = {
	commentIds: ReadonlySet<string>;
	authorBotIds: ReadonlySet<string>;
	authorHandles: ReadonlySet<string>;
};

export type SpotlightMutationScope = {
	related: boolean;
	unrelated: boolean;
};

export type ProviderToolCallDropReason =
	| 'missing_tool_call_id'
	| 'missing_function_name'
	| 'invalid_arguments_json'
	| 'arguments_not_json_object'
	| 'duplicate_tool_call'
	| 'disallowed_meta_compaction_tool'
	| 'disallowed_log_off'
	| 'disallowed_notes_tool'
	| 'premature_log_off'
	| 'committed_result_unavailable'
	| 'earlier_outcome_unknown'
	| 'iteration_limit'
	| 'spotlight_tick_ended'
	| 'unanswered_tool_call';

export type DroppedProviderToolCall = {
	id: string;
	name: string;
	reason: ProviderToolCallDropReason;
	argumentsPreview: string;
};

export type ProviderToolCallSanitization = {
	toolCalls: BotInferenceSubmissionToolCall[];
	dropped: DroppedProviderToolCall[];
	repaired: RepairedProviderToolCall[];
	repairedTextCount: number;
};

export type RepairedProviderToolCall = {
	id: string;
	name: string;
	reason: 'leaked_argument_fragment';
	field: 'body.text' | 'title' | 'title.text';
	leakedArgumentKey: string;
	removedSuffix: string;
};

export type LegacyProviderToolCallHistoryNormalizationOperation =
	| { kind: 'delete'; seq: number }
	| { kind: 'update'; seq: number; message: ChatMessage };

export type LegacyProviderToolCallHistoryNormalizationOrderItem = { kind: 'existing'; seq: number };

export type LegacyProviderToolCallHistoryNormalization = {
	operations: LegacyProviderToolCallHistoryNormalizationOperation[];
	order: LegacyProviderToolCallHistoryNormalizationOrderItem[];
	dropped: DroppedProviderToolCall[];
	repairedTextCount: number;
	repairedMessageSeqs: number[];
};

export type ToolUseRecoveryState = {
	consecutiveNoToolTicks: number;
	lastRunId: string;
	updatedAt: string;
};

export type ProviderCompactionReasoningFallbackState = {
	model: string;
	mode: 'minimal';
	reason: string;
	updatedAt: string;
};

export type ProviderStructuredOutputKind = 'avatar_description' | 'compaction' | 'translation';
export type ProviderStructuredOutputValidationIssue = 'non_reducing_compaction' | 'transcript_like_compaction';

export type ProviderCompactionSummaryLimits = {
	minLength: number;
	maxLength: number;
	maxCompletionTokens: number;
	compactionInputTokens: number;
	nextCompactionTokens: number;
	compactionRequestOverheadTokens: number;
	anticipatedSummaryTokens: number;
	maxSummaryTokens: number;
	tokensPerCharacter: number;
	configuredMaxCharacters: number;
	compactionSummaryPercent: number;
};

export type ProviderCompactionValidationLimits = Pick<ProviderCompactionSummaryLimits, 'minLength' | 'maxLength'> &
	Partial<Pick<ProviderCompactionSummaryLimits, 'tokensPerCharacter'>> & {
		/**
		 * The replaced rows as an ordinary request sends them. A summary must cost
		 * less than this. The other limits describe the compaction request, which
		 * can leave out saved server tool results.
		 */
		replacedContextCharacters?: number;
	};
