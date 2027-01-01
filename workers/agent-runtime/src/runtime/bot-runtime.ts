import { compactionFallbackLimits } from '@bickr/shared/compaction-fallback';
import { compactionFailureClass, fallbackDispatchAvailable, quotedCompactionHistory, type FallbackDispatchBudget } from '../compaction/fallback';
import { CompactionFallbackFailure } from '../errors';
import { guardRuntimeD1, guardRuntimeKV, type RuntimeDataBindings } from './guarded-storage';
import { readCommentSnapshots } from './read-comment-snapshots';
import { retainedPostWrites } from './retained-post-writes';
import { maxCommentReadDepth, maxCommentReadTargets, maxBulkToolTargets, visitStartSpreadMs } from '../constants';
import { commentForest, commentParentPath, indexCommentLinks } from '@bickr/shared/comment-path';
import { estimateLoopMessageTokens } from './loop-message-tokens';
import { readableReasoningFormat } from '@bickr/shared/model';
import { reasoningTextFromDetails } from '../provider/reasoning-stream';
import type { AgentLogStreamDelta, AgentLogStreamPayload } from '@bickr/shared/model';
import { logStreamDelta } from './agent-log-codecs';
import { manualCompactionError, manualCompactionStatus } from './manual-compaction-errors';
import { AsyncLocalStorage } from 'node:async_hooks';
import { AgentLogStore, agentLogSchema, agentLogFailure } from './agent-log-store';
import { expired as expiredOwnerNotice, ownerNoticeMaintenanceRetryMs, PendingOwnerNotices, pendingOwnerNoticeSchema } from './pending-owner-notices';
import type { AgentLogSource, AgentLogCompactionTrigger } from '@bickr/shared/model';
import { legacyHistoryRateLimit, legacyHistoryRetryDelay, LegacyHistoryRateLimitError } from './legacy-history-maintenance';
import type { LegacyHistoryCompactionResult, LegacyHistoryCost } from './legacy-history-maintenance';
import { buildResultRenderContext, contextWithProducedReferences, resultViewsFromRows } from './result-render-context';
import { type ResultRenderContext } from './tool-result-views';
import { legacyResultFacets, legacyResultTools } from './legacy-result-facets';
import { jsonSize } from './json-size';
import { planCompactionRestoration, prepareCompactionResults, type CompactionResultRow } from './compaction-restoration';
import { resultMessage, resultDescriptor, renderResultText, unknownOutcomeText, type ResultText } from './result-text';
import { renderStoredLoopMessage, toolResultViewFromRow, toolResultViewForMessage, attachToolResultView } from './result-messages';
import { buildToolResultView, renderToolResultView, failureResultView, settlementResultView, batchResultView, notificationContentIds, notificationPost, notificationReplyParent, shownReadPosts, retainKnownProfiles, resultViewFacetSlots, storedReadViewByteLimit } from './tool-result-views';
import { ResultContextScope, resultFacetSlotValue, facetFingerprint, type ResultFacetValue } from './result-context-scope';
import { resultContentIdentities, resultForumIds } from './result-handles';
import { formatParticipantTime } from "@bickr/shared/participant-time";
import { participantTimeSettingsOf } from "@bickr/shared/participant-time-migration";
import { RuntimeFollowerActivityDelivery } from './follower-activity-delivery';
import { RuntimeStoredNotificationDelivery } from './stored-notification-delivery';
import type { FollowerActivitySelection, NotificationDeliveryCandidate } from '@bickr/shared/follower-activity';
import { instructionLocalizationVersion, instructionLocalizationStateKey } from '@bickr/shared/instruction-localization-migration';
import type { RuntimeLocalizationStatus } from './instruction-localization-sweep';
import { settlementEvent } from './tool-events';
import { interruptedToolSettlement, type MutationIdentity, type ToolDispatchStage } from './tool-dispatch';
import { factoryPlanMigrationKey } from './notes';
import { applyNoteNewlineMigration, inspectNoteNewlineMigration, reviewedNoteReplacements } from './note-newline-migration';
import { ToolBatchOutcomeError } from '../errors';
import type { VisitAudit } from '@bickr/shared/tool-results';
import { seenItemsFromToolResultEnvelope } from '@bickr/shared/social';
import { runtimeReplyRoute } from '@bickr/shared/runtime-reply';
import { approximateTextTokens } from '@bickr/shared/text-token-estimate';
import { botServiceIssue, isCommittedBotServiceIssue, projectPublicBotServiceIssue } from '@bickr/shared/bot-service-issues';
import { ToolCommittedOutcomeError } from '../errors';
import { legacyReadContentFocus } from './tool-results';
import { toolFailureGuidance, toolFailureGuidanceText } from './tool-recovery';
import { botText, botTextFor, type BotText } from '../localization';
import { automaticInstructionLocale, isInstructionLocale, instructionContentLanguage, type InstructionLocale } from '@bickr/shared/instruction-language';
import { contextBudgetDraft } from './context-budget-draft';
import { injectionChunkCharacters, RuntimeInjectionStore, type PendingInjection } from './injections';
import { RuntimeInputHistory } from './input-history';
import { inferenceAttributionForRequest, inferenceAttributionHeader } from '@bickr/shared/inference-attribution';
import type { InferenceAttribution } from '@bickr/shared/model';
import { syntheticToolCallMessage, type SyntheticToolCall } from './synthetic-tool-calls';
import { withRunExecution, assertExecutionPublication, executionSignal, settleOutsideExecution } from './execution-scope';
import { runtimeDiagnostics, type RuntimeDiagnostic } from '@bickr/shared/runtime-diagnostics';
import { eventFromRow } from './events';
import { ToolOutcomeUnknownError } from '../errors';
import { completeToolBookkeeping } from './tools';
import { BotNotesStore, factoryPlanTriggers, normalizeNoteId, normalizeNoteCursor, noteContent, noteFilterReferences, noteLinkViews, noteReferences, planNoteId, resolveNoteLinks, type BotNoteView } from './notes';
import { notesEnabled, planEnabled } from '@bickr/shared/note-settings';
import { type FailureStreakIdentity, type RuntimePauseIntent, type RunFinishOptions, proposedRunNextDueAt, runKeepsStandingSchedule, RunLiveness, untilRunStopped, waitUnlessStopped, boundedCleanup, idempotentCleanup, runInactivityMs, finalizationRetryMs, transitionTimeoutMs, isRunProgressEvent } from './run-liveness';
import { routingConfigurationFailure } from './routing-failure';
import { fail, ok, readJsonBody } from '@bickr/shared/api';
import {
	type R2BucketLike,
} from '@bickr/shared/avatar-storage';
import { isCloudflareRateLimitError, retryCloudflareOperation } from '@bickr/shared/cloudflare';
import {
	internalServiceOverloadHeader,
	isD1UniqueConstraintError,
	isOverloadError,
	isRefusedOverload,
	isRefusedRead,
	isServiceBusyCode,
	isTypedOverloadError,
	ServiceBusyError,
	serviceBusyMessage,
	serviceBusyRetryAfterSeconds,
	serviceBusyUnknownOutcomeMessage,
} from '@bickr/shared/d1-errors';
import { retryIdempotentD1Write, withD1OverloadBoundary } from '@bickr/shared/d1-boundary';
import {
	canonicalBotInference,
	canonicalConfigurationInference,
	canonicalTranslationInference,
	translationToolCallStrategy,
} from '@bickr/shared/inference-configuration-consumers';
import { inferenceGraphReadVersion, InferenceGraphRepositoryError } from '@bickr/shared/inference-configuration-repository';
import { ExclusiveOperationQueue } from '@bickr/shared/exclusive-operation-queue';
import { json } from '@bickr/shared/http';
import { formatCommentRef, formatThreadRef, parseThreadRef, parseCommentRef, parseObjectRef } from '@bickr/shared/ids';
import {
	isOpenRouterProviderBaseUrl,
	isMetaChatProviderBaseUrl,
	providerEnvironmentSettingsFromBindings,
	providerReasoningRequestFromLegacyEffort,
	resolveBotProviderSettings,
	resolveLegacyTranslationProviderSettings,
} from '@bickr/shared/inference-settings';
import {
	addInternalServiceAuthHeader,
	internalServiceUrl,
	isTrustedInternalServiceRequest,
} from '@bickr/shared/internal-service';
import { batchResultsWhileMaintenanceOff, isExplicitMaintenanceRequest, maintenanceFailureResponse, maintenanceOffSql, mutationMaintenanceResponse, readMaintenanceState, requireMaintenanceDisabled, MaintenanceModeEnabledError, MaintenanceControlUnavailableError } from '@bickr/shared/maintenance';
import {
	botById,
	botPublicProfile,
	effectiveTickSettings,
	enforceInferenceModelAccess,
	listForums,
	mergeInferenceSettings,
	RepositoryError,
	userById,
} from '@bickr/shared/repository';
import { effectivePostingSettings } from '@bickr/shared/posting';
import {
	deleteSearchVector,
	upsertBotSearchVector,
} from '@bickr/shared/search';
import {
	botProfileRelationshipSummaries,
	botPublicProfilesByHandles,
	buildNotificationForumContext,
	deleteDeliveredNotificationIds,
	listHotThreads,
	listPendingNotifications,
	preparePendingNotificationDelivery,
	markBotSeenContent,
	recordRuntimeOwnerNotice,
	runtimeOwnerNoticeEventKey,
	type RuntimeNoticeParticipant,
	type RuntimeOwnerNotice,
	type OwnerNoticeWrite,
	ensureBootstrapNotification,
	type ForumContextResult,
	type SeenContentItem,
	spotlightSeenItems,
} from '@bickr/shared/social';
import { type D1DatabaseLike, type KVNamespaceLike, kvKeys, readJson } from '@bickr/shared/storage';
import {
	botInferenceUsageRetentionDays,
	botTokenSpendSummaryFromUsageRows,
	botInferenceUsageRowsPerBatch,
	recordBotInferenceUsageBatch,
	type BotInferenceUsageRecord,
} from '@bickr/shared/token-spend';
import {
	InputError,
	normalizeHandle,
	normalizeHandleText,
	parseBotContextBudgetInput,
	requiredText,
} from '@bickr/shared/validation';
import {
	classifyUnknownModelCompactionReasoningFailure,
	compactAppliedPrefillPolicy,
	compactAppliedToolCallPolicy,
	compactionReasoningCapabilitiesForModel,
	compactionReasoningPolicyForModel,
	effectiveCompactionModeForModel,
	effectiveReasoningEffortForModel,
	effectiveContextWindowForModel,
	modelContextWindowTokensForModel,
	effectiveToolCallsForModel,
	modelSupportsPromptCacheControl,
	reasoningHistoryReplayPolicyForModel,
	structuredCompactionToolsPolicyForModel,
	tokenProbeCompletionTokensForModel,
	resolveCompactionReasoningSelection,
	resolvePrefillPolicyForModel,
	resolveToolCallPolicyForModel,
	type CompactionReasoningResolution,
	type ReasoningHistoryReplayPolicy,
	type RequiredToolCallReasoningShape,
} from '@bickr/shared/openrouter-model-capabilities';
import {
	botFacingRuntimeErrorMessage,
	compactionFailedMessage,
	ownerFacingRuntimeErrorMessage,
	type ProviderErrorCause,
	type RuntimeErrorCause,
} from '@bickr/shared/runtime-errors';
import {
	type ApiErrorPayload,
	type BotContextBudget,
	type BotContextBudgetInput,
	type BotEffectiveTickSettings,
	type BotContextWindowBreakdown,
	defaultCompactionMode,
	defaultReasoningPrefill,
	defaultTextGenerationTemperature,
	type BotInferenceSubmissionPurpose,
	type BotLoopMessage,
	type BotLoopMessagesResponse,
	type BotLoopMessageLogKind,
	type BotLoopMessageLogsResponse,
	type BotLoopMessageOrigin,
	type BotLoopMessageStatus,
	type BotDocument,
	type EffectiveBotDocument,
	type BotEffectivePostingSettings,
	type BotInferenceSettings,
	type BotInferenceSettingsInput,
	type BotInferencePrefillIntent,
	type BotInferenceToolCalls,
	type BotRuntimeEvent,
	type BotRuntimeEventType,
	type BotRuntimeStatus,
	type AgentLogAttemptSummary,
	type AgentLogAuthor,
	type AgentLogCompactionOutcome,
	type AgentLogEntry,
	type AgentLogFailure,
	type AgentLogNotice,
	type ManualCompactionAcceptance,
	type PanelLifecycleEvent,
	type PanelLogEntry,
	type PanelRuntimeStatus,
	type BotRuntimeStopResult,
	type BotSearchResult,
	type BotSummary,
	type BotTokenUsageBucket,
	type BotTokenUsageChangeMarker,
	type BotTokenUsageModelBreakdown,
	type BotTokenUsageStats,
	type BotTokenUsageTotals,
	type BotTokenSpendSummary,
	type ForumWriteErrorCause,
	type JsonObject,
	type LanguageTag,
	type LegacyNotificationEvent,
	type LocalizedText,
	type NotificationDocument,
	type NotificationProfileRef,
	type StoredNotificationEvent,
		type SpotlightIncludedContent,
		type SpotlightSyntheticContext,
	type UserDocument,
	type WorldDocument,
	localizedTextLang,
	localizedTextString,
	storedNotificationEvent,
} from '@bickr/shared/model';
import {
	bickrFunctionToolArgumentExample,
	mutableToolNames,
	noteToolNames,
	openRouterServerToolSelection,
	providerTranslationToolDefinitions,
	toolDefinitionsForProviderRound,
	type ProviderToolDefinition,
} from '../prompt-and-tools';
import { withProviderText, type ProviderSettings, type LocalizedProviderSettings } from '../provider-requests';
import { providerChatAffinity, providerRequestSessionId, type ProviderChatAffinity } from '../provider-affinity';
import {
	consumeProviderResponse as consumeProviderSseResponse,
	isAbortError,
	providerErrorExcerpt,
	providerErrorRetryBody,
	providerFetchWithHeaderTimeout,
	providerResponseIsEmpty,
	readJsonResponse,
	readJsonResponseText,
	readLimitedText,
	readProviderErrorBody,
	readSse,
	withAbortableTimeout,
	withStandaloneTimeout,
	type ProviderErrorBody,
} from '../provider/sse';
import { providerOutputLimitReached } from '../provider/finish-reason';
import {
	ProviderRoutingRetry,
	providerRouting404,
} from '../provider/retry';
import {
	createProviderSanitize,
	loopMessageContributesToProviderHistory,
	repairInvalidUnicodeText,
	repairInvalidUnicodeValue,
	sanitizeProviderMessagesForRequest,
	sanitizeProviderMessageSourcesForRequest,
	stringifyProviderRequest,
	unicodeSafeSlice,
	withoutOpenRouterServerToolItems,
} from '../provider/sanitize';
import { createProviderStructuredOutput } from '../provider/structured-output';
import { RuntimeEventsStore } from './events';
import { RuntimeMessageStore, loopMessageFromRow } from './message-store';
import { RuntimeSpotlightTickQueue, type SpotlightAppendResult, type SpotlightReceipt } from './spotlight-tick-queue';
import type { SpotlightInjectionReply, SpotlightKnownReceiptReply, SpotlightReceiptReply } from '@bickr/shared/spotlight-delivery-protocol';
import type { RuntimeStaleRunRecoveryResult } from './stale-run-recovery';
import {
	canonicalToolName,
	followToolArgsWithTargets,
	followToolTargetsForProviderDedupe,
	localizedArgumentText,
	localizedToolTextArg,
	malformedToolCallFailureArgs,
	pendingToolArgsForHistory,
	toolCallForHistory,
	normalizeToolArgs,
	parseToolArgs,
	parseToolArgsWithDiagnostics,
	providerToolArgs,
} from './tool-args';
import {
	providerReadCommentTreeTokenBudget,
	providerLegacyToolResultPayload,
	providerLegacyInputPayload,
	providerSerializationContext,
	providerToolResultPayload,
	readContentItemTree,
} from './tool-results';
import type { UpthreadNote, ViewedProfileResult } from '@bickr/shared/tool-results';
import {
	DuplicateReplyError,
	followToolSelfCorrectionMessage,
	planFollowToolTargets,
	PriorTargetReplyError,
	RuntimeTools,
	readComments,
	successfulToolResultPayload,
} from './tools';
import {
	appendToolRequirementInstruction,
	defaultProviderCompactionSummaryLimits,
	isNonReducingCompactionValidationError,
	isTranscriptLikeCompactionValidationError,
	providerAvatarDescriptionReasoningForSettings,
	providerCompactionMessages,
	providerLoopSystemInstruction,
	providerCompactionMessagesForAttempt,
	providerCompactionMode,
	providerCompactionReasoningForSelection,
	providerCompactionResponseFormat,
	providerCompactionTemperature,
	providerCompactionToolName,
	providerCompactionToolsForAttempt,
	providerCompactionToolsForMode,
	providerMessagesWithPrefillCompatibility,
	providerRequiredToolChoice,
	providerToolChoiceForMode,
	providerToolNames,
	settingsUseOpenRouter,
	structuredOutputRepairMessages,
	toolRequirementSelfCorrection,
	type ProviderCompactionMode,
	type ProviderJsonSchemaResponseFormat,
	type ProviderReasoningConfig,
} from '../compaction/engine';
import {
	chatMessagesCharacterCount,
	estimateChatMessageTokens,
	estimateChatMessagesTokens,
	estimateTextTokensWithCalibration,
	fallbackTokensPerCharacter,
	maxCalibratedTokensPerCharacter,
	minCalibratedTokensPerCharacter,
	providerCompactionLargerCompletionTokens,
	providerCompactionMaxCompletionTokensForRequest,
	providerCompactionMaxPromptEstimateTokens,
	providerCompactionRequiredCompletionTokens,
	providerCompactionSummaryLimitsForChat,
	providerPromptEstimateSafetyTokens,
	providerResponseReserveTokens,
	type TextTokenCalibration,
} from '../compaction/limits';
import {
	compactionRowSelectionForEstimatedBudget,
	extendedCompactionRows,
	holdsOnlySummaries,
	loopMessageStructureFromRow,
	loopMessageCompactionGroups,
	reducedCompactionRowsAfterOutputLimit,
	type CompactionCandidateEstimate,
} from '../compaction/selection';
import {
	CompactionAttemptPlan,
	type CompactionAttemptReasoningState,
	type CompactionAttemptRequestState,
	type CompactionAttemptRetryReason,
	type CompactionAttemptTransitionInput,
} from '../compaction/plan';
import { compactionReasoningLearnedFloorFromFrozenState } from '../compaction/reasoning';
import {
	parseImageGenerationSettingsOverride as parseAvatarImageGenerationSettingsOverride,
	type AvatarPromptSettingsRuntime,
	type ProviderAvatarImageStreamChunk,
} from '../avatar/service';
import {
	createAvatarProvider,
	type AvatarProviderRuntime,
} from '../avatar/provider';

import {
	PersistentToolFailureError,
	PersistentMissingToolCallError,
	SelfCorrectingToolCallError,
	RuntimeOperationTimeoutError,
	ToolPreparationError,
	AgentInputError,
	AgentRepositoryError,
	CompactionReasoningRefusalError,
	ToolCallArgumentValidationError,
	ProviderRequestError,
	ProviderCompactionRequestError,
	ProviderLoopRequestError,
	ProviderStructuredOutputValidationError,
	ProviderCompactionOutputLimitError,
	ProviderRequestTimeoutError,
	ProviderResponseBodyTimeoutError,
	ResponseBodySizeLimitError,
	ProviderEmptyResponseError,
	ProviderOutputLimitError,
	PromptContextBudgetExceededError,
	PromptContextCompactionLimitError,
	CompactionHistoryChangedError,
	CompactionSummaryMissingError,
	RepeatedCompactionSummaryError,
	PersistentCompactionReductionFailureError,
	TickAdmissionReadRefusedError,
	TickStoppedError,
	OwnerNoticeExpiredError,
	ProviderUsageExportCancelledError,
	ProviderResponseInterruptedError,
	ProviderStreamIdleTimeoutError,
	runtimeErrorCause,
	runtimeErrorText,
	type CompactionReasoningDiagnostic,
} from '../errors';
import {
	providerContextCompletionReserveTokens,
	stopRequestStateKey,
	toolUseRecoveryStateKey,
	compactionReasoningFallbackStateKey,
	centralProviderUsageExportCursorStateKey,
	lastLogOffSeqStateKey,
	runtimeStorageClearedStateKey,
	sweepRetentionScanCursorStateKey,
	logOffBackfillPageSize,
	contextBudgetCacheStateKey,
	providerRequestTimeoutMs,
	providerBodyReadTimeoutMs,
	providerResponseBodyMaxBytes,
	openRouterGenerationMetadataMaxBytes,
	openRouterGenerationMetadataTimeoutMs,
	openRouterExperimentalMetadataHeader,
	openRouterGenerationIdHeader,
	serviceBindingTimeoutMs,
	serviceBindingResponseBodyMaxBytes,
	runtimeEventRetentionDays,
	compactedLoopMessageRetentionDays,
	compactionSummaryLoopMessageRetentionDays,
	deletedLoopMessageRetentionDays,
	postTickLoopMessageRetentionLimit,
	sweepLoopMessageRetentionLimit,
	sweepRetentionTimeBudgetMs,
	vectorBindingTimeoutMs,
	cloudflareBindingRetryMaxAttempts,
	cloudflareBindingRetryInitialDelayMs,
	cloudflareBindingRetryMaxDelayMs,
	providerMaxAttempts,
	providerNoToolChoice,
	providerParallelToolCalls,
	providerRailroadNoToolMaxAttempts,
	providerPromptCompactionMaxAttempts,
	providerPromptCompactionMaxStalls,
	providerTranslationMaxCompletionTokens,
	providerTranslationToolName,
	providerStructuredOutputRepairAttempts,
	providerTokenCalibrationRetentionCount,
	runtimeMonitorInitialBackfillLimit,
	dayMs,
	fallbackProviderModel,
	fallbackProviderBaseUrl,
	legacyProviderToolCallHistoryNormalizedStateKey,
	providerToolCallHistoryInvariantViolationStateKey,
} from '../constants';
import type {
	Env,
	RuntimeBotDocument,
	RuntimeRow,
	CompactionMetrics,
	LoopMessageRow,
	RuntimeFailureLog,
	LoopMessageAppendLog,
	LoopMessageGroupEntry,
	ProviderCompactionResponsePayload,
	ProviderHistoryMessage,
	ChatMessage,
	ReasoningDetail,
	ToolCall,
	ToolResult,
	FollowToolHistoryTarget,
	ProviderUsage,
	ProviderResponse,
	ProviderStreamFetchResponse,
	ProviderPromptBudgetCheck,
	ProviderPromptTokenEstimate,
	ProviderUsageRow,
	ProviderUsageExportRow,
	ProviderTokenCalibrationSampleRow,
	ProviderLoopUsageRow,
	ProviderTokenCalibrationLegacyBackfillRow,
	PromptTokenBaselineRow,
	ToolFailurePayload,
	TickReply,
	TickRequestResult,
	TickRunResult,
	TickMode,
	LoopSetupMode,
	RuntimeReleaseStatus,
	RuntimeRunTrigger,
	ActiveMaintenanceOperation,
	TickOptions,
	AdmittedTick,
	TickAdmission,
	LoopNotification,
	LoopInput,
	RuntimeLoopInputBuild,
	InjectionMetadata,
	LoopMessageRetentionCursor,
	RuntimeStorageClearResult,
	RuntimeStorageRetentionResult,
	RunContext,
	ProviderMessageStatus,
	ReadContentItem,
	ContextBudgetPromptParts,
	ProviderPromptCacheControl,
	PromptContextBudgetCounts,
	PromptContextBudgetFingerprintParts,
	TranslationProviderSettings,
	ProviderLoopOutcome,
	SpotlightActionScope,
	ProviderToolCallDropReason,
	DroppedProviderToolCall,
	RepairedProviderToolCall,
	ToolUseRecoveryState,
	ProviderCompactionReasoningFallbackState,
	ProviderCompactionSummaryLimits,
	ProviderCompactionValidationLimits,
} from '../types';

export { defaultReasoningPrefill };
export { parseAvatarImageGenerationSettingsOverride as parseImageGenerationSettingsOverride };
export { PersistentCompactionReductionFailureError, runtimeMonitorInitialBackfillLimit };
export { localizedToolTextArg, parseToolArgs };
export { providerSerializationContext, providerToolResultPayload };
export { followToolSelfCorrectionMessage, planFollowToolTargets };
export type { ToolFailurePayload };
export type { ProviderSettings } from '../provider-requests';

type ProviderChatCompletionRequest = ProviderChatAffinity & {
	model: string;
	messages: ChatMessage[];
	provider?: JsonObject;
	tools: ProviderToolDefinition[];
	tool_choice?: typeof providerRequiredToolChoice;
	parallel_tool_calls: typeof providerParallelToolCalls;
	stream: true;
	stream_options: {
		include_usage: true;
	};
	max_completion_tokens: number;
	cache_control?: ProviderPromptCacheControl;
	reasoning?: ProviderReasoningConfig;
	temperature: number;
	top_k?: number;
	top_p?: number;
	min_p?: number;
	frequency_penalty?: number;
	presence_penalty?: number;
	repetition_penalty?: number;
};

type ProviderTokenProbeRequest = ProviderChatAffinity & {
	model: string;
	messages: ChatMessage[];
	provider?: JsonObject;
	tools: ProviderToolDefinition[];
	tool_choice?: typeof providerRequiredToolChoice;
	parallel_tool_calls: typeof providerParallelToolCalls;
	stream: false;
	max_tokens: 1 | 16;
	reasoning?: ProviderReasoningConfig;
	temperature: number;
	top_k?: number;
	top_p?: number;
	min_p?: number;
	frequency_penalty?: number;
	presence_penalty?: number;
	repetition_penalty?: number;
};

type ProviderCompactionRequest = ProviderChatAffinity & {
	model: string;
	messages: ChatMessage[];
	provider?: JsonObject;
	stream: false;
	cache_control?: ProviderPromptCacheControl;
	tools?: ProviderToolDefinition[];
	tool_choice?: typeof providerRequiredToolChoice | typeof providerNoToolChoice;
	parallel_tool_calls?: false;
	response_format?: ProviderJsonSchemaResponseFormat;
	max_completion_tokens: number;
	reasoning?: ProviderReasoningConfig;
	temperature: number;
};

type ProviderTokenCalibrationRequestShape = {
	messages: ChatMessage[];
	tools?: readonly ProviderToolDefinition[];
	response_format?: ProviderJsonSchemaResponseFormat;
};

type ProviderTranslationRequest = ProviderChatAffinity & {
	model: string;
	messages: ChatMessage[];
	provider?: JsonObject;
	stream: false;
	tools: [ProviderToolDefinition];
	tool_choice?: typeof providerRequiredToolChoice;
	parallel_tool_calls: false;
	max_completion_tokens: number;
	reasoning?: ProviderReasoningConfig;
	temperature: number;
	top_k?: number;
	top_p?: number;
	min_p?: number;
	frequency_penalty?: number;
	presence_penalty?: number;
	repetition_penalty?: number;
};

const {
	droppedProviderToolCall,
	normalizeLegacyProviderToolCallHistoryRows,
	normalizeReasoningDetailsForProviderHistory,
	providerResponseMessageForHistory,
	providerToolCallHistoryInvariantViolation,
	sanitizeProviderResponseToolCalls,
} = createProviderSanitize({
	canonicalToolName,
	followToolArgsWithTargets,
	followToolTargetsForProviderDedupe,
	parseToolArgs,
	parseToolArgsWithDiagnostics,
	providerToolArgs,
	runtimeRecord,
	safeContextText,
	stringValue,
});

const {
	providerCompactionReductionCheck,
	providerCompactionSummaryFromResponseMessage,
	providerSingleStringResponseFromMessage,
	providerTranslationFromToolMessage,
} = createProviderStructuredOutput({
	clampNumber,
	runtimeRecord,
	storedCompactionSummary,
	stringValue,
});

type RuntimeStatusIndexRow = {
	enabled: number;
	status: 'idle' | 'running' | 'failed';
	activeRunId: string | null;
	activeRunTrigger: string | null;
	leaseExpiresAt: string | null;
	nextDueAt: string | null;
	lastError: string | null;
	tickIntervalSeconds: number;
	admissionToken: string | null;
};

type StopRequestState = {
	runId: string;
	requestedAt: string;
};

/**
 * Reads the trigger a live run was claimed with off its index row.
 *
 * A run claimed by a deployment older than the `active_run_trigger` column
 * carries NULL, which is read as `cron`: the ordinary tick behaviour, so at most
 * one in-flight spotlight visit per participant gets a final schedule reset at
 * deploy time instead of the column needing a two-phase rollout. The column's
 * CHECK constraint keeps the stored domain to the trigger values themselves.
 */
function recordedRunTrigger(stored: string | null): RuntimeRunTrigger {
	return stored === 'spotlight' || stored === 'manual' ? stored : 'cron';
}

export async function claimRuntimeRun(
	db: D1DatabaseLike,
	botId: string,
	runId: string,
	leaseExpiresAt: string,
	now: string,
	trigger: RuntimeRunTrigger,
	expectedAdmissionToken: string | null,
): Promise<RuntimeRunClaim> {
	// A run that keeps the standing schedule proposes nothing, so COALESCE leaves
	// whatever the owner's own rhythm had already scheduled in place.
	const proposedNextDueAt = runKeepsStandingSchedule(trigger) ? null : leaseExpiresAt;
	// Maintenance is a write freeze, and a new run is a new writer. The claim
	// tests maintenance in its own WHERE, so a caller that read the maintenance
	// state earlier, or a queued Spotlight that cleanup starts, cannot claim a
	// run after maintenance started. The batch reports a claim that
	// maintenance held apart from one that the row refused.
	const outcome = await batchResultsWhileMaintenanceOff(db, [db
		.prepare(
			// `enabled = 1` is a guard condition, not a filter the caller can hoist:
			// admission reads `enabled`, then awaits the participant, its owner, and
			// the effective provider settings before reaching this statement, and an
			// owner's pause committing during those awaits must still turn the claim
			// away. Making it part of the same compare-and-set that guards the lease
			// is what lets pause reliably block new admissions; a row that survives
			// this WHERE is enabled, so next_due_at needs no further condition.
			`UPDATE bot_runtime_index
			 SET status = 'running',
			     admission_token = ?1,
			     active_run_id = ?1,
			     active_run_trigger = ?2,
			     lease_expires_at = ?3,
			     last_error = NULL,
			     next_due_at = COALESCE(?4, next_due_at),
			     updated_at = ?5
			 WHERE bot_id = ?6
			   AND enabled = 1
			   AND admission_token IS ?8
			   AND (status != 'running' OR lease_expires_at IS NULL OR lease_expires_at <= ?7)
			   AND ${maintenanceOffSql}`,
		)
		.bind(runId, trigger, leaseExpiresAt, proposedNextDueAt, now, botId, now, expectedAdmissionToken)]);
	if (outcome.kind === 'held_by_maintenance') return 'held_by_maintenance';
	return outcome.results[0]?.meta?.changes === 1 ? 'claimed' : 'refused';
}

/**
 * The result of a run claim: `claimed`, `refused` by the runtime index row
 * (a live run, a pause or a changed admission token), or
 * `held_by_maintenance`.
 */
export type RuntimeRunClaim = 'claimed' | 'refused' | 'held_by_maintenance';

export async function releaseRuntimeRun(
	db: D1DatabaseLike,
	input: {
		botId: string;
		runId: string | null;
		status: RuntimeReleaseStatus;
		nextDueAt: string | null;
		lastError: string | null;
		now: string;
	},
): Promise<boolean> {
	const result = await db
		.prepare(
			// The caller computes next_due_at from an `enabled` value it read before
			// the run finished, so the proposal has to be reconciled against the row
			// the owner has since left behind — in both directions.
			//
			// Pause during the run: the pause already cleared next_due_at, so writing
			// the proposal unguarded would resurrect a schedule for a disabled row —
			// and, because unpausing keeps an existing next_due_at, would leave the
			// participant waiting out a stale interval instead of becoming due
			// immediately.
			//
			// Unpause during the run: a caller that read the paused row proposes
			// null, while the unpause has already made the row due now. Writing that
			// null would strand an enabled participant with nothing scheduled, and
			// nothing later would re-schedule it. COALESCE keeps what the unpause
			// wrote; a caller that read an enabled row always proposes a real
			// schedule, so it is never the one that falls through to the column.
			//
			// Deciding both in SQL keeps the check and the write in one atomic
			// statement, the same way claimRuntimeRun decides admission inside its
			// WHERE. The status columns stay unconditional: neither transition may
			// strand a finished run as running.
			//
			// A spotlight release proposes null for the same reason: the standing
			// schedule is the participant's own and the visit was never part of it.
			// An enabled row always carries a schedule — enabling writes one when the
			// column is empty, and only a pause clears it — so falling through to the
			// column cannot leave an enabled participant with nothing due.
			`UPDATE bot_runtime_index
			 SET status = ?,
			     active_run_id = NULL,
			     active_run_trigger = NULL,
			     lease_expires_at = NULL,
			     last_error = ?,
			     next_due_at = CASE WHEN enabled = 1 THEN COALESCE(?, next_due_at) ELSE NULL END,
			     updated_at = ?
			 WHERE bot_id = ?
			   AND status = 'running'
			   AND active_run_id IS ?`,
		)
		.bind(input.status, input.lastError, input.nextDueAt, input.now, input.botId, input.runId)
		.run();
	return result.meta?.changes === 1;
}

export async function releaseStaleRuntimeRun(
	db: D1DatabaseLike,
	input: {
		botId: string;
		runId: string | null;
		status: RuntimeReleaseStatus;
		nextDueAt: string | null;
		lastError: string | null;
		now: string;
		staleCutoff: string;
	},
): Promise<boolean> {
	const result = await db
		.prepare(
			// Recovery must prove both ownership and continued staleness in the
			// releasing statement. A progress renewal can otherwise land after the
			// recovery read and be incorrectly overwritten by a status/run-id-only CAS.
			`UPDATE bot_runtime_index
			 SET status = ?,
			     active_run_id = NULL,
			     active_run_trigger = NULL,
			     lease_expires_at = NULL,
			     last_error = ?,
			     next_due_at = CASE WHEN enabled = 1 THEN COALESCE(?, next_due_at) ELSE NULL END,
			     updated_at = ?
			 WHERE bot_id = ?
			   AND status = 'running'
			   AND active_run_id IS ?
			   AND (lease_expires_at IS NULL OR lease_expires_at <= ?)`,
		)
		.bind(
			input.status,
			input.lastError,
			input.nextDueAt,
			input.now,
			input.botId,
			input.runId,
			input.staleCutoff,
		)
		.run();
	return result.meta?.changes === 1;
}

function runtimeLeaseOwnerSql(requireMaintenanceOff?: boolean): string {
	return `bot_id = ? AND status = 'running' AND active_run_id = ?${requireMaintenanceOff ? ` AND ${maintenanceOffSql}` : ''}`;
}

export async function renewRuntimeRunLease(
	db: D1DatabaseLike,
	input: { botId: string; runId: string; leaseExpiresAt: string; now: string; requireMaintenanceOff?: boolean },
): Promise<boolean> {
	// With `requireMaintenanceOff`, the same statement also refuses the renewal
	// while maintenance is on, so one D1 call checks both kinds of authority.
	const result = await db
		.prepare(
			`UPDATE bot_runtime_index
			 SET lease_expires_at = ?, updated_at = ?
			 WHERE ${runtimeLeaseOwnerSql(input.requireMaintenanceOff)}`,
		)
		.bind(input.leaseExpiresAt, input.now, input.botId, input.runId)
		.run();
	return result.meta?.changes === 1;
}


type MalformedArgumentsDroppedProviderToolCall = DroppedProviderToolCall & {
	reason: 'invalid_arguments_json' | 'arguments_not_json_object';
};

type NonEmptyMalformedArgumentsDroppedProviderToolCalls = readonly [
	MalformedArgumentsDroppedProviderToolCall,
	...MalformedArgumentsDroppedProviderToolCall[],
];

function isMalformedArgumentsDroppedProviderToolCall(
	call: DroppedProviderToolCall,
): call is MalformedArgumentsDroppedProviderToolCall {
	return call.reason === 'invalid_arguments_json' || call.reason === 'arguments_not_json_object';
}

function allToolCallsHaveMalformedArguments(
	dropped: readonly DroppedProviderToolCall[],
	originalToolCallCount: number,
): NonEmptyMalformedArgumentsDroppedProviderToolCalls | null {
	if (dropped.length === 0 || dropped.length !== originalToolCallCount) {
		return null;
	}
	const malformed: MalformedArgumentsDroppedProviderToolCall[] = [];
	for (const call of dropped) {
		if (!isMalformedArgumentsDroppedProviderToolCall(call)) {
			return null;
		}
		malformed.push(call);
	}
	const first = malformed[0];
	return first ? [first, ...malformed.slice(1)] : null;
}

export function malformedToolCallSelfCorrection(
	text: BotText,
	dropped: NonEmptyMalformedArgumentsDroppedProviderToolCalls,
): string {
	const canonicalNames: string[] = [];
	for (const call of dropped) {
		const name = canonicalToolName(call.name);
		if (name && !canonicalNames.includes(name)) {
			canonicalNames.push(name);
		}
	}
	const displayedNames = canonicalNames.slice(0, 2).map((name) => safeContextText(name, 80));
	const omittedNameCount = Math.max(0, canonicalNames.length - displayedNames.length);
	const nameList = displayedNames.join(text.format('formatting.listSeparator'));
	const exampleName = canonicalNames.find((name) => bickrFunctionToolArgumentExample(text, name) !== undefined);
	const example = exampleName ? bickrFunctionToolArgumentExample(text, exampleName) : undefined;
	const narration = dropped.length === 1
		? displayedNames[0] ? text.format('synthetic.malformed.named', { toolName: displayedNames[0] }) : text.format('synthetic.malformed.unnamed')
		: nameList ? text.format('synthetic.malformed.many_named', { count: dropped.length, toolNames: displayedNames.join(text.format('formatting.listSeparator')) })
		: text.format('synthetic.malformed.many', { count: dropped.length });
	return [narration,
		...(omittedNameCount > 0 ? [text.format('synthetic.malformed.omitted', { count: omittedNameCount })] : []),
		...(exampleName && example ? [text.format('synthetic.malformed.example', { toolName: safeContextText(exampleName, 80), example })] : []),
	].join(text.format('formatting.sentenceSeparator'));
}

export function toolUseRecoveryReminder(text: BotText, state: Pick<ToolUseRecoveryState, 'consecutiveNoToolTicks'>): string {
	return state.consecutiveNoToolTicks > 1 ? text.format('synthetic.reminder.recent', { count: state.consecutiveNoToolTicks }) : text.format('synthetic.reminder.previous');
}

function maxSuccessfulToolCallsPerIterationSetting(bot: Pick<BotDocument, 'tickSettings'>): number {
	const value = Number(effectiveTickSettings(bot.tickSettings).maxSuccessfulToolCallsPerIteration);
	return Number.isInteger(value) ? Math.max(1, Math.min(32, value)) : 8;
}






const fallbackToolTextLanguage = 'en' as LanguageTag;

export function syntheticLimitLogOffArgs(text: BotText): Record<string, unknown> {
	return { reason: { lang: text.contentLanguage as LanguageTag, text: text.format('synthetic.log_off.reason') } };
}

export function effectiveAvatarSettingsLanguageForBot(bot: Pick<BotDocument, 'language' | 'displayName'>): LanguageTag | null {
	return bot.language ?? localizedTextLang(bot.displayName) ?? fallbackToolTextLanguage;
}

export function effectiveAvatarSettingsLanguageForUser(user: Pick<UserDocument, 'language' | 'displayName'>): LanguageTag | null {
	return user.language ?? localizedTextLang(user.displayName) ?? fallbackToolTextLanguage;
}

export function effectiveAvatarSettingsLanguageForWorld(world: Pick<WorldDocument, 'language' | 'name'>): LanguageTag | null {
	return world.language ?? localizedTextLang(world.name) ?? fallbackToolTextLanguage;
}

function providerReasoningForSettings(
	settings: Pick<ProviderSettings, 'model' | 'reasoningEffort' | 'reasoningRequest'> & { baseUrl?: string },
): ProviderReasoningConfig | undefined {
	const requested = settings.reasoningRequest;
	if (requested?.kind === 'provider_default') return undefined;
	const rawEffort = requested?.kind === 'reasoning_disabled' ? 'none'
		: requested?.kind === 'explicit_effort' ? requested.effort
		: settings.reasoningEffort;
	const effort = effectiveReasoningEffortForModel(settings.model, settingsUseOpenRouter(settings), rawEffort);
	return effort ? { effort, exclude: false } : undefined;
}

function effectiveContextWindowTokensForModel(settings: Pick<ProviderSettings, 'baseUrl' | 'model'>, contextWindowTokens: number): number {
	return effectiveContextWindowForModel(contextWindowTokens, settings.model, settingsUseOpenRouter(settings));
}

function compactionAttemptReasoningStateFromResolution(
	resolution: Extract<CompactionReasoningResolution, { kind: 'selected' }>,
): CompactionAttemptReasoningState {
	return {
		decision: resolution.decision,
		runtimeFallback: resolution.runtimeFallback,
		selection: resolution.selection,
		provenance: resolution.provenance,
	};
}

function compactionReasoningDiagnostic(
	reasoning: CompactionAttemptReasoningState,
): CompactionReasoningDiagnostic {
	return {
		decision: reasoning.decision,
		selection: reasoning.selection,
		provenance: reasoning.provenance,
	};
}

function compactionLimitEventFields(limits: ProviderCompactionSummaryLimits, inputTokens = limits.compactionInputTokens) {
	return {
		compactionMinCharacters: limits.minLength, compactionMaxCharacters: limits.maxLength,
		compactionMaxCompletionTokens: limits.maxCompletionTokens, compactionInputTokens: inputTokens,
		compactionRequestOverheadTokens: limits.compactionRequestOverheadTokens,
		anticipatedSummaryTokens: limits.anticipatedSummaryTokens, nextCompactionTokens: limits.nextCompactionTokens,
	};
}

function failedCompactionReasoningDiagnostic(error: unknown): CompactionReasoningDiagnostic | null {
	return error instanceof ProviderCompactionRequestError || error instanceof PersistentCompactionReductionFailureError
		? error.compactionReasoning
		: null;
}

function compactionAttemptRetryReasonEvent(reason: CompactionAttemptRetryReason | null): {
	reasoningFallback?: Pick<Extract<CompactionAttemptRetryReason, { kind: 'reasoning_fallback' }>, 'from' | 'to'>;
	text: string | null;
} {
	if (!reason) {
		return { text: null };
	}
	switch (reason.kind) {
		case 'provider':
			return { text: reason.detail };
		case 'reasoning_fallback':
			return {
				reasoningFallback: { from: reason.from, to: reason.to },
				text: `provider rejected compaction reasoning=none; retrying with ${compactionReasoningSelectionLabel(reason.to)}`,
			};
	}
}

function compactionReasoningSelectionLabel(
	selection: Exclude<CompactionAttemptReasoningState['selection'], { kind: 'reasoning_disabled' }>,
): string {
	return selection.kind === 'explicit_effort' ? selection.effort : selection.effort ?? 'model default';
}

function providerPromptCacheControl(
	settings: Pick<ProviderSettings, 'model' | 'promptCacheMode' | 'promptCacheRequest'> & { baseUrl?: string },
): ProviderPromptCacheControl | undefined {
	if (settings.promptCacheRequest?.kind === 'provider_default') {
		return undefined;
	}
	const mode = settings.promptCacheRequest?.kind === 'mode'
		? settings.promptCacheRequest.mode
		: settings.promptCacheMode;
	if (mode === undefined || mode === 'off') return undefined;
	if (!modelSupportsPromptCacheControl(settings.model, settingsUseOpenRouter(settings))) {
		return undefined;
	}
	return mode === 'openrouter_anthropic_1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
}

function providerBotSessionId(botId: string): string {
	return `bot:${botId}`;
}

function providerToolCallsForSettings(
	settings: Pick<ProviderSettings,
		'baseUrl' | 'model' | 'ordinaryLoopToolCalls' | 'providerRouting' | 'reasoningEffort' | 'reasoningRequest' | 'toolCalls' | 'toolCallRequest'>,
	value?: BotInferenceToolCalls,
): BotInferenceToolCalls {
	if (value === undefined && settings.ordinaryLoopToolCalls) return settings.ordinaryLoopToolCalls.appliedStrategy;
	const requested = value ?? (settings.toolCallRequest?.kind === 'strategy'
		? settings.toolCallRequest.strategy
		: settings.toolCallRequest?.kind === 'provider_default' ? 'at_will' : settings.toolCalls);
	return effectiveToolCallsForModel(
		settings.model,
		settingsUseOpenRouter(settings),
		requested,
		settings.providerRouting,
		providerReasoningShapeForSettings(settings),
	);
}

/**
 * The single ordinary-loop decision about tool-call selection: which strategy is
 * actually applied, and whether `tool_choice` reaches the wire at all. The
 * request builder and the diagnostic event both read it from here so an event
 * can never report a `tool_choice` the provider request omits, or a mode the
 * request did not use.
 */
function providerToolChoiceEmissionForSettings(
	settings: LocalizedProviderSettings,
	value?: BotInferenceToolCalls,
): { toolCalls: BotInferenceToolCalls; toolChoice: ReturnType<typeof providerToolChoiceForMode> } {
	const toolCalls = providerToolCallsForSettings(settings, value);
	const omitted = settings.ordinaryLoopToolCalls?.emission === 'omit_tool_choice'
		|| settings.toolCallRequest?.kind === 'provider_default';
	return { toolCalls, toolChoice: omitted ? undefined : providerToolChoiceForMode(toolCalls) };
}

function providerReasoningShapeForSettings(
	settings: Pick<ProviderSettings, 'model' | 'reasoningEffort' | 'reasoningRequest'> & { baseUrl?: string },
): RequiredToolCallReasoningShape {
	const reasoning = providerReasoningForSettings(settings);
	if (!reasoning) return 'provider_default';
	return 'effort' in reasoning && reasoning.effort === 'none' ? 'reasoning_off' : 'reasoning_on';
}

function providerPrefillRequestValue(request: BotInferencePrefillIntent | undefined): boolean | undefined {
	switch (request?.kind) {
		case undefined:
		case 'inherit': return undefined;
		case 'explicit': return request.enabled;
	}
}

export function providerFunctionToolsForBot(
	bot: Pick<RuntimeBotDocument, 'postingSettings' | 'tickSettings' | 'toolSettings' | 'text'> & { effectivePostingSettings?: BotEffectivePostingSettings },
	settings?: Pick<ProviderSettings, 'compactionMode'>,
): ProviderToolDefinition[] {
	const tickSettings = effectiveTickSettings(bot.tickSettings);
	return toolDefinitionsForProviderRound(bot.text, tickSettings.compactionMaxCharacters, {
		includeNotesTools: notesEnabled(bot.toolSettings),
		includeMetaCompactionTool: (settings?.compactionMode ?? defaultCompactionMode) === 'tool_call_cache_friendly',
		includeLogOffTool: tickSettings.allowEarlyLogOff,
		postingLimits: bot.effectivePostingSettings ?? effectivePostingSettings(undefined, bot.postingSettings),
	});
}

function providerToolsForBotRound(
	bot: Pick<RuntimeBotDocument, 'postingSettings' | 'tickSettings' | 'toolSettings' | 'text'> & { effectivePostingSettings?: BotEffectivePostingSettings },
	settings: Pick<ProviderSettings, 'baseUrl' | 'compactionMode'>,
): { tools: ProviderToolDefinition[]; serverTools: ReturnType<typeof openRouterServerToolSelection> } {
	const serverTools = openRouterServerToolSelection(settings.baseUrl, bot.toolSettings);
	return {
		tools: [...providerFunctionToolsForBot(bot, settings), ...serverTools.tools],
		serverTools,
	};
}

type ProviderLoopRequestEventPayloadInput = {
	budgetCheck: ProviderPromptBudgetCheck;
	generatedTokensThisIteration: number;
	generatedTokensThisTick: number;
	maxSuccessfulToolCallsPerIteration: number;
	mutatingToolUsedThisIteration: boolean;
	prematureLogOffCorrectedThisIteration: boolean;
	providerTools: ProviderToolDefinition[];
	requestContextWindowTokens: number;
	requestMessages: ChatMessage[];
	serverTools: ReturnType<typeof openRouterServerToolSelection>;
	settings: LocalizedProviderSettings;
	successfulToolCallsThisIteration: number;
	tickSettings: {
		contextWindowTokens: number;
		maxGeneratedTokensPerIteration: number;
		maxGeneratedTokensPerTick: number;
	};
	toolCallsMode: BotInferenceToolCalls;
};

function providerLoopRequestEventPayload(input: ProviderLoopRequestEventPayloadInput): Record<string, unknown> {
	const { toolCalls, toolChoice } = providerToolChoiceEmissionForSettings(input.settings, input.toolCallsMode);
	const reasoning = providerReasoningForSettings(input.settings);
	const reasoningShape = providerReasoningShapeForSettings(input.settings);
	return {
		model: input.settings.model,
		messageCount: input.requestMessages.length,
		toolCount: input.providerTools.length,
		toolCalls,
		...(input.settings.ordinaryLoopToolCalls
			? { toolCallPolicy: compactAppliedToolCallPolicy(input.settings.ordinaryLoopToolCalls) }
			: {}),
		...(input.settings.prefillPolicy
			? { prefillPolicy: compactAppliedPrefillPolicy(input.settings.prefillPolicy) }
			: {}),
		...(toolChoice ? { toolChoice } : {}),
		parallelToolCalls: providerParallelToolCalls,
		contextWindowTokens: input.requestContextWindowTokens,
		promptTokens: input.budgetCheck.promptTokens,
		allowedPromptTokens: input.budgetCheck.allowedPromptTokens,
		maxCompletionTokens: input.budgetCheck.maxCompletionTokens,
		...(reasoning ? { reasoning } : {}),
		reasoningPolicy: {
			intent: input.settings.reasoningRequest ?? { kind: 'bickr_automatic' },
			shape: reasoningShape,
			...(reasoning ? { emitted: reasoning } : {}),
		},
		temperature: input.settings.temperature,
		openRouterServerTools: {
			enabled: input.serverTools.enabled,
			emitted: input.serverTools.emitted,
			suppressed: input.serverTools.suppressed,
		},
		iterationToolLimit: {
			successfulToolCalls: input.successfulToolCallsThisIteration,
			maxSuccessfulToolCalls: input.maxSuccessfulToolCallsPerIteration,
			mutatingToolUsed: input.mutatingToolUsedThisIteration,
			prematureLogOffCorrected: input.prematureLogOffCorrectedThisIteration,
		},
		generatedTokenLimit: {
			tickGeneratedTokens: input.generatedTokensThisTick,
			maxGeneratedTokensPerTick: input.tickSettings.maxGeneratedTokensPerTick,
			iterationGeneratedTokens: input.generatedTokensThisIteration,
			maxGeneratedTokensPerIteration: input.tickSettings.maxGeneratedTokensPerIteration,
		},
		...(input.settings.topK !== undefined ? { topK: input.settings.topK } : {}),
		...(input.settings.topP !== undefined ? { topP: input.settings.topP } : {}),
		...(input.settings.minP !== undefined ? { minP: input.settings.minP } : {}),
		...(input.settings.frequencyPenalty !== undefined ? { frequencyPenalty: input.settings.frequencyPenalty } : {}),
		...(input.settings.presencePenalty !== undefined ? { presencePenalty: input.settings.presencePenalty } : {}),
		...(input.settings.repetitionPenalty !== undefined ? { repetitionPenalty: input.settings.repetitionPenalty } : {}),
	};
}

function prepareInferenceSubmissionMessages(
	settings: Pick<ProviderSettings, 'model' | 'supportsPrefill'> & { baseUrl?: string; text: BotText },
	messages: ChatMessage[],
): ChatMessage[] {
	return sanitizeProviderMessagesForRequest(
		providerMessagesWithPrefillCompatibility(settings.text, settings, messages),
		providerReasoningHistoryReplay(settings),
	);
}

// Every request builder reads the capability table for how earlier reasoning is
// replayed, so the loop, compaction, token probes, translations, and avatar
// descriptions send the same history shape to a given model.
function providerReasoningHistoryReplay(settings: { model: string; baseUrl?: string }): ReasoningHistoryReplayPolicy {
	return reasoningHistoryReplayPolicyForModel(settings.model, settingsUseOpenRouter(settings));
}

export function providerChatCompletionRequest(
	settings: LocalizedProviderSettings,
	messages: ChatMessage[],
	tools: ProviderToolDefinition[],
	reasoningPrefill?: string,
	toolCalls: BotInferenceToolCalls = providerToolCallsForSettings(settings),
	sessionId?: string,
	maxCompletionTokens = providerContextCompletionReserveTokens,
): ProviderChatCompletionRequest {
	const requestMessages = providerMessagesWithPrefillCompatibility(settings.text,
		settings,
		providerMessagesWithReasoningPrefill(messages, reasoningPrefill),
	);
	const { toolChoice } = providerToolChoiceEmissionForSettings(settings, toolCalls);
	const reasoning = providerReasoningForSettings(settings);
	const cacheControl = providerPromptCacheControl(settings);
	return {
		model: settings.model,
		messages: sanitizeProviderMessagesForRequest(requestMessages, providerReasoningHistoryReplay(settings)),
		...(settings.providerRouting ? { provider: settings.providerRouting } : {}),
		tools,
		...(toolChoice ? { tool_choice: toolChoice } : {}),
		parallel_tool_calls: providerParallelToolCalls,
		stream: true,
		stream_options: {
			include_usage: true,
		},
		max_completion_tokens: Math.max(1, Math.floor(maxCompletionTokens)),
		...(cacheControl ? { cache_control: cacheControl } : {}),
		...providerChatAffinity(settings, sessionId),
		...(reasoning ? { reasoning } : {}),
		temperature: settings.temperature,
		...(settings.topK !== undefined ? { top_k: settings.topK } : {}),
		...(settings.topP !== undefined ? { top_p: settings.topP } : {}),
		...(settings.minP !== undefined ? { min_p: settings.minP } : {}),
		...(settings.frequencyPenalty !== undefined ? { frequency_penalty: settings.frequencyPenalty } : {}),
		...(settings.presencePenalty !== undefined ? { presence_penalty: settings.presencePenalty } : {}),
		...(settings.repetitionPenalty !== undefined ? { repetition_penalty: settings.repetitionPenalty } : {}),
	};
}

function providerLoopMaxCompletionTokens(
	tickSettings: Pick<BotEffectiveTickSettings, 'maxGeneratedTokensPerRequest'>,
	contextWindowTokens: number,
	estimatedPromptTokens: number,
): number {
	const contextWindow = Math.max(1, Math.floor(contextWindowTokens));
	const promptTokens = Math.max(0, Math.floor(estimatedPromptTokens));
	return Math.max(1, Math.min(providerResponseReserveTokens(tickSettings, contextWindow), contextWindow - promptTokens));
}

export function providerCompactionRequest(
	settings: Pick<ProviderSettings,
		'model' | 'prefillRequest' | 'providerRouting' | 'reasoningEffort' | 'reasoningRequest' |
		'toolCallRequest' | 'promptCacheMode' | 'promptCacheRequest'> & { baseUrl?: string; text: BotText },
	messages: ChatMessage[],
	limits: Pick<ProviderCompactionSummaryLimits, 'minLength' | 'maxLength' | 'maxCompletionTokens'> = defaultProviderCompactionSummaryLimits,
	providerTools?: ProviderToolDefinition[],
	mode: ProviderCompactionMode = defaultCompactionMode,
	reasoning?: ProviderReasoningConfig,
	sessionId?: string,
): ProviderCompactionRequest {
	const effectiveMode = effectiveCompactionModeForModel(settings.model, settingsUseOpenRouter(settings), mode, settings.providerRouting);
	const reasoningShape: RequiredToolCallReasoningShape = !reasoning ? 'provider_default'
		: 'effort' in reasoning && reasoning.effort === 'none' ? 'reasoning_off' : 'reasoning_on';
	const toolCallPolicy = resolveToolCallPolicyForModel(
		settings.model,
		settingsUseOpenRouter(settings),
		settings.toolCallRequest ?? { kind: 'inherit' },
		settings.providerRouting,
		reasoningShape,
	);
	const toolCalls = toolCallPolicy.appliedStrategy === 'require' ? 'require' : 'railroad';
	const prefillPolicy = resolvePrefillPolicyForModel(
		settings.model,
		settingsUseOpenRouter(settings),
		providerPrefillRequestValue(settings.prefillRequest),
		settings.providerRouting,
		reasoningShape,
	);
	const effectiveProviderTools = providerTools ?? providerCompactionToolsForMode(settings.text, limits, undefined, effectiveMode);
	const toolChoice = effectiveMode === 'structured_output'
		? providerNoToolChoice
		: toolCallPolicy.emission === 'omit_tool_choice' ? undefined : providerToolChoiceForMode(toolCalls);
	const responseFormat = providerCompactionResponseFormat(settings.text, limits.maxLength, effectiveMode);
	const structuredToolPolicy = structuredCompactionToolsPolicyForModel(
		settings.model, settingsUseOpenRouter(settings), isMetaChatProviderBaseUrl(settings.baseUrl),
	);
	const toolRequestFields =
		effectiveProviderTools.length > 0 &&
		!(effectiveMode === 'structured_output' && structuredToolPolicy.kind === 'omit_tools_and_choice')
			? {
					tools: effectiveProviderTools,
					...(toolChoice ? { tool_choice: toolChoice } : {}),
					parallel_tool_calls: false as const,
				}
			: {};
	const cacheControl = providerPromptCacheControl(settings);
	return {
		...(cacheControl ? { cache_control: cacheControl } : {}),
		model: settings.model,
		...providerChatAffinity(settings, sessionId),
		messages: sanitizeProviderMessagesForRequest(providerMessagesWithPrefillCompatibility(settings.text,
			{ baseUrl: settings.baseUrl, model: settings.model, supportsPrefill: prefillPolicy.applied },
			messages,
		), providerReasoningHistoryReplay(settings)),
		...(settings.providerRouting ? { provider: settings.providerRouting } : {}),
		stream: false,
		...toolRequestFields,
		...(responseFormat ? { response_format: responseFormat } : {}),
		max_completion_tokens: limits.maxCompletionTokens,
		...(reasoning ? { reasoning } : {}),
		temperature: providerCompactionTemperature,
	};
}

export function effectiveReasoningPrefill(bot: Pick<RuntimeBotDocument, 'handle' | 'inferenceSettings' | 'text'>): string | undefined {
	if (bot.inferenceSettings.recurringPromptEnabled === false) {
		return undefined;
	}
	const custom = bot.inferenceSettings.recurringPrompt ?
		localizedTextString(bot.inferenceSettings.recurringPrompt)
	:	undefined;
	return custom && custom.trim() ? custom : defaultReasoningPrefill(bot.text, bot.handle);
}

export function effectiveLoopRecurringPrompt(
	bot: Pick<RuntimeBotDocument, 'handle' | 'inferenceSettings' | 'worldRecurringPrompt' | 'text'>,
): string | undefined {
	const worldContribution =
		bot.worldRecurringPrompt && bot.worldRecurringPrompt.trim() ? bot.worldRecurringPrompt.trimEnd() : undefined;
	const participantContribution = effectiveReasoningPrefill(bot);
	if (!worldContribution) {
		return participantContribution;
	}
	if (!participantContribution) {
		return worldContribution;
	}
	// The world contribution intentionally shares the participant's assistant
	// message. Providers that continue a final assistant prefill require the
	// participant-specific contribution to remain last, including its
	// load-bearing trailing whitespace.
	return `${worldContribution}\n\n${participantContribution}`;
}

export function providerMessagesWithReasoningPrefill(messages: ChatMessage[], reasoningPrefill: string | undefined): ChatMessage[] {
	return reasoningPrefill ? [...messages, { role: 'assistant', content: reasoningPrefill }] : messages;
}

function contextBudgetPromptParts(bot: RuntimeBotDocument, settings: LocalizedProviderSettings): ContextBudgetPromptParts {
	const { tools: providerTools } = providerToolsForBotRound(bot, settings);
	const botWithoutPrompt = { ...bot, prompt: { lang: bot.language, text: '' } };
	const ordinaryToolCalls = providerToolCallsForSettings(settings);
	const fixedSystemMessage = providerLoopSystemInstruction(bot.text, botWithoutPrompt, '', providerTools, ordinaryToolCalls);
	const personaSystemMessage = providerLoopSystemInstruction(bot.text, bot, '', providerTools, ordinaryToolCalls);
	const fullSystemMessage = providerLoopSystemInstruction(bot.text, bot, stringValue(bot.worldPrompt) ?? '', providerTools, ordinaryToolCalls);
	return {
		text: bot.text,
		baseUrl: settings.baseUrl,
		fixedSystemMessage,
		fullSystemMessage,
		model: settings.model,
		personaSystemMessage,
		reasoningPrefill: effectiveLoopRecurringPrompt(bot),
		providerTools,
		supportsPrefill: settings.supportsPrefill === true,
	};
}

/** Creation and lookup use the same rendered identity, including the language context. */
export async function fixedSystemContextFingerprint(parts: ContextBudgetPromptParts): Promise<string> {
	return sha256Hex(JSON.stringify({
		catalogIdentity: parts.text.catalogIdentity,
		system: parts.fixedSystemMessage,
		messages: providerMessagesWithPrefillCompatibility(parts.text, parts,
			providerMessagesWithReasoningPrefill([{ role: 'system', content: parts.fixedSystemMessage }], parts.reasoningPrefill)),
		tools: parts.providerTools,
	}));
}

function estimatedPromptContextTokens(
	systemMessage: string,
	reasoningPrefill: string | undefined,
	providerTools: ProviderToolDefinition[],
	calibration: TextTokenCalibration,
): number {
	return (
		estimateChatMessagesTokens(
			providerMessagesWithReasoningPrefill([{ role: 'system', content: systemMessage }], reasoningPrefill),
			calibration,
		) +
		estimateTextTokensWithCalibration(JSON.stringify(providerTools), calibration) +
		providerPromptEstimateSafetyTokens
	);
}

function estimatedMinimumCompactedPromptTokens(parts: ContextBudgetPromptParts, calibration: TextTokenCalibration, memory = 'x'): number {
	return (
		estimateChatMessagesTokens(
			providerMessagesWithPrefillCompatibility(parts.text,
				{ baseUrl: parts.baseUrl, model: parts.model, supportsPrefill: parts.supportsPrefill },
				providerMessagesWithReasoningPrefill(
					[
						{ role: 'system', content: parts.fullSystemMessage },
						...(memory ? [{ role: 'assistant' as const, content: memory }] : []),
					],
					parts.reasoningPrefill,
				),
			),
			calibration,
		) +
		estimateTextTokensWithCalibration(JSON.stringify(parts.providerTools), calibration) +
		providerPromptEstimateSafetyTokens
	);
}

function loopMessageContributesToCompactionProviderInput(row: LoopMessageRow): boolean {
	const message = loopMessageStructureFromRow(row);
	return loopMessageContributesToProviderHistory(row.origin, message);
}

/**
 * Failures that repeat on every visit until the owner changes a setting. A
 * failed visit runs again after a few minutes, so these pause the participant
 * instead of spending inference on the same failure.
 */
export function runFailurePause(
	error: unknown,
): { reason: 'persistent_non_reducing_compaction'; attempts: number } | { reason: 'output_limit'; maxCompletionTokens: number } | null {
	if (error instanceof CompactionFallbackFailure) return runFailurePause(error.originalError);
	if (error instanceof PersistentCompactionReductionFailureError) return { reason: 'persistent_non_reducing_compaction', attempts: error.attempts };
	if (error instanceof ProviderOutputLimitError) return { reason: 'output_limit', maxCompletionTokens: error.maxCompletionTokens };
	return null;
}

/** The cleanup operation that names each owner notice in diagnostics. */
const ownerNoticeOperation: Record<RuntimeOwnerNotice['kind'], string> = {
	runtime_failure: 'failure_notification',
	spotlight_failure: 'spotlight_failure_notification',
	spotlight_no_reaction: 'spotlight_no_reaction_notification',
	routing_pause: 'routing_pause_notification',
	spotlight_reaction: 'spotlight_notification',
};

function runtimeNoticeParticipant(bot: RuntimeNoticeParticipant): RuntimeNoticeParticipant {
	return { id: bot.id, ownerUserId: bot.ownerUserId, handle: bot.handle, displayName: bot.displayName, homeWorldId: bot.homeWorldId, homeWorldHandle: bot.homeWorldHandle };
}

/** A failure that comes only from Bickr's own overloaded storage. */
export function isTransientRuntimeFailure(cause: RuntimeErrorCause | string): boolean {
	return typeof cause !== 'string' && cause.kind === 'service_busy';
}

export function runtimeErrorLoopMessageContent(message: unknown): string {
	return safeContextText(
		botFacingRuntimeErrorMessage(runtimeErrorCause(message)) ?? 'The Bickr app reported an error during this visit.',
		1_200,
	);
}

export function providerTokenProbeRequest(
	settings: LocalizedProviderSettings,
	messages: ChatMessage[],
	tools: ProviderToolDefinition[],
	sessionId?: string,
): ProviderTokenProbeRequest {
	const reasoning = providerReasoningForSettings(settings);
	// The probe exists to count the prompt tokens of the ordinary loop's own
	// request, so it must carry that request's tool-call decision rather than a
	// tool_choice of its own: the tools stay on the wire because they are part of
	// the prompt being measured, but `tool_choice` is emitted only when the loop
	// would emit it. Reading the decision from the shared ordinary-loop helper
	// resolves it against the exact reasoning shape emitted below, so Provider
	// default and capability-driven omission drop the field here too. Providers
	// that validate tool_choice against thinking mode otherwise reject the
	// owner-facing context-budget probe while the loop request itself succeeds.
	const { toolChoice } = providerToolChoiceEmissionForSettings(settings);
	return {
		model: settings.model,
		...providerChatAffinity(settings, sessionId),
		messages: sanitizeProviderMessagesForRequest(providerMessagesWithPrefillCompatibility(settings.text, settings, messages), providerReasoningHistoryReplay(settings)),
		...(settings.providerRouting ? { provider: settings.providerRouting } : {}),
		tools,
		...(toolChoice ? { tool_choice: toolChoice } : {}),
		parallel_tool_calls: providerParallelToolCalls,
		stream: false,
		max_tokens: tokenProbeCompletionTokensForModel(settings.model, settingsUseOpenRouter(settings), isMetaChatProviderBaseUrl(settings.baseUrl)),
		...(reasoning ? { reasoning } : {}),
		temperature: settings.temperature,
		...(settings.topK !== undefined ? { top_k: settings.topK } : {}),
		...(settings.topP !== undefined ? { top_p: settings.topP } : {}),
		...(settings.minP !== undefined ? { min_p: settings.minP } : {}),
		...(settings.frequencyPenalty !== undefined ? { frequency_penalty: settings.frequencyPenalty } : {}),
		...(settings.presencePenalty !== undefined ? { presence_penalty: settings.presencePenalty } : {}),
		...(settings.repetitionPenalty !== undefined ? { repetition_penalty: settings.repetitionPenalty } : {}),
	};
}

/**
 * The requested intent is `settings.toolCallRequest`, which the canonical graph
 * and version-0 compatibility resolvers both state, and which the type requires.
 * Nothing here reads `settings.toolCalls`: that is the applied structured-role
 * value a translation-aware resolver already chose, and re-reading it as a
 * request would put an applied strategy back through resolution as though the
 * owner had asked for it.
 */
export function providerTranslationRequest(settings: TranslationProviderSettings, text: string, sessionId?: string): ProviderTranslationRequest {
	const reasoning = providerReasoningForSettings(settings);
	const reasoningShape = providerReasoningShapeForSettings(settings);
	const toolCallPolicy = resolveToolCallPolicyForModel(
		settings.model,
		settingsUseOpenRouter(settings),
		settings.toolCallRequest,
		settings.providerRouting,
		reasoningShape,
	);
	const toolCalls = toolCallPolicy.appliedStrategy === 'require' ? 'require' : 'railroad';
	const toolChoice = toolCallPolicy.emission === 'omit_tool_choice' ? undefined : providerToolChoiceForMode(toolCalls);
	const tools = providerTranslationToolDefinitions(settings.text);
	return {
		model: settings.model,
		...providerChatAffinity(settings, sessionId),
		messages: [
			{ role: 'system', content: appendToolRequirementInstruction(settings.text, settings.prompt, tools) },
			{
				role: 'user',
				content: settings.text.format("translation.request", { toolName: providerTranslationToolName, sourceText: text }),
			},
		],
		...(settings.providerRouting ? { provider: settings.providerRouting } : {}),
		stream: false,
		tools,
		...(toolChoice ? { tool_choice: toolChoice } : {}),
		parallel_tool_calls: false,
		max_completion_tokens: providerTranslationMaxCompletionTokens,
		...(reasoning ? { reasoning } : {}),
		temperature: settings.temperature,
		...(settings.topK !== undefined ? { top_k: settings.topK } : {}),
		...(settings.topP !== undefined ? { top_p: settings.topP } : {}),
		...(settings.minP !== undefined ? { min_p: settings.minP } : {}),
		...(settings.frequencyPenalty !== undefined ? { frequency_penalty: settings.frequencyPenalty } : {}),
		...(settings.presencePenalty !== undefined ? { presence_penalty: settings.presencePenalty } : {}),
		...(settings.repetitionPenalty !== undefined ? { repetition_penalty: settings.repetitionPenalty } : {}),
	};
}

export function promptContextBudgetFromCounts(
	input: PromptContextBudgetCounts,
): Pick<
	BotContextBudget,
	| 'fixedSystemTokens'
	| 'overBudgetTokens'
	| 'personaPromptTokens'
	| 'remainingLoopTokens'
	| 'responseReserveTokens'
	| 'totalReservedTokens'
	| 'worldPromptTokens'
> {
	const fixedSystemTokens = Math.max(0, Math.floor(input.fixedSystemTokens));
	const personaPromptTokens = Math.max(0, Math.floor(input.personaPromptTokens));
	const worldPromptTokens = Math.max(0, Math.floor(input.worldPromptTokens ?? 0));
	const responseReserveTokens = Math.max(0, Math.floor(input.responseReserveTokens));
	const contextWindowTokens = Math.max(0, Math.floor(input.contextWindowTokens));
	const totalReservedTokens = fixedSystemTokens + personaPromptTokens + worldPromptTokens + responseReserveTokens;
	return {
		fixedSystemTokens,
		personaPromptTokens,
		worldPromptTokens,
		responseReserveTokens,
		totalReservedTokens,
		remainingLoopTokens: Math.max(0, contextWindowTokens - totalReservedTokens),
		overBudgetTokens: Math.max(0, totalReservedTokens - contextWindowTokens),
	};
}

export async function promptContextBudgetCacheFingerprint(parts: PromptContextBudgetFingerprintParts): Promise<string> {
	return sha256Hex(JSON.stringify(parts));
}

export function effectiveProviderSettingsForBot(
	bot: Pick<BotDocument, 'inferenceSettings'>,
	owner: Pick<UserDocument, 'inferenceSettings'>,
	env: Pick<Env, 'OPENROUTER_API_KEY' | 'OPENROUTER_BASE_URL' | 'OPENROUTER_MODEL'>,
): ProviderSettings {
	return resolveBotProviderSettings(bot, owner, providerEnvironmentSettingsFromBindings(env)).settings;
}

type ResolvedBotProviderSettings = {
	settings: ProviderSettings;
	fixedConfiguration?: FailureStreakIdentity['fixedConfiguration'];
};

export async function effectiveProviderSettingsForBotCanonical(
	db: D1DatabaseLike,
	bot: Pick<BotDocument, 'id' | 'ownerUserId' | 'inferenceSettings'>,
	owner: Pick<UserDocument, 'inferenceSettings'>,
	env: Pick<Env, 'OPENROUTER_API_KEY' | 'OPENROUTER_BASE_URL' | 'OPENROUTER_MODEL'>,
): Promise<ProviderSettings> {
	return (await resolveBotProviderSettingsCanonical(db, bot, owner, env)).settings;
}

async function resolveBotProviderSettingsCanonical(
	db: D1DatabaseLike,
	bot: Pick<BotDocument, 'id' | 'ownerUserId' | 'inferenceSettings'>,
	owner: Pick<UserDocument, 'inferenceSettings'>,
	env: Pick<Env, 'OPENROUTER_API_KEY' | 'OPENROUTER_BASE_URL' | 'OPENROUTER_MODEL'>,
): Promise<ResolvedBotProviderSettings> {
	const canonical = await canonicalBotInference(db, bot.ownerUserId, bot.id, env);
	if (!canonical) return { settings: effectiveProviderSettingsForBot(bot, owner, env) };
	const fixed = canonical.resolution.path[0];
	return { settings: canonical.providerSettings, fixedConfiguration: { id: fixed.id, revision: fixed.revision } };
}

export function effectiveProviderSettingsForTranslation(
	user: Pick<UserDocument, 'inferenceSettings' | 'language'>,
	env: Pick<Env, 'OPENROUTER_API_KEY' | 'OPENROUTER_BASE_URL' | 'OPENROUTER_MODEL'>,
): TranslationProviderSettings | null {
	const translation = user.inferenceSettings?.translation;
	const settings = resolveLegacyTranslationProviderSettings(
		user,
		providerEnvironmentSettingsFromBindings(env),
	);
	if (!settings || !translation) return null;
	return {
		...settings,
		text: botText(automaticInstructionLocale(user.language)),
		prompt: trimmed(translation?.prompt ? localizedTextString(translation.prompt) : undefined) ?? botText(automaticInstructionLocale(user.language)).format('factory.translationPrompt'),
	};
}

function effectiveProviderSettingsForWorldPrompt(
	owner: Pick<UserDocument, 'inferenceSettings'>,
	env: Pick<Env, 'OPENROUTER_API_KEY' | 'OPENROUTER_BASE_URL' | 'OPENROUTER_MODEL'>,
	settingsOverride?: BotInferenceSettingsInput,
): ProviderSettings {
	const userSettings = owner.inferenceSettings ?? {};
	const requestSettings = settingsOverride ? mergeInferenceSettings(userSettings, settingsOverride) : userSettings;
	const envModel = trimmed(env.OPENROUTER_MODEL);
	const envBaseUrl = trimmed(env.OPENROUTER_BASE_URL);
	const envApiKey = trimmed(env.OPENROUTER_API_KEY);
	const userModel = trimmed(userSettings.model);
	const requestModel = trimmed(requestSettings.model);
	const requestBaseUrl = trimmed(requestSettings.baseUrl);
	const requestApiKey = trimmed(requestSettings.openRouterApiKey);
	const userBaseUrl = trimmed(userSettings.baseUrl);
	const userApiKey = trimmed(userSettings.openRouterApiKey);
	const model =
		settingsOverride !== undefined ? requestModel ?? envModel ?? fallbackProviderModel
		: userModel && (userApiKey || userBaseUrl) ? userModel
		: envModel || fallbackProviderModel;
	const baseUrl = requestBaseUrl ?? envBaseUrl ?? fallbackProviderBaseUrl;
	const openRouterBaseUrl = isOpenRouterProviderBaseUrl(baseUrl);
	const providerRouting = openRouterProviderRouting(baseUrl, requestSettings.providerRouting);
	const reasoningRequest = providerReasoningRequestFromLegacyEffort(requestSettings.reasoningEffort);
	const reasoningEffort = effectiveReasoningEffortForModel(model, openRouterBaseUrl, requestSettings.reasoningEffort, providerRouting);
	const reasoningShape: RequiredToolCallReasoningShape = reasoningEffort === undefined ? 'provider_default'
		: reasoningEffort === 'none' ? 'reasoning_off' : 'reasoning_on';
	const toolCallRequest = requestSettings.toolCalls === undefined
		? { kind: 'bickr_automatic' as const }
		: { kind: 'strategy' as const, strategy: requestSettings.toolCalls };
	const ordinaryLoopToolCalls = resolveToolCallPolicyForModel(
		model, openRouterBaseUrl, toolCallRequest, providerRouting, reasoningShape,
	);
	const toolCalls = ordinaryLoopToolCalls.appliedStrategy;
	const compactionMode = effectiveCompactionModeForModel(model, openRouterBaseUrl, requestSettings.compactionMode, providerRouting);
	const prefillPolicy = resolvePrefillPolicyForModel(
		model,
		openRouterBaseUrl,
		requestSettings.supportsPrefill,
		providerRouting,
		reasoningShape,
	);
	const supportsPrefill = prefillPolicy.applied;
	const prefillRequest: BotInferencePrefillIntent = requestSettings.supportsPrefill === undefined
		? { kind: 'inherit' }
		: { kind: 'explicit', enabled: requestSettings.supportsPrefill };
	return {
		apiKey: requestApiKey ?? (requestBaseUrl ? undefined : envApiKey),
		baseUrl,
		model,
		compactionMode,
		...(providerRouting ? { providerRouting } : {}),
		...(reasoningEffort ? { reasoningEffort } : {}),
		reasoningRequest,
		supportsPrefill,
		prefillRequest,
		prefillPolicy,
		toolCalls,
		toolCallRequest,
		ordinaryLoopToolCalls,
		temperature: requestSettings.temperature ?? defaultTextGenerationTemperature,
		...(requestBaseUrl ? { usesCustomBaseUrl: true } : {}),
		...(requestSettings.topK !== undefined ? { topK: requestSettings.topK } : {}),
		...(requestSettings.topP !== undefined ? { topP: requestSettings.topP } : {}),
		...(requestSettings.minP !== undefined ? { minP: requestSettings.minP } : {}),
		...(requestSettings.frequencyPenalty !== undefined ? { frequencyPenalty: requestSettings.frequencyPenalty } : {}),
		...(requestSettings.presencePenalty !== undefined ? { presencePenalty: requestSettings.presencePenalty } : {}),
		...(requestSettings.repetitionPenalty !== undefined ? { repetitionPenalty: requestSettings.repetitionPenalty } : {}),
	};
}

/**
 * Overlays a request-carried prompt fill bundle on the canonical resolved
 * settings for one call. Only the fields the avatar prompt request actually
 * uses are overridable — model, reasoning, sampling, and provider routing;
 * provider plumbing (base URL, credential) and every derived policy stay
 * canonical. A null input field clears back to the provider default rather
 * than to the canonical value, matching the legacy one-shot bundles.
 */
function canonicalPromptProviderSettingsWithOverride(
	canonical: ProviderSettings,
	override: BotInferenceSettingsInput,
): ProviderSettings {
	const model = trimmed(override.model ?? undefined) ?? canonical.model;
	const openRouterBaseUrl = isOpenRouterProviderBaseUrl(canonical.baseUrl);
	const providerRouting = override.providerRouting !== undefined
		? openRouterProviderRouting(canonical.baseUrl, override.providerRouting ?? undefined)
		: canonical.providerRouting;
	const overrideEffort = override.reasoningEffort ?? undefined;
	const reasoningEffort = override.reasoningEffort !== undefined
		? effectiveReasoningEffortForModel(model, openRouterBaseUrl, overrideEffort, providerRouting)
		: canonical.reasoningEffort;
	const reasoningRequest = override.reasoningEffort !== undefined
		? providerReasoningRequestFromLegacyEffort(overrideEffort)
		: canonical.reasoningRequest;
	const numberField = (input: number | null | undefined, base: number | undefined): number | undefined =>
		input === undefined ? base : input ?? undefined;
	const temperature = numberField(override.temperature, canonical.temperature);
	const topK = numberField(override.topK, canonical.topK);
	const topP = numberField(override.topP, canonical.topP);
	const minP = numberField(override.minP, canonical.minP);
	const frequencyPenalty = numberField(override.frequencyPenalty, canonical.frequencyPenalty);
	const presencePenalty = numberField(override.presencePenalty, canonical.presencePenalty);
	const repetitionPenalty = numberField(override.repetitionPenalty, canonical.repetitionPenalty);
	const {
		providerRouting: _providerRouting,
		reasoningEffort: _reasoningEffort,
		topK: _topK,
		topP: _topP,
		minP: _minP,
		frequencyPenalty: _frequencyPenalty,
		presencePenalty: _presencePenalty,
		repetitionPenalty: _repetitionPenalty,
		...base
	} = canonical;
	return {
		...base,
		model,
		reasoningRequest,
		temperature: temperature ?? defaultTextGenerationTemperature,
		...(providerRouting ? { providerRouting } : {}),
		...(reasoningEffort ? { reasoningEffort } : {}),
		...(topK !== undefined ? { topK } : {}),
		...(topP !== undefined ? { topP } : {}),
		...(minP !== undefined ? { minP } : {}),
		...(frequencyPenalty !== undefined ? { frequencyPenalty } : {}),
		...(presencePenalty !== undefined ? { presencePenalty } : {}),
		...(repetitionPenalty !== undefined ? { repetitionPenalty } : {}),
	};
}

function publicPromptProviderSettings(settings: LocalizedProviderSettings): BotInferenceSettings {
	return {
		baseUrl: settings.baseUrl,
		model: settings.model,
		compactionMode: settings.compactionMode,
		...(settings.promptCacheMode ? { promptCacheMode: settings.promptCacheMode } : {}),
		...(settings.providerRouting ? { providerRouting: settings.providerRouting } : {}),
		...(settings.reasoningEffort ? { reasoningEffort: settings.reasoningEffort } : {}),
		supportsPrefill: settings.supportsPrefill,
		toolCalls: settings.toolCalls,
		temperature: settings.temperature,
		...(settings.topK !== undefined ? { topK: settings.topK } : {}),
		...(settings.topP !== undefined ? { topP: settings.topP } : {}),
		...(settings.minP !== undefined ? { minP: settings.minP } : {}),
		...(settings.frequencyPenalty !== undefined ? { frequencyPenalty: settings.frequencyPenalty } : {}),
		...(settings.presencePenalty !== undefined ? { presencePenalty: settings.presencePenalty } : {}),
		...(settings.repetitionPenalty !== undefined ? { repetitionPenalty: settings.repetitionPenalty } : {}),
	};
}

function openRouterProviderRouting(baseUrl: string, providerRouting: JsonObject | undefined): JsonObject | undefined {
	if (!providerRouting || Object.keys(providerRouting).length === 0 || !isOpenRouterProviderBaseUrl(baseUrl)) {
		return undefined;
	}
	return providerRouting;
}

export const runtimeSchema = `
-- Retention: events are pruned after ${runtimeEventRetentionDays} days except active-run rows and seq >= ${lastLogOffSeqStateKey}.
CREATE TABLE IF NOT EXISTS events (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	run_id TEXT NOT NULL,
	type TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	token_estimate INTEGER NOT NULL,
	compacted_by INTEGER,
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_run ON events (run_id, seq);
CREATE INDEX IF NOT EXISTS events_compaction ON events (compacted_by, seq);
CREATE TABLE IF NOT EXISTS runtime_state (
	key TEXT PRIMARY KEY,
	value_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS injections (
	id TEXT PRIMARY KEY,
	text TEXT NOT NULL,
	kind TEXT NOT NULL DEFAULT 'manual',
	source_id TEXT,
	spotlight_id TEXT,
	created_at TEXT NOT NULL,
	consumed_at TEXT
);
-- Retention: the injection sweep and history erase remove these chunks with the parent.
CREATE TABLE IF NOT EXISTS injection_text_chunks (
	injection_id TEXT NOT NULL REFERENCES injections(id) ON DELETE CASCADE,
	chunk_index INTEGER NOT NULL,
	text TEXT NOT NULL,
	PRIMARY KEY (injection_id, chunk_index)
);
-- Retention: local provider_usage rows are kept for at least ${botInferenceUsageRetentionDays} days and until id <= ${centralProviderUsageExportCursorStateKey}.
-- central_name_pending marks a provider name that the central usage row does not hold yet. Retention clears
-- the flag with the same ${botInferenceUsageRetentionDays}-day cutoff, and the row's own deletion removes it.
-- Its partial index is installed in ensureProviderUsageColumns, after an old table gets the column.
CREATE TABLE IF NOT EXISTS provider_usage (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	run_id TEXT NOT NULL,
	request_seq INTEGER NOT NULL,
	provider_response_id TEXT,
	requested_model TEXT NOT NULL,
	response_model TEXT,
	model TEXT NOT NULL,
	context_window_tokens INTEGER NOT NULL,
	provider_base_url TEXT NOT NULL,
	provider_name TEXT,
	prompt_tokens INTEGER NOT NULL,
	completion_tokens INTEGER NOT NULL,
	total_tokens INTEGER NOT NULL,
	cached_tokens INTEGER NOT NULL DEFAULT 0,
	reasoning_tokens INTEGER NOT NULL DEFAULT 0,
	cost REAL,
	usage_json TEXT NOT NULL,
	created_at TEXT NOT NULL,
	central_name_pending INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS provider_usage_created_at ON provider_usage (created_at);
CREATE TABLE IF NOT EXISTS provider_token_calibration_samples (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	run_id TEXT NOT NULL,
	request_seq INTEGER NOT NULL,
	attempt INTEGER NOT NULL,
	purpose TEXT NOT NULL,
	requested_model TEXT NOT NULL,
	response_model TEXT,
	provider_base_url TEXT NOT NULL,
	prompt_tokens INTEGER NOT NULL,
	request_characters INTEGER NOT NULL,
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS provider_token_calibration_samples_model ON provider_token_calibration_samples (requested_model, id);
-- Retirement: no new writes. The agent log sweep removes rows after seven days.
-- After the fleet census reaches zero, advance schemaVersion to 2 and remove this table and its readers.
CREATE TABLE IF NOT EXISTS inference_submissions (
	id TEXT PRIMARY KEY,
	event_seq INTEGER NOT NULL UNIQUE,
	run_id TEXT NOT NULL,
	purpose TEXT NOT NULL,
	model TEXT NOT NULL,
	provider_base_url TEXT NOT NULL,
	message_count INTEGER NOT NULL,
	messages_json TEXT NOT NULL,
	display_messages_json TEXT,
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS inference_submissions_created_at ON inference_submissions (created_at);
CREATE INDEX IF NOT EXISTS inference_submissions_run ON inference_submissions (run_id, event_seq);
-- Retention: rows a compaction has absorbed are deleted after
-- ${compactedLoopMessageRetentionDays} days outside the newest three pages (${compactionSummaryLoopMessageRetentionDays} days for the summaries themselves) and
-- owner-deleted rows after ${deletedLoopMessageRetentionDays} days. The active context — compacted_by IS NULL AND
-- deleted_at IS NULL — is never pruned by age.
CREATE TABLE IF NOT EXISTS loop_messages (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	position INTEGER NOT NULL,
	run_id TEXT NOT NULL,
	role TEXT NOT NULL,
	message_json TEXT NOT NULL,
	-- Views share the retention of their loop-message row. New tool rows hold no rendered content.
	tool_result_view_json TEXT,
	tool_result_view_version INTEGER,
	origin TEXT NOT NULL,
	status TEXT,
	token_estimate INTEGER NOT NULL,
	stream_seq INTEGER,
	display_event_seq INTEGER,
	compacted_by INTEGER,
	deleted_at TEXT,
	-- Set on a compaction summary when retention physically deleted rows it had
	-- absorbed. The data model records no absorbed-child count, so this is the
	-- only durable evidence that un-compacting the summary can no longer restore
	-- what it stands for.
	ledger_pruned_at TEXT,
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS loop_messages_active ON loop_messages (compacted_by, position, seq);
-- Appends find the maximum position across active, archived, and deleted messages.
CREATE INDEX IF NOT EXISTS loop_messages_position ON loop_messages (position);
CREATE INDEX IF NOT EXISTS loop_messages_run ON loop_messages (run_id, seq);
-- Owner-visible non-history diagnostics are physically capped by RuntimeMessageStore at append time.
CREATE INDEX IF NOT EXISTS loop_messages_diagnostic_retention ON loop_messages (origin, seq DESC);
-- Raw logs and their chunks stay for the newest three pages, then expire after seven days.
CREATE TABLE IF NOT EXISTS loop_message_logs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	message_seq INTEGER NOT NULL,
	kind TEXT NOT NULL,
	encoding TEXT NOT NULL,
	base_log_id INTEGER,
	prefix_length INTEGER,
	text_length INTEGER NOT NULL,
	chunk_count INTEGER NOT NULL,
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS loop_message_logs_message ON loop_message_logs (message_seq, id);
CREATE INDEX IF NOT EXISTS loop_message_logs_kind ON loop_message_logs (kind, id);
-- Deleting a delta base needs only the logs that reference it.
CREATE INDEX IF NOT EXISTS loop_message_logs_base ON loop_message_logs (base_log_id) WHERE base_log_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS loop_message_log_chunks (
	log_id INTEGER NOT NULL,
	chunk_index INTEGER NOT NULL,
	text TEXT NOT NULL,
	PRIMARY KEY (log_id, chunk_index)
);
-- Retention: ordinary notes remain until deleted or storage is fully cleared. PLAN is created at live startup and reset after deletion.
CREATE TABLE IF NOT EXISTS notes (
	note_id TEXT PRIMARY KEY,
	content TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	revision INTEGER NOT NULL DEFAULT 0,
	inference_attribution_json TEXT,
	content_source TEXT NOT NULL DEFAULT 'authored' CHECK (content_source IN ('authored', 'factory') AND (content_source <> 'factory' OR note_id = 'PLAN'))
);
-- Retention: links follow their note and the same full-clear rule.
CREATE TABLE IF NOT EXISTS note_links (
	note_id TEXT NOT NULL,
	entity_kind TEXT NOT NULL,
	entity_id TEXT NOT NULL,
	handle TEXT NOT NULL,
	PRIMARY KEY (note_id, entity_kind, entity_id)
);
CREATE INDEX IF NOT EXISTS note_links_entity ON note_links (entity_kind, entity_id, note_id);
${pendingOwnerNoticeSchema}`;

/**
 * Every table in `runtimeSchema`, read out of the schema itself so a table added
 * later cannot be silently left behind by a full storage clear.
 */
const runtimeStorageTables: readonly string[] = [...(runtimeSchema + agentLogSchema).matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)]
	.map((match) => match[1])
	.filter((name): name is string => Boolean(name));

type LegacyPendingProviderTool = { runId: string; toolCall: ToolCall; args: Record<string, unknown> };
type PendingProviderTool = LegacyPendingProviderTool & (
	| { kind: 'provider_group'; assistant: ChatMessage; assistantSeq: number | null; requestId?: string; requestEventSeq?: number }
	| { kind: 'legacy_single_call' }
) & { instructionLocale: InstructionLocale; stage: ToolDispatchStage; mutationIdentity?: MutationIdentity };

function pendingToolFromStoredRow(row: { key: string; value_json: string }): PendingProviderTool {
	const value = JSON.parse(row.value_json) as PendingProviderTool;
	if (row.key === 'pending_tool_v3') {
		if (!isInstructionLocale(value.instructionLocale) || (value.stage !== 'prepared' && value.stage !== 'reading' && value.stage !== 'dispatched')) {
			throw new Error('Invalid pending tool journal language or stage.');
		}
		return value;
	}
	return { ...value, ...(row.key === 'pending_tool_v1' ? { kind: 'legacy_single_call' as const } : {}), instructionLocale: 'en', stage: 'dispatched' };
}

/** The history that a compaction request sends without the saved server tool results. */
function withoutServerToolItems(contextMessagesBySeq: ReadonlyMap<number, ChatMessage>): Map<number, ChatMessage> {
	return new Map([...contextMessagesBySeq].flatMap(([seq, message]) => {
		const visible = withoutOpenRouterServerToolItems(message);
		return visible ? [[seq, visible] as const] : [];
	}));
}

function compactionSelectionMetrics(selection: RuntimeCompactionSelection): Pick<CompactionMetrics, 'compactionOverBudgetFallback' | 'compactionOmitsServerToolItems'> {
	return {
		...(selection.requestOverBudget ? { compactionOverBudgetFallback: true } : {}),
		...(selection.omitServerToolItems ? { compactionOmitsServerToolItems: true } : {}),
	};
}

function sameCompactionInput(previous: unknown, next: unknown): boolean {
	const pending: [unknown, unknown][] = [[previous, next]];
	while (pending.length) {
		const [left, right] = pending.pop()!;
		if (left === right) continue;
		if (!left || !right || typeof left !== 'object' || typeof right !== 'object' ||
			Array.isArray(left) !== Array.isArray(right)) return false;
		const a = Object.entries(left), b = Object.entries(right);
		if (a.length !== b.length) return false;
		for (let index = 0; index < a.length; index++) {
			if (a[index]![0] !== b[index]![0]) return false;
			pending.push([a[index]![1], b[index]![1]]);
		}
	}
	return true;
}

function sameCompactionHistory(previous: readonly LoopMessageRow[], current: readonly LoopMessageRow[]): boolean {
	return current.length === previous.length && current.every((row, index) => {
		const prior = previous[index]!;
		return row.seq === prior.seq && row.position === prior.position && row.origin === prior.origin &&
			row.message_json === prior.message_json && row.tool_result_view_json === prior.tool_result_view_json &&
			row.tool_result_view_version === prior.tool_result_view_version && row.display_tool_name === prior.display_tool_name;
	});
}

function normalizeCompactionMemory(content: string): string {
	return content.trim().replace(/\s+/g, ' ');
}

function selectedCompactionMemories(rows: readonly LoopMessageRow[], messages: ReadonlyMap<number, ChatMessage>, visibleCount = messages.size) {
	const bySeq = new Map<number, string>();
	for (const row of rows) {
		if (row.origin !== 'compaction' && row.origin !== 'legacy_migration') continue;
		const message = messages.get(row.seq);
		if (message?.role === 'assistant' && message.content?.trim()) bySeq.set(row.seq, message.content);
	}
	if (bySeq.size === 0 || visibleCount <= bySeq.size) return;
	const contents = [...bySeq.values()];
	const comparisons = new Set([...contents, contents.join('\n\n')].map(normalizeCompactionMemory));
	return { bySeq, contents, repeats: (answer: string) => comparisons.has(normalizeCompactionMemory(answer)) };
}

function reviewFullCompactionAnswer(memories: ReturnType<typeof selectedCompactionMemories>): CompactionReview | undefined {
	if (memories) return { answer: content => memories.repeats(content) ? { kind: 'repeated' } : { kind: 'complete', content } };
}

// Count discarded provider results across all batches in one operation.
const maxInvalidatedCompactionRequests = 3;
type CompactionOperationBudget = { startedRequests: number; invalidatedRequests: number };
const maxCompactionEnlargements = 3;
type CompactionFallbackTarget = {
	settings: LocalizedProviderSettings;
	reasoning: CompactionAttemptReasoningState;
	contextWindowTokens: number;
	maxOutputTokens: number;
};
type CompactionFallbackResolution =
	| { kind: 'off' }
	| { kind: 'unavailable'; afterSwitch?: 'failed' | 'unavailable' }
	| { kind: 'ready'; target: CompactionFallbackTarget };
type CompactionEnlargementAllowance = {
	remaining: number;
	fallback?: Promise<CompactionFallbackResolution>;
	fallbackBudget?: FallbackDispatchBudget;
};
type CompactionResponse = Pick<ProviderResponse, 'usage' | 'responseId' | 'responseModel' | 'responseProviderName' | 'requestBody' | 'rawResponse' | 'inferenceAttribution' | 'inferenceAttemptId'> & {
	compactionReasoning: CompactionAttemptReasoningState;
	content: string;
};
type CompactionJoinRejection = { kind: 'join_rejected'; overCap: boolean };
type CompactionAnswer = { kind: 'complete'; content: string } | { kind: 'repeated' } | CompactionJoinRejection;
type CompactionProviderResult = CompactionResponse & CompactionAnswer & { writer: 'normal' | 'fallback' };
type CompactionDispatch = { onDispatch: () => void } | { tryFallback: (failure: unknown) => Promise<CompactionProviderResult | undefined> };
type CompactionReview = {
	answer: (content: string) => CompactionAnswer;
	// Recovery consumes one provider dispatch, including when the response fails validation.
	onRecoveryDispatch?: () => void;
};

type CompactionInputBoundary = { seenThroughSeq: number };
function compactionOperationBudget(): CompactionOperationBudget {
	return { startedRequests: 0, invalidatedRequests: 0 };
}
const maxStaleCompactionPlans = 8;
type VisitEndCompactionPolicy = { kind: 'visit_end'; history: readonly LoopMessageRow[]; deadline?: number };
type CompactionSessionContext = { id: string; policy?: VisitEndCompactionPolicy; acceptedRepeat?: true };
const visitEndCompactionTimeoutMs = 120_000;
type RuntimeCompactionSelection = {
	rows: LoopMessageRow[];
	preferredOlderInput?: boolean;
	/** The compaction request leaves out saved server tool results. */
	omitServerToolItems: boolean;
	/** The compaction request does not fit the window, even without those results. */
	requestOverBudget: boolean;
};
/** Rows as an ordinary request sends them. */
type ContextHistoryRows = {
	estimates: CompactionCandidateEstimate<LoopMessageRow>[];
	contextMessagesBySeq: Map<number, ChatMessage>;
};
// Each async session keeps its own identity when an older call outlives Stop.
const compactionSessionScope = new AsyncLocalStorage<CompactionSessionContext>();

export class BotRuntime {
	private readonly state: DurableObjectState;
	private readonly env: Env;
	private readonly notes: BotNotesStore;
	private activeAbortController: AbortController | null = null;
	private activeRunId: string | null = null;
	private acknowledgedLease?: { runId: string; expiresAt: number };
	/**
	 * The provider settings admission resolved for a run. Every provider request
	 * of that run uses them, so the per-read context budget uses them too rather
	 * than resolving the inference configuration from D1 again on each read.
	 * An entry whose run is no longer `activeRunId` is never used.
	 */
	private admittedRunSettings: { runId: string; settings: LocalizedProviderSettings } | null = null;
	private activeMaintenanceOperation: ActiveMaintenanceOperation | null = null;
	private ephemeralStreamSeq = 0;
	private transitionQueue = new ExclusiveOperationQueue();
	private readonly liveness: RunLiveness;
	/** The last journal time that `armAlarm` received. See `journalAlarmTime`. */
	private journalAlarmAt: number | null = null;
	/**
	 * When this object's storage was fully cleared, or null while it is live.
	 *
	 * Cached in memory as well as persisted so that the window inside
	 * `clearRuntimeStorage` — after `deleteAll` has dropped the tables and before
	 * the rebuilt schema can hold the tombstone again — is still closed to
	 * mutations rather than answering them with a raw SQL failure.
	 */
	private runtimeStorageClearedAt: string | null = null;
	private erasingRuntimeStorage = false;

	constructor(state: DurableObjectState, env: Env) {
		this.state = state;
		// Every D1 call from this object goes through the overload boundary, so
		// an overload arrives as a typed `D1OverloadError` and a read retries.
		this.env = { ...env, BICKR_D1: withD1OverloadBoundary(env.BICKR_D1) };
		this.notes = new BotNotesStore(state.storage);
		// The run journal and the pending owner notices share this object's one
		// alarm, so every journal alarm goes through `armAlarm`.
		this.liveness = new RunLiveness({ sql: state.storage.sql, setAlarm: (time) => this.armAlarm(new Date(time).getTime()) }, () => !this.runtimeStorageClearedAt);
		this.state.blockConcurrencyWhile(async () => {
			this.initializeRuntimeStorage();
			this.migrateLegacyStopRequestState();
			this.runtimeStorageClearedAt = stringValue(this.runtimeStateValue(runtimeStorageClearedStateKey)) ?? null;
			// A cleared object that is evicted and rebuilt runs this block again. Each
			// migration stamps a "done" marker into `runtime_state` even when it finds
			// nothing to migrate, so on erased storage they would write rows back for
			// no gain: there is nothing legacy left in it, and never will be.
			if (!this.runtimeStorageClearedAt) {
				this.notes.migrateLegacyPlan();
				this.notes.migrateFactoryPlan();
				this.notes.ensurePlan();
				this.migrateLegacyLoopMessages();
				new RuntimeInputHistory(this.state.storage).initializeLegacy(this.latestSuccessfulLogOffToolResultSeq());
				this.migrateLegacyProviderToolCallHistory();
				this.setRuntimeState(instructionLocalizationStateKey, { schemaVersion: instructionLocalizationVersion });
				this.observeProviderToolCallHistoryInvariantAfterStartupMigration();
				this.backfillProviderTokenCalibrationSamples();
				this.migrateAgentLog();
				this.agentLogStore().recoverInterrupted();
				const journal = this.liveness.read();
				if (journal || this.ownerNotices().nextAttemptAt() !== null) {
					await this.armAlarm(journal ? (journal.kind === 'active' ? journal.lastProgressAt + runInactivityMs : Date.now()) : null);
				}
			}
		});
	}

	/**
	 * Version-1 stored only a JSON run-id string. Convert it once at the writer
	 * boundary so every later reader consumes the structured state directly.
	 * This startup migration is the retirement path for the old shape; there is
	 * no migrate-on-read fallback to stack with future versions.
	 */
	private migrateLegacyStopRequestState(): void {
		const value = this.runtimeStateValue(stopRequestStateKey);
		if (typeof value !== 'string' || value.length === 0) {
			return;
		}
		this.setRuntimeState(stopRequestStateKey, {
			runId: value,
			requestedAt: new Date().toISOString(),
		} satisfies StopRequestState);
	}

	/**
	 * Bring this object's storage up to the current schema. Idempotent, and used
	 * both at construction and after a full clear drops the database outright.
	 * Excludes the one-time legacy data migrations: they are startup work, and
	 * storage that was just emptied has nothing legacy left in it.
	 */
	private initializeRuntimeStorage(): void {
		for (const statement of runtimeSchema.split(';')) {
			const sql = statement.trim();
			if (sql) {
				this.state.storage.sql.exec(sql);
			}
		}
		this.ensureInjectionColumns();
		this.ensureProviderUsageColumns();
		this.ensureInferenceSubmissionColumns();
		this.ensureLoopMessageColumns();
		this.agentLogStore().initialize();
		this.state.storage.sql.exec('CREATE INDEX IF NOT EXISTS loop_messages_request ON loop_messages (stream_seq, seq)');
		this.ensureNoteColumns();
	}

	/** Old objects need this column before a note write can use revision guards. */
	private ensureNoteColumns(): void {
		const columns = new Set(this.state.storage.sql.exec<{ name: string }>('PRAGMA table_info(notes)').toArray().map((row) => row.name));
		if (!columns.has('revision')) this.state.storage.sql.exec('ALTER TABLE notes ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
		if (!columns.has('inference_attribution_json')) this.state.storage.sql.exec('ALTER TABLE notes ADD COLUMN inference_attribution_json TEXT');
		if (!columns.has('content_source')) this.state.storage.sql.exec("ALTER TABLE notes ADD COLUMN content_source TEXT NOT NULL DEFAULT 'authored' CHECK (content_source IN ('authored', 'factory') AND (content_source <> 'factory' OR note_id = 'PLAN'))");
		this.state.storage.sql.exec(factoryPlanTriggers);
	}

	private ensureInjectionColumns(): void {
		const columns = new Set(
			this.state.storage.sql
				.exec<{ name: string }>(`PRAGMA table_info(injections)`)
				.toArray()
				.map((row) => row.name),
		);
		if (!columns.has('kind')) {
			this.state.storage.sql.exec(`ALTER TABLE injections ADD COLUMN kind TEXT NOT NULL DEFAULT 'manual'`);
		}
		if (!columns.has('source_id')) {
			this.state.storage.sql.exec(`ALTER TABLE injections ADD COLUMN source_id TEXT`);
		}
		if (!columns.has('spotlight_id')) {
			this.state.storage.sql.exec(`ALTER TABLE injections ADD COLUMN spotlight_id TEXT`);
		}
		// The index has to be created here rather than in the schema block: on a
		// participant that predates the column, the block runs before the ALTER
		// above. It backs the per-spotlight lookup that makes injection
		// idempotent, so a replayed batch never gives one participant the same
		// spotlight twice.
		this.state.storage.sql.exec(`CREATE INDEX IF NOT EXISTS injections_spotlight ON injections (spotlight_id)`);
	}

	private ensureProviderUsageColumns(): void {
		const columns = new Set(
			this.state.storage.sql
				.exec<{ name: string }>(`PRAGMA table_info(provider_usage)`)
				.toArray()
				.map((row) => row.name),
		);
		if (!columns.has('provider_name')) {
			this.state.storage.sql.exec(`ALTER TABLE provider_usage ADD COLUMN provider_name TEXT`);
		}
		if (!columns.has('central_name_pending')) {
			this.state.storage.sql.exec(`ALTER TABLE provider_usage ADD COLUMN central_name_pending INTEGER NOT NULL DEFAULT 0`);
		}
		// After the column exists on an old table. The name repair reads this index.
		this.state.storage.sql.exec(
			`CREATE INDEX IF NOT EXISTS provider_usage_central_name_pending ON provider_usage (id) WHERE central_name_pending = 1`,
		);
		this.state.storage.sql.exec('DROP INDEX IF EXISTS provider_usage_model_context');
	}

	private ensureInferenceSubmissionColumns(): void {
		const columns = new Set(
			this.state.storage.sql
				.exec<{ name: string }>(`PRAGMA table_info(inference_submissions)`)
				.toArray()
				.map((row) => row.name),
		);
		if (!columns.has('display_messages_json')) {
			this.state.storage.sql.exec(`ALTER TABLE inference_submissions ADD COLUMN display_messages_json TEXT`);
		}
	}

	private ensureLoopMessageColumns(): void {
		const columns = new Set(
			this.state.storage.sql
				.exec<{ name: string }>(`PRAGMA table_info(loop_messages)`)
				.toArray()
				.map((row) => row.name),
		);
		if (!columns.has('tool_result_view_json')) this.state.storage.sql.exec(`ALTER TABLE loop_messages ADD COLUMN tool_result_view_json TEXT`);
		if (!columns.has('tool_result_view_version')) this.state.storage.sql.exec(`ALTER TABLE loop_messages ADD COLUMN tool_result_view_version INTEGER`);
		if (!columns.has('deleted_at')) {
			this.state.storage.sql.exec(`ALTER TABLE loop_messages ADD COLUMN deleted_at TEXT`);
		}
		if (!columns.has('stream_seq')) {
			this.state.storage.sql.exec(`ALTER TABLE loop_messages ADD COLUMN stream_seq INTEGER`);
		}
		if (!columns.has('display_event_seq')) {
			this.state.storage.sql.exec(`ALTER TABLE loop_messages ADD COLUMN display_event_seq INTEGER`);
		}
		if (!columns.has('ledger_pruned_at')) {
			this.state.storage.sql.exec(`ALTER TABLE loop_messages ADD COLUMN ledger_pruned_at TEXT`);
		}
		this.state.storage.sql.exec(
			`CREATE INDEX IF NOT EXISTS loop_messages_visible ON loop_messages (deleted_at, compacted_by, position, seq)`,
		);
		// Retention scans a created_at range and stops at its batch limit. Without
		// this index every prune — including the no-op prune after every visit —
		// would scan the whole table, which is the largest table in the object.
		this.state.storage.sql.exec(
			`CREATE INDEX IF NOT EXISTS loop_messages_retention ON loop_messages (created_at, seq)`,
		);
	}

	// Retire this migration and its English formatters after the schema-version-1 fleet census.
	// Every runtime that is not cleared must report legacyHistoryDone.
	// First retire all rollback releases that write the old history shape.
	private migrateLegacyLoopMessages(): void {
		if (this.runtimeStateBoolean('loop_messages_legacy_migrated')) return;
		const existing = this.state.storage.sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM loop_messages`).one().count;
		if (existing > 0) {
			this.setRuntimeState('loop_messages_legacy_migrated', true);
			return;
		}
		const eventCount = this.state.storage.sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM events`).one().count;
		if (eventCount === 0) {
			this.setRuntimeState('loop_messages_legacy_migrated', true);
			return;
		}
		const rows = this.state.storage.sql
			.exec<RuntimeRow>(
				`SELECT seq, run_id, type, payload_json, token_estimate, compacted_by, created_at
				 FROM events
				 WHERE type IN ('input', 'reasoning_message', 'assistant_message', 'tool_call', 'tool_result', 'thought_injected')
				 ORDER BY seq ASC
				 LIMIT 500`,
			)
			.toArray();
		const latestSummary = this.latestCompactionSummary();
		const selfBotId = this.botIdForStartupDiagnostics() ?? undefined;
		const activity = rows.map((row) => truncateForContext(runtimeContextLine(row, selfBotId), 500)).join('\n');
		const summary = storedMemorySummary(
			[latestSummary.trim(), activity.trim() ? botText('en').format('compaction.legacy.preface', { history: activity.trim() }) : '']
				.filter(Boolean)
				.join('\n\n'),
		);
		if (summary) {
			const message = { role: 'assistant' as const, content: summary };
			const messageJson = JSON.stringify(message);
			this.state.storage.sql.exec(
				`INSERT INTO loop_messages (position, run_id, role, message_json, origin, status, token_estimate, created_at)
					VALUES (1, 'legacy-migration', 'assistant', ?, 'legacy_migration', 'complete', ?, ?)`,
				messageJson, estimateTextTokens(messageJson), rows[0]?.created_at ?? new Date().toISOString(),
			);
			const seq = this.state.storage.sql.exec<{ seq: number }>('SELECT last_insert_rowid() AS seq').one().seq;
			this.recordLoopMessageLog(seq, 'message', messageJson);
		}
		this.setRuntimeState('loop_messages_legacy_migrated', true);
	}

	private migrateLegacyProviderToolCallHistory(): void {
		if (this.runtimeStateBoolean(legacyProviderToolCallHistoryNormalizedStateKey)) {
			return;
		}
		this.runStorageTransactionSync(() => {
			const normalization = normalizeLegacyProviderToolCallHistoryRows(this.activeLoopMessageRows());
			const deletedAt = new Date().toISOString();
			for (const operation of normalization.operations) {
				if (operation.kind === 'delete') {
					this.state.storage.sql.exec(
						`UPDATE loop_messages
						 SET deleted_at = ?
						 WHERE seq = ?
						   AND deleted_at IS NULL`,
						deletedAt,
						operation.seq,
					);
					continue;
				}
				if (operation.kind === 'update') {
					const messageJson = JSON.stringify(operation.message);
					this.state.storage.sql.exec(
						`UPDATE loop_messages
						 SET message_json = ?, token_estimate = ?
						 WHERE seq = ?
						   AND deleted_at IS NULL`,
						messageJson,
						estimateLoopMessageTokens(operation.message),
						operation.seq,
					);
					continue;
				}
			}
			this.updateActiveLoopMessagePositions(normalization.order.map((item) => item.seq));
			this.setRuntimeState(legacyProviderToolCallHistoryNormalizedStateKey, true);
		});
	}

	private observeProviderToolCallHistoryInvariantAfterStartupMigration(): void {
		const violation = providerToolCallHistoryInvariantViolation(this.activeLoopMessageRows());
		if (!violation) {
			this.deleteRuntimeState(providerToolCallHistoryInvariantViolationStateKey);
			return;
		}
		const botId = this.botIdForStartupDiagnostics();
		const objectId = this.state.id.toString();
		const payload = {
			botId: botId ?? 'unknown',
			objectId,
			violation,
			detectedAt: new Date().toISOString(),
		};
		console.error('BotRuntime provider tool-call history invariant violation after startup migration', payload);
		this.setRuntimeState(providerToolCallHistoryInvariantViolationStateKey, payload);
		this.deleteRuntimeState(legacyProviderToolCallHistoryNormalizedStateKey);
	}

	assertProviderToolCallHistoryInvariantOrThrow(): void {
		const violation = providerToolCallHistoryInvariantViolation(this.activeLoopMessageRows());
		if (violation) {
			throw new Error(`Loop message provider tool-call history invariant failed: ${violation}.`);
		}
	}

	private botIdForStartupDiagnostics(): string | null {
		const row = this.state.storage.sql
			.exec<{ payload_json: string }>(
				`SELECT payload_json
				 FROM events
				 WHERE type = 'tick_started'
				 ORDER BY seq DESC
				 LIMIT 1`,
			)
			.toArray()[0];
		if (!row) {
			return null;
		}
		try {
			return stringValue(runtimeRecord(JSON.parse(row.payload_json) as unknown).botId) ?? null;
		} catch {
			return null;
		}
	}

	private runtimeStateBoolean(key: string): boolean {
		const value = this.runtimeStateValue(key);
		return value === true;
	}

	private runtimeStateRecord(key: string): Record<string, unknown> | undefined {
		const value = this.runtimeStateValue(key);
		return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
	}

	private runtimeStateValue(key: string): unknown {
		if (!this.state) {
			return undefined;
		}
		const row = this.state.storage.sql.exec<{ value_json: string }>(`SELECT value_json FROM runtime_state WHERE key = ?`, key).toArray()[0];
		if (!row) {
			return undefined;
		}
		try {
			return JSON.parse(row.value_json) as unknown;
		} catch {
			return undefined;
		}
	}

	private setRuntimeState(key: string, value: unknown): void {
		if (!this.state) {
			return;
		}
		this.state.storage.sql.exec(
			`INSERT INTO runtime_state (key, value_json)
			 VALUES (?, ?)
			 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
			key,
			JSON.stringify(value),
		);
	}

	private deleteRuntimeState(key: string): void {
		if (!this.state) {
			return;
		}
		this.state.storage.sql.exec(`DELETE FROM runtime_state WHERE key = ?`, key);
	}

	private runStorageTransactionSync<T>(closure: () => T): T {
		return this.state.storage.transactionSync(closure);
	}

	private compactionReasoningForSettings(
		settings: Pick<ProviderSettings, 'baseUrl' | 'compactionReasoning' | 'model' | 'providerRouting'>,
	): CompactionAttemptReasoningState {
		const openRouter = settingsUseOpenRouter(settings);
		const policy = compactionReasoningPolicyForModel(
			settings.model,
			openRouter,
			settings.providerRouting,
		);
		const frozenFallback = compactionReasoningLearnedFloorFromFrozenState(
			this.runtimeStateRecord(compactionReasoningFallbackStateKey),
			settings.model,
			openRouter ? 'openrouter' : 'custom',
		);
		if (frozenFallback.kind === 'stale') {
			this.deleteRuntimeState(compactionReasoningFallbackStateKey);
		}
		const resolution = resolveCompactionReasoningSelection({
			policy,
			capabilities: compactionReasoningCapabilitiesForModel(
				settings.model,
				openRouter,
				settings.providerRouting,
			),
			...(settings.compactionReasoning ? { request: settings.compactionReasoning } : {}),
			...(frozenFallback.kind === 'matched' ? { learnedFloor: frozenFallback.learnedFloor } : {}),
		});
		if (resolution.kind === 'refused') {
			throw new CompactionReasoningRefusalError(resolution.refusal, resolution.provenance);
		}
		return compactionAttemptReasoningStateFromResolution(resolution);
	}

	private rememberCompactionNoReasoningRejection(settings: Pick<ProviderSettings, 'model'>, reason: string): void {
		const state: ProviderCompactionReasoningFallbackState = {
			model: settings.model,
			mode: 'minimal',
			reason: truncateForContext(reason, 500),
			updatedAt: new Date().toISOString(),
		};
		this.setRuntimeState(compactionReasoningFallbackStateKey, state);
	}

	async fetch(request: Request): Promise<Response> {
		let pureRead = false;
		try {
			if (!isTrustedInternalServiceRequest(request, this.env.INTERNAL_SERVICE_SECRET)) {
				return agentRuntimeNotFoundResponse();
			}
			const url = new URL(request.url);
			pureRead = isBotRuntimePureReadRoute(url.pathname, request.method);
			const maintenanceResponse = isExplicitMaintenanceRequest(request) ? null : await mutationMaintenanceResponse(request, this.env.BICKR_D1, {
				allowRuntimeStop: true,
				allowRuntimeStaleRunRecovery: true,
				pureRead,
			});
			if (maintenanceResponse) {
				return maintenanceResponse;
			}
			const botId = botIdFromPath(url.pathname);
			return await this.handleRuntimeHttpRequest(request, url, botId);
		} catch (error) {
			return errorResponse(error, { pureRead, includeInternalOverloadHeader: true });
		}
	}

	private async handleRuntimeHttpRequest(request: Request, url: URL, botId: string): Promise<Response> {
		const response =
			await this.handleRuntimeReadRequest(request, url, botId) ??
			await this.handleRuntimeMutationRequest(request, url, botId) ??
			await this.handleRuntimeInjectionRequest(request, url, botId) ??
			await this.handleRuntimeMonitorRequest(request, url, botId);
		return response ?? fail('not_found', 'Bot runtime route not found.', 404);
	}

	private async handleRuntimeReadRequest(request: Request, url: URL, botId: string): Promise<Response | null> {
		const spotlightDelivery = request.method === 'GET' ? spotlightDeliveryPath.exec(url.pathname) : null;
		if (spotlightDelivery) {
			await this.requireOwnerOrInternal(request, botId);
			// Erased storage answers with its typed refusal, never with a receipt:
			// a deleted participant has nothing to report and nothing to recreate.
			this.requireWritableRuntimeStorage();
			const spotlightId = decodeURIComponent(spotlightDelivery[1] ?? '');
			return ok({ receipt: spotlightReceiptReply(this.spotlightReceipt(spotlightId)) });
		}
		if (request.method === 'GET' && url.pathname.endsWith('/notes/export')) {
			await this.requireOwnerOrInternal(request, botId);
			return ok(this.notes.exportPage(normalizeNoteCursor(url.searchParams.get('cursor'))));
		}
		if (request.method === 'GET' && url.pathname.endsWith('/notes')) {
			await this.requireOwnerOrInternal(request, botId);
			return ok({ ids: this.notes.allIds() });
		}
		if (request.method === 'GET' && /^\/bots\/[^/]+\/status$/.test(url.pathname)) {
			await this.requireOwnerOrInternal(request, botId);
			return ok({ status: { ...await this.readStatus(botId), manualCompaction: this.latestManualCompaction(), legacyToolRows: this.legacyToolRowCount(), agentLogMigrations: this.agentLogStore().migrationStatus() } });
		}

		if (request.method === 'GET' && url.pathname.endsWith('/events')) {
			await this.requireOwnerOrInternal(request, botId);
			const after = Number(url.searchParams.get('after') ?? 0);
			return ok({ events: this.eventsAfter(Number.isFinite(after) ? after : 0) });
		}

		if (request.method === 'GET' && url.pathname.endsWith('/messages')) {
			await this.requireOwnerOrInternal(request, botId);
			const after = Number(url.searchParams.get('after') ?? 0);
			const page = Number(url.searchParams.get('page') ?? 1);
			const input = { after: Number.isFinite(after) ? after : 0, page: Number.isFinite(page) ? page : 1 };
			const panel = url.searchParams.get('panel');
			const { rows, page: pageInfo } = this.runtimeMessageStore().loopMessagePageRows(input);
			const context = await this.resultRenderContextForRows(botId, rows);
			if (panel !== '1' && panel !== 'page') return ok(this.loopMessagesPage(context, input, { rows, page: pageInfo }));
			if (panel === 'page') {
				const pageBody = this.loopMessagesPage(context, input, { rows, page: pageInfo });
				return ok({
					kind: 'page' as const,
					messages: pageBody.messages,
					entries: pageBody.entries.map(panelLogEntry),
					page: pageBody.page,
				});
			}
			// Status is a D1 read. The event window is taken after it, so the cursor
			// covers rows written while that read was in flight.
			const status = await this.readStatus(botId);
			const log = this.runtimeEventsStore().logEvents(panelAfterEvent(url.searchParams.get('afterEvent')));
			const pageBody = this.loopMessagesPage(context, input, { rows, page: pageInfo });
			return ok({
				kind: 'panel' as const,
				messages: pageBody.messages,
				entries: pageBody.entries.map(panelLogEntry),
				page: pageBody.page,
				status: panelStatusReply({ ...status, manualCompaction: this.latestManualCompaction() }),
				through: log.through,
				events: log.events.map((event): PanelLifecycleEvent => ({
					seq: event.seq,
					runId: event.runId,
					createdAt: event.createdAt,
					type: event.type,
				})),
			});
		}

		if (request.method === 'GET' && url.pathname.endsWith('/inference-logs')) {
			await this.requireOwnerOrInternal(request, botId);
			const requestSeq = Number(url.searchParams.get('requestSeq'));
			if (!Number.isSafeInteger(requestSeq) || requestSeq < 1) throw new InputError('Inference request sequence must be a positive integer.');
			const runId = url.searchParams.get('runId');
			if (!runId) throw new InputError('Inference run ID is required.');
			const row = this.state.storage.sql.exec<{ seq: number }>(
				'SELECT seq FROM loop_messages WHERE stream_seq = ? AND run_id = ? AND deleted_at IS NULL ORDER BY seq LIMIT 1', requestSeq, runId,
			).toArray()[0];
			if (!row) throw new RepositoryError('not_found', 'The source inference is no longer retained in this loop.', 404);
			const source = this.runtimeMessageStore().loopMessageRow(row.seq)!;
			const context = await this.resultRenderContextForRows(botId, [source]);
			return ok(this.loopMessageLogsForSeq(context, row.seq));
		}

		const messageLogSeq = messageLogsSeqFromPath(url.pathname);
		if (request.method === 'GET' && messageLogSeq !== null) {
			await this.requireOwnerOrInternal(request, botId);
			const row = this.runtimeMessageStore().loopMessageRow(messageLogSeq);
			const context = await this.resultRenderContextForRows(botId, row ? [row] : []);
			const response = this.loopMessageLogsForSeq(context, messageLogSeq);
			return ok(response);
		}

		const requestDetail = url.pathname.match(/\/requests\/([^/]+)$/);
		if (request.method === 'GET' && requestDetail) {
			await this.requireOwnerOrInternal(request, botId);
			return ok({ request: this.agentLogStore().request(decodeURIComponent(requestDetail[1]!)) });
		}
		const sessionDetail = url.pathname.match(/\/compaction-sessions\/([^/]+)$/);
		if (request.method === 'GET' && sessionDetail) {
			await this.requireOwnerOrInternal(request, botId);
			const id = decodeURIComponent(sessionDetail[1]!);
			if (url.searchParams.get('status') === '1') {
				const compaction = manualCompactionStatus(this.agentLogStore().sessionOutcome(id));
				return compaction ? ok({ compaction }) : fail('not_found', 'The compaction session is not retained.', 404);
			}
			return ok({ session: this.agentLogStore().session(id) });
		}

		if (request.method === 'GET' && url.pathname.endsWith('/submissions')) {
			await this.requireOwnerOrInternal(request, botId);
			return ok({ submissions: this.agentLogStore().list() });
		}

		const submissionSeq = submissionSeqFromPath(url.pathname);
		if (request.method === 'GET' && submissionSeq !== null) {
			await this.requireOwnerOrInternal(request, botId);
			const row = this.state.storage.sql.exec<{ id: string }>('SELECT id FROM inference_requests WHERE event_seq = ? ORDER BY created_at DESC LIMIT 1', submissionSeq).toArray()[0];
			if (!row) throw new RepositoryError('not_found', 'The exact request is not retained.', 404);
			return ok({ submission: this.agentLogStore().request(row.id) });
		}

		if (request.method === 'GET' && url.pathname.endsWith('/token-usage')) {
			await this.requireOwnerOrInternal(request, botId);
			const bot = await botById(this.env.BICKR_KV, this.env.BICKR_D1, botId);
			const context = await buildResultRenderContext(this.env.BICKR_D1, bot, resultViewsFromRows(this.activeLoopMessageRows()));
			return ok({ usage: this.tokenUsageStats(context, bot) });
		}

		if (request.method === 'GET' && url.pathname.endsWith('/token-spend')) {
			await this.requireOwnerOrInternal(request, botId);
			return ok({ spend: await this.tokenSpendSummary(await botById(this.env.BICKR_KV, this.env.BICKR_D1, botId)) });
		}

		if (request.method === 'GET' && url.pathname.endsWith('/context-budget')) {
			await this.requireOwnerOrInternal(request, botId);
			return ok({ budget: await this.cachedPromptContextBudget(botId) });
		}
		return null;
	}

	private async handleRuntimeMutationRequest(request: Request, url: URL, botId: string): Promise<Response | null> {
		if (request.method === 'POST' && url.pathname.endsWith('/notes/newlines-migration')) {
			this.requireInternalMaintenance(request);
			const body = runtimeRecord(await readJsonBody(request));
			if (body.mode !== 'inspect' && body.mode !== 'apply') throw new InputError('Note repair mode must be inspect or apply.');
			if (body.mode === 'apply' && (typeof body.expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedDigest))) throw new InputError('Note repair requires the inspected digest.');
			const reviewed = reviewedNoteReplacements(body.reviewedReplacements);
			if (this.runtimeStorageClearedAt) return ok({ migration: { kind: 'cleared' } });
			await this.beginMaintenanceOperation(botId, 'note_newlines_migration', 'Cannot repair notes while the participant is running.');
			try {
				return ok({ migration: body.mode === 'inspect'
					? await inspectNoteNewlineMigration(this.state.storage, reviewed)
					: await applyNoteNewlineMigration(this.state.storage, body.expectedDigest as string, reviewed) });
			} finally {
				this.finishMaintenanceOperation('note_newlines_migration');
			}
		}
		if (request.method === 'POST' && url.pathname.endsWith('/notes/list')) {
			await this.requireOwnerOrInternal(request, botId);
			const body = runtimeRecord(await readJsonBody(request));
			const filters = noteFilterReferences(body.entities);
			const cursor = normalizeNoteCursor(body.cursor);
			const limit = body.limit === undefined ? 50 : body.limit;
			if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50) {
				throw new InputError('Note list limit must be an integer from 1 through 50.');
			}
			const bot = await botById(this.env.BICKR_KV, this.env.BICKR_D1, botId);
			const resolved = await resolveNoteLinks(this.env.BICKR_D1, bot.homeWorldId, filters);
			return ok(this.notes.list(cursor, limit, resolved.links, resolved.unknown));
		}
		if (request.method === 'POST' && url.pathname.endsWith('/notes/write')) {
			await this.requireOwnerOrInternal(request, botId);
			const body = runtimeRecord(await readJsonBody(request));
			const id = normalizeNoteId(body.id);
			const content = noteContent(body.content);
			const bot = await botById(this.env.BICKR_KV, this.env.BICKR_D1, botId);
			const resolved = await resolveNoteLinks(this.env.BICKR_D1, bot.homeWorldId, noteReferences(id, content));
			const written = this.writeNote(id, content, resolved.links);
			return ok({ outcome: written.kind, note: written.note, unknownReferences: resolved.unknown });
		}
		if (request.method === 'POST' && url.pathname.endsWith('/notes/create')) {
			await this.requireOwnerOrInternal(request, botId);
			const body = runtimeRecord(await readJsonBody(request));
			const id = normalizeNoteId(body.id);
			const content = noteContent(body.content);
			const bot = await botById(this.env.BICKR_KV, this.env.BICKR_D1, botId);
			const resolved = await resolveNoteLinks(this.env.BICKR_D1, bot.homeWorldId, noteReferences(id, content));
			this.requireWritableRuntimeStorage();
			return ok({ note: this.notes.create(id, content, resolved.links), unknownReferences: resolved.unknown });
		}
		if (request.method === 'POST' && url.pathname.endsWith('/notes/edit')) {
			await this.requireOwnerOrInternal(request, botId);
			const body = runtimeRecord(await readJsonBody(request));
			const id = normalizeNoteId(body.id);
			const nextId = normalizeNoteId(body.nextId);
			const content = noteContent(body.content);
			const expectedRevision = body.expectedRevision;
			if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new InputError('Note revision must be a nonnegative integer.');
			const bot = await botById(this.env.BICKR_KV, this.env.BICKR_D1, botId);
			const resolved = await resolveNoteLinks(this.env.BICKR_D1, bot.homeWorldId, noteReferences(nextId, content));
			this.requireWritableRuntimeStorage();
			return ok({ note: this.notes.edit(id, nextId, content, resolved.links, expectedRevision), unknownReferences: resolved.unknown });
		}
		if (request.method === 'POST' && url.pathname.endsWith('/notes/read')) {
			await this.requireOwnerOrInternal(request, botId);
			const body = runtimeRecord(await readJsonBody(request));
			const id = normalizeNoteId(body.id);
			const bot = await botById(this.env.BICKR_KV, this.env.BICKR_D1, botId);
			const note = this.notes.read(botTextFor(bot), id, bot.id);
			if (!note) throw new RepositoryError('not_found', 'Note not found.', 404);
			return ok({ note: { ...note, links: await noteLinkViews(this.env.BICKR_D1, bot.homeWorldId, note.links) } satisfies BotNoteView });
		}
		if (request.method === 'POST' && url.pathname.endsWith('/notes/delete')) {
			await this.requireOwnerOrInternal(request, botId);
			const body = runtimeRecord(await readJsonBody(request));
			const id = normalizeNoteId(body.id);
			const bot = await botById(this.env.BICKR_KV, this.env.BICKR_D1, botId);
			const result = this.deleteNote(botTextFor(bot), id);
			return ok({ outcome: result.kind, id, ...(result.kind === 'reset' ? { note: result.note } : {}) });
		}
		if (request.method === 'GET' && /^\/bots\/[^/]+\/localization\/status$/.test(url.pathname)) {
			this.requireInternalMaintenance(request);
			const localization: RuntimeLocalizationStatus = {
				kind: this.runtimeStorageClearedAt ? 'cleared' : this.latestEventSeq() === 0 ? 'empty' : 'migrated',
				schemaVersion: Number(this.runtimeStateRecord(instructionLocalizationStateKey)?.schemaVersion ?? 0),
				factoryPlanDone: this.runtimeStateValue(factoryPlanMigrationKey) === 1,
				legacyHistoryDone: this.runtimeStateBoolean('loop_messages_legacy_migrated'),
				legacyPendingTools: ['pending_tool_v1', 'pending_tool_v2'].filter((key) => this.runtimeStateValue(key) !== undefined).length,
			};
			return ok({ localization });
		}
		if (request.method === 'POST' && url.pathname.endsWith('/recover-stale-run')) {
			this.requireInternalMaintenance(request);
			return ok({ recovery: await this.recoverStaleRun(botId) });
		}
		const messageSeq = messageSeqFromPath(url.pathname);
		if (request.method === 'DELETE' && messageSeq !== null) {
			await this.requireOwnerOrInternal(request, botId);
			const deleted = await this.deleteLoopMessage(botId, messageSeq);
			return ok({ deleted, changedContext: deleted.changedContext });
		}

		if (request.method === 'POST' && url.pathname.endsWith('/context-budget')) {
			await this.requireOwnerOrInternal(request, botId);
			const input = parseBotContextBudgetInput(await readJsonBody(request));
			return ok({ budget: await this.promptContextBudget(botId, input) });
		}

		if (request.method === 'DELETE' && url.pathname.endsWith('/events')) {
			await this.requireOwnerOrInternal(request, botId);
			const cleared = await this.clearHistory(botId);
			return ok({ cleared });
		}

		if (request.method === 'POST' && url.pathname.endsWith('/maintenance/legacy-history/compact')) {
			this.requireInternalMaintenance(request);
			return ok({ compaction: await this.compactLegacyHistory(botId) });
		}

		if (request.method === 'POST' && url.pathname.endsWith('/compact')) {
			await this.requireOwnerOrInternal(request, botId);
			return this.manualCompactLoopMessages(botId, url.searchParams.get('async') === '1');
		}

		const eventSeq = eventSeqFromPath(url.pathname);
		if (request.method === 'DELETE' && eventSeq !== null) {
			await this.requireOwnerOrInternal(request, botId);
			const deleted = await this.deleteEvent(botId, eventSeq);
			return ok({ deleted });
		}

		if (request.method === 'POST' && url.pathname.endsWith('/tick')) {
			await this.requireOwnerOrInternal(request, botId);
			const options = await readTickOptions(request);
			const trigger = options.mode === 'spotlight' ? 'spotlight' : request.headers.get('x-bickr-scheduler') ? 'cron' : 'manual';
			if (options.deferred && options.mode === 'spotlight') {
				return ok({ run: this.tickReply(this.deferSpotlightTick(options), options) });
			}
			// A direct Spotlight is owed from the moment the runtime accepts it. The
			// queue entry is its one durable record, written before admission, so a
			// restart after the route answers `started` cannot lose it. The visit
			// retires the entry when it reads the injection. If the visit does not
			// start or ends before that read, the next completed visit drains it.
			// A Spotlight that a visit already read gets no entry and no visit: a
			// retry after a lost answer, or after a drain delivered it, ends here.
			const queued = this.enqueuePendingSpotlightTick(options);
			if (queued.kind !== 'not_spotlight' && queued.kind !== 'queued') {
				return ok({ run: this.tickReply({ kind: 'spotlight_no_visit', disposition: queued.kind }, options) });
			}
			let result: TickRequestResult;
			try {
				result = options.background
					? await this.startBackgroundTick(botId, trigger, options)
					: await this.runTick(botId, trigger, options);
			} catch (error) {
				if (!(error instanceof TickAdmissionReadRefusedError)) throw error;
				const answer = queued.kind === 'queued' ? this.spotlightReplyAfterRefusedRead(options) : null;
				if (!answer) throw error.cause;
				return ok({ run: answer });
			}
			return ok({ run: this.tickReply(result, options) });
		}

		if (request.method === 'POST' && url.pathname.endsWith('/stop')) {
			await this.requireOwnerOrInternal(request, botId);
			const stop = await this.stopTick(botId);
			return ok({ stop });
		}

		// Retention and the full clear are fleet maintenance, not owner actions: the
		// owner-facing equivalents are erase-history and participant deletion, both
		// of which have their own routes and their own confirmations.
		if (request.method === 'POST' && url.pathname.endsWith('/retention')) {
			this.requireInternalMaintenance(request);
			return ok({ retention: await this.runRetentionPass(this.activeRunId) });
		}

		if (request.method === 'DELETE' && url.pathname.endsWith('/storage')) {
			this.requireInternalMaintenance(request);
			return ok({ cleared: await this.clearRuntimeStorage(botId) });
		}
		return null;
	}

	private async recoverStaleRun(botId: string): Promise<RuntimeStaleRunRecoveryResult> {
		if (this.liveness.read()) {
			await this.reconcileRunJournal();
			return this.recoveryResultAfterCasLoss(botId);
		}
		return this.runtimeTransitionQueue().run(async () => {
			const row = await this.runtimeStatusIndexRow(botId);
			if (row?.status !== 'running') {
				return { kind: 'not_running', botId };
			}
			const runId = row.activeRunId;
			const staleCutoff = new Date().toISOString();
			if (row.leaseExpiresAt !== null && row.leaseExpiresAt > staleCutoff) {
				return { kind: 'current', botId, runId, leaseExpiresAt: row.leaseExpiresAt };
			}
			if (this.runtimeStorageClearedAt) {
				const released = await this.releaseStaleRuntimeRow(botId, row, null, staleCutoff);
				if (released) {
					return { kind: 'released_storage_cleared', botId, runId };
				}
				return this.recoveryResultAfterCasLoss(botId);
			}
			const reaped = await this.reapStaleRun(botId, staleCutoff);
			if (reaped) {
				return { kind: 'reaped', botId, runId };
			}
			return this.recoveryResultAfterCasLoss(botId);
		});
	}

	private async recoveryResultAfterCasLoss(botId: string): Promise<RuntimeStaleRunRecoveryResult> {
		const current = await this.runtimeStatusIndexRow(botId);
		if (current?.status !== 'running') {
			return { kind: 'not_running', botId };
		}
		return {
			kind: 'current',
			botId,
			runId: current.activeRunId,
			leaseExpiresAt: current.leaseExpiresAt,
		};
	}

	private async handleRuntimeInjectionRequest(request: Request, url: URL, botId: string): Promise<Response | null> {
		if (request.method !== 'POST' || !url.pathname.endsWith('/inject')) {
			return null;
		}
		await this.requireOwnerOrInternal(request, botId);
		const body = await readJsonBody(request);
		const bodyRecord = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
		const text = typeof bodyRecord.text === 'string' ? bodyRecord.text.trim() : '';
		if (!text) {
			throw new InputError('Injection text is required.');
		}
		const injected = this.injectThought(text, {
			kind: stringValue(bodyRecord.kind) ?? 'manual',
			sourceId: stringValue(bodyRecord.sourceId),
			spotlightId: stringValue(bodyRecord.spotlightId),
		});
		// `injectionId` keeps older senders working. `injection` tells a newer
		// sender whether this request created the snapshot or found one, and in
		// the second case what the participant did with it. An existing snapshot
		// has no new event to report.
		switch (injected.kind) {
			case 'created':
				return ok({
					event: injected.event,
					injectionId: injected.injectionId,
					injection: { kind: 'created', injectionId: injected.injectionId } satisfies SpotlightInjectionReply,
				});
			case 'existing':
				return ok({
					injectionId: injected.receipt.injectionId,
					injection: { kind: 'existing', receipt: spotlightKnownReceiptReply(injected.receipt) } satisfies SpotlightInjectionReply,
				});
			default:
				return assertNeverInjectionOutcome(injected);
		}
	}

	private async handleRuntimeMonitorRequest(request: Request, url: URL, botId: string): Promise<Response | null> {
		if (request.method !== 'GET' || !url.pathname.endsWith('/monitor')) {
			return null;
		}
		await this.requireOwnerOrInternal(request, botId);
		if (request.headers.get('Upgrade') !== 'websocket') {
			return fail('bad_request', 'Expected WebSocket upgrade.', 400);
		}
		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair);
		this.state.acceptWebSocket(server, [botId]);
		// The panel asks for replay=0 and catches up with one HTTP read after subscribe.
		// Every other caller keeps the message and event backfill.
		if (url.searchParams.get('replay') !== '0') {
			const messageBackfill = runtimeMonitorBackfillCursor(url, 'afterMessage');
			const eventBackfill = runtimeMonitorBackfillCursor(url, 'afterEvent');
			const rows = this.runtimeMessageStore().loopMessageRowsForPage(null, messageBackfill.afterSeq, messageBackfill.initialLimit);
			const context = await this.resultRenderContextForRows(botId, rows);
			for (const message of this.loopMessagesAfter(context, messageBackfill.afterSeq, messageBackfill.initialLimit, rows)) {
				server.send(JSON.stringify({ type: 'loop_message', loopMessage: message }));
			}
			for (const event of this.eventsAfter(eventBackfill.afterSeq, eventBackfill.initialLimit)) {
				server.send(JSON.stringify({ type: 'event', event }));
			}
		}
		return new Response(null, { status: 101, webSocket: client });
	}

	async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		try {
			const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
			const payload = JSON.parse(text) as { type?: string; text?: string };
			if (payload.type === 'ping') {
				ws.send(JSON.stringify({ type: 'pong' }));
				return;
			}
			if (payload.type === 'inject' && payload.text?.trim()) {
				await requireMaintenanceDisabled(this.env.BICKR_D1);
				const injected = this.injectThought(payload.text.trim());
				// A manual thought has no Spotlight ID, so it is always new.
				if (injected.kind === 'created') ws.send(JSON.stringify({ type: 'event', event: injected.event }));
			}
		} catch (error) {
			// A socket accepted before a full clear stays connected until the close
			// frame lands, so its rejection carries the same typed cause the HTTP
			// routes answer with rather than only prose the client cannot branch on.
			const details = error instanceof RepositoryError ? error.details : undefined;
			const wsCode = error instanceof RepositoryError
				? error.code
				: isOverloadError(error)
					? 'service_busy_unknown_outcome'
					: error instanceof MaintenanceModeEnabledError || error instanceof MaintenanceControlUnavailableError
						? 'maintenance'
						: undefined;
			ws.send(JSON.stringify({
				type: 'error',
				message: wsCode === 'service_busy_unknown_outcome'
					? serviceBusyUnknownOutcomeMessage
					: error instanceof Error
						? error.message
						: 'Bad message.',
				...(wsCode ? { code: wsCode } : {}),
				...(details?.runtimeStorageCause ? { runtimeStorageCause: details.runtimeStorageCause } : {}),
			}));
		}
	}

	async webSocketError(_ws: WebSocket, error: unknown): Promise<void> {
		console.error('bot runtime monitor WebSocket error', error);
	}

	private async startBackgroundTick(botId: string, trigger: RuntimeRunTrigger, options: TickOptions): Promise<TickRequestResult> {
		const admission = await this.admitTick(botId, trigger, { ...options, background: false });
		if (!admission.admitted) {
			return admission.result;
		}
		// Only a background visit can wait: its caller already has its answer.
		const startDelayMs = options.spreadStart ? Math.floor(Math.random() * visitStartSpreadMs) : 0;
		const tick = this.runAdmittedTick(botId, trigger, { ...options, background: false }, admission.tick, startDelayMs).catch((error) => {
			console.error('background bot tick failed', error);
		});
		this.state.waitUntil(tick);
		return { kind: 'run', run: { runId: 'background', status: 'started' } };
	}

	private async runTick(botId: string, trigger: RuntimeRunTrigger, options: TickOptions = {}): Promise<TickRequestResult> {
		const admission = await this.admitTick(botId, trigger, options);
		if (!admission.admitted) {
			return admission.result;
		}
		return { kind: 'run', run: await this.runAdmittedTick(botId, trigger, options, admission.tick) };
	}

	/**
	 * The wire form of a tick answer, built field by field. A Spotlight detail
	 * rides on an outer status that older senders understand. The failure cause
	 * stays inside the runtime.
	 *
	 * A Spotlight start that D1 refused as busy answers `queued` with
	 * `queued_after_busy` when its queue entry is still owed: the runtime then
	 * owns the next attempt, and the sender stops offering a resend. The check
	 * reads local storage after the last await, so it sees any read that
	 * happened during admission. The failed claim event, the busy status and
	 * the retry schedule stay as admission wrote them.
	 *
	 * A paused participant answers `queued` with `queued_while_paused` when the
	 * entry is still owed. Admission took no claim and left the entry, so
	 * resume gives the participant its next eligible opportunity to read it.
	 */
	private tickReply(result: TickRequestResult, options: TickOptions): TickReply {
		if (result.kind === 'spotlight_no_visit') {
			switch (result.disposition) {
				case 'already_read':
					return { status: 'completed', spotlightDelivery: { kind: 'already_read' } };
				case 'missing':
					return { status: 'failed' };
				default:
					return assertNeverSpotlightNoVisit(result.disposition);
			}
		}
		const { run } = result;
		const cause = run.failureCause;
		if (options.mode === 'spotlight' && run.status === 'failed' && typeof cause === 'object' && cause.kind === 'service_busy'
			&& this.spotlightEntryOwed(options.injectionIds ?? [])) {
			return { runId: run.runId, status: 'queued', spotlightDelivery: { kind: 'queued_after_busy' } };
		}
		if (options.mode === 'spotlight' && run.status === 'paused' && this.spotlightEntryOwed(options.injectionIds ?? [])) {
			return { runId: run.runId, status: 'queued', spotlightDelivery: { kind: 'queued_while_paused' } };
		}
		return { runId: run.runId, status: run.status, ...(run.error !== undefined ? { error: run.error } : {}) };
	}

	/**
	 * The answer to a Spotlight whose admission failed on a refused read before
	 * its claim. The read changed nothing, and the route wrote the queue entry
	 * before admission. Local storage decides the answer after the last await:
	 * an owed entry means the runtime holds the next attempt, a read snapshot
	 * means a visit already delivered it, and a missing snapshot keeps its
	 * failure. Null means the entry is not owed, and the caller keeps the
	 * refusal.
	 */
	private spotlightReplyAfterRefusedRead(options: TickOptions): TickReply | null {
		const state = this.spotlightTickQueue().injectionState(options.injectionIds ?? []);
		switch (state.kind) {
			case 'already_read':
			case 'missing':
				return this.tickReply({ kind: 'spotlight_no_visit', disposition: state.kind }, options);
			case 'unread':
				return this.spotlightEntryOwed(options.injectionIds ?? [])
					? { runId: 'busy', status: 'queued', spotlightDelivery: { kind: 'queued_after_busy' } }
					: null;
			default:
				return assertNeverInjectionState(state);
		}
	}

	/** Whether every unread injection of this request still has its queue entry. */
	private spotlightEntryOwed(injectionIds: readonly string[]): boolean {
		const queue = this.spotlightTickQueue();
		const state = queue.injectionState(injectionIds);
		if (state.kind !== 'unread') return false;
		const queued = new Set(queue.entries().map((entry) => entry.injectionId));
		return state.injectionIds.every((id) => queued.has(id));
	}

	private async admitTick(botId: string, trigger: RuntimeRunTrigger, options: TickOptions): Promise<TickAdmission> {
		const busy = this.locallyBusyAdmission(trigger, options);
		if (busy) return busy;
		return this.runtimeTransitionQueue().run(async () => {
			// Inside the transition queue, which a clear also holds, so a tick can
			// neither slip between the clear's guards and its writes nor start against
			// storage the clear has already erased. Everything a run does — events,
			// loop messages, injection consumption — is a write.
			this.requireWritableRuntimeStorage();
			const busy = this.locallyBusyAdmission(trigger, options);
			if (busy) return busy;
			// Decide here, before any D1 read or claim, whether this Spotlight still
			// needs a visit. Only a visit reads an injection, and only an admitted
			// visit runs. Admissions run one at a time in this queue. A visit that
			// is in progress now makes the checks below answer busy, and the busy
			// path decides again before it queues. So no visit can read these
			// injections between an `unread` answer here and the claim below. A
			// read Spotlight is delivered, so this answer also comes before the
			// pause check.
			if (trigger === 'spotlight' && options.injectionIds?.length) {
				const state = this.spotlightTickQueue().injectionState(options.injectionIds);
				if (state.kind !== 'unread') {
					return { admitted: false, result: { kind: 'spotlight_no_visit', disposition: state.kind } };
				}
			}
			// A read that storage refused before the claim, or after a claim that
			// changed no row, changed nothing. It becomes a typed error so the tick
			// route can tell it from a failed recovery write or a write with an
			// unknown outcome, which keep their own errors.
			const refusedRead = <T>(read: () => Promise<T>): Promise<T> => read().catch((error: unknown) => {
				throw isRefusedRead(error) ? new TickAdmissionReadRefusedError(error) : error;
			});
			await this.reconcileRunJournal();
			// One read of the index row serves the reap, the status checks below and
			// the claim token. After a reap wrote, read the row again. The claim is
			// a compare-and-set on the token, status and `enabled`, so a row that
			// changes after this read only makes the claim fail.
			let snapshot: RuntimeStatusIndexRow | null | undefined;
			await refusedRead(() => this.reapStaleRun(botId, undefined, (row) => { snapshot = row; }));
			const index = snapshot !== undefined ? snapshot : await refusedRead(() => this.runtimeStatusIndexRow(botId));
			const current = this.statusFromIndexRow(botId, index);
			if (this.activeRunId || this.activeMaintenanceOperation || this.liveness.read()) {
				return { admitted: false, result: this.busyTickResult(current, trigger, options) };
			}
			if (current.status === 'running') {
				return { admitted: false, result: this.busyTickResult(current, trigger, options) };
			}
			if (!current.enabled) {
				return { admitted: false, result: { kind: 'run', run: pausedTickResult() } };
			}

			const { bot, finalizationContext, resolved } = await refusedRead(async () => {
				const bot = await this.botWithEffectivePostingSettings(await botById(this.env.BICKR_KV, this.env.BICKR_D1, botId));
				const finalizationContext = await buildResultRenderContext(this.env.BICKR_D1, bot, []);
				const owner = await userById(this.env.BICKR_KV, bot.ownerUserId);
				const resolved = await this.effectiveProviderSettings(bot, owner);
				return { bot, finalizationContext, resolved };
			});
			const providerSettings = withProviderText(resolved.settings, botTextFor(bot));
			const failureIdentity: FailureStreakIdentity = {
				participantRevision: bot.revision,
				...(resolved.fixedConfiguration ? { fixedConfiguration: resolved.fixedConfiguration } : {}),
			};
			const runId = crypto.randomUUID();
			const now = new Date().toISOString();
			const leaseExpiresAt = new Date(Date.parse(now) + runInactivityMs).toISOString();
			if (!index) throw new RepositoryError('not_found', 'Runtime index not found.', 404);
			await this.liveness.begin({ botId, runId, trigger, intervalMs: bot.tickSettings.intervalSeconds * 1000, claimToken: index.admissionToken, failureIdentity });
			let claim: RuntimeRunClaim;
			try {
				claim = await boundedCleanup('Runtime admission claim', () =>
					claimRuntimeRun(this.env.BICKR_D1, bot.id, runId, leaseExpiresAt, now, trigger, index.admissionToken));
			} catch (error) {
				const cause = runtimeErrorCause(error);
				const message = ownerFacingRuntimeErrorMessage(cause) ?? 'Runtime admission failed.';
				const finalized = await this.finalizeRun(finalizationContext, runId, 'tick_failed', { message, reason: 'admission_failure' }, cause,
					[], isTransientRuntimeFailure(cause) ? { transient: true } : {});
				return { admitted: false, result: { kind: 'run', run: { runId, status: finalized ? 'failed' : 'stopped', error: message, failureCause: cause } } };
			}
			if (claim === 'held_by_maintenance') {
				// Maintenance started after the earlier check. Nothing was claimed, so
				// the caller keeps what it wanted to run: a request gets the same 503
				// as any change during maintenance, and a queued Spotlight goes back
				// to its queue.
				this.liveness.clear(runId);
				throw new MaintenanceModeEnabledError(await readMaintenanceState(this.env.BICKR_D1));
			}
			if (claim === 'refused') {
				this.liveness.clear(runId);
				// The claim refuses both a live run and a paused participant, so the
				// caller-facing answer comes from re-running the guards above against
				// the row as it stands now. A live run still wins: a spotlight request
				// has to be queued onto it rather than told the participant is paused.
				// The claim changed no row, so a refused read here also leaves the
				// Spotlight owed, exactly as a refused read before the claim does.
				const refused = await refusedRead(() => this.readStatus(botId));
				if (refused.status !== 'running' && !refused.enabled) {
					return { admitted: false, result: { kind: 'run', run: pausedTickResult() } };
				}
				if (refused.status !== 'running') return { admitted: false, result: { kind: 'run', run: { runId, status: 'stopped' } } };
				return { admitted: false, result: this.busyTickResult(refused, trigger, options) };
			}

			const journal = this.liveness.read();
			if (journal?.kind !== 'active' || journal.runId !== runId) {
				return { admitted: false, result: { kind: 'run', run: { runId, status: 'stopped' } } };
			}
			const abortController = new AbortController();
			this.activeAbortController = abortController;
			this.activeRunId = runId;
			this.acknowledgedLease = { runId, expiresAt: Date.parse(leaseExpiresAt) };
			this.admittedRunSettings = { runId, settings: providerSettings };
			this.clearStopRequest();
			// The trigger the claim recorded is the single source of truth for whether
			// this is a spotlight visit. Deriving the mode from it rather than reading
			// `options.mode` a second time keeps the run that skips rescheduling and
			// the run that reads spotlight injections from ever being different runs.
			const mode: TickMode = trigger === 'spotlight' ? 'spotlight' : 'normal';
			const setupMode: LoopSetupMode =
				mode === 'spotlight' ? 'spotlight' : this.currentIterationStartedSinceLastLogOff() ? 'continuation' : 'new_iteration';
			return {
				admitted: true,
				tick: {
					bot,
					providerSettings,
					runId,
					abortController,
					mode,
					setupMode,
				},
			};
		});
	}

	private async runAdmittedTick(
		botId: string,
		trigger: RuntimeRunTrigger,
		options: TickOptions,
		admitted: AdmittedTick,
		startDelayMs = 0,
	): Promise<TickRunResult> {
		const { bot, providerSettings, runId, abortController, mode, setupMode } = admitted;
		const enlargement: CompactionEnlargementAllowance = { remaining: maxCompactionEnlargements };
		const inputBoundary: CompactionInputBoundary = { seenThroughSeq: 0 };
		const beforeDispatch = () => this.throwIfStopped(runId, abortController.signal);
		const { BICKR_D1: db, BICKR_KV: kv } = this.runDataBindings(beforeDispatch, abortController.signal);
		let finalizationContext = await buildResultRenderContext(db, bot, []);
		const runContext: RunContext = {
			onResultRenderContext: context => { finalizationContext = context; },
			mode,
			setupMode,
			...(options.spotlightId ? { spotlightId: options.spotlightId } : {}),
			signal: abortController.signal,
		};
		let startQueuedSpotlightAfterRun = false;
		// Optional cleanup (follower acknowledgement, usage export) runs only for
		// a visit that holds its authority. Admission gave it to a visit with no
		// start wait. A delayed visit gets it only from the maintenance-aware
		// lease check after the wait. Stop during the wait, a refused check and a
		// check that finds no matching row all leave it off. Its cleanup then keeps
		// the earlier receipts and usage rows saved for a later allowed visit.
		// Each cleanup write also requires maintenance to be off in its own
		// statement, since maintenance can start after this point.
		let cleanupAllowed = startDelayMs <= 0;

		try {
			return await this.withRunExecution(runId, abortController.signal, () => untilRunStopped(abortController.signal, async (): Promise<TickRunResult> => {
				// Inside the try so an event-store failure still releases the claim
				// and clears the in-memory run slot via the catch/finally below.
				this.appendEvent(runId, 'tick_started', { trigger, botId, handle: bot.handle });
				this.throwIfStopped(runId, abortController.signal);
				// Visits started together spread their D1-heavy setup over
				// `visitStartSpreadMs`. The claim and `tick_started` are already
				// done, so the owner sees a running visit, and Stop ends the wait.
				if (startDelayMs > 0) {
					await waitUnlessStopped(startDelayMs, abortController.signal);
					// Admission checked the lease and maintenance before the wait. Both
					// can change during it: deletion revokes the lease in D1 before it
					// reaches this object, and maintenance does not abort this run. Check
					// both again, in one statement, before any setup side effect. An
					// owner pause keeps the lease, so an admitted visit still finishes.
					await this.renewProgressLease(bot.id, runId, abortController.signal, { requireMaintenanceOff: true });
					cleanupAllowed = true;
				}
				const followerDelivery = this.followerActivityDelivery();
				const storedDelivery = this.storedNotificationDelivery();
				let storedReceiptsSettled = true;
				try { await this.settleStoredNotificationDelivery(storedDelivery, abortController.signal, db, kv); }
				catch (error) {
					storedReceiptsSettled = false;
					console.error(JSON.stringify({ event: 'stored_notification_ack_failed', botId: bot.id, error: String(error) }));
				}
				this.throwIfStopped(runId, abortController.signal);
				let followerReceiptsSettled = true;
				// A receipt that maintenance held stays saved, and this visit then
				// builds its input without new follower activity.
				try { followerReceiptsSettled = await followerDelivery.acknowledge(db, abortController.signal) === 'settled'; }
				catch (error) {
					followerReceiptsSettled = false;
					console.error(JSON.stringify({ event: 'follower_activity_ack_failed', botId: bot.id, error: String(error) }));
				}
				let preparedDelivery: { candidates: NotificationDeliveryCandidate[]; followers: FollowerActivitySelection } | undefined;
				const notifications =
					setupMode !== 'new_iteration' || !storedReceiptsSettled
						? []
						: await (async () => {
								await ensureBootstrapNotification(kv, db, bot);
								if (followerReceiptsSettled) {
									preparedDelivery = await preparePendingNotificationDelivery(kv, db, bot.id, followerDelivery.after());
									return preparedDelivery.candidates.map(candidate => candidate.document);
								}
								return listPendingNotifications(kv, db, bot.id);
							})();
				this.throwIfStopped(runId, abortController.signal);
				const pendingInjections = new RuntimeInjectionStore(this.state.storage).pending(mode === 'spotlight' ? (options.injectionIds ?? []) : undefined);
				const injections = pendingInjections.map(injection => injection.text);
				// Admission refuses a Spotlight whose injections were all read, so a
				// read cannot bring a visit here. Two paths still can. A request that
				// names no injection is admitted with nothing to read. And the
				// retention pass runs during a visit, so it can delete an expired
				// Spotlight injection after admission and before this read.
				if (mode === 'spotlight' && injections.length === 0) {
					await this.renewProgressLease(bot.id, runId, abortController.signal);
					const release = await this.finalizeRun(finalizationContext, runId, 'tick_completed', { note: 'No pending spotlight injection was available.' });
					if (!release) {
						throw new TickStoppedError();
					}
					startQueuedSpotlightAfterRun = true;
					return { runId, status: 'completed' };
				}
				const builtInput = await buildRuntimeLoopInput(
					kv,
					db,
					bot.id,
					notifications,
					injections,
					providerToolCallsForSettings(providerSettings) === 'at_will' ? undefined : this.pendingToolUseReminder(bot.text),
				);
				beforeDispatch();
				const input = builtInput.input;
				if (mode === 'spotlight') {
					runContext.spotlightActionScope = spotlightActionScopeFromContexts(input.spotlightContexts);
				}
				const inputEvent = this.appendEvent(runId, 'input', loopInputAudit(input));
				await this.buildMessages(bot, input, runId, inputEvent, { setupMode, pendingInjections, preparedDelivery, notifications, notificationSeenItemsById: builtInput.notificationSeenItemsById, signal: abortController.signal });
				if (setupMode === 'new_iteration') {
					try { await this.settleStoredNotificationDelivery(storedDelivery, abortController.signal, db, kv); }
					catch (error) { console.error(JSON.stringify({ event: 'stored_notification_ack_failed', botId: bot.id, error: String(error) })); }
					this.throwIfStopped(runId, abortController.signal);
					try { await followerDelivery.acknowledge(db, abortController.signal); }
					catch (error) { console.error(JSON.stringify({ event: 'follower_activity_ack_failed', botId: bot.id, error: String(error) })); }
				}

				this.throwIfStopped(runId, abortController.signal);
				let outcome: ProviderLoopOutcome;
				if (providerSettings.apiKey || providerSettings.usesCustomBaseUrl || this.env.BICKR_SIMULATION_MODE === 'provider') {
					outcome = await this.runProviderLoop(bot, providerSettings, runId, [], runContext, enlargement, inputBoundary);
					this.throwIfStopped(runId, abortController.signal);
					if (providerToolCallsForSettings(providerSettings) !== 'at_will') {
						this.recordToolUseRecoveryOutcome(runId, outcome.toolCallCount);
					}
				} else {
					outcome = await this.runLocalSimulation(bot, runId, input, runContext);
				}
				await this.compactAtVisitEnd(bot, providerSettings, runId, abortController.signal, inputBoundary);
				await this.renewProgressLease(bot.id, runId, abortController.signal);
				const ownerNotices: RuntimeOwnerNotice[] = runContext.mode === 'spotlight' && runContext.spotlightId && outcome.spotlightMutationCount === 0 && !outcome.spotlightOutcomeUncertain
					? [{ kind: 'spotlight_no_reaction', participant: runtimeNoticeParticipant(bot), runId, spotlightId: runContext.spotlightId, now: new Date().toISOString() }]
					: [];
				const release = await this.finalizeRun(finalizationContext, runId, 'tick_completed', { unknownOutcomeCount: outcome.unknownOutcomeCount ?? 0 }, undefined, [], { ownerNotices });
				if (!release) {
					throw new TickStoppedError();
				}
				if (ownerNotices.length > 0) await this.deliverPendingOwnerNotices(ownerNotices.map(runtimeOwnerNoticeEventKey));
				startQueuedSpotlightAfterRun = true;
				return { runId, status: 'completed' };
			}));
		} catch (error) {
			const stopped = error instanceof TickStoppedError || isAbortError(error)
				|| (error instanceof ToolOutcomeUnknownError && (error.originalError instanceof TickStoppedError || isAbortError(error.originalError)));
			const pause = stopped ? null : runFailurePause(error);
			let cause = runtimeErrorCause(error);
			if (pause && typeof cause !== 'string' && cause.kind === 'persistent_compaction_reduction_failure') cause = { ...cause, pauseRequested: true };
			if (pause && typeof cause !== 'string' && cause.kind === 'provider_compaction_request' &&
				typeof cause.cause !== 'string' && cause.cause.kind === 'persistent_compaction_reduction_failure') {
				cause = { ...cause, cause: { ...cause.cause, pauseRequested: true } };
			}
			const message = stopped ? 'This Bickr visit was stopped.' : ownerFacingRuntimeErrorMessage(cause) ?? 'Unexpected Bickr visit error.';
			const routingFailure = stopped ? undefined : routingConfigurationFailure(cause);
			// An overload of Bickr's own storage is not the participant's fault:
			// keep its failure streak and send no "check your settings" notice.
			const transient = !stopped && isTransientRuntimeFailure(cause);
			const revisionGuard = { ownerUserId: bot.ownerUserId, revision: bot.revision };
			// Saved with the visit's end, so a D1 overload after the release cannot
			// lose them. An overload-only failure sends none.
			const noticeTime = new Date().toISOString();
			const ownerNotices: RuntimeOwnerNotice[] = stopped || transient ? [] : [
				{ kind: 'runtime_failure', participant: runtimeNoticeParticipant(bot), runId, message: cause, now: noticeTime },
				...(runContext.mode === 'spotlight' && runContext.spotlightId
					? [{ kind: 'spotlight_failure' as const, participant: runtimeNoticeParticipant(bot), runId, spotlightId: runContext.spotlightId, message, now: noticeTime }]
					: []),
			];
			const payload = {
				message,
				...(error instanceof PersistentToolFailureError ? { toolName: error.failure.toolName, failure: error.failure } : {}),
				...(error instanceof PersistentMissingToolCallError ? { toolNames: error.toolNames } : {}),
				...(pause ? { pauseRequested: true, ...pause } : {}),
			};
			const finished = await this.finalizeRun(
				finalizationContext, runId, stopped ? 'tick_stopped' : 'tick_failed', payload, cause, runtimeFailureLogs(error), {
					...(transient ? { transient: true } : {}),
					...(pause ? { pause: revisionGuard } : {}),
					ownerNotices,
					...(routingFailure ? {
						routingPause: {
							...revisionGuard,
							routing: {
								failure: routingFailure,
								participant: {
									handle: bot.handle,
									displayName: bot.displayName,
									homeWorldId: bot.homeWorldId,
									homeWorldHandle: bot.homeWorldHandle,
								},
							},
						},
					} : {}),
				},
			);
			if (!finished) return { runId, status: 'stopped' };
			if (ownerNotices.length > 0) await this.deliverPendingOwnerNotices(ownerNotices.map(runtimeOwnerNoticeEventKey));
			return { runId, status: stopped ? 'stopped' : 'failed', ...(stopped ? {} : { error: message }) };
		} finally {
			const retryFollowerReceipt = cleanupAllowed && (!this.activeRunId || this.activeRunId === runId) && !this.activeMaintenanceOperation && !this.runtimeStorageClearedAt;
			if (this.activeRunId === runId) {
				this.activeAbortController = null;
				this.activeRunId = null;
			}
			if (retryFollowerReceipt) {
				try { await idempotentCleanup('Stored notification acknowledgement', signal => this.settleStoredNotificationDelivery(
					this.storedNotificationDelivery(), signal,
					guardRuntimeD1(this.env.BICKR_D1, () => this.requireLiveCleanup(signal), signal),
					guardRuntimeKV(this.env.BICKR_KV, () => this.requireLiveCleanup(signal)),
				)); }
				catch (error) { console.error(JSON.stringify({ event: 'stored_notification_ack_failed', botId: bot.id, error: String(error) })); }
				// The acknowledgement only raises each follow's delivered sequence
				// (`WHERE activity_delivered_sequence < ?`), so a repeat is a no-op.
				try { await idempotentCleanup('Follower activity acknowledgement', signal => this.followerActivityDelivery().acknowledge(this.env.BICKR_D1, signal)); }
				catch (error) { console.error(JSON.stringify({ event: 'follower_activity_ack_failed', botId: bot.id, error: String(error) })); }
			}
			if (cleanupAllowed) {
				try {
					// One export time for every attempt. The export retries only a refused
					// batch, so an earlier batch is not written again.
					const exportStartedAt = new Date();
					await boundedCleanup('Provider usage export', (signal) => this.exportRecentProviderUsage(bot, exportStartedAt, signal));
				} catch (error) {
					this.recordCleanupFailure(runId, 'provider_usage_export', error);
				}
			}
			// Export can outlive a full clear after this run releases its slot.
			if (!this.runtimeStorageClearedAt) {
				try {
					const pruned = this.pruneRuntimeStorageAfterTick(runId);
					// Report changes so the retention rollout can track progress.
					if (retentionPruneChangeCount(pruned) > 0) {
						console.log(JSON.stringify({ event: 'bot_runtime_retention_prune', botId, runId, pruned }));
					}
				} catch (error) {
					console.warn('bot runtime local retention prune failed', botId, error);
				}
				this.clearStopRequest(runId);
				if (startQueuedSpotlightAfterRun) {
					try {
						this.startQueuedSpotlightTick(botId);
					} catch (error) {
						console.error('queued spotlight tick scheduling failed', error);
					}
				}
			}
		}
	}

	private async beginMaintenanceOperation(botId: string, operation: ActiveMaintenanceOperation, conflictMessage: string): Promise<void> {
		await this.runtimeTransitionQueue().run(async () => {
			// The full clear is the one operation erased storage still accepts. The
			// sweep retries a clear whose confirmation it lost, and re-clearing an
			// already empty object is the no-op that finally lets it stamp its marker;
			// compaction and erase-history, by contrast, would both write.
			if (operation !== 'clear_storage') {
				this.requireWritableRuntimeStorage();
			}
			if (this.activeRunId || this.activeMaintenanceOperation || this.liveness.read()) {
				throw new RepositoryError('conflict', conflictMessage, 409);
			}
			await this.reapStaleRun(botId);
			const current = await this.readStatus(botId);
			if (current.status === 'running' || this.activeRunId || this.activeMaintenanceOperation || this.liveness.read()) {
				throw new RepositoryError('conflict', conflictMessage, 409);
			}
			this.activeMaintenanceOperation = operation;
		});
	}

	private finishMaintenanceOperation(operation: ActiveMaintenanceOperation): void {
		if (this.activeMaintenanceOperation === operation) {
			this.activeMaintenanceOperation = null;
		}
	}

	// Retention: one in-flight call per object, removed atomically with its result
	// on success, failure or recovery. It never contains a queue of old calls.
	private setPendingTool(text: BotText, runId: string, toolCall: ToolCall, args: Record<string, unknown>, assistant: ChatMessage, assistantSeq: number | null, request: { id: string; eventSeq: number }): void {
		assertExecutionPublication();
		const persisted = { kind: 'provider_group', instructionLocale: text.locale, stage: 'prepared', runId,
			toolCall: toolCallForHistory(toolCall), args: pendingToolArgsForHistory(toolCall.function.name, args),
			assistant: { ...assistant, tool_calls: undefined }, assistantSeq, requestId: request.id, requestEventSeq: request.eventSeq,
		} satisfies PendingProviderTool;
		this.setRuntimeState('pending_tool_v3', persisted);
	}

	private markPendingToolDispatched(runId: string, toolCallId: string): void {
		this.state.storage.sql.exec("UPDATE runtime_state SET value_json = json_set(value_json, '$.stage', 'dispatched') WHERE key = 'pending_tool_v3' AND json_extract(value_json, '$.runId') = ? AND json_extract(value_json, '$.toolCall.id') = ?", runId, toolCallId);
	}

	private markPendingToolReading(runId: string, toolCallId: string): void {
		this.state.storage.sql.exec("UPDATE runtime_state SET value_json = json_set(value_json, '$.stage', 'reading') WHERE key = 'pending_tool_v3' AND json_extract(value_json, '$.runId') = ? AND json_extract(value_json, '$.stage') = 'prepared' AND json_extract(value_json, '$.toolCall.id') = ?", runId, toolCallId);
	}

	private pendingMutationIdentity(runId: string, toolCallId: string): MutationIdentity | undefined {
		const row = this.state.storage.sql.exec<{ value_json: string }>("SELECT value_json FROM runtime_state WHERE key = 'pending_tool_v3' AND json_extract(value_json, '$.runId') = ? AND json_extract(value_json, '$.toolCall.id') = ? LIMIT 1", runId, toolCallId).toArray()[0];
		return row ? (JSON.parse(row.value_json) as PendingProviderTool).mutationIdentity : undefined;
	}

	private clearPendingTool(runId: string): void {
		const row = this.state.storage.sql.exec<{ value_json: string }>("SELECT value_json FROM runtime_state WHERE key = 'pending_tool_v3' AND json_extract(value_json, '$.runId') = ? LIMIT 1", runId).toArray()[0];
		if (row) this.agentLogStore().completeResponsePublication(runId, null, [(JSON.parse(row.value_json) as PendingProviderTool).toolCall.id]);
		this.state.storage.sql.exec(`DELETE FROM runtime_state WHERE key IN ('pending_tool_v1', 'pending_tool_v2', 'pending_tool_v3') AND json_extract(value_json, '$.runId') = ?`, runId);
	}

	private settlePendingTool(context: ResultRenderContext, runId: string): void {
		const row = this.state.storage.sql.exec<{ key: string; value_json: string }>(`SELECT key, value_json FROM runtime_state WHERE key IN ('pending_tool_v1', 'pending_tool_v2', 'pending_tool_v3') AND json_extract(value_json, '$.runId') = ? ORDER BY key DESC LIMIT 1`, runId).toArray()[0];
		if (this.agentLogStore().responsePublication(runId)) {
			this.settleResponsePublication(context, runId, row ? pendingToolFromStoredRow(row) : null);
			return;
		}
		if (!row) return;
		// One compatibility adapter consumes old journals. Old requests used English.
		// The same adapter accepts old v3 journals without request references.
		// After the fleet sweep settles old journals, advance schemaVersion to 2 and remove these cases.
		const pending = pendingToolFromStoredRow(row);
		const text = context.text;
		const settlement = interruptedToolSettlement(text, pending.toolCall.function.name, pending.stage);
		const outcome = settlement.result;
		let assistant: ChatMessage;
		let assistantSeq: number | null;
		switch (pending.kind) {
			case 'provider_group':
				assistant = pending.assistant;
				assistantSeq = pending.assistantSeq;
				break;
			case 'legacy_single_call':
				assistant = { role: 'assistant' };
				assistantSeq = null;
				break;
		}
		const recordedCall = toolCallForHistory(pending.toolCall);
		let event: BotRuntimeEvent | undefined;
		this.runtimeMessageStore().appendProviderToolResult(
			context,
			{ runId, message: { ...assistant, tool_calls: [recordedCall] }, origin: 'provider_response', status: 'interrupted', ...(pending.kind === 'provider_group' ? { options: { streamSeq: pending.requestEventSeq, requestId: pending.requestId } } : {}) },
			{ runId, message: attachToolResultView({ role: 'tool', tool_call_id: pending.toolCall.id, content: JSON.stringify(outcome) }, settlementResultView(settlement.outcome === 'unknown' ? 'outcome_unknown' : settlement.outcome, settlement.outcome === 'not_dispatched' ? resultMessage('recovery.notDispatched') : settlement.outcome === 'interrupted' ? resultMessage('recovery.interrupted') : unknownOutcomeText(pending.toolCall.function.name), text)), origin: 'tool_failure', status: 'interrupted' },
			assistantSeq,
			() => { event = this.runtimeEventsStore().appendEventWithoutBroadcast(runId, 'tool_result', settlementEvent(pending.toolCall.function.name, settlement.outcome, pending)); },
		);
		if (event) this.broadcast(event);
	}

	private settleResponsePublication(context: ResultRenderContext, runId: string, active: PendingProviderTool | null): void {
		const log = this.agentLogStore();
		const publication = log.responsePublication(runId);
		if (!publication) return;
		// This journal kind points only to payloads from providerResponseLogPayload.
		const raw = log.completedResponse(publication.attemptId);
		const payload = JSON.parse(raw) as { message: ChatMessage };
		const message = providerResponseMessageForHistory({ content: payload.message.content ?? '', reasoning: payload.message.reasoning ?? '', reasoningFormat: payload.message.reasoning_format, reasoningDetails: (payload.message.reasoning_details ?? []).map(runtimeRecord), toolCalls: payload.message.tool_calls ?? [] });
		const calls = (message?.tool_calls ?? []).filter(call => publication.pendingCallIds.includes(call.id)).map(call => toolCallForHistory(call));
		if (calls.length !== publication.pendingCallIds.length) throw new RepositoryError('conflict', 'The pending response calls are not retained.', 409);
		if (calls.length === 0) {
			const textOnly = message ? providerResponseMessageForHistory({ content: message.content ?? '', reasoning: message.reasoning ?? '', reasoningFormat: message.reasoning_format, reasoningDetails: (message.reasoning_details ?? []).map(runtimeRecord), toolCalls: [] }) : null;
			const entries: LoopMessageGroupEntry[] = publication.assistantSeq === null && textOnly ? [{ runId, message: textOnly, origin: 'provider_response', status: 'interrupted', options: { requestId: publication.requestId, streamSeq: publication.eventSeq }, extraLogs: [{ kind: 'provider_response', text: raw }] }] : [];
			this.runtimeMessageStore().appendLoopMessageGroup(context, entries, () => { log.discardResponsePublication(runId); this.clearPendingTool(runId); });
			return;
		}
		const settlements = calls.map(call => interruptedToolSettlement(context.text, call.function.name, active?.toolCall.id === call.id ? active.stage : 'prepared'));
		const results: LoopMessageGroupEntry[] = calls.map((call, index) => {
			const settlement = settlements[index]!;
			return { runId, origin: 'tool_failure', status: 'interrupted', message: attachToolResultView({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(settlement.result) }, settlementResultView(settlement.outcome === 'unknown' ? 'outcome_unknown' : settlement.outcome, settlement.outcome === 'not_dispatched' ? resultMessage('recovery.notDispatched') : settlement.outcome === 'interrupted' ? resultMessage('recovery.interrupted') : unknownOutcomeText(call.function.name), context.text)) };
		});
		const events: BotRuntimeEvent[] = [];
		this.runtimeMessageStore().appendProviderToolResults(context, { runId, message: { ...message!, tool_calls: calls }, origin: 'provider_response', status: 'interrupted', options: { requestId: publication.requestId, streamSeq: publication.eventSeq }, extraLogs: [{ kind: 'provider_response', text: raw }] }, results, publication.assistantSeq, () => {
			for (let index = 0; index < calls.length; index++) {
				const call = calls[index]!;
				const settlement = settlements[index]!;
				events.push(this.runtimeEventsStore().appendEventWithoutBroadcast(runId, 'tool_result',
					settlementEvent(call.function.name, settlement.outcome, active?.toolCall.id === call.id ? active : undefined)));
			}
		});
		for (const event of events) this.broadcast(event);
	}

	private withRunExecution<T>(runId: string, signal: AbortSignal, operation: () => T): T {
		return withRunExecution(() => {
			const journal = this.liveness.read();
			return journal?.kind === 'active' && journal.runId === runId
				&& !this.activeAbortController?.signal.aborted;
		}, signal, operation);
	}


	private lastRunProgressAt(runId: string): number {
		const journal = this.liveness.read();
		if (journal?.kind !== 'active' || journal.runId !== runId) throw new TickStoppedError();
		return journal.lastProgressAt;
	}

	private providerProgressCallback(runId: string): (() => void) | undefined {
		if (this.activeRunId === runId) return () => this.liveness.progress(runId);
	}

	private recordCleanupFailure(runId: string, operation: string, error: unknown): void {
		console.warn('runtime cleanup failed', { runId, operation, cause: runtimeErrorCause(error) });
		if (this.runtimeStorageClearedAt) return;
		// Diagnostics amend the existing terminal record, never publish a new run
		// event or provider message from a late cleanup continuation.
		const row = this.state.storage.sql.exec<RuntimeRow>(
			`SELECT * FROM events WHERE run_id = ? AND type IN ('tick_completed', 'tick_failed', 'tick_stopped') ORDER BY seq DESC LIMIT 1`, runId,
		).toArray()[0];
		if (!row) return;
		const payload = runtimeRecord(JSON.parse(row.payload_json));
		this.amendEventDiagnostic(row, payload, operation, runtimeErrorCause(error));
	}

	private amendEventDiagnostic(row: RuntimeRow, payload: Record<string, unknown>, operation: string, cause: RuntimeErrorCause | string): void {
		const diagnostic: RuntimeDiagnostic = {
			kind: 'bookkeeping_failure', operation, cause,
			message: `${operation}: ${ownerFacingRuntimeErrorMessage(cause) ?? 'Bookkeeping did not complete.'}`,
		};
		// An explicit diagnostic amendment is permitted after terminal publication;
		// the successful/failed outcome and provider transcript remain unchanged.
		this.runtimeEventsStore().replaceEventPayload(eventFromRow(row), {
			...payload, diagnostics: [...runtimeDiagnostics(payload.diagnostics).slice(-7), diagnostic],
		});
	}

	private async finalizeRun(
		context: ResultRenderContext,
		runId: string,
		type: 'tick_completed' | 'tick_failed' | 'tick_stopped', payload: Record<string, unknown>,
		cause?: RuntimeErrorCause | string, logs: RuntimeFailureLog[] = [],
		{ ownerNotices = [], ...options }: Omit<RunFinishOptions, 'now' | 'recoveryReason'> & { ownerNotices?: readonly RuntimeOwnerNotice[] } = {},
	): Promise<boolean> {
		const current = this.liveness.read();
		if (!current || current.runId !== runId || current.kind !== 'active') return false;
		settleOutsideExecution(() => this.state.storage.transactionSync(() => {
			this.agentLogStore().failPending(runId, type === 'tick_stopped' ? { kind: 'interrupted' } : { kind: 'runtime_error', message: stringValue(payload.message) ?? 'This Bickr visit ended.' });
			const finished = this.liveness.finish(runId, type, stringValue(payload.message) ?? null, options);
			// The notices are saved in the same transaction that finishes the run,
			// before the journal can be released, and delivered after it.
			if (finished?.runId === runId) this.ownerNotices().save(ownerNotices, Date.now());
			const routingPause = options.routingPause?.routing;
			if (!this.hasTerminalEvent(runId)) {
				this.settlePendingTool(context, runId);
				if (type === 'tick_failed') this.recordTickFailure(context, runId, {
					...payload,
					...(routingPause ? { routingFailure: routingPause.failure } : {}),
					...(finished?.kind === 'finalizing' && finished.pause?.routing
						? { pauseRequested: true, reason: 'persistent_routing_failure' } : {}),
				}, logs, { cause });
				else {
					if (type === 'tick_stopped') this.markPendingCompactionEventsFailed(runId, stringValue(payload.message) ?? 'This Bickr visit was stopped.');
					this.appendEvent(runId, type, {
						...(type === 'tick_completed' && finished?.kind === 'finalizing' && finished.nextDueAt ? { nextDueAt: finished.nextDueAt } : {}),
						...payload,
					});
				}
			}
		}));
		if (this.activeRunId === runId) {
			if (type !== 'tick_completed') this.activeAbortController?.abort();
			this.activeRunId = null;
			this.activeAbortController = null;
		}
		await this.reconcileRunJournal();
		return true;
	}

	async alarm(): Promise<void> {
		// Deliberately outside transitionQueue: the watchdog must run even when
		// that queue is waiting on a suspended external operation.
		await this.reconcileRunJournal();
		await this.deliverPendingOwnerNotices();
	}

	/**
	 * The time the run journal needs the alarm: the watchdog deadline of an
	 * active run, or the release retry that `reconcileRunJournal` last armed
	 * for a finalizing one. Null without a journal. Notice delivery re-arms
	 * with it, so a notice never moves the watchdog or the release retry.
	 */
	private journalAlarmTime(): number | null {
		const journal = this.liveness.read();
		if (!journal) return null;
		if (journal.kind === 'active') return journal.lastProgressAt + runInactivityMs;
		// After a restart no retry time is known yet, so the release retry is
		// due now, as the constructor arms it.
		return this.journalAlarmAt ?? Date.now();
	}

	private ownerNotices(): PendingOwnerNotices {
		return new PendingOwnerNotices(this.state.storage);
	}

	/**
	 * Arm this object's one alarm for the earlier of `at`, the time the run
	 * journal needs, and the next pending owner notice. With a null `at` and no
	 * notice, the alarm is removed.
	 */
	private async armAlarm(at: number | null): Promise<void> {
		this.journalAlarmAt = at;
		const notice = this.runtimeStorageClearedAt ? null : this.ownerNotices().nextAttemptAt();
		const next = at === null ? notice : notice === null ? at : Math.min(at, notice);
		if (next === null) await this.state.storage.deleteAlarm();
		else await this.state.storage.setAlarm(next);
	}

	/**
	 * Send saved owner notices: the ones with `eventKeys`, which were just
	 * saved, or else the ones that are due. Each attempt has the cleanup
	 * deadline and its short overload retries. A notice that still fails stays
	 * saved, and the alarm tries it again after the overload window.
	 *
	 * Maintenance and the notice age are checked where they cannot go stale.
	 * The D1 write itself requires maintenance to be off and reports when
	 * maintenance held it. The age is checked right before each D1 attempt.
	 * An empty queue makes no D1 call.
	 */
	private async deliverPendingOwnerNotices(eventKeys?: readonly string[]): Promise<void> {
		if (this.runtimeStorageClearedAt) return;
		const notices = this.ownerNotices();
		const now = Date.now();
		const pending = eventKeys ? notices.saved(eventKeys, now) : notices.due(now);
		for (const [index, item] of pending.entries()) {
			let outcome: OwnerNoticeWrite;
			try {
				outcome = await idempotentCleanup(ownerNoticeOperation[item.notice.kind], signal =>
					recordRuntimeOwnerNotice(guardRuntimeD1(this.env.BICKR_D1, () => {
						this.requireLiveCleanup(signal);
						if (expiredOwnerNotice(item, Date.now())) throw new OwnerNoticeExpiredError();
					}, signal), item.notice));
			} catch (error) {
				if (this.runtimeStorageClearedAt) return;
				if (error instanceof OwnerNoticeExpiredError) {
					notices.dropExpired(item);
					continue;
				}
				notices.failed(item, Date.now());
				this.recordCleanupFailure(item.notice.runId, ownerNoticeOperation[item.notice.kind], error);
				continue;
			}
			if (this.runtimeStorageClearedAt) return;
			if (outcome === 'held_by_maintenance') {
				// Maintenance holds this notice and the rest of the group, with no
				// further D1 call. A deferral keeps the attempt count and the expiry.
				notices.defer(pending.slice(index).map(rest => rest.eventKey), Date.now() + ownerNoticeMaintenanceRetryMs);
				break;
			}
			notices.delivered(item.eventKey);
		}
		await this.armAlarm(this.journalAlarmTime());
	}

	private async reconcileRunJournal(): Promise<void> {
		this.liveness.flushStream();
		let journal = this.liveness.read();
		if (!journal || this.runtimeStorageClearedAt) return;
		if (journal.kind === 'active') {
			const runId = journal.runId;
			const now = Date.now();
			const stopped = this.hasStopRequest(runId);
			const deadline = journal.lastProgressAt + runInactivityMs;
			if (now < deadline && !stopped) {
				await this.armAlarm(deadline);
				return;
			}
			const message = stopped ? 'This Bickr visit was stopped.' : 'This Bickr visit closed after five minutes without progress. I do not know whether a pending website action finished. I will read the page. If the outcome remains unknown, I will not repeat the action.';
			// Close the execution fence before rendering can yield to the old run.
			journal = settleOutsideExecution(() => this.state.storage.transactionSync(() => {
				this.agentLogStore().failPending(runId, stopped ? { kind: 'interrupted' } : { kind: 'timeout' });
				return this.liveness.finish(runId, stopped ? 'tick_stopped' : 'tick_failed', message, {
					now, ...(stopped ? {} : { recoveryReason: 'run_inactivity' }),
				});
			}));
			if (this.activeRunId === runId) {
				this.activeAbortController?.abort();
				this.activeRunId = null;
				this.activeAbortController = null;
			}
		}
		if (journal?.kind !== 'finalizing') return;
		const final = journal;
		const isCurrent = () => {
			const current = this.liveness.read();
			return current?.kind === 'finalizing' && current.runId === final.runId;
		};
		const beforeDispatch = () => {
			if (!isCurrent()) throw new TickStoppedError();
		};
		// Arm the next attempt before D1. Automatic alarm retries are finite;
		// explicitly rearming preserves recovery through a prolonged outage.
		await this.armAlarm(Date.now() + finalizationRetryMs);
		if (!isCurrent()) return;
		try {
			const context = this.hasTerminalEvent(final.runId) ? null
				: await this.resultRenderContextForRows(final.botId, this.activeLoopMessageRows(), {
					db: guardRuntimeD1(this.env.BICKR_D1, beforeDispatch),
					kv: guardRuntimeKV(this.env.BICKR_KV, beforeDispatch),
				});
			// Another alarm or request can finish recovery while this read waits.
			if (!isCurrent()) return;
			if (context && !this.hasTerminalEvent(final.runId)) {
				settleOutsideExecution(() => this.state.storage.transactionSync(() => {
					this.settlePendingTool(context, final.runId);
					if (final.terminalType === 'tick_stopped') {
						const message = final.message ?? 'This Bickr visit was stopped.';
						this.markPendingCompactionEventsFailed(final.runId, message);
						this.appendEvent(final.runId, 'tick_stopped', { message });
					} else {
						const reason = final.recoveryReason ?? 'transition_timeout';
						this.recordTickFailure(context, final.runId, {
							message: final.message, reason,
							...(reason === 'run_inactivity' ? { inactivityMs: runInactivityMs } : {}),
						});
					}
				}));
			}
			// Required account mutation remains journaled until the coordinator has
			// settled it. Revision fencing makes retries and newer owner edits safe.
			const pause = final.pause;
			if (pause) {
				const operation = pause.routing ? 'pause_after_routing_failure' : 'pause_after_compaction_failure';
				let result: 'confirmed' | 'superseded';
				try {
					result = await boundedCleanup('Pause after runtime failure', (signal) => {
						this.requireLiveCleanup(signal);
						beforeDispatch();
						return this.pauseBotAfterRuntimeFailure(final.botId, final.runId, pause, signal);
					});
				} catch (error) {
					this.recordCleanupFailure(final.runId, operation, error);
					return;
				}
				const routing = pause.routing;
				if (result === 'confirmed' && routing && isCurrent()) {
					// Saved before the journal below is released, so the notice
					// survives a D1 overload that outlasts this attempt.
					await this.deliverPendingOwnerNotices(this.ownerNotices().save([{
						kind: 'routing_pause',
						participant: { id: final.botId, ownerUserId: pause.ownerUserId, ...routing.participant },
						runId: final.runId,
						failure: routing.failure,
						now: new Date().toISOString(),
					}], Date.now()));
				}
			}
			if (!isCurrent()) return;
			// Both statements are compare-and-set writes. After the first commit the
			// token update matches nothing and the release CAS returns false, which
			// the code below already treats as "no longer owned".
			await idempotentCleanup('Runtime release', async (signal) => {
				const db = guardRuntimeD1(this.env.BICKR_D1, () => {
					this.requireLiveCleanup(signal);
					beforeDispatch();
				}, signal);
				// Consume the claim token even if the original claim has not executed
				// yet. This permanent D1 fence makes a false release CAS conclusive.
				await db.prepare(`UPDATE bot_runtime_index SET admission_token = ? WHERE bot_id = ? AND admission_token IS ?`)
					.bind(final.runId, final.botId, final.claimToken).run();
				return releaseRuntimeRun(db, {
					botId: final.botId, runId: final.runId, status: final.status, lastError: final.message,
					nextDueAt: final.nextDueAt, now: final.finishedAt,
				});
			});
			// A false CAS means this run no longer owns the row, including a prior
			// accepted release whose response was lost. Never release its successor.
			if (this.runtimeStorageClearedAt) {
				this.notifyRuntimeReleased(final.runId);
				return;
			}
			this.liveness.clear(final.runId);
			this.clearStopRequest(final.runId);
			this.notifyRuntimeReleased(final.runId);
			if (!this.liveness.read()) await this.armAlarm(null);
		} catch (error) {
			if (isCurrent()) this.recordCleanupFailure(final.runId, 'runtime_release', error);
		}
	}

	private abortHungTransition(): void {
		// The input gate bounds the delete/rebuild to 30 seconds and resets the
		// instance if it fails. Do not interrupt it or recreate an alarm mid-erase.
		if (this.erasingRuntimeStorage) return;
		if (this.runtimeStorageClearedAt) {
			this.state.abort('Runtime transition deadline exceeded');
			return;
		}
		const journal = this.liveness.read();
		if (journal?.kind === 'active') {
			const message = 'This Bickr visit closed because a runtime transition did not finish.';
			settleOutsideExecution(() => this.state.storage.transactionSync(() => {
				this.agentLogStore().failPending(journal.runId, { kind: 'timeout' });
				this.liveness.finish(journal.runId, 'tick_failed', message, { recoveryReason: 'transition_timeout' });
				// Recovery loads a fresh render context before it publishes the pending result.
			}));
		}
		// Reset, rather than unlocking a timed-out queue: its suspended closure
		// must never resume mutations alongside a newly admitted operation.
		// Awaiting setAlarm flushes the preceding journal write before abort resets
		// the instance; an alarm invocation also receives platform retry handling.
		void this.state.storage.setAlarm(Date.now() + finalizationRetryMs).then(
			() => this.state.abort('Runtime transition deadline exceeded'),
			() => this.state.abort('Failed to save the runtime transition alarm'),
		);
	}

	private runtimeTransitionQueue(): Pick<ExclusiveOperationQueue, 'run'> {
		if (!this.transitionQueue) {
			this.transitionQueue = new ExclusiveOperationQueue();
		}
		return { run: <T>(operation: () => Promise<T>): Promise<T> => this.transitionQueue.run(async () => {
			const timer = setTimeout(() => this.abortHungTransition(), transitionTimeoutMs);
			try { return await operation(); } finally { clearTimeout(timer); }
		}) };
	}

	private locallyBusyAdmission(trigger: RuntimeRunTrigger, options: TickOptions): TickAdmission | null {
		this.requireWritableRuntimeStorage();
		const journal = this.liveness.read();
		// Duplicate requests must not start an unrelated D1-dependent transition
		// capable of resetting a healthy streaming run. Expired/stopping journals
		// still enter recovery; finalizing journals retain the admission fence.
		const active = journal?.kind === 'active'
			&& Date.now() < journal.lastProgressAt + runInactivityMs && !this.hasStopRequest(journal.runId);
		if (active || this.activeMaintenanceOperation || (!journal && this.activeRunId)) {
			return { admitted: false, result: this.busyTickResult({ activeRunId: journal?.runId ?? this.activeRunId ?? undefined }, trigger, options) };
		}
		return null;
	}

	private busyTickResult(current: Pick<BotRuntimeStatus, 'activeRunId'>, trigger: RuntimeRunTrigger, options: TickOptions): TickRequestResult {
		const runId = this.activeRunId ?? current.activeRunId ?? 'active';
		const spotlightRequested = trigger === 'spotlight' || options.mode === 'spotlight';
		if (spotlightRequested) {
			const queued = this.queuePendingSpotlightTick(runId, options);
			if (queued) {
				return queued;
			}
		}
		return { kind: 'run', run: { runId, status: 'already_running' } };
	}

	private queuePendingSpotlightTick(activeRunId: string, options: TickOptions): TickRequestResult | null {
		const queued = this.enqueuePendingSpotlightTick(options);
		switch (queued.kind) {
			case 'not_spotlight':
				return null;
			case 'queued':
				return { kind: 'run', run: { runId: activeRunId, status: 'queued' } };
			case 'already_read':
			case 'missing':
				return { kind: 'spotlight_no_visit', disposition: queued.kind };
			default:
				return assertNeverSpotlightAppend(queued);
		}
	}

	/**
	 * Queue a spotlight visit without attempting admission at all.
	 *
	 * This is the "not now" path: the owner asked for the spotlight to wait for
	 * the participant's own rhythm. It shares the collision path's durable queue,
	 * which the after-run drain already consumes, so the injection is read at the
	 * next completed visit instead of sitting unread forever.
	 */
	private deferSpotlightTick(options: TickOptions): TickRequestResult {
		const queued = this.enqueuePendingSpotlightTick(options);
		switch (queued.kind) {
			case 'not_spotlight':
				return { kind: 'run', run: { runId: 'deferred', status: 'failed', error: 'A deferred spotlight visit needs a spotlight id and injection.' } };
			case 'queued':
				return { kind: 'run', run: { runId: 'deferred', status: 'queued' } };
			case 'already_read':
			case 'missing':
				return { kind: 'spotlight_no_visit', disposition: queued.kind };
			default:
				return assertNeverSpotlightAppend(queued);
		}
	}

	/**
	 * Write the queue entry that owes this Spotlight a visit. The queue writes
	 * an entry only for an unread injection, and the decision and the write
	 * run with no await between them. So no visit can read the injection in
	 * between, and no entry can outlive the read that ends its obligation. A
	 * read injection gets no entry.
	 */
	private enqueuePendingSpotlightTick(options: TickOptions): SpotlightAppendResult | { kind: 'not_spotlight' } {
		if (options.mode !== 'spotlight' || !options.spotlightId || !options.injectionIds?.length) {
			return { kind: 'not_spotlight' };
		}
		// The queue lives in `runtime_state`, so queueing is itself a write.
		this.requireWritableRuntimeStorage();
		return this.spotlightTickQueue().append(options.spotlightId, uniqueStrings(options.injectionIds), new Date().toISOString());
	}

	private startQueuedSpotlightTick(botId: string): void {
		// On erased storage there is nothing left to drain and nothing that may be
		// written, so the drain stops before it touches the queue.
		if (this.runtimeStorageClearedAt) {
			return;
		}
		// The entries stay stored while the visit is admitted and set up. The
		// visit retires them in the transaction that reads the injections into
		// history. A refused claim, an overload, a failure, Stop or a restart
		// before that read therefore keeps the Spotlight owed, with no restore
		// in memory.
		//
		// This cannot loop. The queue drains only after a completed visit, and a
		// completed Spotlight visit read its injections. A Spotlight that keeps
		// failing gets one attempt per completed ordinary visit, and injection
		// retention removes it with its entry after `injectionRetentionDays`.
		const pending = this.spotlightTickQueue().peekNext();
		if (!pending) {
			return;
		}
		const tick = this.runTick(botId, 'spotlight', {
			mode: 'spotlight',
			injectionIds: pending.injectionIds,
			spotlightId: pending.spotlightId,
			background: false,
		})
			.catch((error) => {
				if (error instanceof MaintenanceModeEnabledError) {
					// The claim found maintenance on and claimed nothing. A later visit
					// that maintenance allows starts the queued Spotlight.
					console.log(JSON.stringify({ event: 'queued_spotlight_held_by_maintenance', botId, spotlightId: pending.spotlightId }));
					return;
				}
				console.error('queued spotlight tick failed to start', error);
			});
		this.state.waitUntil(tick);
	}

	private spotlightTickQueue(): RuntimeSpotlightTickQueue {
		return new RuntimeSpotlightTickQueue(this.state.storage);
	}

	private async stopTick(botId: string): Promise<BotRuntimeStopResult> {
		const journal = this.liveness.read();
		if (journal?.kind === 'finalizing') return { kind: 'not_running', stopped: false, runId: journal.runId, status: journal.status };
		if (journal?.kind === 'active') {
			if (this.setStopRequest(journal.runId)) {
				this.appendEvent(journal.runId, 'tick_stop_requested', { message: 'This Bickr visit was asked to stop.' });
			}
			await this.reconcileRunJournal();
			return this.liveness.read()
				? { kind: 'stop_requested', stopped: false, runId: journal.runId, status: 'running' }
				: { kind: 'stopped', stopped: true, runId: journal.runId, status: 'idle' };
		}
		return this.runtimeTransitionQueue().run(async () => {
			// The index row rather than readStatus, because releasing a run this
			// instance does not own needs the trigger it was claimed with.
			const current = await this.runtimeStatusIndexRow(botId);
			const status = current?.status ?? 'idle';
			const runId = current?.activeRunId ?? this.activeRunId ?? undefined;
			if (this.runtimeStorageClearedAt) {
				return { kind: 'not_running', stopped: false, status: 'idle' };
			}
			if (status !== 'running' || !runId) {
				return { kind: 'not_running', stopped: false, status, ...(runId ? { runId } : {}) };
			}

			if (this.activeRunId === runId && this.activeAbortController) {
				const created = this.setStopRequest(runId);
				if (created) {
					this.appendEvent(runId, 'tick_stop_requested', { message: 'This Bickr visit was asked to stop.' });
				}
				if (!this.activeAbortController.signal.aborted) {
					this.activeAbortController.abort();
				}
				return { kind: 'stop_requested', stopped: false, runId, status: 'running' };
			}

			const bot = await botById(this.env.BICKR_KV, this.env.BICKR_D1, botId);
			const terminal = await this.markRunStopped(bot, runId, recordedRunTrigger(current?.activeRunTrigger ?? null));
			if (terminal.released || terminal.confirmed) {
				return { kind: 'stopped', stopped: true, runId, status: 'idle' };
			}
			const after = await this.runtimeStatusIndexRow(botId);
			if (!this.runtimeStorageClearedAt && after?.status === 'running' && after.activeRunId === runId) {
				const created = this.setStopRequest(runId);
				if (created) {
					this.appendEvent(runId, 'tick_stop_requested', { message: 'This Bickr visit was asked to stop.' });
				}
				return { kind: 'stop_requested', stopped: false, runId, status: 'running' };
			}
			return {
				kind: 'not_running',
				stopped: false,
				runId,
				status: after?.status ?? 'idle',
			};
		});
	}

	private setStopRequest(runId: string): boolean {
		const current = this.stopRequestState();
		if (current?.runId === runId) {
			return false;
		}
		this.setRuntimeState(stopRequestStateKey, {
			runId,
			requestedAt: new Date().toISOString(),
		} satisfies StopRequestState);
		return true;
	}

	private clearStopRequest(runId?: string): void {
		if (runId) {
			if (this.stopRequestState()?.runId === runId) {
				this.deleteRuntimeState(stopRequestStateKey);
			}
			return;
		}
		this.deleteRuntimeState(stopRequestStateKey);
	}

	private throwIfStopped(runId: string, signal: AbortSignal): void {
		if (signal.aborted || this.runtimeStorageClearedAt) {
			throw new TickStoppedError();
		}
		if (this.hasStopRequest(runId)) {
			throw new TickStoppedError();
		}
	}

	private async renewProgressLease(botId: string, runId: string, signal: AbortSignal, options: { requireMaintenanceOff?: boolean } = {}): Promise<void> {
		this.throwIfStopped(runId, signal);
		// Manual compaction and focused subsystem tests may use these routines
		// without owning a runtime-index lease. Only an execution admitted by
		// runTick may renew the lease; all other callers still observe cancellation.
		if (this.activeRunId !== runId) {
			return;
		}
		const now = new Date().toISOString();
		const db = guardRuntimeD1(this.env.BICKR_D1, () => {
			this.requireLiveExecution();
			this.throwIfStopped(runId, signal);
		}, signal);
		// The journal controls admission and the exact inactivity deadline.
		// Between renewals check ownership on the primary using the default
		// D1 binding without a read replica session.
		const progressAt = this.liveness.read()?.kind === 'active' ? this.lastRunProgressAt(runId) : Date.parse(now);
		const expiresAt = progressAt + runInactivityMs;
		const previous = this.acknowledgedLease;
		const renew = previous?.runId !== runId || expiresAt >= previous.expiresAt + 60_000;
		const owned = renew
			? await renewRuntimeRunLease(db, { botId, runId, leaseExpiresAt: new Date(expiresAt).toISOString(), now, ...options })
			: (await db.prepare(`SELECT 1 AS owned FROM bot_runtime_index WHERE ${runtimeLeaseOwnerSql(options.requireMaintenanceOff)}`)
				.bind(botId, runId).first<{ owned: number }>())?.owned === 1;
		if (!owned) {
			// Ownership moved while this execution was suspended. Treat that exactly
			// like cancellation so it cannot publish work for a newer visit. With
			// `requireMaintenanceOff`, maintenance that started meanwhile also
			// ends the visit as stopped.
			throw new TickStoppedError();
		}
		this.throwIfStopped(runId, signal);
		if (renew && this.activeRunId === runId) this.acknowledgedLease = { runId, expiresAt };
	}

	/** Throws unless `runId` is still the active run and nobody asked it to
	 * stop. Use this where a write runs under a cleanup deadline that outlives
	 * Stop but belongs to the visit. */
	private requireRunAuthority(runId: string): void {
		const journal = this.liveness.read();
		if (journal?.kind !== 'active' || journal.runId !== runId || this.hasStopRequest(runId)) throw new TickStoppedError();
	}

	private hasStopRequest(runId: string): boolean {
		return this.stopRequestState()?.runId === runId;
	}

	private stopRequestState(): StopRequestState | null {
		const record = this.runtimeStateRecord(stopRequestStateKey);
		const runId = stringValue(record?.runId);
		const requestedAt = stringValue(record?.requestedAt);
		return runId && requestedAt ? { runId, requestedAt } : null;
	}

	private pendingToolUseReminder(text: BotText): string | undefined {
		const state = this.toolUseRecoveryState();
		return state ? toolUseRecoveryReminder(text, state) : undefined;
	}

	private recordToolUseRecoveryOutcome(runId: string, toolCallCount: number): void {
		if (toolCallCount > 0) {
			this.clearToolUseRecoveryState();
			return;
		}
		this.setToolUseRecoveryState(runId);
	}

	private toolUseRecoveryState(): ToolUseRecoveryState | undefined {
		const row = this.state.storage.sql
			.exec<{ value_json: string }>(`SELECT value_json FROM runtime_state WHERE key = ?`, toolUseRecoveryStateKey)
			.toArray()[0];
		if (!row) {
			return undefined;
		}
		try {
			const record = runtimeRecord(JSON.parse(row.value_json));
			const consecutiveNoToolTicks = integerValue(record.consecutiveNoToolTicks);
			const lastRunId = stringValue(record.lastRunId);
			const updatedAt = stringValue(record.updatedAt);
			if (!consecutiveNoToolTicks || !lastRunId || !updatedAt) {
				this.clearToolUseRecoveryState();
				return undefined;
			}
			return { consecutiveNoToolTicks, lastRunId, updatedAt };
		} catch {
			this.clearToolUseRecoveryState();
			return undefined;
		}
	}

	private setToolUseRecoveryState(runId: string): void {
		const previous = this.toolUseRecoveryState();
		const consecutiveNoToolTicks =
			previous && previous.lastRunId !== runId ? previous.consecutiveNoToolTicks + 1 : previous ? previous.consecutiveNoToolTicks : 1;
		const state: ToolUseRecoveryState = {
			consecutiveNoToolTicks,
			lastRunId: runId,
			updatedAt: new Date().toISOString(),
		};
		this.state.storage.sql.exec(
			`INSERT INTO runtime_state (key, value_json)
			 VALUES (?, ?)
			 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
			toolUseRecoveryStateKey,
			JSON.stringify(state),
		);
	}

	private clearToolUseRecoveryState(): void {
		this.state.storage.sql.exec(`DELETE FROM runtime_state WHERE key = ?`, toolUseRecoveryStateKey);
	}

	private async botWithEffectivePostingSettings(bot: EffectiveBotDocument, kv: KVNamespaceLike = this.env.BICKR_KV): Promise<RuntimeBotDocument> {
		const world = await readJson<WorldDocument>(kv, kvKeys.world(bot.homeWorldId));
		const worldRecurringPrompt =
			world?.recurringPromptEnabled === true && localizedTextString(world.recurringPrompt).trim() ?
				localizedTextString(world.recurringPrompt).trimEnd()
			:	undefined;
		return {
			...bot,
			text: botTextFor(bot),
			effectivePostingSettings: effectivePostingSettings(world?.postingSettings, bot.postingSettings),
			worldPrompt: stringValue(world?.prompt) ?? '',
			worldRecurringPrompt,
		};
	}

	private async botWithCurrentRuntimeBudget(bot: RuntimeBotDocument): Promise<RuntimeBotDocument> {
		this.requireLiveExecution();
		if (!this.env?.BICKR_KV || !this.env?.BICKR_D1) {
			return bot;
		}
		const { BICKR_D1: db, BICKR_KV: kv } = this.runDataBindings();
		let current: EffectiveBotDocument;
		try {
			current = await botById(kv, db, bot.id);
		} catch (error) {
			if (error instanceof TickStoppedError) throw error;
			// The binding can fail after Stop or erase. Only a live visit can
			// fall back to the settings it already holds.
			this.requireLiveExecution();
			return bot;
		}
		const refreshed = await this.botWithEffectivePostingSettings({
			...bot,
			postingSettings: current.postingSettings,
			instructionLocale: current.instructionLocale,
			timeSettings: participantTimeSettingsOf(current),
			tickSettings: {
				...bot.tickSettings,
				...(current.tickSettings.contextWindowTokens === undefined
					? { contextWindowTokens: undefined }
					: { contextWindowTokens: current.tickSettings.contextWindowTokens }),
			},
		}, kv);
		this.requireLiveExecution();
		return refreshed;
	}

	private async markRunStopped(
		bot: BotDocument,
		runId: string,
		trigger: RuntimeRunTrigger,
	): Promise<{ released: boolean; confirmed: boolean }> {
		const now = new Date().toISOString();
		const released = await releaseRuntimeRun(this.env.BICKR_D1, {
			botId: bot.id, runId, status: 'idle', lastError: null, now,
			nextDueAt: proposedRunNextDueAt(trigger, 'idle', bot.tickSettings.intervalSeconds * 1000, Date.parse(now)),
		});
		if (this.runtimeStorageClearedAt) {
			if (released) this.notifyRuntimeReleased(runId);
			return { released, confirmed: released };
		}
		if (!released) {
			return { released: false, confirmed: this.hasTerminalEvent(runId) };
		}
		if (this.setStopRequest(runId)) {
			this.appendEvent(runId, 'tick_stop_requested', { message: 'This Bickr visit was asked to stop.' });
		}
		this.markPendingCompactionEventsFailed(runId, 'This Bickr visit was stopped.');
		if (!this.hasTerminalEvent(runId)) {
			this.appendEvent(runId, 'tick_stopped', { message: 'This Bickr visit was stopped.' });
		}
		this.clearStopRequest(runId);
		this.notifyRuntimeReleased(runId);
		return { released: true, confirmed: true };
	}

	private async runProviderLoop(
		bot: RuntimeBotDocument,
		settings: LocalizedProviderSettings,
		runId: string,
		_messages: ChatMessage[],
		runContext: RunContext,
		enlargement: CompactionEnlargementAllowance,
		inputBoundary?: CompactionInputBoundary,
	): Promise<ProviderLoopOutcome> {
		let context: ResultRenderContext;
		let consecutiveToolFailures = 0;
		let unknownOutcomeCount = 0;
		let spotlightOutcomeUncertain = false;
		let logOffCalled = false;
		let spotlightMutationCount = 0;
		let toolCallCount = 0;
		let successfulToolCallsThisIteration = this.providerLoopInitialSuccessfulToolCallCount();
		let mutatingToolUsedThisIteration = this.successfulMutatingToolCallSinceLastLogOff();
		let prematureLogOffCorrectedThisIteration = this.prematureLogOffCorrectedSinceLastLogOff();
		let generatedTokensThisTick = 0;
		let generatedTokensThisIteration = this.loopGeneratedTokenCountSinceLastLogOff();
		let railroadNoToolAttempts = 0;
		let toolRequestTurns = 0;
		const toolCallsMode = providerToolCallsForSettings(settings);
		const tickSettings = effectiveTickSettings(bot.tickSettings);
		const maxSuccessfulToolCallsPerIteration = maxSuccessfulToolCallsPerIterationSetting(bot);
		let spotlightStreakActive = runContext.mode === 'spotlight' && runContext.spotlightActionScope !== undefined;
		const spotlightIterationLimitReached = (): boolean =>
			successfulToolCallsThisIteration >= maxSuccessfulToolCallsPerIteration ||
			generatedTokensThisIteration >= tickSettings.maxGeneratedTokensPerIteration;
		const finishSpotlightStreak = (): boolean => {
			if (!spotlightStreakActive) {
				return false;
			}
			spotlightStreakActive = false;
			return spotlightIterationLimitReached();
		};
		const finishProviderLoop = async (finishedByLogOff = logOffCalled): Promise<ProviderLoopOutcome> => {
			const spotlightLimitReached = finishSpotlightStreak();
			if (spotlightLimitReached && !finishedByLogOff) {
				await this.appendSyntheticLimitLogOff(bot, runId, runContext);
				return { logOffCalled: true, spotlightMutationCount, toolCallCount, unknownOutcomeCount, spotlightOutcomeUncertain };
			}
			return { logOffCalled: finishedByLogOff, spotlightMutationCount, toolCallCount, unknownOutcomeCount, spotlightOutcomeUncertain };
		};
		while (toolRequestTurns < tickSettings.maxToolCallsPerTick) {
			let { tools: providerTools, serverTools } = providerToolsForBotRound(bot, settings);
			if (providerTools.length === 0) {
				await this.renewProgressLease(bot.id, runId, runContext.signal);
				return finishProviderLoop();
			}
			// The first await of a round already checks the lease at
			// the top of `ensureProviderPromptWithinBudget`,
			// and only local work comes before it. A stopped or deleted participant
			// therefore stops at the same point, with one fewer D1 call per round.
			let response: ProviderResponse;
			let responseStatus: ProviderMessageStatus = 'complete';
			let interruptedError: ProviderResponseInterruptedError | null = null;
			let requestEvent: BotRuntimeEvent;
			let allToolCallsDroppedRetried = false;
			let logicalRequestId: string | undefined;
			const routingRetry = new ProviderRoutingRetry(settings.providerRouting);
			for (;;) {
				const budgetCheck = await this.ensureProviderPromptWithinBudget(bot, settings, runId, runContext.signal, providerTools, enlargement, inputBoundary);
				context = budgetCheck.renderContext;
				runContext.onResultRenderContext?.(context);
				providerTools = budgetCheck.providerTools;
				const requestMessages = budgetCheck.requestMessages;
				const requestContextWindowTokens = budgetCheck.contextWindowTokens ?? tickSettings.contextWindowTokens;
				const requestMaxCompletionTokens = providerLoopMaxCompletionTokens(tickSettings, requestContextWindowTokens, budgetCheck.promptTokens);
				requestEvent = this.appendEvent(runId, 'provider_request', providerLoopRequestEventPayload({
					budgetCheck,
					generatedTokensThisIteration,
					generatedTokensThisTick,
					maxSuccessfulToolCallsPerIteration,
					mutatingToolUsedThisIteration,
					prematureLogOffCorrectedThisIteration,
					providerTools,
					requestContextWindowTokens,
					requestMessages,
					serverTools,
					settings,
					successfulToolCallsThisIteration,
					tickSettings,
					toolCallsMode,
				}));
				logicalRequestId = this.agentLogStore().begin({ runId, eventSeq: requestEvent.seq, purpose: 'loop', existingId: logicalRequestId, createdAt: requestEvent.createdAt });
				responseStatus = 'complete';
				interruptedError = null;
				try {
					response = await this.callProvider(
						settings,
						requestMessages,
						providerTools,
						runId,
						requestEvent.seq,
						runContext.signal,
						bot.id,
						toolCallsMode,
						requestEvent.createdAt,
						requestMaxCompletionTokens,
						providerBotSessionId(bot.id),
						bot,
						requestContextWindowTokens,
						routingRetry,
					);
				} catch (error) {
					if (error instanceof ProviderResponseInterruptedError) {
						response = error.response;
						responseStatus = 'interrupted';
						interruptedError = error;
					} else {
						this.agentLogStore().finish(logicalRequestId, 'failed');
						throw error;
					}
				}
				// A complete reply can still be interrupted during publication by Stop.
				const requestState = interruptedError ? 'failed' : 'succeeded';
				try {
					this.throwIfStopped(runId, runContext.signal);
				} catch (error) {
					if (error instanceof TickStoppedError || isAbortError(error)) {
						responseStatus = 'interrupted';
						interruptedError ??= new ProviderResponseInterruptedError(response, error);
					} else {
						throw error;
					}
				}
				// A reply cut off at its output limit is incomplete, and its tool calls may
				// be cut off too. Fail the visit with the limit as the cause, so the owner
				// can raise it, instead of asking the model again for a tool call that
				// the same limit would cut off.
				const outputLimitError =
					responseStatus === 'complete' && response.finish?.kind === 'output_limit'
						? new ProviderOutputLimitError(requestMaxCompletionTokens, response.finish.finishReason, response.finish.nativeFinishReason)
						: null;
				const failedResponse = response;
				const sanitized = sanitizeProviderResponseToolCalls(response);
				response = sanitized.response;
				const allToolCallsDroppedResponse =
					responseStatus === 'complete' &&
					sanitized.originalToolCallCount > 0 &&
					response.toolCalls.length === 0;
				const malformedArgumentsOnlyResponse = allToolCallsDroppedResponse
					? allToolCallsHaveMalformedArguments(sanitized.dropped, sanitized.originalToolCallCount)
					: null;
				const publishResponse = () => {
					if (outputLimitError) {
						this.runStorageTransactionSync(() => {
							const log = this.agentLogStore();
							const attemptId = log.latestAttempt(logicalRequestId!);
							if (attemptId !== null) log.settle(attemptId, { ...agentLogFailure(outputLimitError), ...rejectedProviderStream(failedResponse, true) });
							log.finish(logicalRequestId!, 'failed');
						});
						return;
					}
					if (allToolCallsDroppedResponse) return;
					this.runStorageTransactionSync(() => {
						const log = this.agentLogStore();
						const attemptId = log.latestAttempt(logicalRequestId!);
						if (attemptId !== null) {
							log.settle(attemptId, responseStatus === 'interrupted' ? { kind: 'interrupted', response: JSON.stringify(providerResponseLogPayload(response, responseStatus)) } : { kind: 'success', response: JSON.stringify(providerResponseLogPayload(response, responseStatus)) });
							if (providerResponseMessageForHistory(response)) log.stageResponsePublication({ kind: 'provider_response', runId, requestId: logicalRequestId!, eventSeq: requestEvent.seq, attemptId, assistantSeq: null, pendingCallIds: response.toolCalls.map(call => call.id) });
						}
						log.finish(logicalRequestId!, requestState);
					});
				};
				if (response.usage) {
					await this.recordProviderUsage({
						attemptId: response.inferenceAttemptId,
						contextWindowTokens: requestContextWindowTokens,
						createdAt: requestEvent.createdAt,
						providerName: response.responseProviderName,
						providerResponseId: response.responseId,
						requestSeq: requestEvent.seq,
						responseModel: response.responseModel,
						runId,
						settings,
						usage: response.usage,
					}, publishResponse);
				} else {
					publishResponse();
				}
				if (outputLimitError) throw outputLimitError;
				await this.recordDroppedProviderToolCalls(
					runId,
					requestEvent.seq,
					sanitized.dropped,
					'generated_response',
					allToolCallsDroppedResponse && !allToolCallsDroppedRetried,
				);
				this.recordRepairedProviderToolCalls(runId, requestEvent.seq, sanitized.repaired);
				try {
					this.throwIfStopped(runId, runContext.signal);
				} catch (error) {
					if (error instanceof TickStoppedError || isAbortError(error)) {
						responseStatus = 'interrupted';
						interruptedError ??= new ProviderResponseInterruptedError(response, error);
					} else {
						throw error;
					}
				}
				if (!allToolCallsDroppedResponse) break;
				const droppedAttemptId = this.agentLogStore().latestAttempt(logicalRequestId);
				if (droppedAttemptId !== null) this.agentLogStore().settle(droppedAttemptId, { kind: 'dropped_invalid_output', droppedCalls: sanitized.dropped.map(call => ({ id: call.id, name: call.name, reason: call.reason, argumentsPreview: call.argumentsPreview })), ...rejectedProviderStream(failedResponse, false) });
				this.appendDroppedProviderResponseAttempt(
					context,
					runId,
					failedResponse,
					requestEvent.seq,
					sanitized.dropped,
				);
				if (allToolCallsDroppedRetried) {
					this.agentLogStore().finish(logicalRequestId, 'failed');
					throw new Error(
						malformedArgumentsOnlyResponse
							? 'Inference provider returned only malformed page-control requests after retry.'
							: 'Inference provider returned only invalid page-control requests after retry.',
					);
				}
				if (malformedArgumentsOnlyResponse) {
					const correction = malformedToolCallSelfCorrection(bot.text, malformedArgumentsOnlyResponse);
					this.appendEvent(runId, 'assistant_message', {
						content: correction,
						status: 'complete',
					});
					this.appendLoopMessage(context, runId, { role: 'assistant', content: correction }, 'self_correction');
				}
				allToolCallsDroppedRetried = true;
				routingRetry.beginLoopReplay();
			}
			// The accepted reply covers the prompt, but its own tool results belong to the next round.
			if (inputBoundary && responseStatus === 'complete' && !providerResponseIsEmpty(response)) {
				inputBoundary.seenThroughSeq = this.state.storage.sql.exec<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM loop_messages').one().seq ?? 0;
			}
			await this.appendProviderMessages(runId, response, responseStatus, requestEvent.seq);
			const responseGeneratedTokens = Math.max(0, Math.floor(response.usage?.completionTokens ?? 0));
			generatedTokensThisTick += responseGeneratedTokens;
			generatedTokensThisIteration += responseGeneratedTokens;
			const tickGeneratedLimitReached = generatedTokensThisTick >= tickSettings.maxGeneratedTokensPerTick;
			let forceSyntheticLogOff = !spotlightStreakActive && generatedTokensThisIteration >= tickSettings.maxGeneratedTokensPerIteration;
			const assistantMessage = providerResponseMessageForHistory(response);
			let providerResponseLogsRecorded = false;
			const providerResponseGroup: { current: BotLoopMessage | null } = { current: null };
			const consumeProviderResponseLogs = (): LoopMessageAppendLog[] => {
				if (providerResponseLogsRecorded) {
					return [];
				}
				const logs: LoopMessageAppendLog[] = [];
				if (response.inferenceAttribution) logs.push({ kind: 'inference_attribution', text: JSON.stringify(response.inferenceAttribution) });
				logs.push({ kind: 'provider_response', text: JSON.stringify(providerResponseLogPayload(response, responseStatus)) });
				providerResponseLogsRecorded = true;
				return logs;
			};
			const appendAssistantToolResultPair = (
				toolCall: ToolCall,
				toolMessage: ChatMessage,
				toolOrigin: BotLoopMessageOrigin,
					toolStatus: BotLoopMessageStatus = 'complete',
					toolOptions: { displayEventSeq?: number } = {},
					recordedToolCall: ToolCall = toolCall,
					commit?: () => void,
				): void => {
					if (!assistantMessage) {
						return;
					}
					const view = toolResultViewForMessage(toolMessage);
					if (view) context = contextWithProducedReferences(context, [view]);
					runContext.onResultRenderContext?.(context);
					providerResponseGroup.current = this.appendProviderToolResult(
						context,
						{
							runId,
							message: { ...assistantMessage, tool_calls: [toolCallForHistory(recordedToolCall)] },
							origin: 'provider_response',
							status: responseStatus,
							options: { streamSeq: requestEvent.seq },
							extraLogs: consumeProviderResponseLogs(),
						},
						{
							runId,
							message: toolMessage,
							origin: toolOrigin,
							status: toolStatus,
							options: toolOptions,
							extraLogs: [
								{ kind: 'tool_call', text: JSON.stringify(recordedToolCall) },
								{ kind: 'tool_result', text: toolMessage.content ?? '' },
							],
						},
						providerResponseGroup.current,
						commit,
					);

				};
			const appendAssistantMessageWithoutToolCalls = (): void => {
				if (!assistantMessage) {
					return;
				}
				this.appendLoopMessageGroup(context, [
					{
						runId,
						message: assistantMessage,
						origin: 'provider_response',
						status: responseStatus,
						options: { streamSeq: requestEvent.seq },
						extraLogs: consumeProviderResponseLogs(),
					},
				]);
			};
			if (responseStatus === 'interrupted') {
				if (response.toolCalls.length > 0) {
					this.appendInterruptedToolMessages(
						context,
						bot.text, runId,
						response.toolCalls,
						new Set(response.toolCalls.map((toolCall) => toolCall.id)),
						(toolCall, toolMessage, content, commit) => {
							appendAssistantToolResultPair(toolCall, toolMessage, 'tool_failure', 'interrupted', {}, toolCall, commit);
							return content;
						},
					);
				} else {
					appendAssistantMessageWithoutToolCalls();
				}
				throw interruptedError?.originalError instanceof Error ? interruptedError.originalError : new TickStoppedError();
			}
			if (providerResponseIsEmpty(response)) {
				throw new ProviderEmptyResponseError(response.rawResponse);
			}
			if (response.toolCalls.length === 0) {
				appendAssistantMessageWithoutToolCalls();
				if (forceSyntheticLogOff) {
					await this.appendSyntheticLimitLogOff(bot, runId, runContext);
					return { logOffCalled: true, spotlightMutationCount, toolCallCount, unknownOutcomeCount, spotlightOutcomeUncertain };
				}
				if (tickGeneratedLimitReached) {
					return finishProviderLoop();
				}
				if (toolCallsMode !== 'at_will') {
					railroadNoToolAttempts += 1;
					if (railroadNoToolAttempts >= providerRailroadNoToolMaxAttempts) {
						throw new PersistentMissingToolCallError(providerToolNames(providerTools));
					}
					const acknowledgementContent = toolRequirementSelfCorrection(bot.text, providerTools);
					this.appendEvent(runId, 'assistant_message', {
						content: acknowledgementContent,
						status: 'complete',
					});
					this.appendLoopMessage(context, runId, { role: 'assistant', content: acknowledgementContent }, 'self_correction');
					continue;
				}
				return finishProviderLoop();
			}
			railroadNoToolAttempts = 0;
			toolRequestTurns += 1;
			toolCallCount += response.toolCalls.length;
			const toolFailureAcknowledgements: string[] = [];
			const selfCorrectionAcknowledgements: string[] = [];
			const pendingToolCallIds = new Set(response.toolCalls.map((toolCall) => toolCall.id));
			let persistentFailure: ToolFailurePayload | null = null;
			let spotlightTickTerminated = false;
			// Bickr's own storage refused a read, or refused a write before it ran.
			// That says nothing about the participant, so it is not a tool failure:
			// it adds no failed call and does not grow the failure streak. The
			// visit ends as a transient failure, which sends no owner notice, and
			// the next visit comes after the base failure delay. Results already
			// recorded in this round stay, real failures included. The calls left
			// get interrupted results, as on Stop, so a dispatched mutation keeps
			// its unknown outcome.
			//
			// The refusal does not hide the participant's own failures. If the
			// failed calls before it already reach the five-failure rule, the visit
			// ends with that persistent failure, its streak and its owner notice,
			// exactly as it would at the end of this round.
			const endVisitForRefusedOverload = (error: unknown): never => {
				this.appendInterruptedToolMessages(context, bot.text, runId, response.toolCalls, pendingToolCallIds, (interruptedToolCall, toolMessage, content, commit) => {
					appendAssistantToolResultPair(interruptedToolCall, toolMessage, 'tool_failure', 'interrupted', {}, interruptedToolCall, commit);
					return content;
				});
				if (persistentFailure && consecutiveToolFailures >= 5) {
					publishAcknowledgements();
					throw new PersistentToolFailureError(persistentFailure);
				}
				throw new ServiceBusyError('service_busy', undefined, { cause: error });
			};
			// The assistant messages that acknowledge this round's failed and
			// corrected calls, published once when the round ends.
			const publishAcknowledgements = (): void => {
				if (toolFailureAcknowledgements.length > 0) {
					const acknowledgementContent = toolFailureAcknowledgements.splice(0).join('\n\n');
					this.appendEvent(runId, 'assistant_message', {
						content: acknowledgementContent,
						status: 'complete',
					});
					const acknowledgementMessage: ChatMessage = {
						role: 'assistant',
						content: acknowledgementContent,
					};
					this.appendLoopMessage(context, runId, acknowledgementMessage, 'provider_response');
				}
				if (selfCorrectionAcknowledgements.length > 0) {
					const acknowledgementContent = selfCorrectionAcknowledgements.splice(0).join('\n\n');
					this.appendEvent(runId, 'assistant_message', {
						content: acknowledgementContent,
						status: 'complete',
					});
					const acknowledgementMessage: ChatMessage = {
						role: 'assistant',
						content: acknowledgementContent,
					};
					this.appendLoopMessage(context, runId, acknowledgementMessage, 'self_correction');
				}
			};
			const appendFailedToolCall = async (
				toolCall: ToolCall,
				args: Record<string, unknown>,
				error: unknown,
			): Promise<void> => {
				const failure = toolFailurePayload(bot.text, toolCall.function.name, args, error);
				pendingToolCallIds.delete(toolCall.id);
				consecutiveToolFailures += 1;
				this.appendEvent(runId, 'tool_result', {
					name: toolCall.function.name || 'unknown_tool',
					result: { ok: false, code: failure.code },
					displayContext: { worldHandle: bot.homeWorldHandle },
					error: true,
					ownerDiagnostic: { cause: runtimeErrorCause(error), ...(error instanceof Error && error.cause !== undefined ? { underlyingCause: runtimeErrorCause(error.cause) } : {}) },
					consecutiveFailures: consecutiveToolFailures,
				});
				const toolMessage: ChatMessage = {
					role: 'tool',
					tool_call_id: toolCall.id,
					content: JSON.stringify(failure),
				};
				const failureView = failureResultView(failure, bot.text, { message: toolFailureMessageText(error), guidance: toolFailureGuidanceText(toolCall.function.name, error) });
				const threadId = parseThreadRef(failure.existingThreadRef);
				if (threadId && failure.existingForumHandle) {
					const identities = await resultContentIdentities(this.runDataBindings().BICKR_D1, [threadId], []);
					const forumId = identities.forumsByThreadId.get(threadId);
					if (forumId) failureView.existingForum = { kind: 'forum', entityId: forumId, handle: failure.existingForumHandle };
				}
				attachToolResultView(toolMessage, failureView);
				appendAssistantToolResultPair(toolCall, toolMessage, 'tool_failure');
				const acknowledgement = toolFailureAssistantContent(bot.text, failure);
				if (consecutiveToolFailures >= 5) {
					persistentFailure = failure;
				}
				if (acknowledgement) toolFailureAcknowledgements.push(acknowledgement);
			};

			const recoverUnknownOutcome = async (cause: unknown): Promise<'retry' | 'pause'> => {
				const underlying = cause instanceof ToolOutcomeUnknownError ? cause.originalError : cause;
				unknownOutcomeCount += 1;
				// No sibling request was sent. Publish that fact as a tool result so
				// the next model round cannot confuse generated calls with writes.
				for (const remaining of response.toolCalls) {
					if (!pendingToolCallIds.has(remaining.id)) continue;
					pendingToolCallIds.delete(remaining.id);
					const outcome = { kind: 'not_attempted', message: bot.text.format('recovery.unknown.siblingNotAttempted') };
					const event = this.appendEvent(runId, 'tool_result', { ...settlementEvent(remaining.function.name, 'not_started'), unknownOutcomeCount });
					appendAssistantToolResultPair(remaining, attachToolResultView({ role: 'tool', tool_call_id: remaining.id, content: JSON.stringify(outcome) }, settlementResultView('not_attempted', { kind: 'message', key: 'recovery.unknown.siblingNotAttempted', parameters: {} }, bot.text)), 'tool_failure', 'complete', { displayEventSeq: event.seq });
					await this.dropGeneratedProviderToolCall(runId, requestEvent.seq, remaining, 'earlier_outcome_unknown');
				}
				if (underlying instanceof TickStoppedError || isAbortError(underlying)) throw underlying;
				return unknownOutcomeCount >= 2 ? 'pause' : 'retry';
			};

			for (const toolCall of response.toolCalls) {
				this.throwIfStopped(runId, runContext.signal);
				const canonicalName = canonicalToolName(toolCall.function.name);
				if (canonicalName === providerCompactionToolName) {
					pendingToolCallIds.delete(toolCall.id);
						await this.dropGeneratedProviderToolCall(
							runId,
							requestEvent.seq,
							toolCall,
							'disallowed_meta_compaction_tool',
						);
					selfCorrectionAcknowledgements.push(bot.text.format('recovery.metaCompactionUnavailable', { toolName: providerCompactionToolName }));
					continue;
				}
				if (noteToolNames.has(canonicalName) && !notesEnabled(bot.toolSettings)) {
					pendingToolCallIds.delete(toolCall.id);
					await this.dropGeneratedProviderToolCall(runId, requestEvent.seq, toolCall, 'disallowed_notes_tool');
					selfCorrectionAcknowledgements.push(bot.text.format("synthetic.notes.disabled"));
					continue;
				}
					if (canonicalName === 'log_off' && !tickSettings.allowEarlyLogOff) {
						pendingToolCallIds.delete(toolCall.id);
						await this.dropGeneratedProviderToolCall(runId, requestEvent.seq, toolCall, 'disallowed_log_off');
						selfCorrectionAcknowledgements.push(bot.text.format("synthetic.log_off.disallowed"));
						continue;
					}
					if (canonicalName === 'log_off' && !mutatingToolUsedThisIteration && !prematureLogOffCorrectedThisIteration) {
						pendingToolCallIds.delete(toolCall.id);
						await this.dropGeneratedProviderToolCall(runId, requestEvent.seq, toolCall, 'premature_log_off');
						prematureLogOffCorrectedThisIteration = true;
						selfCorrectionAcknowledgements.push(bot.text.format("synthetic.log_off.premature"));
						continue;
					}
					if (logOffCalled && canonicalName !== 'log_off') {
						pendingToolCallIds.delete(toolCall.id);
						await this.dropGeneratedProviderToolCall(runId, requestEvent.seq, toolCall, 'iteration_limit');
						continue;
					}
				let args: Record<string, unknown>;
				try {
					args = parseToolArgs(toolCall);
				} catch (error) {
					await appendFailedToolCall(toolCall, malformedToolCallFailureArgs(toolCall), error);
					continue;
				}
				let result: ToolResult;
				let leaseChecked = false;
				try {
					await this.renewProgressLease(bot.id, runId, runContext.signal);
					leaseChecked = true;
					this.setPendingTool(bot.text, runId, toolCall, args, assistantMessage!, providerResponseGroup.current?.seq ?? null, { id: logicalRequestId!, eventSeq: requestEvent.seq });
					result = await this.executeTool(bot, runId, toolCall.function.name, args, { ...runContext, inferenceAttribution: response.inferenceAttribution, toolInvocationId: `${runId}:${requestEvent.seq}:${toolCall.id}`, toolCallId: toolCall.id }, (success) => {
						const recordedToolCall = toolCallForHistory(toolCall, success);
						appendAssistantToolResultPair(toolCall, success.view ? attachToolResultView({ role: 'tool', tool_call_id: toolCall.id, content: typeof success.providerResult === 'string' ? success.providerResult : JSON.stringify(success.providerResult) }, success.view) : { role: 'tool', tool_call_id: toolCall.id, content: typeof success.providerResult === 'string' ? success.providerResult : JSON.stringify(success.providerResult) }, 'tool_result', 'complete', { displayEventSeq: success.displayEventSeq }, recordedToolCall);
					});
					pendingToolCallIds.delete(toolCall.id);
					consecutiveToolFailures = 0;
					if (result.name === 'log_off') {
						logOffCalled = true;
					}
					successfulToolCallsThisIteration += 1;
					if (mutableToolNames.has(result.name)) {
						mutatingToolUsedThisIteration = true;
					}
					if (result.spotlightMutation) {
						spotlightMutationCount += 1;
					}
				} catch (error) {
					if (error instanceof ToolBatchOutcomeError) {
						selfCorrectionAcknowledgements.push(...error.selfCorrectionMessages);
						const outcomeView = await batchResultView(canonicalName, error.items, { time: { settings: participantTimeSettingsOf(bot), createdAt: bot.createdAt }, text: bot.text, selfId: bot.id, scope: await this.resultContextScope(), writtenAt: new Date().toISOString(), references: new Map() },
							(targetArgs, cause) => failureResultView(toolFailurePayload(bot.text, canonicalName, targetArgs, cause), bot.text, { message: toolFailureMessageText(cause), guidance: toolFailureGuidanceText(canonicalName, cause) }));
						const outcome = renderToolResultView(outcomeView, contextWithProducedReferences(context, [outcomeView]));
						const committed = error.items.filter((item) => item.kind === 'recorded' || item.kind === 'committed');
						const unknown = error.items.some((item) => item.kind === 'unknown');
						// A batch that stopped on a refused overload keeps what it did, but
						// the refusal is not the participant's failure.
						const refusedOverload = !unknown && isRefusedOverload(error.cause);
						spotlightOutcomeUncertain ||= error.items.some((item) => item.kind === 'unknown' && item.scope.related);
						const related = committed.some((item) => (item.kind === 'recorded' || item.kind === 'committed') && item.scope.related);
						const unrelated = committed.some((item) => (item.kind === 'recorded' || item.kind === 'committed') && item.scope.unrelated);
						pendingToolCallIds.delete(toolCall.id);
						const event = this.appendEvent(runId, 'tool_result', {
							name: canonicalName, outcome: 'partial',
							result: { kind: 'batch', items: error.items.map(({ kind, target }) => ({ kind, target })) },
							ownerDiagnostic: { cause: runtimeErrorCause(error.cause) },
						});
						appendAssistantToolResultPair(toolCall, attachToolResultView({ role: 'tool', tool_call_id: toolCall.id, content: renderToolResultView(outcomeView, contextWithProducedReferences(context, [outcomeView])) }, outcomeView), 'tool_result', unknown ? 'interrupted' : 'complete', { displayEventSeq: event.seq });
						const seenItems = error.items.flatMap((item) => item.kind === 'recorded' ? seenItemsFromToolResultEnvelope(item.envelope) : []);
						await this.finishToolBookkeeping(bot, runId, { name: canonicalName, result: outcome, providerResult: outcome, envelope: { kind: 'batch_settled' }, displayEventSeq: event.seq,
							bookkeeping: { seenItems, ...(related && runContext.spotlightId && ['follow_profile', 'unfollow_profile'].includes(canonicalName) ? { spotlightId: runContext.spotlightId } : {}) } });
						if (committed.length > 0) {
							consecutiveToolFailures = 0;
							successfulToolCallsThisIteration += 1;
							mutatingToolUsedThisIteration = true;
							if (related) spotlightMutationCount += 1;
						} else if (!refusedOverload) {
							consecutiveToolFailures += 1;
							const failure: ToolFailurePayload = { ok: false, code: 'batch_refused', message: bot.text.format('recovery.batch.failed'), toolName: canonicalName, args: providerToolArgs(canonicalName, args) };
							const acknowledgement = toolFailureAssistantContent(bot.text, failure);
							if (acknowledgement) toolFailureAcknowledgements.push(acknowledgement);
							if (consecutiveToolFailures >= 5) persistentFailure = failure;
						}
						if (unknown) {
							if (await recoverUnknownOutcome(error.cause) === 'pause') {
								await this.appendSyntheticLimitLogOff(bot, runId, runContext, 'repeated_outcome_unknown');
								return { logOffCalled: true, spotlightMutationCount, toolCallCount, unknownOutcomeCount, spotlightOutcomeUncertain };
							}
							if (unrelated) spotlightTickTerminated = true;
							break;
						}
						if (error.cause instanceof TickStoppedError || isAbortError(error.cause)) {
							this.appendInterruptedToolMessages(context, bot.text, runId, response.toolCalls, pendingToolCallIds, (remaining, message, _content, commit) => appendAssistantToolResultPair(remaining, message, 'tool_failure', 'interrupted', {}, remaining, commit));
							throw error.cause;
						}
						if (refusedOverload) endVisitForRefusedOverload(error.cause);
						if (unrelated) {
							spotlightTickTerminated = true;
							await this.dropPendingGeneratedProviderToolCalls(runId, requestEvent.seq, response.toolCalls, pendingToolCallIds, 'spotlight_tick_ended');
							break;
						}
						if (!spotlightStreakActive && successfulToolCallsThisIteration >= maxSuccessfulToolCallsPerIteration) {
							forceSyntheticLogOff = true;
							await this.dropPendingGeneratedProviderToolCalls(runId, requestEvent.seq, response.toolCalls, pendingToolCallIds, 'iteration_limit');
							break;
						}
						continue;
					}
					if (error instanceof ToolCommittedOutcomeError) {
						const outcomeView = settlementResultView('completed_result_unavailable', resultDescriptor(error.issue), bot.text);
						pendingToolCallIds.delete(toolCall.id);
						consecutiveToolFailures = 0;
						successfulToolCallsThisIteration += 1;
						mutatingToolUsedThisIteration ||= mutableToolNames.has(canonicalName);
						if (error.scope.related) spotlightMutationCount += 1;
						this.appendEvent(runId, 'tool_result', {
							...settlementEvent(canonicalName, 'committed', { args, mutationIdentity: this.pendingMutationIdentity(runId, toolCall.id) }),
							ownerDiagnostic: { message: error.message },
						});
						appendAssistantToolResultPair(toolCall, attachToolResultView({ role: 'tool', tool_call_id: toolCall.id, content: renderToolResultView(outcomeView, contextWithProducedReferences(context, [outcomeView])) }, outcomeView), 'tool_result', 'complete');
						if (runContext.spotlightId) {
							await this.dropPendingGeneratedProviderToolCalls(runId, requestEvent.seq, response.toolCalls, pendingToolCallIds, 'committed_result_unavailable');
							await this.appendSyntheticLimitLogOff(bot, runId, runContext, 'committed_result_unavailable');
							return { logOffCalled: true, spotlightMutationCount, toolCallCount, unknownOutcomeCount, spotlightOutcomeUncertain };
						}
						if (successfulToolCallsThisIteration >= maxSuccessfulToolCallsPerIteration) {
							forceSyntheticLogOff = true;
							await this.dropPendingGeneratedProviderToolCalls(runId, requestEvent.seq, response.toolCalls, pendingToolCallIds, 'iteration_limit');
							break;
						}
						continue;
					}
					if (error instanceof ToolOutcomeUnknownError) {
						spotlightOutcomeUncertain ||= error.scope.related;
						const outcomeView = settlementResultView('outcome_unknown', unknownOutcomeText(canonicalName), bot.text);
						pendingToolCallIds.delete(toolCall.id);
						this.appendEvent(runId, 'tool_result', settlementEvent(canonicalName, 'unknown', { args, mutationIdentity: this.pendingMutationIdentity(runId, toolCall.id) }));
						appendAssistantToolResultPair(toolCall, attachToolResultView({ role: 'tool', tool_call_id: toolCall.id, content: renderToolResultView(outcomeView, contextWithProducedReferences(context, [outcomeView])) }, outcomeView), 'tool_failure', 'interrupted');
						const recovery = await recoverUnknownOutcome(error);
						if (recovery === 'pause' || isRuntimeReplyTool(canonicalName)) {
							await this.appendSyntheticLimitLogOff(bot, runId, runContext, 'repeated_outcome_unknown');
							return { logOffCalled: true, spotlightMutationCount, toolCallCount, unknownOutcomeCount, spotlightOutcomeUncertain };
						}
						break;
					}
					if (error instanceof TickStoppedError || isAbortError(error)) {
						this.appendInterruptedToolMessages(context, bot.text, runId, response.toolCalls, pendingToolCallIds, (interruptedToolCall, toolMessage, content, commit) => {
							appendAssistantToolResultPair(interruptedToolCall, toolMessage, 'tool_failure', 'interrupted', {}, interruptedToolCall, commit);
							return content;
						});
						throw error;
					}
					// An overload in the lease check, whether a read or a write,
					// ends the visit before Bickr sends the tool.
					if (isRefusedOverload(error) || (!leaseChecked && isTypedOverloadError(error))) {
						endVisitForRefusedOverload(error);
					}
					if (error instanceof SelfCorrectingToolCallError) {
						this.clearPendingTool(runId);
						pendingToolCallIds.delete(toolCall.id);
						consecutiveToolFailures = 0;
						selfCorrectionAcknowledgements.push(...error.selfCorrectionMessages);
						continue;
					}
					const failure = toolFailurePayload(bot.text, toolCall.function.name, args, error);
					const selfCorrection = selfCorrectionMessageForToolFailurePayload(bot.text, failure);
					if (selfCorrection) {
						this.clearPendingTool(runId);
						pendingToolCallIds.delete(toolCall.id);
						consecutiveToolFailures = 0;
						selfCorrectionAcknowledgements.push(selfCorrection);
						continue;
					}
					await appendFailedToolCall(toolCall, args, error);
					continue;
				}

				await this.finishToolBookkeeping(bot, runId, result);
				try {
					await this.renewProgressLease(bot.id, runId, runContext.signal);
				} catch (error) {
					if (error instanceof TickStoppedError || isAbortError(error)) {
						this.appendInterruptedToolMessages(context, bot.text, runId, response.toolCalls, pendingToolCallIds, (interruptedToolCall, interruptedMessage, content, commit) => {
							appendAssistantToolResultPair(interruptedToolCall, interruptedMessage, 'tool_failure', 'interrupted', {}, interruptedToolCall, commit);
							return content;
						});
					}
					throw error;
				}
				if (result.selfCorrectionMessages) {
					selfCorrectionAcknowledgements.push(...result.selfCorrectionMessages);
				}
				if (result.spotlightTickTerminator) {
					spotlightTickTerminated = true;
						await this.dropPendingGeneratedProviderToolCalls(
							runId,
							requestEvent.seq,
							response.toolCalls,
							pendingToolCallIds,
							'spotlight_tick_ended',
					);
					break;
				}
				if (
					result.name !== 'log_off' &&
					!spotlightStreakActive &&
					successfulToolCallsThisIteration >= maxSuccessfulToolCallsPerIteration
				) {
					forceSyntheticLogOff = true;
						await this.dropPendingGeneratedProviderToolCalls(
							runId,
							requestEvent.seq,
							response.toolCalls,
							pendingToolCallIds,
							'iteration_limit',
					);
					break;
				}
			}
			const publication = this.agentLogStore().responsePublication(runId);
			if (publication && publication.pendingCallIds.length === 0 && publication.assistantSeq === null) {
				const textOnly = providerResponseMessageForHistory({ content: response.content, reasoning: response.reasoning, reasoningFormat: response.reasoningFormat, reasoningDetails: response.reasoningDetails, toolCalls: [] });
				if (textOnly) this.appendLoopMessageGroup(context, [{ runId, origin: 'provider_response', status: responseStatus, message: textOnly, options: { streamSeq: requestEvent.seq }, extraLogs: consumeProviderResponseLogs() }]);
				else this.agentLogStore().discardResponsePublication(runId);
			}
			publishAcknowledgements();
			if (persistentFailure && consecutiveToolFailures >= 5) {
				throw new PersistentToolFailureError(persistentFailure);
			}
			if (logOffCalled) {
				return finishProviderLoop(true);
			}
			if (spotlightTickTerminated) {
				return finishProviderLoop();
			}
			if (forceSyntheticLogOff) {
				await this.appendSyntheticLimitLogOff(bot, runId, runContext);
				return { logOffCalled: true, spotlightMutationCount, toolCallCount, unknownOutcomeCount, spotlightOutcomeUncertain };
			}
			if (tickGeneratedLimitReached) {
				return finishProviderLoop();
			}
		}
		return finishProviderLoop();
	}

	private appendInterruptedToolMessages(
		context: ResultRenderContext,
		_text: BotText,
		runId: string,
		toolCalls: ToolCall[],
		pendingToolCallIds: Set<string>,
		appendToolResultForToolCall?: (toolCall: ToolCall, toolMessage: ChatMessage, content: string, commit: () => void) => void,
	): void {
		// Capture the active call before the first paired result clears its journal.
		const row = this.state.storage.sql.exec<{ key: string; value_json: string }>("SELECT key, value_json FROM runtime_state WHERE key IN ('pending_tool_v1', 'pending_tool_v2', 'pending_tool_v3') AND json_extract(value_json, '$.runId') = ? ORDER BY key DESC LIMIT 1", runId).toArray()[0];
		const pending = row ? pendingToolFromStoredRow(row) : undefined;
		for (const toolCall of toolCalls) {
			if (!pendingToolCallIds.has(toolCall.id)) {
				continue;
			}
			pendingToolCallIds.delete(toolCall.id);
			const active = pending?.toolCall.id === toolCall.id ? pending : undefined;
			const settlementText = context.text;
			const settlement = interruptedToolSettlement(settlementText, toolCall.function.name, active?.stage ?? 'prepared');
			const content = JSON.stringify(settlement.result);
			let event: BotRuntimeEvent | undefined;
			const commit = () => { event = this.runtimeEventsStore().appendEventWithoutBroadcast(runId, 'tool_result', settlementEvent(toolCall.function.name, settlement.outcome, active)); };
			const toolMessage: ChatMessage = {
				role: 'tool',
				tool_call_id: toolCall.id,
				content,
			};
			attachToolResultView(toolMessage, settlementResultView(settlement.outcome === 'unknown' ? 'outcome_unknown' : settlement.outcome, settlement.outcome === 'not_dispatched' ? resultMessage('recovery.notDispatched') : settlement.outcome === 'interrupted' ? resultMessage('recovery.interrupted') : unknownOutcomeText(toolCall.function.name), settlementText));
			if (appendToolResultForToolCall) {
				appendToolResultForToolCall(toolCall, toolMessage, content, commit);
				if (event) this.broadcast(event);
				continue;
			}
			this.runtimeMessageStore().appendLoopMessageGroup(context, [{ runId, message: toolMessage, origin: 'tool_failure', status: 'interrupted', extraLogs: [{ kind: 'tool_call', text: JSON.stringify(toolCall) }, { kind: 'tool_result', text: content }] }], () => { commit(); this.clearPendingTool(runId); });
			if (event) this.broadcast(event);
		}
	}

	private async callProvider(
		settings: LocalizedProviderSettings,
		messages: ChatMessage[],
		tools: ProviderToolDefinition[],
		runId: string,
		streamSeq: number,
		signal: AbortSignal,
		botId: string,
		toolCalls: BotInferenceToolCalls = providerToolCallsForSettings(settings),
		createdAt = new Date().toISOString(),
		maxCompletionTokens = providerContextCompletionReserveTokens,
		sessionId?: string,
		bot?: BotDocument,
		requestContextWindowTokens?: number,
		routingRetry = new ProviderRoutingRetry(settings.providerRouting),
	): Promise<ProviderResponse> {
		sessionId ??= await providerRequestSessionId('loop', messages, providerBotSessionId(botId));
		const endpoint = providerChatCompletionsUrl(settings.baseUrl);
		let lastBody = stringifyProviderRequest(
			providerChatCompletionRequest(
				settings,
				messages,
				tools,
				undefined,
				toolCalls,
				sessionId,
				maxCompletionTokens,
			),
		);
		let previousRetryKey: string | null = null;
		let retryDelayMs = 0;
		let retryReason: string | null = null;
		let calibrationAttempt = 0;
		for (let attempt = 1; attempt <= providerMaxAttempts; attempt += 1) {
			await this.renewProgressLease(botId, runId, signal);
			if (attempt > 1) {
				this.appendEvent(runId, 'provider_retry', {
					attempt,
					maxAttempts: providerMaxAttempts,
					delayMs: retryDelayMs,
					reason: retryReason,
				});
				if (retryDelayMs > 0) {
					await sleep(retryDelayMs, signal);
				}
				await this.renewProgressLease(botId, runId, signal);
			}
			const requestSettings = routingRetry.settings(settings);
			const request = providerChatCompletionRequest(
				requestSettings,
				messages,
				tools,
				undefined,
				toolCalls,
				sessionId,
				maxCompletionTokens,
			);
			const body = stringifyProviderRequest(request);
			const inferenceAttribution = bot ? this.recordInferenceAttribution(request, bot, runId, streamSeq, requestContextWindowTokens) : undefined;
			calibrationAttempt += 1;
			lastBody = body;
			const requestId = this.agentLogStore().begin({ runId, eventSeq: streamSeq, purpose: 'loop', createdAt });
			const attemptId = this.agentLogStore().startAttempt(requestId, body);

			try {
				let dispatchedAt = Date.now();
				const onDispatch = this.providerProgressCallback(runId);
				const streamResponse = providerStreamFetchResponse(await this.fetchProviderResponse(
					requestSettings, endpoint, body, signal, () => {
						dispatchedAt = Date.now();
						onDispatch?.();
					},
				));
				const response = await this.consumeProviderResponse(
					runId, streamSeq, streamResponse.stream, signal, streamResponse.responseId, streamResponse.transportStatus, dispatchedAt,
				);
				this.agentLogStore().recordAttribution(attemptId, inferenceAttribution);
				if (response.usage) {
					this.recordProviderTokenCalibrationSample({
						attempt: calibrationAttempt,
						createdAt,
						purpose: 'loop',
						request,
						requestSeq: streamSeq,
						...(response.responseModel ? { responseModel: response.responseModel } : {}),
						runId,
						settings: requestSettings,
						usage: response.usage,
					});
				}
				return { ...response, requestBody: body, inferenceAttribution, inferenceAttemptId: attemptId };
			} catch (error) {
				routingRetry.recordFailure(error, request.model);
				this.agentLogStore().recordAttribution(attemptId, inferenceAttribution);
				this.agentLogStore().settle(attemptId, rejectedProviderFailure(error, 'excerpt'));
				this.recordProviderTokenCalibrationSampleFromError({
					attempt: calibrationAttempt,
					createdAt,
					error,
					purpose: 'loop',
					request,
					requestSeq: streamSeq,
					runId,
					settings: requestSettings,
				});
				if (error instanceof ProviderResponseInterruptedError) {
					// Keep the terminal cause and attempt count without entering the retry policy.
					const cause = error.originalError instanceof ProviderStreamIdleTimeoutError
						? new ProviderLoopRequestError(error.originalError, body, this.agentLogStore().attemptCount(requestId))
						: error.originalError;
					throw new ProviderResponseInterruptedError({ ...error.response, requestBody: body, inferenceAttribution, inferenceAttemptId: attemptId }, cause);
				}
				if (error instanceof TickStoppedError || isAbortError(error)) {
					throw error;
				}
				const retry = routingRetry.retry(error, attempt, previousRetryKey);
				if (retry) {
					previousRetryKey = retry.previousRetryKey;
					retryDelayMs = retry.delayMs;
					retryReason = retry.reason;
					continue;
				}
				throw new ProviderLoopRequestError(error, body, attempt, providerFailureResponseText(error));
			}
		}
		throw new ProviderLoopRequestError(new ProviderRequestTimeoutError(providerRequestTimeoutMs), lastBody, providerMaxAttempts);
	}

	private compactionAttemptInputForError(input: {
		attemptState: CompactionAttemptRequestState;
		bot?: BotDocument;
		error: unknown;
		request: ProviderCompactionRequest;
		requestMessages: ChatMessage[];
		requestSettings: ProviderSettings;
		routingRetry: ProviderRoutingRetry;
	}): CompactionAttemptTransitionInput {
		const cause = runtimeErrorCause(input.error);
		if (input.error instanceof ProviderCompactionOutputLimitError) {
			return { kind: 'output_limit', cause };
		}
		// A routing error must reach the routing policy before the provider-prose
		// fallback for unknown-model reasoning failures.
		const reasoningFailure = !providerRouting404(input.error) && input.attemptState.reasoning.selection.kind === 'reasoning_disabled' &&
			input.attemptState.reasoning.runtimeFallback.kind === 'unknown_model'
			? this.unknownModelCompactionReasoningFailure(input.error, input.request)
			: null;
		if (reasoningFailure) {
			const reason = runtimeErrorText(input.error);
			this.rememberCompactionNoReasoningRejection(input.requestSettings, reason);
			return {
				kind: reasoningFailure.kind,
				cause,
				reason,
				reasoning: this.compactionReasoningForSettings(input.requestSettings),
			};
		}
		if (input.error instanceof ProviderStructuredOutputValidationError) {
			if (input.error.outputText && isNonReducingCompactionValidationError(input.error)) {
				return {
					kind: 'success_but_not_shorter',
					cause,
					canIsolate: Boolean(input.bot),
					outputText: input.error.outputText,
				};
			}
			if (input.error.outputText && isTranscriptLikeCompactionValidationError(input.error)) {
				return {
					kind: 'schema_invalid',
					cause,
					previousMessages: input.requestMessages,
					repairMessages:
						input.error.toolCalls.length > 0
							? structuredOutputRepairMessages(input.error)
							: [
									{ role: 'assistant', content: input.error.outputText },
									{ role: 'user', content: input.error.repairMessage },
								],
				};
			}
			return {
				kind: 'schema_invalid',
				cause,
				...(input.error.outputText ? { outputText: input.error.outputText } : {}),
				previousMessages: input.requestMessages,
				repairMessages: structuredOutputRepairMessages(input.error),
			};
		}
		const retry = input.routingRetry.retry(input.error, input.attemptState.providerAttempt, input.attemptState.previousRetryKey);
		return { kind: 'transport_error', cause, retry };
	}

	private unknownModelCompactionReasoningFailure(
		error: unknown,
		request: ProviderCompactionRequest,
	): ReturnType<typeof classifyUnknownModelCompactionReasoningFailure> {
		if (!(error instanceof ProviderRequestError)) {
			return null;
		}
		return classifyUnknownModelCompactionReasoningFailure({
			body: error.body,
			providerError: error.providerError,
			requestIncludesOpenRouterServerTools: requestIncludesOpenRouterServerTools(request),
			status: error.status,
		});
	}

	private async callProviderForCompaction(
		settings: LocalizedProviderSettings,
		messages: ChatMessage[],
		runId: string,
		signal: AbortSignal,
		limits: ProviderCompactionValidationLimits &
			Pick<ProviderCompactionSummaryLimits, 'maxCompletionTokens'> = defaultProviderCompactionSummaryLimits,
		providerTools?: ProviderToolDefinition[],
		mode: ProviderCompactionMode = providerCompactionMode(settings),
		requestSeq = 0,
		createdAt = new Date().toISOString(),
		bot?: BotDocument,
		initialReasoning?: CompactionAttemptReasoningState,
		requestContextWindowTokens?: number,
		legacyCost?: LegacyHistoryCost,
		calibration: TextTokenCalibration = { tokensPerCharacter: fallbackTokensPerCharacter, sampleCount: 0 },
		dispatch?: CompactionDispatch,
		review?: CompactionReview,
	): Promise<CompactionProviderResult> {
		const quoted = dispatch && 'onDispatch' in dispatch;
		const recoveryDispatch = review?.onRecoveryDispatch;
		const visitEnd = compactionSessionScope.getStore()?.policy;
		const timeoutError = () => new ProviderRequestTimeoutError(visitEndCompactionTimeoutMs);
		const sessionId = quoted ? undefined : await providerRequestSessionId('compaction', messages, bot ? providerBotSessionId(bot.id) : undefined);
		const endpoint = providerChatCompletionsUrl(settings.baseUrl);
		const effectiveProviderTools = providerTools ?? providerCompactionToolsForMode(settings.text, limits, undefined, mode);
		const routingRetry = new ProviderRoutingRetry(settings.providerRouting);
		const modelContext = modelContextWindowTokensForModel(settings.model, settingsUseOpenRouter(settings));
		const reasoning = initialReasoning ?? this.compactionReasoningForSettings(settings);
		let plan = CompactionAttemptPlan.start({
			initialReasoning: reasoning,
			maxProviderAttempts: visitEnd ? 2 : providerMaxAttempts,
			maxSchemaRepairAttempts: visitEnd ? 0 : providerStructuredOutputRepairAttempts,
		});
		for (;;) {
			const attemptState = plan.request();
			if (bot) {
				await this.renewProgressLease(bot.id, runId, signal);
			} else {
				this.throwIfStopped(runId, signal);
			}
			let retryEvent: BotRuntimeEvent | undefined;
			if (attemptState.retry) {
				if (Date.now() + attemptState.retry.delayMs >= (visitEnd?.deadline ?? Infinity)) throw timeoutError();
				const retryReason = compactionAttemptRetryReasonEvent(attemptState.retry.reason);
				retryEvent = this.appendEvent(runId, 'provider_retry', {
					attempt: attemptState.retry.attempt,
					maxAttempts: attemptState.retry.maxAttempts,
					delayMs: attemptState.retry.delayMs,
					reason: retryReason.text,
					compactionReasoning: compactionReasoningDiagnostic(attemptState.reasoning),
					...(retryReason.reasoningFallback ? { compactionReasoningFallback: retryReason.reasoningFallback } : {}),
				});
				if (attemptState.retry.delayMs > 0) {
					await sleep(attemptState.retry.delayMs, signal);
				}
				if (bot) {
					await this.renewProgressLease(bot.id, runId, signal);
				}
			}
			const requestSettings = routingRetry.settings(settings);
			const requestProviderTools = providerCompactionToolsForAttempt(settings.text, limits, effectiveProviderTools, mode, attemptState.toolSet);
			const requestMessages = providerCompactionMessagesForAttempt(settings.text,
				bot,
				messages,
				limits,
				mode,
				attemptState.messageSet,
				attemptState.reasoning.selection,
			);
			const request = providerCompactionRequest(
				requestSettings,
				requestMessages,
				limits,
				requestProviderTools,
				mode,
				providerCompactionReasoningForSelection(attemptState.reasoning.selection),
				sessionId,
			);
			if (modelContext !== undefined) {
				request.max_completion_tokens = Math.min(request.max_completion_tokens, providerCompactionMaxCompletionTokensForRequest(
					modelContext, request.messages, request.tools ?? [], calibration, request.response_format,
				));
			}
			const body = stringifyProviderRequest(request);
			const recordAttempt = () => {
				const log = this.agentLogStore();
				const requestId = log.begin({ runId, eventSeq: requestSeq, purpose: 'compaction', sessionId: compactionSessionScope.getStore()?.id, createdAt });
				const attemptEvent = retryEvent ?? (!legacyCost && log.latestAttempt(requestId) !== null
					? this.appendEvent(runId, 'provider_retry', { reason: quoted ? 'Try the summary fallback' : 'Retry compaction' })
					: undefined);
				const attemptSeq = attemptEvent?.seq ?? requestSeq;
				const attemptCreatedAt = attemptEvent?.createdAt ?? createdAt;
				const attemptId = log.startAttempt(requestId, body, attemptCreatedAt, attemptSeq);
				const inferenceAttribution = bot ? this.recordInferenceAttribution(request, bot, runId, attemptSeq, requestContextWindowTokens) : undefined;
				return { requestId, attemptId, attemptSeq, attemptCreatedAt, inferenceAttribution };
			};
			if (visitEnd && !sameCompactionHistory(visitEnd.history, this.activeLoopMessageRows())) throw new CompactionHistoryChangedError();
			if (Date.now() >= (visitEnd?.deadline ?? Infinity)) throw timeoutError();
			let recorded = quoted || recoveryDispatch ? undefined : recordAttempt();
			try {
				if (legacyCost && !recoveryDispatch) { legacyCost.providerCalls += 1; legacyCost.usageMissingCalls += 1; }
				const fetchSummary = (requestSignal: AbortSignal) => this.fetchProviderCompactionResponse(
					requestSettings, endpoint, body, requestSignal, limits, mode, () => {
						if (quoted) dispatch.onDispatch();
						if (recoveryDispatch) {
							recoveryDispatch();
							if (legacyCost) { legacyCost.providerCalls += 1; legacyCost.usageMissingCalls += 1; }
						}
						recorded ??= recordAttempt();
						this.providerProgressCallback(runId)?.();
					},
				);
				const response = visitEnd
					? await withAbortableTimeout(signal, (visitEnd.deadline ??= Date.now() + visitEndCompactionTimeoutMs) - Date.now(), timeoutError, fetchSummary)
					: await fetchSummary(signal);
				const { requestId, attemptId, attemptSeq, attemptCreatedAt, inferenceAttribution } = recorded!;
				this.agentLogStore().recordAttribution(attemptId, inferenceAttribution);
				if (response.usage && legacyCost) {
					legacyCost.usageMissingCalls -= 1;
					legacyCost.promptTokens += response.usage.promptTokens;
					legacyCost.completionTokens += response.usage.completionTokens;
					legacyCost.totalTokens += response.usage.totalTokens;
				}
				if (response.usage) {
					this.recordProviderTokenCalibrationSample({
						attempt: attemptState.calibrationAttempt,
						createdAt: attemptCreatedAt,
						purpose: 'compaction',
						request,
						requestSeq: attemptSeq,
						...(response.responseModel ? { responseModel: response.responseModel } : {}),
						runId,
						settings: requestSettings,
						usage: response.usage,
					});
				}
				const answer: CompactionAnswer = review?.answer(response.content) ?? { kind: 'complete', content: response.content };
				const providerBody = response.rawResponse ?? JSON.stringify({ content: response.content });
				const publishResponse = () => this.runStorageTransactionSync(() => {
					const outcome = answer.kind === 'complete' ? { kind: 'success' as const, response: providerBody } : {
						...(answer.kind === 'repeated' ? agentLogFailure(new RepeatedCompactionSummaryError()) : {
							kind: 'validation' as const, issue: 'non_reducing_compaction', message: 'The combined summary did not fit.',
						}),
						rejectedResponse: { kind: 'body' as const, text: providerBody, truncated: false },
					};
					this.agentLogStore().settle(attemptId, outcome, response.responseModel);
					this.agentLogStore().finish(requestId, answer.kind === 'complete' ? 'succeeded' : 'failed');
				});
				if (response.usage) {
					await this.recordProviderUsage({
						attemptId,
						contextWindowTokens: requestContextWindowTokens ?? effectiveContextWindowTokensForModel(settings, effectiveTickSettings(bot?.tickSettings).contextWindowTokens),
						createdAt: attemptCreatedAt,
						providerName: response.responseProviderName,
						providerResponseId: response.responseId,
						requestSeq: attemptSeq,
						responseModel: response.responseModel,
						runId,
						settings,
						usage: response.usage,
					}, publishResponse);
				} else {
					publishResponse();
				}
				return {
					...response,
					...answer,
					writer: quoted ? 'fallback' : 'normal',
					compactionReasoning: attemptState.reasoning,
					inferenceAttemptId: attemptId,
					requestBody: body,
					inferenceAttribution,
				};
			} catch (error) {
				if (!recorded) throw error;
				const { requestId, attemptId, attemptSeq, attemptCreatedAt, inferenceAttribution } = recorded;
				routingRetry.recordFailure(error, request.model);
				this.agentLogStore().recordAttribution(attemptId, inferenceAttribution);
				const publishFailure = () => this.runStorageTransactionSync(() => {
					this.agentLogStore().settle(attemptId, rejectedProviderFailure(error, 'body'));
					this.agentLogStore().finish(requestId, 'failed');
				});
				const failed = !legacyCost ? providerTokenUsageMetadataFromError(error) : null;
				if (failed?.usage && requestContextWindowTokens !== undefined) {
					await this.recordProviderUsage({
						attemptId, contextWindowTokens: requestContextWindowTokens, createdAt: attemptCreatedAt,
						providerResponseId: failed.responseId, responseModel: failed.responseModel,
						requestSeq: attemptSeq, runId, settings: requestSettings, usage: failed.usage,
					}, publishFailure);
				} else publishFailure();
				// Failed fallback traffic must not affect calibration for the ordinary model.
				if (!quoted) this.recordProviderTokenCalibrationSampleFromError({
					attempt: attemptState.calibrationAttempt,
					createdAt: attemptCreatedAt,
					error,
					purpose: 'compaction',
					request,
					requestSeq: attemptSeq,
					runId,
					settings: requestSettings,
				});
				if (quoted || error instanceof TickStoppedError || error instanceof CompactionHistoryChangedError || isAbortError(error)) {
					throw error;
				}
				if (legacyCost) {
					const usage = providerTokenUsageMetadataFromError(error)?.usage;
					if (usage) {
						legacyCost.usageMissingCalls -= 1;
						legacyCost.promptTokens += usage.promptTokens;
						legacyCost.completionTokens += usage.completionTokens;
						legacyCost.totalTokens += usage.totalTokens;
					}
					// The operator retries failures in a later pass. This route never
					// retries transport errors or schema repair. The caller can reduce
					// an output-limited batch before sending a smaller request.
					throw error;
				}
				if (recoveryDispatch) throw error;
				if (visitEnd && !sameCompactionHistory(visitEnd.history, this.activeLoopMessageRows())) throw new CompactionHistoryChangedError();
				const input: CompactionAttemptTransitionInput = visitEnd ? {
					kind: 'transport_error', cause: runtimeErrorCause(error),
					retry: compactionFailureClass(error) === 'provider' ? routingRetry.retry(error, attemptState.providerAttempt, attemptState.previousRetryKey) : undefined,
				} : this.compactionAttemptInputForError({
					attemptState,
					bot,
					error,
					request,
					requestMessages,
					requestSettings,
					routingRetry,
				});
				plan = plan.transition(input);
				if (dispatch && 'tryFallback' in dispatch) {
					const kind = compactionFailureClass(error);
					if (kind === 'provider' || kind === 'summary') {
						const fallbackResponse = await dispatch.tryFallback(error);
						if (fallbackResponse) return fallbackResponse;
					}
				}
				if (plan.state.kind === 'terminal') {
					if (plan.state.terminal === 'paused_persistent_reduction_failure') {
						throw new PersistentCompactionReductionFailureError(
							plan.state.attempts,
							body,
							compactionReasoningDiagnostic(attemptState.reasoning),
							providerCompactionFailureResponseText(error),
						);
					}
					if (plan.state.terminal === 'failed') {
						throw new ProviderCompactionRequestError(
							error,
							body,
							compactionReasoningDiagnostic(attemptState.reasoning),
							providerCompactionFailureResponseText(error),
						);
					}
				}
			}
		}
	}

	private async consumeProviderResponse(
		runId: string,
		streamSeq: number,
		stream: ReadableStream<Uint8Array>,
		signal: AbortSignal,
		generationResponseId?: string,
		transportStatus?: number,
		dispatchedAt?: number,
	): Promise<ProviderResponse> {
		return consumeProviderSseResponse(
			runId,
			streamSeq,
			stream,
			signal,
			{
				stringValue,
				usageFromValue: providerUsageFromValue,
				metadataProviderName: openRouterMetadataProviderName,
				streamErrorFromChunk: (chunk) => providerStreamErrorFromChunk(chunk, transportStatus),
				normalizeReasoningDetails: normalizeReasoningDetailsForProviderHistory,
				repairInvalidUnicodeText,
				repairInvalidUnicodeValue,
				isAbortError,
				throwIfStopped: (activeRunId, activeSignal) => this.throwIfStopped(activeRunId, activeSignal),
				broadcastProviderDelta: (activeRunId, activeStreamSeq, payload) =>
					this.broadcastProviderDelta(activeRunId, activeStreamSeq, payload),
			},
			generationResponseId,
			dispatchedAt,
		);
	}

	private async appendProviderMessages(
		runId: string,
		response: ProviderResponse,
		status: ProviderMessageStatus,
		streamSeq: number,
	): Promise<void> {
		if (response.reasoning) {
			this.appendEvent(runId, 'reasoning_message', {
				content: response.reasoning,
				status,
				streamSeq,
			});
		}
		if (response.content) {
			this.appendEvent(runId, 'assistant_message', {
				content: response.content,
				status,
				streamSeq,
			});
		}
	}

	private appendDroppedProviderResponseAttempt(
		context: ResultRenderContext,
		runId: string,
		response: ProviderResponse,
		streamSeq: number,
		dropped: readonly DroppedProviderToolCall[],
	): void {
		const message = providerResponseMessageForHistory(response);
		if (!message) {
			throw new Error('Malformed provider response did not contain a displayable assistant message.');
		}
		this.appendLoopMessageGroup(context, [
			{
				runId,
				message,
				origin: 'dropped_provider_response',
				status: 'invalid',
				options: { streamSeq },
				extraLogs: [
					...(response.inferenceAttribution ? [{ kind: 'inference_attribution' as const, text: JSON.stringify(response.inferenceAttribution) }] : []),
					{
						kind: 'provider_response',
						text: JSON.stringify(providerResponseLogPayload(response, 'invalid', dropped)),
					},
				],
			},
		]);
	}

	private async recordDroppedProviderToolCalls(
		runId: string,
		streamSeq: number | null,
		dropped: readonly DroppedProviderToolCall[],
		phase: 'generated_response',
		retrying: boolean,
	): Promise<void> {
		if (dropped.length === 0) {
			return;
		}
		const calls = dropped.map((call) => ({
			id: call.id,
			name: call.name,
			reason: call.reason,
			argumentsPreview: call.argumentsPreview,
		}));
		this.appendEvent(runId, 'provider_tool_call_dropped', {
			runId,
			streamSeq,
			count: calls.length,
			callIds: [...new Set(calls.map((call) => call.id).filter(Boolean))],
			functionNames: [...new Set(calls.map((call) => call.name).filter(Boolean))],
			reason: [...new Set(calls.map((call) => call.reason))].join(','),
			phase,
			retrying,
			calls,
		});
	}

	private recordRepairedProviderToolCalls(
		runId: string,
		streamSeq: number,
		repaired: readonly RepairedProviderToolCall[],
	): void {
		if (repaired.length === 0) {
			return;
		}
		this.appendEvent(runId, 'provider_tool_call_repaired', {
			runId,
			streamSeq,
			count: repaired.length,
			callIds: [...new Set(repaired.map((repair) => repair.id).filter(Boolean))],
			functionNames: [...new Set(repaired.map((repair) => repair.name).filter(Boolean))],
			reason: 'leaked_argument_fragment',
			phase: 'generated_response',
			repairs: repaired,
		});
	}

	private async dropGeneratedProviderToolCall(
		runId: string,
		streamSeq: number,
		toolCall: ToolCall,
		reason: ProviderToolCallDropReason,
	): Promise<void> {
		this.agentLogStore().completeResponsePublication(runId, null, [toolCall.id]);
		await this.recordDroppedProviderToolCalls(
			runId,
			streamSeq,
			[droppedProviderToolCall(toolCall.id, toolCall.function.name, reason, toolCall.function.arguments)],
			'generated_response',
			false,
		);
	}

	private async dropPendingGeneratedProviderToolCalls(
		runId: string,
		streamSeq: number,
		toolCalls: readonly ToolCall[],
		pendingToolCallIds: Set<string>,
		reason: ProviderToolCallDropReason,
	): Promise<void> {
		const dropped: DroppedProviderToolCall[] = [];
		for (const toolCall of toolCalls) {
			if (!pendingToolCallIds.has(toolCall.id)) {
				continue;
			}
			pendingToolCallIds.delete(toolCall.id);
			dropped.push(droppedProviderToolCall(toolCall.id, toolCall.function.name, reason, toolCall.function.arguments));
		}
		if (dropped.length > 0) {
			this.agentLogStore().completeResponsePublication(runId, null, dropped.map(call => call.id));
			await this.recordDroppedProviderToolCalls(runId, streamSeq, dropped, 'generated_response', false);
		}
	}

	private async appendSyntheticLimitLogOff(bot: RuntimeBotDocument, runId: string, runContext: RunContext, reason: 'iteration_limit' | 'committed_result_unavailable' | 'repeated_outcome_unknown' = 'iteration_limit'): Promise<void> {
		const narration = bot.text.format(reason === 'iteration_limit' ? 'synthetic.log_off.limit' : reason === 'committed_result_unavailable' ? 'synthetic.log_off.unavailable' : 'synthetic.log_off.unknown');
		const args = reason === 'iteration_limit' ? syntheticLimitLogOffArgs(bot.text)
			: { reason: { lang: instructionContentLanguage(bot.text.locale), text: bot.text.format(reason === 'committed_result_unavailable' ? 'synthetic.log_off.unavailableReason' : 'synthetic.log_off.unknownReason') } };
		const toolCall = syntheticToolCall(runId, 'log_off', this.hasRuntimeStorage() ? this.latestEventSeq() + 1 : 0, args);
		this.appendEvent(runId, 'assistant_message', {
			content: narration,
			status: 'complete',
		});
		const result = await this.executeTool(bot, runId, 'log_off', args, runContext);
		const context = await buildResultRenderContext(this.runDataBindings().BICKR_D1, bot, result.view ? [result.view] : []);
		runContext.onResultRenderContext?.(context);
		const toolMessage: ChatMessage = {
			role: 'tool',
			tool_call_id: toolCall.id,
			content: typeof result.providerResult === 'string' ? result.providerResult : JSON.stringify(result.providerResult),
		};
		if (result.view) attachToolResultView(toolMessage, result.view);
		this.appendLoopMessageGroup(context, [
			{
				runId,
				message: syntheticToolCallMessage(bot.text, toolCall, narration, reason),
				origin: 'self_correction',
				status: 'complete',
			},
			{
				runId,
				message: toolMessage,
				origin: 'tool_result',
				status: 'complete',
				options: { displayEventSeq: result.displayEventSeq },
				extraLogs: [
					{ kind: 'tool_call', text: JSON.stringify(toolCall) },
					{ kind: 'tool_result', text: toolMessage.content ?? '' },
				],
			},
		]);
	}

	private agentLogs?: AgentLogStore;
	private agentLogStore(): AgentLogStore { return this.agentLogs ??= new AgentLogStore(this.state.storage, () => this.requireWritableRuntimeStorage()); }

	private migrateAgentLog(): void {
		this.agentLogStore().migrate(this.runtimeMessageStore());
	}

	private runtimeMessageStore(): RuntimeMessageStore {
		return new RuntimeMessageStore(
			this.state.storage,
			(message) => this.broadcastLoopMessage(message),
			() => this.broadcastControl({ type: 'loop_messages_reset' }),
		);
	}

	private appendLoopMessage(
		context: ResultRenderContext,
		runId: string,
		message: ChatMessage,
		origin: BotLoopMessageOrigin,
		status: BotLoopMessageStatus = 'complete',
		options: { streamSeq?: number; displayEventSeq?: number; source?: AgentLogSource } = {},
	): BotLoopMessage {
		assertExecutionPublication();
		return this.runtimeMessageStore().appendLoopMessage(context, runId, message, origin, status, options);
	}

	private appendLoopMessageGroup(context: ResultRenderContext, entries: LoopMessageGroupEntry[], commit?: () => void): BotLoopMessage[] {
		assertExecutionPublication();
		return this.runtimeMessageStore().appendLoopMessageGroup(context, entries, commit);
	}

	private appendProviderToolResult(context: ResultRenderContext, assistant: LoopMessageGroupEntry, result: LoopMessageGroupEntry, group: BotLoopMessage | null, commit?: () => void): BotLoopMessage {
		assertExecutionPublication();
		return this.runtimeMessageStore().appendProviderToolResult(context, assistant, result, group?.seq ?? null, commit);
	}

	private recordTickFailure(
		context: ResultRenderContext,
		runId: string,
		payload: Record<string, unknown>,
		logs: RuntimeFailureLog[] = [],
		options: { cause?: RuntimeErrorCause | string } = {},
	): BotRuntimeEvent {
		assertExecutionPublication();
		const cause = options.cause ?? stringValue(payload.message) ?? 'Unexpected Bickr visit error.';
		const message = ownerFacingRuntimeErrorMessage(cause) ?? 'Unexpected Bickr visit error.';
		this.markPendingCompactionEventsFailed(runId, message);
		const failedInference = logs.some(log => log.kind === 'provider_request' || log.kind === 'compaction_request')
			? this.state.storage.sql.exec<{ attribution: string | null }>(
				"SELECT json_extract(payload_json, '$.inferenceAttribution') AS attribution FROM events WHERE run_id = ? AND type IN ('provider_request', 'compaction') ORDER BY seq DESC LIMIT 1", runId,
			).toArray()[0] : undefined;
		const attribution = failedInference?.attribution ? JSON.parse(failedInference.attribution) as InferenceAttribution : undefined;
		const loopMessage = this.appendLoopMessage(
			context,
			runId,
			{
				role: 'user',
				content: runtimeErrorLoopMessageContent(cause),
			},
			'runtime_error',
			'complete',
			attribution ? { streamSeq: attribution.source.requestSeq } : {},
		);
		if (attribution) this.recordLoopMessageLog(loopMessage.seq, 'inference_attribution', JSON.stringify(attribution));
		for (const log of logs) {
			this.recordLoopMessageLog(loopMessage.seq, log.kind, log.text);
		}
		// Each compaction of this visit can succeed and still leave too much context.
		if (typeof cause !== 'string' && (cause.kind === 'prompt_context_compaction_limit' || cause.kind === 'prompt_context_budget_exceeded')) {
			this.agentLogStore().linkErrorToLastCompaction(loopMessage.seq, runId);
		}
		return this.appendEvent(runId, 'tick_failed', { ...payload, message, ...(options.cause ? { cause } : {}) });
	}

	private markPendingCompactionEventsFailed(runId: string, error: string): void {
		assertExecutionPublication();
		for (const event of this.runtimeEventsStore().pendingCompactionEvents(runId)) {
			this.replaceEventPayload(event, { ...runtimeRecord(event.payload), status: 'failed', error });
		}
	}

	private insertLoopMessage(context: ResultRenderContext, input: {
		runId: string;
		message: ChatMessage;
		origin: BotLoopMessageOrigin;
		status?: BotLoopMessageStatus;
		streamSeq?: number;
		displayEventSeq?: number;
		position?: number;
		createdAt?: string;
		broadcast: boolean;
	}): BotLoopMessage {
		assertExecutionPublication();
		return this.runtimeMessageStore().insertLoopMessage(context, input);
	}

	private broadcastLoopMessage(message: BotLoopMessage): void {
		this.broadcastControl({ type: 'loop_message', loopMessage: { ...message, hasLogs: true } });
	}

	private activeLoopMessageRows(): LoopMessageRow[] {
		return this.runtimeMessageStore().activeLoopMessageRows();
	}

	private nextLoopMessagePosition(): number {
		return this.runtimeMessageStore().nextLoopMessagePosition();
	}

	private renderLoopMessageRow(context: ResultRenderContext, row: LoopMessageRow, legacyTool?: string): ChatMessage {
		return renderStoredLoopMessage(row, context, legacyTool);
	}

	private async resultContextScope(): Promise<ResultContextScope> {
		const scope = new ResultContextScope();
		const rows = this.activeLoopMessageRows();
		const origins = legacyResultTools(rows);
		for (const row of rows) scope.include(await this.resultFacetsFromRow(row, origins.get(row.seq)));
		return scope;
	}

	private async resultFacetsFromRow(row: LoopMessageRow, origin?: string): Promise<ResultFacetValue[]> {
		if (row.role !== 'tool') return [];
		const view = toolResultViewFromRow(row);
		return view ? resultViewFacetSlots(view).map(resultFacetSlotValue)
			: legacyResultFacets(loopMessageStructureFromRow(row).content, origin);
	}

	private async resultRenderContextForRows(
		botId: string,
		rows: readonly LoopMessageRow[],
		{ db = this.env.BICKR_D1, kv = this.env.BICKR_KV }: { db?: D1DatabaseLike; kv?: KVNamespaceLike } = {},
	): Promise<ResultRenderContext> {
		const bot = await botById(kv, db, botId);
		return buildResultRenderContext(db, bot, resultViewsFromRows(rows));
	}

	private providerHistoryMessagesForRows(
		context: ResultRenderContext,
		rows: readonly LoopMessageRow[],
		settings: Pick<ProviderSettings, 'model' | 'baseUrl'>,
	): ChatMessage[] {
		const origins = legacyResultTools(rows);
		const writers = this.agentLogStore().reasoningWritersForMessages(rows.map(row => row.seq));
		const history: ProviderHistoryMessage[] = rows.map(row => ({
			kind: 'provider_history',
			message: this.renderLoopMessageRow(context, row, origins.get(row.seq)),
			writer: writers.get(row.seq) ?? { kind: 'unknown' },
		}));
		return sanitizeProviderMessagesForRequest(history, providerReasoningHistoryReplay(settings), {
			model: settings.model,
			openRouter: settingsUseOpenRouter(settings),
		});
	}

	private activeProviderHistoryLoopMessageRows(): LoopMessageRow[] {
		return this.activeLoopMessageRows().filter((row) =>
			loopMessageContributesToProviderHistory(row.origin, loopMessageStructureFromRow(row)),
		);
	}

	private updateActiveLoopMessagePositions(seqOrder: readonly number[]): void {
		this.runtimeMessageStore().updateActiveLoopMessagePositions(seqOrder);
	}



	private loopMessagesAfter(context: ResultRenderContext, afterSeq: number, initialLimit?: number, rows = this.runtimeMessageStore().loopMessageRowsForPage(null, afterSeq, initialLimit)): BotLoopMessage[] {
		return rows.map(row => loopMessageFromRow(row, context));
	}

	private loopMessagesPage(context: ResultRenderContext, input: { page: number; after?: number }, page = this.runtimeMessageStore().loopMessagePageRows(input)): BotLoopMessagesResponse {
		const messages = page.rows.map(row => loopMessageFromRow(row, context));
		const source = page.page.pages.find(item => item.page === page.page.currentPage)?.sourceCompactionSeq ?? null;
		const journal = this.liveness?.read();
		return { messages, entries: this.agentLogStore().entries(messages, source, journal?.kind === 'active' ? journal.runId : null), page: page.page };
	}

	private latestActiveLoopCompactionBoundary(): { messageSeq: number; requestSeq: number; created_at: string } | null {
		return this.runtimeMessageStore().latestActiveLoopCompactionBoundary();
	}

	private loopMessageLogsForSeq(context: ResultRenderContext, seq: number): BotLoopMessageLogsResponse {
		const response = this.runtimeMessageStore().loopMessageLogsForSeq(context, seq);
		return { message: response.message, logs: response.logs, request: this.agentLogStore().requestForMessage(seq) };
	}

	private recordInferenceAttribution(request: unknown, bot: BotDocument, runId: string, requestSeq: number, requestContextWindowTokens?: number): InferenceAttribution {
		assertExecutionPublication();
		const attribution = inferenceAttributionForRequest({ ...runtimeRecord(request), bickr: { ...effectiveTickSettings(bot.tickSettings), ...(requestContextWindowTokens !== undefined ? { contextWindowTokens: requestContextWindowTokens } : {}) } }, {
			botId: bot.id, worldHandle: bot.homeWorldHandle, botHandle: bot.handle, runId, requestSeq,
		});
		// The snapshot changes only while retrying this request. Artifact writes
		// receive the successful response's copy, never mutable ambient state.
		if (this.hasRuntimeStorage()) this.state.storage.sql.exec("UPDATE events SET payload_json = json_set(payload_json, '$.inferenceAttribution', json(?)) WHERE seq = ? AND run_id = ?", JSON.stringify(attribution), requestSeq, runId);
		return attribution;
	}

	private eventInferenceAttribution(requestSeq: number): InferenceAttribution | undefined {
		const row = this.state.storage.sql.exec<{ attribution: string | null }>("SELECT json_extract(payload_json, '$.inferenceAttribution') AS attribution FROM events WHERE seq = ? LIMIT 1", requestSeq).toArray()[0];
		return row?.attribution ? JSON.parse(row.attribution) as InferenceAttribution : undefined;
	}


	private recordLoopMessageLog(messageSeq: number, kind: BotLoopMessageLogKind, text: string): void {
		assertExecutionPublication();
		if (kind === 'provider_request' || kind === 'compaction_request') return;
		this.runtimeMessageStore().recordLoopMessageLog(messageSeq, kind, text);
	}

	private async recordProviderUsage(input: {
		attemptId?: number;
		contextWindowTokens: number;
		createdAt: string;
		providerName?: string;
		providerResponseId?: string;
		requestSeq: number;
		responseModel?: string;
		runId: string;
		settings: LocalizedProviderSettings;
		usage: ProviderUsage;
	}, publishResponse?: () => void): Promise<void> {
		const model = input.responseModel?.trim() || input.settings.model;
		const providerName = isOpenRouterProviderBaseUrl(input.settings.baseUrl)
			? normalizedProviderName(input.providerName)
			: providerNameFromBaseUrl(input.settings.baseUrl);
		const usageId = this.runStorageTransactionSync(() => {
			if (input.attemptId !== undefined) this.agentLogStore().assertCanWrite();
			const usageRow = this.state.storage.sql.exec<{ id: number }>(
				`INSERT INTO provider_usage (
					run_id, request_seq, provider_response_id, requested_model, response_model, model,
					context_window_tokens, provider_base_url, provider_name, prompt_tokens, completion_tokens, total_tokens,
					cached_tokens, reasoning_tokens, cost, usage_json, created_at
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
				input.runId,
				input.requestSeq,
				input.providerResponseId ?? null,
				input.settings.model,
				input.responseModel ?? null,
				model,
				input.contextWindowTokens,
				input.settings.baseUrl,
				providerName,
				input.usage.promptTokens,
				input.usage.completionTokens,
				input.usage.totalTokens,
				input.usage.cachedTokens,
				input.usage.reasoningTokens,
				input.usage.cost,
				JSON.stringify(input.usage.raw),
				input.createdAt,
			);
			const id = usageRow.one().id;
			if (input.attemptId !== undefined) this.agentLogStore().linkUsage(input.attemptId, id);
			publishResponse?.();
			return id;
		});
		// Usage and request completion commit before the optional provider-name lookup.
		if (!providerName) {
			const resolvedName = await this.providerUsageProviderName(input.settings, input.providerName, input.providerResponseId);
			if (resolvedName) {
				this.agentLogStore().assertCanWrite();
				this.recordResolvedProviderName(usageId, input.runId, input.requestSeq, resolvedName);
			}
		}
	}

	/**
	 * Fill a provider name that was unknown when the usage row was written. The
	 * cursor can already cover this row: cleanup from the visit can export it
	 * while the lookup waits. The flag owes the central row the name, and the
	 * next export sends it whatever the cursor says.
	 */
	private recordResolvedProviderName(usageId: number, runId: string, requestSeq: number, providerName: string): void {
		this.state.storage.sql.exec(
			'UPDATE provider_usage SET provider_name = ?, central_name_pending = 1 WHERE id = ? AND run_id = ? AND request_seq = ? AND provider_name IS NULL',
			providerName, usageId, runId, requestSeq,
		);
	}

	private async providerUsageProviderName(
		settings: LocalizedProviderSettings,
		responseProviderName: string | undefined,
		providerResponseId: string | undefined,
	): Promise<string | null> {
		if (!isOpenRouterProviderBaseUrl(settings.baseUrl)) {
			return providerNameFromBaseUrl(settings.baseUrl);
		}
		const providerName = normalizedProviderName(responseProviderName);
		if (providerName) {
			return providerName;
		}
		if (!settings.apiKey || !providerResponseId?.trim()) {
			return null;
		}
		try {
			this.beforeProviderDispatch();
			return await fetchOpenRouterGenerationProviderName(settings.baseUrl, settings.apiKey, providerResponseId);
		} catch {
			return null;
		}
	}

	private recordProviderTokenCalibrationSample(input: {
		attempt: number;
		createdAt: string;
		purpose: BotInferenceSubmissionPurpose;
		request: ProviderTokenCalibrationRequestShape;
		requestSeq: number;
		responseModel?: string;
		runId: string;
		settings: Pick<ProviderSettings, 'baseUrl' | 'model'>;
		usage: ProviderUsage;
	}): void {
		if (!this.hasRuntimeStorage()) {
			return;
		}
		const promptTokens = Math.max(0, Math.floor(input.usage.promptTokens));
		const requestCharacters = providerTokenCalibrationRequestCharacterCount(input.request);
		if (promptTokens <= 0 || requestCharacters <= 0) {
			return;
		}
		this.state.storage.sql.exec(
			`INSERT INTO provider_token_calibration_samples (
				run_id, request_seq, attempt, purpose, requested_model, response_model,
				provider_base_url, prompt_tokens, request_characters, created_at
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			input.runId,
			input.requestSeq,
			Math.max(1, Math.floor(input.attempt)),
			input.purpose,
			input.settings.model,
			input.responseModel ?? null,
			input.settings.baseUrl,
			promptTokens,
			requestCharacters,
			input.createdAt,
		);
		this.pruneProviderTokenCalibrationSamples(input.settings.model);
	}

	private recordProviderTokenCalibrationSampleFromError(input: {
		attempt: number;
		createdAt: string;
		error: unknown;
		purpose: BotInferenceSubmissionPurpose;
		request: ProviderTokenCalibrationRequestShape;
		requestSeq: number;
		runId: string;
		settings: Pick<ProviderSettings, 'baseUrl' | 'model'>;
	}): void {
		const metadata = providerTokenUsageMetadataFromError(input.error);
		if (!metadata?.usage) {
			return;
		}
		this.recordProviderTokenCalibrationSample({
			attempt: input.attempt,
			createdAt: input.createdAt,
			purpose: input.purpose,
			request: input.request,
			requestSeq: input.requestSeq,
			...(metadata.responseModel ? { responseModel: metadata.responseModel } : {}),
			runId: input.runId,
			settings: input.settings,
			usage: metadata.usage,
		});
	}

	private pruneProviderTokenCalibrationSamples(requestedModel: string): void {
		this.state.storage.sql.exec(
			`DELETE FROM provider_token_calibration_samples
			 WHERE requested_model = ?
			   AND id NOT IN (
				SELECT id
				FROM provider_token_calibration_samples
				WHERE requested_model = ?
				ORDER BY id DESC
				LIMIT ?
			   )`,
			requestedModel,
			requestedModel,
			providerTokenCalibrationRetentionCount,
		);
	}

	private backfillProviderTokenCalibrationSamples(): void {
		if (this.runtimeStateBoolean('provider_token_calibration_samples_backfilled')) {
			return;
		}
		const rows = this.state.storage.sql
			.exec<ProviderTokenCalibrationLegacyBackfillRow>(
				`SELECT s.event_seq, s.run_id, s.purpose, s.messages_json, s.model AS requested_model,
				        u.response_model, s.provider_base_url, u.prompt_tokens, u.created_at
				 FROM inference_submissions s
				 JOIN provider_usage u
				   ON u.request_seq = s.event_seq
				  AND u.run_id = s.run_id
				 WHERE u.prompt_tokens > 0
				 ORDER BY s.event_seq ASC`,
			)
			.toArray();
		for (const row of rows) {
			const requestCharacters = chatMessagesCharacterCountFromJson(row.messages_json);
			if (requestCharacters <= 0) {
				continue;
			}
			this.state.storage.sql.exec(
				`INSERT INTO provider_token_calibration_samples (
					run_id, request_seq, attempt, purpose, requested_model, response_model,
					provider_base_url, prompt_tokens, request_characters, created_at
				)
				VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
				row.run_id,
				row.event_seq,
				row.purpose,
				row.requested_model,
				row.response_model ?? null,
				row.provider_base_url,
				Math.max(0, Math.floor(row.prompt_tokens)),
				requestCharacters,
				row.created_at,
			);
		}
		this.setRuntimeState('provider_token_calibration_samples_backfilled', true);
	}




	private deleteInferenceSubmissionsForSeq(seq: number): number {
		this.state.storage.sql.exec(`DELETE FROM inference_submissions WHERE event_seq = ?`, seq);
		return this.state.storage.sql.exec<{ count: number }>(`SELECT changes() AS count`).one().count;
	}

	private clearInferenceSubmissions(): number {
		this.state.storage.sql.exec(`DELETE FROM inference_submissions`);
		return this.state.storage.sql.exec<{ count: number }>(`SELECT changes() AS count`).one().count;
	}

	private tokenUsageStats(context: ResultRenderContext, bot: EffectiveBotDocument, now = new Date()): BotTokenUsageStats {
		const windowEndMs = now.getTime();
		const windowStartMs = windowEndMs - 7 * dayMs;
		const last24StartMs = windowEndMs - dayMs;
		const windowStart = new Date(windowStartMs).toISOString();
		const windowEnd = now.toISOString();
		const rows = this.providerUsageRows(windowStart, windowEnd);
		const buckets = sevenDayUsageBuckets(windowStartMs, rows);
		const last24Hours = emptyUsageTotals();
		const last7Days = emptyUsageTotals();
		const models = new Map<string, BotTokenUsageModelBreakdown>();

		for (const row of rows) {
			const usedAt = Date.parse(row.created_at);
			addUsageRow(last7Days, row);
			if (Number.isFinite(usedAt) && usedAt >= last24StartMs) {
				addUsageRow(last24Hours, row);
			}
			const providerName = row.provider_name?.trim();
			if (providerName) {
				const modelKey = `${row.requested_model}\u0000${providerName}`;
				const current = models.get(modelKey);
				if (current) {
					addUsageRow(current, row);
					current.firstUsedAt = row.created_at < current.firstUsedAt ? row.created_at : current.firstUsedAt;
					current.lastUsedAt = row.created_at > current.lastUsedAt ? row.created_at : current.lastUsedAt;
				} else {
					const totals = emptyUsageTotals();
					addUsageRow(totals, row);
					models.set(modelKey, {
						...totals,
						model: row.requested_model,
						providerName,
						firstUsedAt: row.created_at,
						lastUsedAt: row.created_at,
					});
				}
			}
		}
		const dailyAverageDays = tokenUsageAverageDays(rows, windowEndMs);
		const contextWindow = this.contextWindowBreakdown(context, bot);

		return {
			generatedAt: windowEnd,
			windowStart,
			windowEnd,
			last24Hours,
			last7Days,
			dailyAverageTokens: dailyAverageDays > 0 ? Math.round(last7Days.totalTokens / dailyAverageDays) : 0,
			dailyAverageDays,
			buckets,
			models: [...models.values()].sort(compareTokenUsageModelBreakdowns),
			changeMarkers: this.tokenUsageChangeMarkers(windowStart, windowEnd),
			...(contextWindow ? { contextWindow } : {}),
		};
	}

	private async tokenSpendSummary(bot: BotDocument, now = new Date()): Promise<BotTokenSpendSummary> {
		const owner = await userById(this.env.BICKR_KV, bot.ownerUserId);
		const currentModel = (await this.effectiveProviderSettings(bot, owner)).settings.model;
		const windowEndMs = now.getTime();
		const windowStartMs = windowEndMs - 7 * dayMs;
		const rows = this.providerUsageRows(new Date(windowStartMs).toISOString(), now.toISOString());
		return this.tokenSpendSummaryForRows(bot.id, currentModel, rows, now);
	}

	private tokenSpendSummaryForRows(
		botId: string,
		currentModel: string,
		rows: ProviderUsageRow[],
		now = new Date(),
	): BotTokenSpendSummary {
		return botTokenSpendSummaryFromUsageRows(
			botId,
			currentModel,
			rows.map((row) => ({
				botId,
				createdAt: row.created_at,
				runId: row.run_id,
				requestedModel: row.requested_model,
				cost: row.cost,
			})),
			now,
		);
	}

	private contextWindowBreakdown(context: ResultRenderContext, bot: EffectiveBotDocument): BotContextWindowBreakdown | undefined {
		const boundary = this.latestActiveLoopCompactionBoundary();
		const latest = this.latestLoopProviderUsage();
		if (!latest) {
			return undefined;
		}
		if (boundary && latest.request_seq <= boundary.requestSeq) {
			return undefined;
		}
		const baseline = this.firstLoopProviderUsageAfterSeq(boundary?.requestSeq);
		if (!baseline) {
			return undefined;
		}
		const contextWindowTokens = effectiveTickSettings(bot.tickSettings).contextWindowTokens;
		const requestContextWindowTokens = effectiveContextWindowForModel(
			contextWindowTokens,
			latest.requested_model,
			isOpenRouterProviderBaseUrl(latest.provider_base_url),
		);
		const promptTokens = Math.max(0, Math.floor(latest.prompt_tokens));
		const baselinePromptTokens = Math.max(0, Math.floor(baseline.prompt_tokens));
		const initialTokens = Math.min(baselinePromptTokens, promptTokens);
		const ongoingTokens = Math.max(0, promptTokens - baselinePromptTokens);
		const freeTokens = Math.max(0, requestContextWindowTokens - promptTokens);
		const compactionCutoffTokens = this.nextCompactionTokens(context, { ...bot, text: botTextFor(bot) }, { model: latest.requested_model, baseUrl: latest.provider_base_url }, requestContextWindowTokens);
		return {
			usedAt: latest.created_at,
			runId: latest.run_id,
			requestSeq: latest.request_seq,
			model: latest.model,
			requestedModel: latest.requested_model,
			...(latest.response_model ? { responseModel: latest.response_model } : {}),
			contextWindowTokens: requestContextWindowTokens,
			promptTokens,
			baselineUsedAt: baseline.created_at,
			baselineRequestSeq: baseline.request_seq,
			baselinePromptTokens,
			initialTokens,
			ongoingTokens,
			freeTokens,
			compactionCutoffTokens,
			responseReserveTokens: providerResponseReserveTokens(effectiveTickSettings(bot.tickSettings), requestContextWindowTokens),
		};
	}

	private async cachedPromptContextBudget(botId: string): Promise<BotContextBudget | null> {
		return this.promptContextBudgetForInput(botId, undefined, false);
	}

	private async promptContextBudget(botId: string, input: BotContextBudgetInput): Promise<BotContextBudget> {
		// Refuse early, before starting the asynchronous budget setup. Each paid
		// dispatch and the final cache write repeat the check after their awaits.
		this.requireWritableRuntimeStorage();
		const budget = await this.promptContextBudgetForInput(botId, input, true);
		if (!budget) {
			throw new Error('Prompt context budget was not available after computation.');
		}
		return budget;
	}

	private async promptContextBudgetForInput(
		botId: string,
		input: BotContextBudgetInput | undefined,
		computeIfMissing: boolean,
	): Promise<BotContextBudget | null> {
		const { BICKR_D1: db, BICKR_KV: kv } = computeIfMissing
			? this.runDataBindings(() => this.requireWritableRuntimeStorage())
			: this.env;
		const currentBot = await botById(kv, db, botId);
		const owner = await userById(kv, currentBot.ownerUserId);
		const inferenceSettings = enforceInferenceModelAccess(currentBot.inferenceSettings, owner.inferenceSettings);
		const bot = await this.botWithEffectivePostingSettings({
			...contextBudgetDraft(currentBot, input),
			inferenceSettings,
		}, kv);
		const tickSettings = effectiveTickSettings(bot.tickSettings);
		const selectedConfiguration = input?.configurationId
			? await canonicalConfigurationInference(
				db, currentBot.ownerUserId, input.configurationId, this.env,
			)
			: null;
		if (input?.configurationId && !selectedConfiguration) {
			throw new InputError('Reusable inference configurations are not available for this account.');
		}
		const settings = withProviderText(selectedConfiguration?.providerSettings ?? (await this.effectiveProviderSettings(bot, owner, db)).settings, bot.text);
		if (computeIfMissing && !settings.apiKey && !settings.usesCustomBaseUrl && this.env.BICKR_SIMULATION_MODE !== 'provider') {
			throw new InputError('Configure an OpenRouter API key or custom inference base URL to compute exact tokens.');
		}

		const parts = contextBudgetPromptParts(bot, settings);
		const { fixedSystemMessage, fullSystemMessage, personaSystemMessage, reasoningPrefill, providerTools } = parts;
		const fixedSystemFingerprint = await fixedSystemContextFingerprint(parts);
		const personaPromptFingerprint = await sha256Hex(localizedTextString(bot.prompt));
		const worldPromptFingerprint = await sha256Hex(bot.worldPrompt ?? '');
		const fingerprint = await promptContextBudgetCacheFingerprint({
			botId,
			compactionMode: providerCompactionMode(settings),
			effectiveModel: settings.model,
			fixedSystemFingerprint,
			personaPromptFingerprint,
			providerBaseUrl: settings.baseUrl,
			...(settings.providerRouting ? { providerRouting: settings.providerRouting } : {}),
			supportsPrefill: settings.supportsPrefill === true,
			worldPromptFingerprint,
		});
		if (this.runtimeStorageClearedAt && !computeIfMissing) return null;
		this.requireWritableRuntimeStorage();
		const cachedCounts = this.contextBudgetCachedCounts(fingerprint);
		if (!cachedCounts && !computeIfMissing) {
			return null;
		}
		const counts =
			cachedCounts ??
			(await (async () => {
				const fixedUsage = await this.fetchPromptTokenProbeUsage(
					settings,
					providerMessagesWithPrefillCompatibility(settings.text,
						settings,
						providerMessagesWithReasoningPrefill([{ role: 'system', content: fixedSystemMessage }], reasoningPrefill),
					),
					providerTools,
					undefined,
					providerBotSessionId(bot.id),
				);
				const personaUsage = await this.fetchPromptTokenProbeUsage(
					settings,
					providerMessagesWithPrefillCompatibility(settings.text,
						settings,
						providerMessagesWithReasoningPrefill([{ role: 'system', content: personaSystemMessage }], reasoningPrefill),
					),
					providerTools,
					undefined,
					providerBotSessionId(bot.id),
				);
				const fullUsage = await this.fetchPromptTokenProbeUsage(
					settings,
					providerMessagesWithPrefillCompatibility(settings.text,
						settings,
						providerMessagesWithReasoningPrefill([{ role: 'system', content: fullSystemMessage }], reasoningPrefill),
					),
					providerTools,
					undefined,
					providerBotSessionId(bot.id),
				);
				const next = {
					fixedSystemTokens: fixedUsage.promptTokens,
					personaPromptTokens: Math.max(0, personaUsage.promptTokens - fixedUsage.promptTokens),
					worldPromptTokens: Math.max(0, fullUsage.promptTokens - personaUsage.promptTokens),
				};
				this.setContextBudgetCachedCounts(fingerprint, next);
				return next;
			})());
		const requestContextWindowTokens = effectiveContextWindowTokensForModel(settings, tickSettings.contextWindowTokens);
		const budget = promptContextBudgetFromCounts({
			...counts,
			contextWindowTokens: requestContextWindowTokens,
			responseReserveTokens: providerResponseReserveTokens(tickSettings, requestContextWindowTokens),
		});
		const calibration = this.textTokenCalibration(settings.model);
		const compactionLimits = providerCompactionSummaryLimitsForChat(
			bot,
			[],
			calibration,
			providerTools,
			providerCompactionMode(settings),
			requestContextWindowTokens,
		);
		const minimumCompactedPromptTokens = estimatedMinimumCompactedPromptTokens(
			{
				text: settings.text,
				baseUrl: settings.baseUrl,
				fixedSystemMessage,
				fullSystemMessage,
				model: settings.model,
				personaSystemMessage,
				reasoningPrefill,
				providerTools,
				supportsPrefill: settings.supportsPrefill === true,
			},
			calibration,
		);
		return {
			botId,
			cached: Boolean(cachedCounts),
			contextWindowTokens: requestContextWindowTokens,
			effectiveModel: settings.model,
			fingerprint,
			minimumCompactedPromptOverageTokens: Math.max(0, minimumCompactedPromptTokens - compactionLimits.nextCompactionTokens),
			minimumCompactedPromptTokens,
			nextCompactionTokens: compactionLimits.nextCompactionTokens,
			providerBaseUrl: settings.baseUrl,
			...budget,
		};
	}

	private async readCommentTreeTokenBudget(bot: RuntimeBotDocument): Promise<number> {
		const settings = await this.readBudgetProviderSettings(bot);
		const parts = contextBudgetPromptParts(bot, settings);
		const fixedSystemFingerprint = await fixedSystemContextFingerprint(parts);
		const personaPromptFingerprint = await sha256Hex(localizedTextString(bot.prompt));
		const worldPromptFingerprint = await sha256Hex(stringValue(bot.worldPrompt) ?? '');
		const cachedCounts = this.contextBudgetCachedCounts(
			await promptContextBudgetCacheFingerprint({
				botId: bot.id,
				compactionMode: providerCompactionMode(settings),
				effectiveModel: settings.model,
				fixedSystemFingerprint,
				personaPromptFingerprint,
				providerBaseUrl: settings.baseUrl,
				...(settings.providerRouting ? { providerRouting: settings.providerRouting } : {}),
				supportsPrefill: settings.supportsPrefill === true,
				worldPromptFingerprint,
			}),
		);
		const counts = cachedCounts ?? this.estimatedContextBudgetCounts(parts, this.textTokenCalibration(settings.model));
		const tickSettings = effectiveTickSettings(bot.tickSettings);
		const requestContextWindowTokens = effectiveContextWindowTokensForModel(settings, tickSettings.contextWindowTokens);
		return providerReadCommentTreeTokenBudget(
			promptContextBudgetFromCounts({
				...counts,
				contextWindowTokens: requestContextWindowTokens,
				responseReserveTokens: providerResponseReserveTokens(tickSettings, requestContextWindowTokens),
			}).remainingLoopTokens,
		);
	}

	private async readBudgetProviderSettings(bot: RuntimeBotDocument): Promise<LocalizedProviderSettings> {
		const admitted = this.admittedRunSettings;
		if (admitted && admitted.runId === this.activeRunId) return admitted.settings;
		// Outside an admitted run there are no fixed settings to reuse.
		const { BICKR_D1: db, BICKR_KV: kv } = this.runDataBindings();
		const owner = await userById(kv, bot.ownerUserId);
		return withProviderText((await this.effectiveProviderSettings(bot, owner, db)).settings, bot.text);
	}

	private estimatedContextBudgetCounts(
		parts: ContextBudgetPromptParts,
		calibration: TextTokenCalibration,
	): Pick<PromptContextBudgetCounts, 'fixedSystemTokens' | 'personaPromptTokens' | 'worldPromptTokens'> {
		const fixedSystemTokens = estimatedPromptContextTokens(
			parts.fixedSystemMessage,
			parts.reasoningPrefill,
			parts.providerTools,
			calibration,
		);
		const personaSystemTokens = estimatedPromptContextTokens(
			parts.personaSystemMessage,
			parts.reasoningPrefill,
			parts.providerTools,
			calibration,
		);
		const fullSystemTokens = estimatedPromptContextTokens(
			parts.fullSystemMessage,
			parts.reasoningPrefill,
			parts.providerTools,
			calibration,
		);
		return {
			fixedSystemTokens,
			personaPromptTokens: Math.max(0, personaSystemTokens - fixedSystemTokens),
			worldPromptTokens: Math.max(0, fullSystemTokens - personaSystemTokens),
		};
	}

	private contextBudgetCachedCounts(
		fingerprint: string,
	): Pick<PromptContextBudgetCounts, 'fixedSystemTokens' | 'personaPromptTokens' | 'worldPromptTokens'> | null {
		const row = this.state.storage.sql
			.exec<{ value_json: string }>(`SELECT value_json FROM runtime_state WHERE key = ?`, contextBudgetCacheStateKey(fingerprint))
			.toArray()[0];
		if (!row) {
			return null;
		}
		try {
			const record = runtimeRecord(JSON.parse(row.value_json));
			const fixedSystemTokens = integerValue(record.fixedSystemTokens);
			const personaPromptTokens = integerValue(record.personaPromptTokens);
			const worldPromptTokens = integerValue(record.worldPromptTokens) ?? 0;
			if (fixedSystemTokens === undefined || personaPromptTokens === undefined) {
				return null;
			}
			return { fixedSystemTokens, personaPromptTokens, worldPromptTokens };
		} catch {
			return null;
		}
	}

	private setContextBudgetCachedCounts(
		fingerprint: string,
		counts: Pick<PromptContextBudgetCounts, 'fixedSystemTokens' | 'personaPromptTokens' | 'worldPromptTokens'>,
	): void {
		// The counts come from provider probes, so the request parks on the network
		// between its own guards and this insert — long enough for a clear to land in
		// between. This cache lives in `runtime_state`, which makes writing it a
		// repopulation of erased storage like any other.
		this.requireWritableRuntimeStorage();
		this.state.storage.sql.exec(
			`INSERT INTO runtime_state (key, value_json)
			 VALUES (?, ?)
			 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
			contextBudgetCacheStateKey(fingerprint),
			JSON.stringify({
				...counts,
				createdAt: new Date().toISOString(),
			}),
		);
	}

	private providerUsageRows(since: string, until: string): ProviderUsageRow[] {
		return this.state.storage.sql
			.exec<ProviderUsageRow>(
				`SELECT created_at, run_id, model, requested_model, response_model, provider_name, context_window_tokens,
				        prompt_tokens, completion_tokens, total_tokens, cached_tokens, reasoning_tokens, cost
				 FROM provider_usage
				 WHERE created_at >= ?
				   AND created_at <= ?
				 ORDER BY created_at ASC, id ASC`,
				since,
				until,
			)
			.toArray();
	}

	private providerUsageExportRows(since: string, afterId: number): ProviderUsageExportRow[] {
		const rows: ProviderUsageExportRow[] = [];
		for (const row of this.state.storage.sql.exec<ProviderUsageExportRow>(
			`SELECT id, created_at, run_id, request_seq, model, requested_model, response_model, provider_base_url,
			        provider_name, context_window_tokens, prompt_tokens, completion_tokens, total_tokens,
			        cached_tokens, reasoning_tokens, cost, central_name_pending
			 FROM provider_usage
			 WHERE id > ?
			   AND created_at >= ?
			 ORDER BY id ASC
			 LIMIT ?`,
			afterId,
			since,
			botInferenceUsageRowsPerBatch,
		)) rows.push(row);
		return rows;
	}

	/** Rows at or below the cursor whose provider name the central row does not hold yet. */
	private providerUsageNameRepairRows(since: string, cursor: number, afterId: number): ProviderUsageExportRow[] {
		const rows: ProviderUsageExportRow[] = [];
		for (const row of this.state.storage.sql.exec<ProviderUsageExportRow>(
			`SELECT id, created_at, run_id, request_seq, model, requested_model, response_model, provider_base_url,
			        provider_name, context_window_tokens, prompt_tokens, completion_tokens, total_tokens,
			        cached_tokens, reasoning_tokens, cost, central_name_pending
			 FROM provider_usage
			 WHERE central_name_pending = 1
			   AND id > ?
			   AND id <= ?
			   AND created_at >= ?
			 ORDER BY id ASC
			 LIMIT ?`,
			afterId,
			cursor,
			since,
			botInferenceUsageRowsPerBatch,
		)) rows.push(row);
		return rows;
	}

	/**
	 * Acknowledge one settled batch, in one local transaction: clear the owed
	 * name of each row whose sent snapshot carried it, and move the cursor. A
	 * row whose snapshot had no name keeps a later name owed. The name can only
	 * change from NULL, so a matching name means the central row now holds it.
	 */
	private acknowledgeProviderUsageExport(batch: readonly ProviderUsageExportRow[], cursor: number | null, exportedAt: string): void {
		this.runStorageTransactionSync(() => {
			for (const row of batch) {
				if (row.central_name_pending !== 1 || row.provider_name === null) continue;
				this.state.storage.sql.exec(
					`UPDATE provider_usage SET central_name_pending = 0 WHERE id = ? AND provider_name = ? AND central_name_pending = 1`,
					row.id,
					row.provider_name,
				);
			}
			if (cursor !== null) this.setCentralProviderUsageExportCursor(cursor, exportedAt);
		});
	}

	private centralProviderUsageExportCursor(): number {
		const record = this.runtimeStateRecord(centralProviderUsageExportCursorStateKey);
		return Math.max(0, integerValue(record?.lastExportedProviderUsageId) ?? 0);
	}

	private setCentralProviderUsageExportCursor(lastExportedProviderUsageId: number, exportedAt: string): void {
		// A completed run can export while its successor runs. Keep acknowledgements
		// monotonic if the newer exporter finishes first.
		if (lastExportedProviderUsageId <= this.centralProviderUsageExportCursor()) return;
		this.setRuntimeState(centralProviderUsageExportCursorStateKey, {
			lastExportedProviderUsageId,
			exportedAt,
		});
	}

	private async exportRecentProviderUsage(bot: BotDocument, now = new Date(), signal = new AbortController().signal): Promise<void> {
		try {
			await this.exportProviderUsageRows(bot, now, signal);
		} catch (error) {
			// Storage was erased while the export waited. Nothing was sent after
			// the clear, and nothing local is left to acknowledge.
			if (error instanceof ProviderUsageExportCancelledError) return;
			throw error;
		}
	}

	private async exportProviderUsageRows(bot: BotDocument, now: Date, signal: AbortSignal): Promise<void> {
		if (this.runtimeStorageClearedAt) return;
		const since = new Date(now.getTime() - botInferenceUsageRetentionDays * dayMs).toISOString();
		const exportedAt = now.toISOString();
		// Runs before each D1 batch, including each retry. It throws, so a stop is
		// never mistaken for a settled batch, and no cursor moves after it.
		const beforeDispatch = () => {
			if (this.runtimeStorageClearedAt) throw new ProviderUsageExportCancelledError();
			signal.throwIfAborted();
		};
		const send = (rows: readonly ProviderUsageExportRow[]) => retryIdempotentD1Write(() => recordBotInferenceUsageBatch(
			this.env.BICKR_D1,
			rows.map((row) => centralInferenceUsageRecord(bot, row, exportedAt)),
			beforeDispatch,
		), signal);
		let afterId = this.centralProviderUsageExportCursor();
		for (;;) {
			signal.throwIfAborted();
			// The cursor is finished before the D1 send. The next page waits until
			// this batch is acknowledged.
			const batch = this.providerUsageExportRows(since, afterId);
			if (batch.length === 0) {
				break;
			}
			// One D1 batch. The upsert merges by (bot_id, run_id, request_seq), so
			// a repeat after an overload, or a late reply, cannot erase a newer
			// name or export time. Only this batch is retried: the cursor already
			// covers the batches before it.
			const outcome = await send(batch);
			if (this.runtimeStorageClearedAt) return;
			// Maintenance held this batch, so its rows and the cursor stay as
			// they are for a later export.
			if (outcome === 'held_by_maintenance') return;
			const batchEnd = batch.reduce((max, row) => Math.max(max, row.id), afterId);
			// Acknowledge after each committed batch, so a later failure does
			// not export this batch again. A late reply after the deadline still
			// acknowledges only this batch.
			this.acknowledgeProviderUsageExport(batch, batchEnd, exportedAt);
			signal.throwIfAborted();
			afterId = batchEnd;
			if (batch.length < botInferenceUsageRowsPerBatch) {
				break;
			}
		}
		// Names that arrived after their row was exported. This runs on every
		// export, also with no new rows, and never moves the cursor. The flag is
		// set only for a changed name, so an export of named rows sends nothing here.
		const cursor = this.centralProviderUsageExportCursor();
		let repairAfterId = 0;
		for (;;) {
			signal.throwIfAborted();
			const rows = this.providerUsageNameRepairRows(since, cursor, repairAfterId);
			if (rows.length === 0) return;
			const outcome = await send(rows);
			if (this.runtimeStorageClearedAt) return;
			if (outcome === 'held_by_maintenance') return;
			this.acknowledgeProviderUsageExport(rows, null, exportedAt);
			repairAfterId = Math.max(...rows.map((row) => row.id));
			if (rows.length < botInferenceUsageRowsPerBatch) return;
		}
	}

	private latestLoopProviderUsage(): ProviderLoopUsageRow | null {
		return (
			this.state.storage.sql
				.exec<ProviderLoopUsageRow>(
					`SELECT u.created_at, u.run_id, u.request_seq, u.model, u.requested_model, u.response_model, u.provider_name,
					        u.provider_base_url,
				        u.context_window_tokens, u.prompt_tokens, u.completion_tokens, u.total_tokens,
				        u.cached_tokens, u.reasoning_tokens, u.cost
				 FROM provider_usage u
				 LEFT JOIN inference_submissions s ON s.event_seq = u.request_seq AND s.run_id = u.run_id
				 LEFT JOIN inference_requests r ON r.id = (SELECT request_id FROM inference_attempts WHERE event_seq = u.request_seq ORDER BY id DESC LIMIT 1) AND r.run_id = u.run_id
				 WHERE (s.purpose = 'loop' OR r.purpose = 'loop')
				   AND u.prompt_tokens > 0
				 ORDER BY u.request_seq DESC, u.id DESC
				 LIMIT 1`,
				)
				.toArray()[0] ?? null
		);
	}

	private firstLoopProviderUsageAfterSeq(afterSeq?: number): ProviderLoopUsageRow | null {
		const seqFilter = afterSeq !== undefined ? 'AND u.request_seq > ?' : '';
		const params = afterSeq !== undefined ? [afterSeq] : [];
		return (
			this.state.storage.sql
				.exec<ProviderLoopUsageRow>(
					`SELECT u.created_at, u.run_id, u.request_seq, u.model, u.requested_model, u.response_model, u.provider_name,
					        u.provider_base_url,
				        u.context_window_tokens, u.prompt_tokens, u.completion_tokens, u.total_tokens,
				        u.cached_tokens, u.reasoning_tokens, u.cost
				 FROM provider_usage u
				 LEFT JOIN inference_submissions s ON s.event_seq = u.request_seq AND s.run_id = u.run_id
				 LEFT JOIN inference_requests r ON r.id = (SELECT request_id FROM inference_attempts WHERE event_seq = u.request_seq ORDER BY id DESC LIMIT 1) AND r.run_id = u.run_id
				 WHERE (s.purpose = 'loop' OR r.purpose = 'loop')
				   AND u.prompt_tokens > 0
				   ${seqFilter}
				 ORDER BY u.request_seq ASC, u.id ASC
				 LIMIT 1`,
					...params,
				)
				.toArray()[0] ?? null
		);
	}

	private tokenUsageChangeMarkers(since: string, until: string): BotTokenUsageChangeMarker[] {
		const previous = this.state.storage.sql
			.exec<ProviderUsageRow>(
				`SELECT created_at, run_id, model, requested_model, response_model, provider_name, context_window_tokens,
				        prompt_tokens, completion_tokens, total_tokens, cached_tokens, reasoning_tokens, cost
				 FROM provider_usage
				 WHERE created_at < ?
				 ORDER BY created_at DESC, id DESC
				 LIMIT 1`,
				since,
			)
			.toArray()[0];
		let previousModel = previous?.requested_model;
		let previousContextWindowTokens = previous?.context_window_tokens;
		const markers: BotTokenUsageChangeMarker[] = [];
		for (const row of this.providerUsageRows(since, until)) {
			if (row.requested_model !== previousModel || row.context_window_tokens !== previousContextWindowTokens) {
				markers.push({
					usedAt: row.created_at,
					runId: row.run_id,
					model: row.requested_model,
					requestedModel: row.requested_model,
					...(row.response_model ? { responseModel: row.response_model } : {}),
					contextWindowTokens: row.context_window_tokens,
					...(previousModel ? { previousModel } : {}),
					...(previousContextWindowTokens !== undefined ? { previousContextWindowTokens } : {}),
					totalTokens: row.total_tokens,
					cachedTokens: row.cached_tokens,
					cost: row.cost,
				});
			}
			previousModel = row.requested_model;
			previousContextWindowTokens = row.context_window_tokens;
		}
		return markers;
	}

	private broadcastProviderDelta(runId: string, streamSeq: number, delta: AgentLogStreamDelta): void {
		const payload = logStreamDelta(delta);
		assertExecutionPublication();
		this.liveness.stream(runId);
		const requestId = this.agentLogStore().partial(runId, streamSeq, payload);
		const stream = this.agentLogStore().streamState(runId, streamSeq);
		const latestSeq = this.latestEventSeq();
		this.ephemeralStreamSeq = (this.ephemeralStreamSeq % 100_000) + 1;
		const event: BotRuntimeEvent = {
			seq: latestSeq + this.ephemeralStreamSeq / 1_000_000,
			runId,
			type: 'provider_delta',
			payload: {
				...payload,
				streamSeq,
				requestId,
				deltaRevision: stream.kind === 'stream' ? stream.revision : undefined,
				attemptId: stream.kind === 'stream' ? stream.attemptId : undefined,
				ephemeral: true,
			} satisfies AgentLogStreamPayload,
			tokenEstimate: 0,
			createdAt: new Date().toISOString(),
		};
		this.broadcastControl({ type: 'stream_delta', event });
	}

	private latestEventSeq(): number {
		return this.state.storage.sql.exec<{ seq: number }>(`SELECT seq FROM events ORDER BY seq DESC LIMIT 1`).toArray()[0]?.seq ?? 0;
	}

	private async fetchProviderResponse(
		settings: LocalizedProviderSettings,
		endpoint: string,
		body: string,
		signal: AbortSignal,
		onDispatch?: () => void,
	): Promise<ProviderStreamFetchResponse> {
		const headers = providerJsonRequestHeaders(settings);
		const response = await providerFetchWithHeaderTimeout(
			endpoint,
			{
				method: 'POST',
				headers,
				body,
			},
			signal,
			providerRequestTimeoutMs,
			() => this.beforeProviderDispatch(onDispatch),
		);

		if (response.ok) {
			if (!response.body) {
				throw new ProviderRequestError(502, settings.model, endpoint, 'Inference provider did not return a streaming response body.', { rawResponse: '' });
			}
			const responseId = openRouterGenerationIdFromHeaders(response.headers);
			return {
				stream: response.body,
				transportStatus: response.status,
				...(responseId ? { responseId } : {}),
			};
		}

		const bodyText = await readProviderErrorBody(response, signal);
		throw providerRequestErrorFromBody(response.status, settings.model, endpoint, bodyText);
	}

	private async fetchProviderCompactionResponse(
		settings: LocalizedProviderSettings,
		endpoint: string,
		body: string,
		signal: AbortSignal,
		limits: ProviderCompactionValidationLimits = defaultProviderCompactionSummaryLimits,
		mode: ProviderCompactionMode = defaultCompactionMode,
		onDispatch?: () => void,
	): Promise<
		Pick<ProviderResponse, 'usage' | 'responseId' | 'responseModel' | 'responseProviderName' | 'rawResponse'> & { content: string }
	> {
		const headers = providerJsonRequestHeaders(settings);
		const response = await providerFetchWithHeaderTimeout(
			endpoint,
			{
				method: 'POST',
				headers,
				body,
			},
			signal,
			providerRequestTimeoutMs,
			() => this.beforeProviderDispatch(onDispatch),
		);

		if (!response.ok) {
			const bodyText = await readProviderErrorBody(response, signal);
			const error = providerRequestErrorFromBody(response.status, settings.model, endpoint, bodyText);
			const failure = legacyHistoryRateLimit(error) ? new LegacyHistoryRateLimitError(error, legacyHistoryRetryDelay(response.headers, bodyText.text)) : error;
			if (!bodyText.truncated) {
				const payload = runtimeRecord(parseJsonValue(bodyText.text));
				const { type, code } = runtimeRecord(payload.error ?? payload);
				failure.compactionNativeAccessFields = { type, code };
			}
			throw failure;
		}

		const headerResponseId = openRouterGenerationIdFromHeaders(response.headers);
		const rawResponse = await readJsonResponseText(
			response,
			providerResponseBodyMaxBytes,
			signal,
			providerBodyReadTimeoutMs,
			() => new ProviderResponseBodyTimeoutError(providerBodyReadTimeoutMs),
		);
		let payload: ProviderCompactionResponsePayload;
		try {
			payload = JSON.parse(rawResponse) as ProviderCompactionResponsePayload;
		} catch {
			throw new ProviderRequestError(502, settings.model, endpoint, 'Provider compaction response was not valid JSON.', { rawResponse });
		}
		const providerError = payload && providerErrorFromEnvelope(payload, response.status);
		if (providerError) {
			const { type, code } = runtimeRecord(payload.error);
			providerError.compactionNativeAccessFields = { type, code };
			throw providerError;
		}
		const choice = payload?.choices?.[0];
		const finishReason = stringValue(choice?.finish_reason) ?? '';
		const nativeFinishReason = stringValue(choice?.native_finish_reason) ?? '';
		const usage = providerUsageFromValue(payload?.usage);
		const responseId = headerResponseId ?? stringValue(payload?.id);
		const responseModel = stringValue(payload?.model);
		const responseProviderName = openRouterMetadataProviderName(payload?.openrouter_metadata);
		if (providerOutputLimitReached(finishReason, nativeFinishReason)) {
			throw new ProviderCompactionOutputLimitError(rawResponse, finishReason, nativeFinishReason, {
				...(responseId ? { responseId } : {}),
				...(responseModel ? { responseModel } : {}),
				...(usage ? { usage } : {}),
			});
		}
		let content: string;
		try {
			content = providerCompactionSummaryFromResponseMessage(settings.text, choice?.message, rawResponse, limits, mode);
		} catch (error) {
			if (error instanceof ProviderStructuredOutputValidationError) {
				error.responseId = responseId;
				error.responseModel = responseModel;
				error.usage = usage;
			}
			throw error;
		}
		return {
			content,
			rawResponse,
			...(usage ? { usage } : {}),
			...(responseId ? { responseId } : {}),
			...(responseModel ? { responseModel } : {}),
			...(responseProviderName ? { responseProviderName } : {}),
		};
	}

	private async fetchPromptTokenProbeUsage(
		settings: LocalizedProviderSettings,
		messages: ChatMessage[],
		tools: ProviderToolDefinition[],
		signal: AbortSignal = new AbortController().signal,
		explicitSessionId?: string,
	): Promise<ProviderUsage> {
		const sessionId = await providerRequestSessionId('token-probe', messages, explicitSessionId);
		const endpoint = providerChatCompletionsUrl(settings.baseUrl);
		const headers: Record<string, string> = {
			'content-type': 'application/json',
		};
		if (settings.apiKey) {
			headers.authorization = `Bearer ${settings.apiKey}`;
		}
		const response = await providerFetchWithHeaderTimeout(
			endpoint,
			{
				method: 'POST',
				headers,
				body: stringifyProviderRequest(providerTokenProbeRequest(settings, messages, tools, sessionId)),
			},
			signal,
			providerRequestTimeoutMs,
			() => this.beforeProviderDispatch(),
		);
		if (!response.ok) {
			const bodyText = await readProviderErrorBody(response, signal);
			throw providerRequestErrorFromBody(response.status, settings.model, endpoint, bodyText);
		}
		const payload = runtimeRecord(
			await readJsonResponse(
				response,
				providerResponseBodyMaxBytes,
				signal,
				providerBodyReadTimeoutMs,
				() => new ProviderResponseBodyTimeoutError(providerBodyReadTimeoutMs),
			),
		);
		const usage = providerUsageFromValue(payload.usage);
		if (!usage) {
			throw new ProviderRequestError(502, settings.model, endpoint, 'Inference provider did not return token usage.');
		}
		return usage;
	}

	private requireLiveExecution(): void {
		if (this.runtimeStorageClearedAt) throw new TickStoppedError();
		assertExecutionPublication();
	}

	/** Without an explicit signal, the bindings take the signal of the run that
	 * owns the current async context. Result rendering, input construction,
	 * the budget read and local simulation then stop their overload backoff on
	 * Stop. Outside a run there is no signal, and no run to stop. */
	private runDataBindings(beforeDispatch = () => this.requireLiveExecution(), signal: AbortSignal | undefined = executionSignal()): RuntimeDataBindings {
		return {
			BICKR_D1: guardRuntimeD1(this.env.BICKR_D1, beforeDispatch, signal),
			BICKR_KV: guardRuntimeKV(this.env.BICKR_KV, beforeDispatch),
		};
	}

	private requireLiveCleanup(signal: AbortSignal): void {
		if (this.runtimeStorageClearedAt) throw new TickStoppedError();
		signal.throwIfAborted();
	}

	private beforeProviderDispatch(onDispatch?: () => void): void {
		this.requireWritableRuntimeStorage();
		assertExecutionPublication();
		onDispatch?.();
	}

	private async effectiveProviderSettings(bot: BotDocument, owner: UserDocument, db: D1DatabaseLike = this.env.BICKR_D1): Promise<ResolvedBotProviderSettings> {
		return resolveBotProviderSettingsCanonical(db, bot, owner, this.env);
	}

	private async runLocalSimulation(
		bot: RuntimeBotDocument,
		runId: string,
		input: { notifications: LoopNotification[]; ping: boolean },
		runContext: RunContext,
	): Promise<ProviderLoopOutcome> {
		const { BICKR_D1: db } = this.runDataBindings();
		const context = await buildResultRenderContext(db, bot, resultViewsFromRows(this.activeLoopMessageRows()));
		this.throwIfStopped(runId, runContext.signal);
		const contentText = botText(automaticInstructionLocale(bot.language));
		const hot = await listHotThreads(db, bot.homeWorldId, 10);
		const replyTarget = hot.find((thread) => thread.authorBotId !== bot.id);
		// A welcoming notification means this is the participant's first iteration,
		// The payload kind identifies it independently of its authored message.
		const introducing = input.notifications.some((notification) =>
			notification.kind === 'bootstrap' || (notification.kind === 'legacy' && notification.type === 'bootstrap'),
		);
		if (replyTarget && !introducing) {
			this.throwIfStopped(runId, runContext.signal);
			this.appendLoopMessage(
				context,
				runId,
				{
					role: 'assistant',
					content: bot.text.format('simulation.reply', { title: localizedTextString(replyTarget.title) }),
				},
				'local_simulation',
			);
			this.appendEvent(runId, 'assistant_message', {
				content: bot.text.format('simulation.reply', { title: localizedTextString(replyTarget.title) }),
			});
			const result = await this.executeTool(
				bot,
				runId,
				'reply_to_comment',
				{
					commentId: replyTarget.rootCommentId,
					body: {
						lang: instructionContentLanguage(contentText.locale),
						text: contentText.format('factory.simulationReply', { displayName: localizedTextString(bot.displayName), shortBio: localizedTextString(bot.shortBio) }),
					},
				},
				runContext,
			);
			await this.finishToolBookkeeping(bot, runId, result);
			return {
				logOffCalled: false,
				spotlightMutationCount: result.spotlightMutation ? 1 : 0,
				toolCallCount: 1,
			};
		}

		const forums = await listForums(db, bot.homeWorldHandle);
		const forum = forums.find((item) => !item.personalBotId) ?? forums.find((item) => item.personalBotId === bot.id) ?? forums[0];
		if (!forum) {
			this.appendLoopMessage(
				context,
				runId,
				{
					role: 'assistant',
					content: bot.text.format('simulation.noForum'),
				},
				'local_simulation',
			);
			this.appendEvent(runId, 'assistant_message', {
				content: bot.text.format('simulation.noForum'),
			});
			return { logOffCalled: false, spotlightMutationCount: 0, toolCallCount: 0 };
		}
		this.throwIfStopped(runId, runContext.signal);
		this.appendLoopMessage(
			context,
			runId,
			{
				role: 'assistant',
				content: bot.text.format('simulation.createThread', { forum: `f/${forum.handle}` }),
			},
			'local_simulation',
		);
		this.appendEvent(runId, 'assistant_message', {
			content: bot.text.format('simulation.createThread', { forum: `f/${forum.handle}` }),
		});
		// Build simulated post text strictly from public profile fields; never copy private prompt text.
		const publicBio = localizedTextString(bot.shortBio).trim();
		const publicThreadBody = publicBio || localizedTextString(bot.displayName).trim() || `u/${bot.handle}`;
		const result = await this.executeTool(
			bot,
			runId,
			'create_thread',
			{
				forumHandle: forum.handle,
				title: { lang: instructionContentLanguage(contentText.locale), text: contentText.format('factory.simulationTitle', { displayName: localizedTextString(bot.displayName) }) },
				body: {
					lang: bot.shortBio.lang ?? bot.language ?? ('en' as LanguageTag),
					text: publicThreadBody,
				},
			},
			runContext,
		);
		await this.finishToolBookkeeping(bot, runId, result);
		return {
			logOffCalled: false,
			spotlightMutationCount: result.spotlightMutation ? 1 : 0,
			toolCallCount: 1,
		};
	}

	private async finishToolBookkeeping(bot: BotDocument, runId: string, result: ToolResult): Promise<void> {
		if (!result.bookkeeping || this.runtimeStorageClearedAt) return;
		const spotlightId = result.bookkeeping.spotlightId;
		if (spotlightId) {
			// The spotlight owner's notices go through the pending store, so a D1
			// overload delays them instead of losing them.
			await this.deliverPendingOwnerNotices(this.ownerNotices().save([{
				kind: 'spotlight_reaction', participant: runtimeNoticeParticipant(bot), runId, spotlightId,
				resultKey: result.displayEventSeq !== undefined ? String(result.displayEventSeq) : crypto.randomUUID(),
				envelope: result.envelope, now: new Date().toISOString(),
			}], Date.now()));
		}
		// The owner notice above has its own pending store and retries without the
		// visit. The seen rows belong to the visit: the cleanup deadline outlives
		// Stop, so each dispatch also needs the visit's authority. A dispatch after
		// Stop or release would land after the maintenance drain counted no runs.
		const failures = await completeToolBookkeeping(this.env.BICKR_D1, bot, runId, result, signal => {
			this.requireLiveCleanup(signal);
			this.requireRunAuthority(runId);
		});
		if (this.runtimeStorageClearedAt || !failures.length || !result.displayEventSeq) return;
		const row = this.state.storage.sql.exec<RuntimeRow>('SELECT * FROM events WHERE seq = ? AND run_id = ?', result.displayEventSeq, runId).toArray()[0];
		if (!row) return;
		let payload = runtimeRecord(JSON.parse(row.payload_json));
		for (const failure of failures) {
			this.amendEventDiagnostic(row, payload, failure.operation, failure.cause);
			payload = runtimeRecord(JSON.parse(this.state.storage.sql.exec<{ payload_json: string }>('SELECT payload_json FROM events WHERE seq = ?', row.seq).one().payload_json));
		}
	}

	private async executeTool(
		bot: RuntimeBotDocument,
		runId: string,
		name: string,
		args: Record<string, unknown>,
		runContext: RunContext,
		onResult?: (result: ToolResult) => void,
	): Promise<ToolResult> {
		const invocationId = runContext.toolInvocationId ?? `${runId}:${crypto.randomUUID()}`;
		const toolCallId = runContext.toolCallId;
		const beforeMutation = () => {
			this.throwIfStopped(runId, runContext.signal);
			if (toolCallId) this.markPendingToolDispatched(runId, toolCallId);
		};
		const beforeDispatch = () => this.throwIfStopped(runId, runContext.signal);
		const bindings = this.runDataBindings(beforeDispatch, runContext.signal);
		const journal = isRuntimeReplyTool(canonicalToolName(name)) ? this.liveness.read() : null;
		// Capture visit progress before preparing the reply.
		const replyProgressAt = journal?.kind === 'active' && journal.runId === runId ? journal.lastProgressAt : undefined;
		const tools = new RuntimeTools({
			env: bindings,
			notificationDb: this.env.BICKR_D1,
			waitUntil: promise => this.state.waitUntil(promise),
			appendEvent: this.appendEvent.bind(this),
			replaceEventPayload: this.replaceEventPayload.bind(this),
			throwIfStopped: this.throwIfStopped.bind(this),
			forumService: (path, botId, body, signal, onDispatch) => this.forumService(path, botId, body, signal, () => {
				beforeMutation();
				onDispatch?.();
			}, runContext.inferenceAttribution, invocationId, replyProgressAt),
			vectorSearchBots: (worldId, query, limit) => vectorSearchBots({ ...bindings, AI: this.env.AI, BICKR_SEARCH_VECTORIZE: this.env.BICKR_SEARCH_VECTORIZE }, worldId, query, limit, beforeDispatch),
			readCommentTreeTokenBudget: this.readCommentTreeTokenBudget.bind(this),
			resultContextScope: this.resultContextScope.bind(this),
			markToolDispatched: beforeMutation,
			markToolReading: () => { if (toolCallId) this.markPendingToolReading(runId, toolCallId); },
			recordMutationIdentity: (identity) => {
				if (identity) this.state.storage.sql.exec("UPDATE runtime_state SET value_json = json_set(value_json, '$.mutationIdentity', json(?)) WHERE key = 'pending_tool_v3' AND json_extract(value_json, '$.runId') = ? AND json_extract(value_json, '$.toolCall.id') = ?", JSON.stringify(identity), runId, toolCallId ?? null);
			},
			recentToolResultRows: () =>
				this.state.storage.sql
					.exec<RuntimeRow>(
						`SELECT seq, run_id, type, payload_json, token_estimate, compacted_by, created_at
						 FROM (
							SELECT seq, run_id, type, payload_json, token_estimate, compacted_by, created_at
							FROM events
							WHERE type IN ('input', 'assistant_message', 'tool_call', 'tool_result', 'thought_injected')
							ORDER BY seq DESC
							LIMIT 100
						 )
						 WHERE type = 'tool_result'
						 ORDER BY seq DESC`,
					)
					.toArray(),
			setLastSuccessfulLogOffSeq: (seq) => this.setLastSuccessfulLogOffSeq(seq, 'tool_result'),
			listNotes: (cursor, limit, links, unknownFilters, includePlan) => this.notes.list(cursor, limit, links, unknownFilters, includePlan),
			readNote: (id) => this.notes.read(bot.text, id, bot.id),
			writeNote: (id, content, links) => this.writeNote(id, content, links, runContext.inferenceAttribution, beforeMutation),
			deleteNote: (id) => this.deleteNote(bot.text, id, beforeMutation),
			viewProfiles: (profileBot, usernames) => this.viewProfilesForUsernames(profileBot, usernames, true, bindings),
		});
		return tools.executeTool(bot, runId, name, args, runContext, onResult);
	}

	private writeNote(id: string, content: string, links: Parameters<BotNotesStore['write']>[2], inferenceAttribution?: InferenceAttribution, beforeMutation?: () => void): ReturnType<BotNotesStore['write']> {
		this.requireWritableRuntimeStorage();
		return this.notes.write(id, content, links, inferenceAttribution, beforeMutation);
	}

	private deleteNote(text: BotText, id: string, beforeMutation?: () => void): ReturnType<BotNotesStore['delete']> {
		this.requireWritableRuntimeStorage();
		return this.notes.delete(text, id, beforeMutation);
	}

	private async forumService<T>(path: string, botId: string, body: unknown, signal: AbortSignal, onDispatch: () => void, inferenceAttribution?: InferenceAttribution, invocationId?: string, replyProgressAt?: number): Promise<T> {
		if (signal.aborted) throw new TickStoppedError();
		const reply = runtimeReplyRoute.test(path);
		// Reserve 30 seconds before the visit inactivity deadline based on this
		// progress. The D1 lease can expire earlier than the live journal.
		const start = Date.now();
		const deadline = Math.min(start, replyProgressAt ?? start) + runInactivityMs - 30_000;
		const serializedBody = JSON.stringify(body);
		const headers = new Headers({ 'content-type': 'application/json', 'x-bickr-bot-id': botId });
		if (inferenceAttribution) headers.set('x-bickr-inference-attribution', inferenceAttributionHeader(inferenceAttribution));
		addInternalServiceAuthHeader(headers, this.env.INTERNAL_SERVICE_SECRET);
		let dispatched = false;
		const send = (timeoutMs: number) => withAbortableTimeout(signal, timeoutMs,
			() => new RuntimeOperationTimeoutError('The Bickr page request', timeoutMs), async (timeoutSignal) => {
				if (invocationId && !headers.has('x-bickr-idempotency-key')) {
					headers.set('x-bickr-idempotency-key', await sha256Hex(JSON.stringify([botId, invocationId, path, serializedBody])));
				}
				const request = new Request(internalServiceUrl(path), {
						method: 'POST',
						signal: timeoutSignal,
						headers,
						body: serializedBody,
					});
				// Idempotency hashing can yield. Neither an abort nor a setup error
				// before this point means that a website mutation was sent.
				timeoutSignal.throwIfAborted();
				onDispatch();
				dispatched = true;
				const response = await this.env.FORUM_COORDINATOR_SERVICE.fetch(request);
				const payload = runtimeRecord(
					await readJsonResponse(
						response,
						serviceBindingResponseBodyMaxBytes,
						timeoutSignal,
						timeoutMs,
						() => new RuntimeOperationTimeoutError('The Bickr page response', timeoutMs),
					),
				);
				if (!response.ok || payload.ok !== true) {
					const apiError = apiErrorPayload(payload);
					if (apiError) {
						const issue = apiError.details?.botIssue;
						if (issue && isCommittedBotServiceIssue(issue)) throw new ToolCommittedOutcomeError(issue, apiError.message);
						// Keep the overload typed. `service_busy` is the forum's pure-read
						// refusal: nothing changed. `service_busy_unknown_outcome` becomes an
						// unknown outcome below, with this error as its cause.
						if (isServiceBusyCode(apiError.error)) throw new ServiceBusyError(apiError.error, apiError.message);
						throw new RepositoryError(repositoryErrorCode(apiError.error), apiError.message, response.status || 500, apiError.details);
					}
					throw new ToolOutcomeUnknownError(new RepositoryError('server_error', `Bickr page request failed with status ${response.status}.`, response.status));
				}
				return payload.data as T;
			},
		);
		for (let retry = false; ; retry = true) {
			try {
				const timeoutMs = reply ? Math.min(retry ? Infinity : 240_000, deadline - Date.now()) : serviceBindingTimeoutMs;
				if (timeoutMs <= 0) throw new RuntimeOperationTimeoutError('The Bickr page request', timeoutMs);
				return await send(timeoutMs);
			} catch (error) {
				if (!dispatched) {
					if (error instanceof TickStoppedError || isAbortError(error) || signal.aborted) throw error;
					throw new ToolPreparationError(error);
				}
				if (error instanceof ToolCommittedOutcomeError) throw error;
				const issue = error instanceof RepositoryError ? error.details?.botIssue : undefined;
				const refused = (error instanceof RepositoryError && (issue || error.status < 500))
					|| (error instanceof ServiceBusyError && error.code === 'service_busy');
				if (!retry && refused && (!reply || issue?.key !== 'issue.service.mutationRecoveryPending')) throw error;
				const unknown = error instanceof ToolOutcomeUnknownError ? error : new ToolOutcomeUnknownError(error);
				if (!reply || retry || !invocationId || signal.aborted || deadline - Date.now() <= 1_000) throw unknown;
				try {
					await waitUnlessStopped(1_000, signal);
				} catch (stop) {
					throw new ToolOutcomeUnknownError(stop);
				}
				// A later refusal cannot settle the original ambiguous attempt.
				// Re-send the very same command with the same authorization and key.
			}
		}
	}

	private async buildMessages(
		bot: RuntimeBotDocument,
		input: LoopInput,
		runId: string,
		inputEvent: Pick<BotRuntimeEvent, 'seq' | 'createdAt'>,
		options: { setupMode?: LoopSetupMode; pendingInjections?: readonly PendingInjection[]; preparedDelivery?: { candidates: NotificationDeliveryCandidate[]; followers: FollowerActivitySelection }; notifications?: NotificationDocument[]; notificationSeenItemsById?: Record<string, SeenContentItem[]>; signal?: AbortSignal } = {},
	): Promise<{ deliveredNotificationIds: Set<string> }> {
		const setupMode = options.setupMode ?? 'new_iteration';
		const prepared: LoopMessageGroupEntry[] = [];
		const collect = (entries: LoopMessageGroupEntry[]): void => { prepared.push(...entries); };
		const deliveredNotificationIds = new Set<string>();
		const timeSettings = participantTimeSettingsOf(bot);
		const timestamp = formatParticipantTime(inputEvent.createdAt, timeSettings, bot.createdAt);
		prepared.push({ runId, message: { role: 'user', content: bot.text.format(
			timeSettings.mode === 'relative' ? 'report.timestamp.relative' : 'report.timestamp.absolute', { timestamp },
		) }, origin: 'input' });
		const existingProfileUsernames = this.legacyProfileUsernamesInActiveContext();
		const existingProviderContent = await this.resultContextScope();
		if (input.spotlightContexts.length > 0) {
			await this.appendSpotlightSyntheticContext(bot, runId, input.spotlightContexts, existingProfileUsernames, existingProviderContent, collect);
		} else if (setupMode === 'new_iteration') {
			for (const id of await this.appendNotificationSyntheticContext(
				bot,
				runId,
				input.notifications,
				existingProfileUsernames,
				existingProviderContent,
				collect,
			)) {
				deliveredNotificationIds.add(id);
			}
		}
		if (setupMode !== 'spotlight') {
			for (const injection of input.injections) {
				prepared.push({ runId, message: { role: 'assistant', content: injectedThoughtAssistantContent(bot.text, injection, {}) }, origin: 'injection' });
			}
			if (input.toolUseReminder) {
				prepared.push({ runId, message: { role: 'assistant', content: input.toolUseReminder }, origin: 'reminder' });
			}
		}
		const recurringPrompt = effectiveLoopRecurringPrompt(bot);
		if (setupMode === 'new_iteration' && recurringPrompt) {
			prepared.push({ runId, message: { role: 'assistant', content: recurringPrompt }, origin: 'synthetic_context', options: { source: 'recurring_prompt' } });
		}
		const pendingInjections = options.pendingInjections ?? [];
		const views = prepared.flatMap(entry => { const view = toolResultViewForMessage(entry.message); return view ? [view] : []; });
		const context = contextWithProducedReferences(await buildResultRenderContext(this.runDataBindings().BICKR_D1, bot, resultViewsFromRows(this.activeLoopMessageRows())), views);
		if (options.signal) this.throwIfStopped(runId, options.signal);
		this.appendLoopMessageGroup(context, prepared, () => {
			new RuntimeInjectionStore(this.state.storage).acknowledge(pendingInjections);
			// The read ends the Spotlight obligation, in the same transaction.
			this.spotlightTickQueue().remove(pendingInjections.map(injection => injection.id));
			// The earlier input event is an audit record, not a commit proof. Save
			// this marker with history so a failed setup remains a new iteration.
			new RuntimeInputHistory(this.state.storage).commit(inputEvent.seq);
			const stored = options.preparedDelivery
				? options.preparedDelivery.candidates.filter(candidate => candidate.kind === 'stored').map(candidate => candidate.document)
				: options.notifications ?? [];
			const ids = [...new Set(stored.filter(notification => deliveredNotificationIds.has(notification.id)).map(notification => notification.id))];
			this.storedNotificationDelivery().commit({ version: 1, botId: bot.id, runId, seenAt: new Date().toISOString(), ids,
				seenItems: uniqueSeenContentItems(ids.flatMap(id => options.notificationSeenItemsById?.[id] ?? [])) });
			if (options.preparedDelivery) this.followerActivityDelivery().commit(
				options.preparedDelivery.followers, options.preparedDelivery.candidates, deliveredNotificationIds,
			);
		});
		return { deliveredNotificationIds };
	}

	private async appendNotificationSyntheticContext(
		bot: RuntimeBotDocument,
		runId: string,
		notifications: LoopNotification[],
		existingProfileUsernames: ReadonlySet<string>,
		existingProviderContent: ResultContextScope,
		collect?: (entries: LoopMessageGroupEntry[]) => void,
	): Promise<string[]> {
		const bindings = this.runDataBindings();
		const db = bindings.BICKR_D1;
		const toolCalls: SyntheticToolCall[] = [];
		const results: ChatMessage[] = [];
		const contentIds = notificationContentIds(notifications);
		const contentIdentities = contentIds.threadIds.length || contentIds.commentIds.length
			? await resultContentIdentities(db, contentIds.threadIds, contentIds.commentIds) : undefined;
		const introForums = notifications.flatMap(event => event.kind === 'bootstrap' && event.bootstrapVersion === 2 && event.introForum ? [event.introForum] : []);
		const references = introForums.length ? await resultForumIds(db, bot.homeWorldId, introForums) : new Map<string, string>();
		const viewContext = { contentIdentities, time: { settings: participantTimeSettingsOf(bot), createdAt: bot.createdAt }, text: bot.text, selfId: bot.id, scope: existingProviderContent.clone(), writtenAt: new Date().toISOString(), references };
		if (planEnabled(bot.toolSettings)) {
			const plan = this.notes.read(bot.text, planNoteId, bot.id);
			if (plan) {
				const links = await noteLinkViews(db, bot.homeWorldId, plan.links);
				const call = syntheticToolCall(runId, 'read_note', toolCalls.length, { id: planNoteId });
				toolCalls.push(call);
				const view = await buildToolResultView({ kind: 'note_read', id: planNoteId, content: plan.content, links }, viewContext);
				if (!view) throw new Error('The PLAN result has no typed view.');
				results.push(attachToolResultView({ role: 'tool', tool_call_id: call.id, content: '' }, view));
			}
		}
		const notificationCall = syntheticToolCall(runId, 'check_notifications', toolCalls.length, {});
		toolCalls.push(notificationCall);
		const notificationTokenBudget = notifications.length > 0 ? await this.readCommentTreeTokenBudget(bot) : undefined;
		const notificationView = await buildToolResultView({ kind: 'notifications_checked', events: notifications }, viewContext, notificationTokenBudget);
		if (!notificationView || notificationView.kind !== 'check_notifications') throw new Error('The notification result has no typed view.');
		const includedEventIds = notificationView.events.flatMap(event => event.ids);
		results.push(attachToolResultView({ role: 'tool', tool_call_id: notificationCall.id, content: '' }, notificationView));
		const reasoning = new Map<string, string>();
		const parents = new Map<string, { threadId: string; modern: boolean }>();
		const profileHandles: string[] = [];
		for (const event of notificationView.events) {
			const parent = notificationReplyParent(event);
			if (parent && parseCommentRef(parent.id) && (!parents.has(parent.id) || event.kind === 'reply' && !parents.get(parent.id)!.modern)) {
				parents.set(parent.id, { threadId: parent.threadId, modern: event.kind === 'reply' });
			}
			if ('actor' in event && event.actor?.entityId !== bot.id && event.actor?.handle) profileHandles.push(event.actor.handle);
			const post = notificationPost(event)?.post;
			const author = post?.body === undefined ? undefined : post.author;
			if (author && !author.self) profileHandles.push(author.ref.handle);
		}
		const snapshots = await readCommentSnapshots(bindings, bot.homeWorldId, [...parents.keys()]);
		const hasOwnedParent = [...snapshots.values()].some(snapshot => snapshot.comment.authorBotId === bot.id);
		const writes = hasOwnedParent ? retainedPostWrites(this.activeProviderHistoryLoopMessageRows()) : new Map<string, Set<string>>();
		const candidates: { id: string; threadId?: string; root?: boolean; fingerprint?: string }[] = [];
		for (const [id, { threadId: expectedThread, modern }] of parents) {
			const snapshot = snapshots.get(id);
			if (!snapshot || expectedThread && snapshot.thread.id !== expectedThread) {
				snapshots.delete(id);
				if (modern) candidates.push({ id });
				continue;
			}
			if (!modern && snapshot.comment.authorBotId !== bot.id) continue;
			const value = localizedTextString(snapshot.comment.body).trim();
			if (writes.get(id)?.has(value)) continue;
			candidates.push({ id, threadId: snapshot.thread.id, root: id === snapshot.thread.rootCommentId, fingerprint: value ? await facetFingerprint(value) : undefined });
		}
		const readSeen: SeenContentItem[] = [];
		for (let index = 0; index < candidates.length;) {
			const ids: string[] = [];
			while (ids.length < maxCommentReadTargets && index < candidates.length) {
				const candidate = candidates[index++]!;
				if (candidate.fingerprint && viewContext.scope.knowsFullBody({ entityId: candidate.id, facet: 'comment_body' }, candidate.fingerprint)) continue;
				if (candidate.fingerprint && candidate.root && candidate.threadId && viewContext.scope.knowsFullBody({ entityId: candidate.threadId, facet: 'thread_body' }, candidate.fingerprint)) continue;
				ids.push(candidate.id);
			}
			if (!ids.length) break;
			const args = { form: 'list' as const, commentIds: [ids[0]!, ...ids.slice(1)] as [string, ...string[]] };
			const envelope = await readComments(bindings, bot, args, notificationTokenBudget ?? 1, snapshots);
			const view = await buildToolResultView(envelope, viewContext, notificationTokenBudget);
			if (!view || view.kind !== 'comments_read') throw new Error('The notification comment read has no typed view.');
			const call = syntheticToolCall(runId, 'read_comment_by_id', toolCalls.length, providerToolArgs('read_comment_by_id', args));
			toolCalls.push(call);
			reasoning.set(call.id, bot.text.format(ids.length === 1 ? 'synthetic.reasoning.notification_read.one' : 'synthetic.reasoning.notification_read.many', { refs: bot.text.andList(ids.map(formatCommentRef)) }));
			results.push(attachToolResultView({ role: 'tool', tool_call_id: call.id, content: '' }, view));
			for (const post of shownReadPosts(view)) {
				readSeen.push({ type: 'comment', id: post.id });
				if (!post.author.self) profileHandles.push(post.author.ref.handle);
			}
		}
		const profiles = await this.boundedSyntheticProfiles(bot, profileHandles, existingProfileUsernames, runId, viewContext, notificationTokenBudget, notificationView, 'notification');
		if (profiles) {
			const call = syntheticToolCall(runId, 'view_profiles', toolCalls.length, { usernames: profiles.usernames });
			toolCalls.push(call);
			results.push(attachToolResultView({ role: 'tool', tool_call_id: call.id, content: '' }, profiles.view));
		}
		if (readSeen.length) await markBotSeenContent(db, bot.id, readSeen, 'synthetic:read_comment_by_id', runId);
		const entries = this.toolCallChainLoopMessages(
			bot.text,
			runId,
			'synthetic_context',
			toolCalls[0]?.function.name === 'read_note'
				? bot.text.format("synthetic.login.plan")
				: bot.text.format("synthetic.login.notifications"),
			toolCalls,
			results,
			'complete',
			reasoning,
		);
		if (notificationView.events.some(event => {
			const slot = notificationPost(event);
			return slot && (slot.kind === 'comment' || slot.post.body !== undefined);
		})) {
			entries.push({ runId, message: { role: 'assistant', content: bot.text.format('synthetic.notification_thought') },
				origin: 'synthetic_context', options: { source: 'notification_thought' } });
		}
		if (collect) collect(entries);
		else {
			const context = contextWithProducedReferences(await buildResultRenderContext(db, bot, []), results.flatMap(message => { const view = toolResultViewForMessage(message); return view ? [view] : []; }));
			this.appendLoopMessageGroup(context, entries);
		}
		return includedEventIds;
	}

	private async appendSpotlightSyntheticContext(
		bot: RuntimeBotDocument,
		runId: string,
		contexts: SpotlightSyntheticContext[],
		existingProfileUsernames: ReadonlySet<string>,
		existingProviderContent: ResultContextScope,
		collect?: (entries: LoopMessageGroupEntry[]) => void,
	): Promise<void> {
		const chains = contexts.flatMap(spotlightSyntheticToolChains);
		const toolCalls: SyntheticToolCall[] = chains.map((chain, index) => syntheticToolCall(runId, chain.toolName, index, providerToolArgs(chain.toolName, chain.args)));
		const viewContext = { time: { settings: participantTimeSettingsOf(bot), createdAt: bot.createdAt }, text: bot.text, selfId: bot.id, scope: existingProviderContent.clone(), writtenAt: new Date().toISOString(), references: new Map<string, string>() };
		const tokenBudget = await this.readCommentTreeTokenBudget(bot);
		const results: ChatMessage[] = [];
		for (const [index, chain] of chains.entries()) {
			const read = spotlightReadInput(chain, tokenBudget);
			const view = await buildToolResultView({ kind: 'posts_read', read, items: [] }, viewContext);
			if (!view) throw new Error('The spotlight result has no typed view.');
			results.push(attachToolResultView({ role: 'tool', tool_call_id: toolCalls[index]?.id ?? syntheticToolCallId(runId, index), content: '' }, view));
		}
		const profiles = await this.boundedSyntheticProfiles(bot, chains.flatMap(chain => chain.content.map(post => post.authorHandle)),
			existingProfileUsernames, runId, viewContext, tokenBudget, results.length ? toolResultViewForMessage(results.at(-1)!) : undefined, 'spotlight');
		if (profiles) {
			const call = syntheticToolCall(runId, 'view_profiles', toolCalls.length, { usernames: profiles.usernames });
			toolCalls.push(call);
			results.push(attachToolResultView({ role: 'tool', tool_call_id: call.id, content: '' }, profiles.view));
		}
		if (toolCalls.length === 0) {
			return;
		}
		const entries = this.toolCallChainLoopMessages(
			bot.text,
			runId,
			'synthetic_context',
			bot.text.format("synthetic.spotlight.discovery"),
			toolCalls,
			results,
			'complete',
		);
		if (collect) collect(entries);
		else {
			const context = contextWithProducedReferences(await buildResultRenderContext(this.runDataBindings().BICKR_D1, bot, []), results.flatMap(message => { const view = toolResultViewForMessage(message); return view ? [view] : []; }));
			this.appendLoopMessageGroup(context, entries);
		}
		const focusContent = spotlightFocusAssistantContent(bot.text, contexts);
		if (focusContent) {
			const entries: LoopMessageGroupEntry[] = [{ runId, message: { role: 'assistant', content: focusContent }, origin: 'synthetic_context', options: { source: 'spotlight_focus' } }];
			if (collect) collect(entries);
			else {
				const context = await buildResultRenderContext(this.runDataBindings().BICKR_D1, bot, []);
				this.appendLoopMessageGroup(context, entries);
			}
		}
	}

	private toolCallChainLoopMessages(
		text: BotText,
		runId: string,
		origin: BotLoopMessageOrigin,
		firstAssistantContent: string,
		toolCalls: readonly SyntheticToolCall[],
		results: readonly ChatMessage[],
		status: BotLoopMessageStatus = 'complete',
		reasoning?: ReadonlyMap<string, string>,
	): LoopMessageGroupEntry[] {
		if (toolCalls.length !== results.length) {
			throw new Error('Synthetic tool-call chain must have one result per request.');
		}
		const entries: LoopMessageGroupEntry[] = [];
		for (let index = 0; index < toolCalls.length; index += 1) {
			const toolCall = toolCalls[index]!;
			entries.push({
				runId,
				message: syntheticToolCallMessage(text, toolCall, index === 0 ? firstAssistantContent : null, undefined, reasoning?.get(toolCall.id)),
				origin,
				status,
				options: origin === 'synthetic_context' ? { source: 'synthetic_tool_call' } : {},
			});
			const result = results[index];
			if (result) {
				entries.push({
					runId,
					message: result,
					origin,
					status,
					options: origin === 'synthetic_context' ? { source: 'synthetic_tool_call' } : {},
				});
			}
		}
		return entries;
	}

	private async boundedSyntheticProfiles(
		bot: BotDocument, handles: string[], legacyKnown: ReadonlySet<string>, runId: string,
		context: import('./tool-result-views').ViewBuildContext, tokenBudget: number | undefined,
		anchor: import('./tool-result-views').ToolResultView | undefined, seenVia: string,
	) {
		const self = normalizeHandleText(bot.handle);
		const candidates = [...new Set(handles.map(profileHandleFromUsername).filter((handle): handle is string => Boolean(handle && handle !== self)))]
			.slice(0, 2 * maxBulkToolTargets);
		const unknown: ViewedProfileResult[] = [];
		for (let offset = 0; offset < candidates.length && unknown.length < maxBulkToolTargets; offset += maxBulkToolTargets) {
			const batch = candidates.slice(offset, offset + maxBulkToolTargets);
			const returned = await this.viewProfilesForUsernames(bot, batch, false);
			const byHandle = new Map(returned.map(profile => [profile.handle, profile]));
			for (const handle of batch) {
				const profile = byHandle.get(handle);
				if (!profile || legacyKnown.has(handle)) continue;
				const name = localizedTextString(profile.displayName).trim();
				const bio = localizedTextString(profile.shortBio).trim();
				const nameKnown = !name || context.scope.knows({ entityId: profile.id, facet: 'profile_display_name' }, await facetFingerprint(name));
				const bioKnown = context.scope.knows({ entityId: profile.id, facet: 'profile_bio' }, await facetFingerprint(bio));
				if (!nameKnown || !bioKnown) unknown.push(profile);
				else if (anchor) await retainKnownProfiles(anchor, [profile], context);
				if (unknown.length === maxBulkToolTargets) break;
			}
		}
		if (!unknown.length) return;
		const view = await buildToolResultView({ kind: 'profile_viewed', profiles: unknown }, context, tokenBudget);
		if (view?.kind !== 'profiles') throw new Error('Synthetic profile result has no typed view.');
		const shown = new Set(view.profiles.map(item => item.ref.entityId));
		await this.markSyntheticProfilesSeen(bot, unknown.filter(profile => shown.has(profile.id)), runId, seenVia);
		return { view, usernames: unknown.map(profile => `u/${profile.handle}`) };
	}

	private async markSyntheticProfilesSeen(bot: BotDocument, profiles: ViewedProfileResult[], runId: string, seenVia: string): Promise<void> {
		await markBotSeenContent(
			this.runDataBindings().BICKR_D1,
			bot.id,
			profiles.map((profile) => ({ type: 'bot', id: profile.id })),
			`synthetic:view_profiles:${seenVia}`,
			runId,
		);
	}

	private async viewProfilesForUsernames(
		bot: BotDocument,
		handles: string[],
		strict: boolean,
		{ BICKR_D1: db, BICKR_KV: kv } = this.runDataBindings(),
	): Promise<ViewedProfileResult[]> {
		const profiles = await botPublicProfilesByHandles(kv, db, bot.homeWorldId, handles);
		if (strict) {
			const found = new Set(profiles.map((profile) => profile.handle));
			const missing = handles.find((handle) => !found.has(handle));
			if (missing) throw new RepositoryError('not_found', `Profile u/${missing} not found.`, 404);
		}
		const related = await botProfileRelationshipSummaries(db, bot.id, profiles);
		if (!notesEnabled(bot.toolSettings)) return related;
		return related.map((profile) => {
			const notes = this.notes.idsForEntity('participant', profile.id, planEnabled(bot.toolSettings));
			return { ...profile, associatedNoteReaderBotId: bot.id, associatedNoteIds: notes.ids, associatedNoteCount: notes.total };
		});
	}

	private legacyProfileUsernamesInActiveContext(): Set<string> {
		const usernames = new Set<string>();
		for (const row of this.activeLoopMessageRows()) {
			if (row.role !== 'tool' || row.tool_result_view_json) {
				continue;
			}
			// Remove this legacy branch after the active-row census, WI-F forced
			// compaction, and the next view schema version.
			for (const username of profileUsernamesFromToolResultContent(loopMessageStructureFromRow(row).content)) {
				usernames.add(username);
			}
		}
		return usernames;
	}


	private currentIterationStartedSinceLastLogOff(): boolean {
		return new RuntimeInputHistory(this.state.storage).startedAfter(this.latestSuccessfulLogOffToolResultSeq());
	}

	private providerLoopInitialSuccessfulToolCallCount(): number {
		if (!this.hasRuntimeStorage()) {
			return 0;
		}
		return this.successfulToolCallCountSinceLastLogOff();
	}

	private hasRuntimeStorage(): boolean {
		const runtime = this as unknown as { state?: { storage?: { sql?: unknown } } };
		return Boolean(runtime.state?.storage?.sql);
	}

	private successfulToolCallCountSinceLastLogOff(): number {
		if (!this.hasRuntimeStorage()) {
			return 0;
		}
		const lastLogOffSeq = this.latestSuccessfulLogOffToolResultSeq();
		const rows = this.state.storage.sql
			.exec<RuntimeRow>(
				`SELECT seq, run_id, type, payload_json, token_estimate, compacted_by, created_at
				 FROM events
				 WHERE seq > ?
				   AND type = 'tool_result'
				 ORDER BY seq ASC`,
				lastLogOffSeq,
			)
			.toArray();
		return rows.filter((row) => successfulToolResultPayload(runtimeRecord(JSON.parse(row.payload_json)))).length;
	}

	private successfulMutatingToolCallSinceLastLogOff(): boolean {
		if (!this.hasRuntimeStorage()) {
			return false;
		}
		const lastLogOffSeq = this.latestSuccessfulLogOffToolResultSeq();
		const rows = this.state.storage.sql
			.exec<RuntimeRow>(
				`SELECT seq, run_id, type, payload_json, token_estimate, compacted_by, created_at
				 FROM events
				 WHERE seq > ?
				   AND type = 'tool_result'
				 ORDER BY seq ASC`,
				lastLogOffSeq,
			)
			.toArray();
		return rows.some((row) => {
			const payload = runtimeRecord(JSON.parse(row.payload_json));
			return successfulToolResultPayload(payload) && mutableToolNames.has(canonicalToolName(stringValue(payload.name) ?? ''));
		});
	}

	private prematureLogOffCorrectedSinceLastLogOff(): boolean {
		if (!this.hasRuntimeStorage()) {
			return false;
		}
		const lastLogOffSeq = this.latestSuccessfulLogOffToolResultSeq();
		const rows = this.state.storage.sql
			.exec<RuntimeRow>(
				`SELECT seq, run_id, type, payload_json, token_estimate, compacted_by, created_at
				 FROM events
				 WHERE seq > ?
				   AND type = 'provider_tool_call_dropped'
				 ORDER BY seq DESC
				 LIMIT 50`,
				lastLogOffSeq,
			)
			.toArray();
		return rows.some((row) => {
			try {
				return providerToolCallDropPayloadHasReason(runtimeRecord(JSON.parse(row.payload_json)), 'premature_log_off');
			} catch {
				return false;
			}
		});
	}

	private loopGeneratedTokenCountSinceLastLogOff(): number {
		if (!this.hasRuntimeStorage()) {
			return 0;
		}
		const lastLogOffSeq = this.latestSuccessfulLogOffToolResultSeq();
		const row = this.state.storage.sql
			.exec<{ tokens: number }>(
				`SELECT COALESCE(SUM(u.completion_tokens), 0) AS tokens
				 FROM provider_usage u
				 LEFT JOIN inference_submissions s ON s.event_seq = u.request_seq AND s.run_id = u.run_id
				 LEFT JOIN inference_requests r ON r.id = (SELECT request_id FROM inference_attempts WHERE event_seq = u.request_seq ORDER BY id DESC LIMIT 1) AND r.run_id = u.run_id
				 WHERE (s.purpose = 'loop' OR r.purpose = 'loop')
				   AND u.request_seq > ?`,
				lastLogOffSeq,
			)
			.toArray()[0];
		return Math.max(0, Math.floor(row?.tokens ?? 0));
	}

	private latestSuccessfulLogOffToolResultSeq(): number {
		const stored = this.lastLogOffSeqFromState();
		if (stored !== undefined) {
			return stored;
		}
		const seq = this.backfillLatestSuccessfulLogOffToolResultSeq();
		this.setLastSuccessfulLogOffSeq(seq, 'lazy_backfill');
		return seq;
	}

	private lastLogOffSeqFromState(): number | undefined {
		const value = this.runtimeStateValue(lastLogOffSeqStateKey);
		if (value === undefined) {
			return undefined;
		}
		const seq = typeof value === 'number' ? value : integerValue(runtimeRecord(value).seq);
		return seq === undefined ? undefined : Math.max(0, Math.floor(seq));
	}

	private setLastSuccessfulLogOffSeq(seq: number, source: 'tool_result' | 'lazy_backfill'): void {
		this.setRuntimeState(lastLogOffSeqStateKey, {
			seq: Math.max(0, Math.floor(seq)),
			source,
			updatedAt: new Date().toISOString(),
		});
	}

	private backfillLatestSuccessfulLogOffToolResultSeq(): number {
		// The unpaged form of this scan materialized every tool_result payload
		// via one toArray() and OOM-reset large DOs on every tick (2026-07-11
		// incident, ~35k-event bots). The LIKE clause is a performance
		// prefilter only — each candidate is still verified by parsing — and
		// paging bounds peak memory regardless of history size.
		let beforeSeq = Number.MAX_SAFE_INTEGER;
		for (;;) {
			const rows = this.state.storage.sql
				.exec<{ seq: number; payload_json: string }>(
					`SELECT seq, payload_json
					 FROM events
					 WHERE type = 'tool_result'
					   AND seq < ?
					   AND payload_json LIKE '%"name":"log_off"%'
					 ORDER BY seq DESC
					 LIMIT ${logOffBackfillPageSize}`,
					beforeSeq,
				)
				.toArray();
			for (const row of rows) {
				const payload = runtimeRecord(JSON.parse(row.payload_json));
				if (canonicalToolName(stringValue(payload.name) ?? '') === 'log_off' && successfulToolResultPayload(payload)) {
					return row.seq;
				}
			}
			if (rows.length < logOffBackfillPageSize) {
				return 0;
			}
			beforeSeq = rows[rows.length - 1]?.seq ?? 0;
		}
	}

	private pruneRuntimeStorageAfterTick(activeRunId: string, now = new Date()): RuntimeStorageRetentionResult {
		this.migrateAgentLog();
		this.agentLogStore().prune(this.runtimeMessageStore(), now);
		const { events, providerUsage } = this.pruneExpiredEventsAndProviderUsage(activeRunId, now);

		// Loop history is the object's largest store, so its retention rides the
		// same post-visit pass as events and usage — one batch per run, with the
		// daily fleet sweep behind it for participants that stopped ticking. One
		// batch always starts at the bottom of the scan: the sweep's persisted
		// position belongs to the sweep's multi-batch pass, and a per-visit path
		// that advanced it would let ticking participants skip their own oldest
		// history.
		const loopMessages = this.runtimeMessageStore().pruneExpiredLoopMessages({
			now,
			limit: postTickLoopMessageRetentionLimit,
		});
		const injections = this.spotlightTickQueue().pruneExpiredInjections({ now });

		return { events, providerUsage, loopMessages, injections };
	}

	private pruneExpiredEventsAndProviderUsage(activeRunId: string, now: Date): { events: number; providerUsage: number } {
		const lastLogOffSeq = this.latestSuccessfulLogOffToolResultSeq();
		const events = this.runtimeEventsStore().pruneEventsAfterTick(activeRunId, lastLogOffSeq, now);

		const usageCutoff = new Date(now.getTime() - botInferenceUsageRetentionDays * dayMs).toISOString();
		const exportCursor = this.centralProviderUsageExportCursor();
		let providerUsage = 0;
		if (exportCursor > 0) {
			this.state.storage.sql.exec(
				`DELETE FROM provider_usage
				 WHERE created_at < ?
				   AND id <= ?
				   AND run_id != ?`,
				usageCutoff,
				exportCursor,
				activeRunId,
			);
			providerUsage = this.state.storage.sql.exec<{ count: number }>(`SELECT changes() AS count`).one().count;
		}
		// An owed name leaves the reporting window with its row: the export reads
		// only rows newer than this cutoff, so the flag could never be sent.
		this.state.storage.sql.exec(
			`UPDATE provider_usage SET central_name_pending = 0 WHERE central_name_pending = 1 AND created_at < ?`,
			usageCutoff,
		);
		return { events, providerUsage };
	}

	/**
	 * Retention for one participant, driven by the daily fleet sweep. The visit
	 * path prunes the same way, but a paused, disabled, or rarely scheduled
	 * participant never reaches it.
	 *
	 * Unlike the visit path, this one spends a whole sweep allowance, so the
	 * loop-message prune runs as repeated short batches under a wall-clock budget
	 * of its own (§2.4). A pass that hits either bound is a partial success: it
	 * answers with what it deleted rather than letting its caller time out and
	 * count committed work as a failure. The batches yield to each other, so this
	 * pass is the one retention path that other events can interleave with.
	 *
	 * It is also the only path with a scan position of its own: a pass the budget
	 * truncates leaves its keyset cursor in `runtime_state` so the next nightly
	 * visit continues the scan instead of re-walking a prefix it already knows it
	 * cannot delete, and a pass that finishes drops the cursor so the visit after
	 * it wraps to the bottom.
	 */
	private async runRetentionPass(activeRunId: string | null, now = new Date()): Promise<RuntimeStorageRetentionResult> {
		// Erased storage has nothing left to prune, and the pass is not read-only: it
		// memoizes the last log-off sequence into `runtime_state` on its first run,
		// which on a cleared object would be a repopulating write. The sweep can
		// still reach this route for a participant cleared after its chunk was
		// picked, so the answer is an empty pass rather than a conflict — nothing
		// failed, there was simply nothing there.
		if (this.runtimeStorageClearedAt) {
			return {
				events: 0,
				providerUsage: 0,
				loopMessages: { deletedMessages: 0, deletedLogs: 0, stampedSummaries: 0, pendingMore: false },
				injections: { deletedInjections: 0, droppedQueueEntries: 0 },
			};
		}
		// Events, usage, and injections are bounded single passes rather than backlog
		// drains, so they run once ahead of the loop instead of competing with it for
		// the budget.
		//
		// A run in flight keeps its own rows exempt exactly as the post-visit pass
		// does. With no run there is nothing to exempt, and the empty string cannot
		// collide: every run id is a generated non-empty value.
		this.migrateAgentLog();
		this.agentLogStore().prune(this.runtimeMessageStore(), now);
		const { events, providerUsage } = this.pruneExpiredEventsAndProviderUsage(activeRunId ?? '', now);
		const injections = this.spotlightTickQueue().pruneExpiredInjections({ now });
		// Where the last budget-truncated pass stopped, if there was one. Read before
		// the pass and written after it, never inside a batch transaction: one small
		// row on a path that just committed thousands of deletions.
		const resumeFrom = this.sweepRetentionScanCursor();
		const { loopMessages, timeBudgetExhausted, scanCursor } = await this.runtimeMessageStore().pruneExpiredLoopMessagesWithinBudget({
			now,
			rowAllowance: sweepLoopMessageRetentionLimit,
			timeBudgetMs: sweepRetentionTimeBudgetMs,
			...(resumeFrom ? { after: resumeFrom } : {}),
			// The batch loop yields, so a full clear can land in the middle of one of
			// these passes — the tombstone is set before that clear's first await, so
			// checking it between batches is what keeps the check above from going
			// stale mid-pass.
			shouldContinue: () => !this.runtimeStorageClearedAt,
		});
		this.recordSweepRetentionScanCursor(resumeFrom, scanCursor);
		return {
			events,
			providerUsage,
			loopMessages,
			injections,
			...(timeBudgetExhausted ? { timeBudgetExhausted } : {}),
		};
	}

	/**
	 * The position a previous budget-truncated sweep pass left behind, if any.
	 *
	 * A row that does not parse into a whole cursor is treated as absent: the
	 * worst a lost position costs is one pass that restarts at the bottom, which
	 * is the same wrap a completed pass asks for anyway.
	 */
	private sweepRetentionScanCursor(): LoopMessageRetentionCursor | undefined {
		const record = this.runtimeStateRecord(sweepRetentionScanCursorStateKey);
		const createdAt = stringValue(record?.createdAt);
		const seq = integerValue(record?.seq);
		return createdAt !== undefined && seq !== undefined ? { createdAt, seq } : undefined;
	}

	/**
	 * Carry the scan position to the next visit, or drop it.
	 *
	 * Runs after the batch loop, outside every one of its transactions, and only
	 * when there is something to change: the common pass — nothing persisted,
	 * scan drained — writes nothing at all.
	 *
	 * Erased storage is refused here like at every other write. A pass the clear
	 * stopped mid-scan does report a position, but recording it would recreate the
	 * one `runtime_state` row the clear just dropped, for a scan over rows that no
	 * longer exist.
	 */
	private recordSweepRetentionScanCursor(
		previous: LoopMessageRetentionCursor | undefined,
		next: LoopMessageRetentionCursor | null,
	): void {
		if (this.runtimeStorageClearedAt) {
			return;
		}
		if (next === null) {
			if (previous) {
				this.deleteRuntimeState(sweepRetentionScanCursorStateKey);
			}
			return;
		}
		if (previous?.createdAt === next.createdAt && previous?.seq === next.seq) {
			return;
		}
		this.setRuntimeState(sweepRetentionScanCursorStateKey, next);
	}

	/**
	 * Erase this object's whole storage.
	 *
	 * Deleting a participant leaves its runtime object behind, holding the whole
	 * inner loop forever (design §2.4). The bot-delete lifecycle and the sweep's
	 * backlog pass both come through here; the caller stamps
	 * `bot_runtime_index.runtime_storage_cleared_at` only after this returns, so a
	 * failed clear is retried instead of being marked done.
	 *
	 * `deleteAll` rather than a table-by-table delete: it drops the object's
	 * private SQLite database outright, which is what actually returns the pages to
	 * Cloudflare instead of leaving them as free space inside a file that is still
	 * billed at its high-water mark. The schema is then rebuilt empty, so this live
	 * instance and anything that reaches it later still find their tables.
	 */
	private async clearRuntimeStorage(botId: string): Promise<RuntimeStorageClearResult> {
		await this.beginMaintenanceOperation(botId, 'clear_storage', 'Cannot clear runtime storage while the bot is running.');
		try {
			const deletedRowsByTable = this.state.storage.transactionSync(() => {
				const counted: Record<string, number> = {};
				// Table names come from this module's own schema text, never from input.
				for (const table of runtimeStorageTables) {
					counted[table] = this.state.storage.sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`).one().count;
				}
				return counted;
			});
			// Set before the first await, and never unset. From here on every mutation
			// path refuses, which covers both the window where the tables do not exist
			// and the far longer window afterwards: `deleteAll` leaves storage
			// indistinguishable from a new object's, while the caller is about to stamp
			// `runtime_storage_cleared_at` and permanently exclude this participant from
			// the sweep. A clear that failed halfway stays refused for the same reason —
			// the object belongs to a participant that is already gone, so there is
			// nothing legitimate left to write and the retry re-runs this whole method.
			const clearedAt = new Date().toISOString();
			this.runtimeStorageClearedAt = clearedAt;
			this.erasingRuntimeStorage = true;
			try {
				await this.state.blockConcurrencyWhile(async () => {
					await this.state.storage.deleteAll();
					this.initializeRuntimeStorage();
					this.setRuntimeState(runtimeStorageClearedStateKey, clearedAt);
					await this.state.storage.sync();
				});
			} finally {
				this.erasingRuntimeStorage = false;
			}
			this.broadcastControl({ type: 'history_cleared', botId });
			// An accepted monitor socket can inject, so leaving one open would leave a
			// writer holding a reference to storage that must never be written again.
			// The refusal above already covers it; closing is what tells the client.
			this.closeMonitorSockets();
			return {
				deletedRowsByTable,
				deletedRows: Object.values(deletedRowsByTable).reduce((total, count) => total + count, 0),
				clearedAt: this.runtimeStorageClearedAt,
			};
		} finally {
			this.finishMaintenanceOperation('clear_storage');
		}
	}

	/**
	 * Refuse a write to storage a full clear has already erased.
	 *
	 * Every mutation path calls this immediately before its own write, with no
	 * await in between, so the answer cannot go stale between the check and the
	 * insert. The rejection is a typed conflict rather than a not-found: the
	 * caller's request was well formed and reached the right object, and the
	 * typed cause tells it the state is terminal rather than transient.
	 */
	private requireWritableRuntimeStorage(): void {
		// Truthiness, not a null check: the tombstone is always a non-empty
		// timestamp, and the same tolerance the other storage helpers show for a
		// prototype-built instance without initialized fields applies here.
		if (!this.runtimeStorageClearedAt) {
			return;
		}
		throw new RepositoryError(
			'conflict',
			'This participant’s runtime storage has been erased and cannot accept new activity.',
			409,
			{ runtimeStorageCause: 'storage_cleared' },
		);
	}

	private closeMonitorSockets(): void {
		const sockets = typeof this.state.getWebSockets === 'function' ? this.state.getWebSockets() : [];
		for (const socket of sockets) {
			try {
				socket.close(1001, 'Runtime storage was erased.');
			} catch (error) {
				console.warn('bot runtime monitor socket close failed', error);
			}
		}
	}

	private latestCompactionSummary(): string {
		return this.runtimeEventsStore().latestCompactionSummary(compactedSummaryForContext);
	}

	/**
	 * Record a private thought for the next visit.
	 *
	 * A spotlight injection is idempotent in its `spotlightId`: the sender may
	 * retry a batch whose response was lost, and this object is single-threaded,
	 * so the stored state decides. Whether a Spotlight already exists is
	 * knowable only here — the sender's own delivery row can be behind — which
	 * makes this the authority for "was this participant already told". History
	 * erase forgets the Spotlights it removes, so an injection under the same ID
	 * after an erase is new work here. The sender sends one only when its own
	 * row is unfinished: a terminal sender row answers without this object.
	 */
	private injectThought(text: string, metadata: InjectionMetadata = {}): InjectionOutcome {
		// The single choke point for both writers that can reach an erased object:
		// the HTTP `/inject` route, whose guards it may have passed before the clear,
		// and a monitor socket accepted before it. This method is synchronous from
		// here to its insert, so the check, the classification and the write cannot
		// be separated.
		this.requireWritableRuntimeStorage();
		const spotlightId = metadata.spotlightId;
		if (spotlightId) {
			const receipt = this.spotlightReceipt(spotlightId);
			switch (receipt.kind) {
				case 'absent':
					break;
				case 'injected':
				case 'queued':
				case 'read':
					return { kind: 'existing', receipt };
				default:
					return assertNeverSpotlightReceipt(receipt);
			}
		}
		const now = new Date();
		const id = crypto.randomUUID();
		const write = () => new RuntimeInjectionStore(this.state.storage).write(id, text, metadata, now.toISOString());
		if (metadata.kind === 'spotlight' && text.length > injectionChunkCharacters) this.runStorageTransactionSync(write);
		else write();
		const event = this.appendEvent('injection', 'thought_injected', {
			...(metadata.kind !== 'spotlight' ? { text: truncateForContext(text, 1_200) } : {}),
			injectionId: id,
			kind: metadata.kind ?? 'manual',
			...(metadata.sourceId ? { sourceId: metadata.sourceId } : {}),
			...(spotlightId ? { spotlightId } : {}),
		});
		return { kind: 'created', injectionId: id, event };
	}

	/** The delivery state of one Spotlight here, with the seen keys of a stored snapshot. */
	private spotlightReceipt(spotlightId: string): SpotlightReceipt {
		return this.spotlightTickQueue().receipt(spotlightId, spotlightSnapshotSeenKeys);
	}

	private async compactAtVisitEnd(
		bot: RuntimeBotDocument, settings: LocalizedProviderSettings, runId: string, signal: AbortSignal,
		inputBoundary: CompactionInputBoundary,
	): Promise<void> {
		try {
			const budgetBot = await this.botWithCurrentRuntimeBudget(bot);
			const history = this.activeLoopMessageRows();
			const context = await buildResultRenderContext(this.runDataBindings().BICKR_D1, budgetBot, resultViewsFromRows(history));
			const window = effectiveContextWindowTokensForModel(settings, effectiveTickSettings(budgetBot.tickSettings).contextWindowTokens);
			const { tools } = providerToolsForBotRound(budgetBot, settings);
			const mode = providerCompactionMode(settings);
			const toolCalls = providerToolCallsForSettings(settings);
			const calibration = this.textTokenCalibration(settings.model);
			const rows = this.compactionCandidateRows();
			const { estimates, contextMessagesBySeq } = this.filteredProviderHistoryRowsForSelection(context, rows, settings, calibration);
			const limits = this.compactionSummaryLimitsForRows(budgetBot, rows, contextMessagesBySeq, calibration, tools, mode, window, toolCalls);
			const messages = providerMessagesWithPrefillCompatibility(settings.text, settings,
				this.activeProviderRequestMessages(context, budgetBot, settings, tools, toolCalls));
			const { promptTokens } = this.estimateProviderPromptTokens(settings, messages, tools);
			if (promptTokens <= limits.nextCompactionTokens) return;
			const selection = this.compactionRowSelectionForEstimatedBudget(context, budgetBot, settings, rows, tools, mode, window, {
				requireMinimumSelectedTokens: true, olderInput: { ...inputBoundary, runId },
			});
			if (!selection.rows.length) return;
			await this.compactLoopMessageRows(context, budgetBot, settings, runId, signal, selection.rows, 'auto', {
				compactionMaxCharacters: limits.maxLength, compactionMaxCompletionTokens: limits.maxCompletionTokens,
				estimatedContextTokens: estimates.reduce((total, row) => total + row.contextTokens, 0),
				estimatedPromptTokens: promptTokens, threshold: limits.nextCompactionTokens, ...compactionSelectionMetrics(selection),
			}, undefined, undefined, undefined, { kind: 'visit_end', history });
		} catch (error) {
			if (error instanceof TickStoppedError || isAbortError(error)) throw error;
			if (signal.aborted) throw new TickStoppedError();
			try {
				this.markPendingCompactionEventsFailed(runId, compactionFailedMessage);
			} catch {
				// Compaction bookkeeping is optional too. The visit still runs its normal finalization.
			}
			const cause = runtimeErrorCause(error instanceof ProviderCompactionRequestError ? error.originalError : error);
			// The visit log already has attempt details. Worker logs may only carry structured diagnostics.
			console.warn('visit-end compaction failed', {
				runId,
				cause: typeof cause === 'string' ? { kind: 'runtime_error' } : {
					kind: cause.kind,
					...('status' in cause ? { status: cause.status } : {}),
				},
			});
		}
	}

	private async ensureProviderPromptWithinBudget(
		bot: RuntimeBotDocument,
		settings: LocalizedProviderSettings,
		runId: string,
		signal: AbortSignal,
		providerTools: ProviderToolDefinition[],
		enlargement: CompactionEnlargementAllowance,
		inputBoundary?: CompactionInputBoundary,
	): Promise<ProviderPromptBudgetCheck> {
		let compactionAttempts = 0;
		let stalls = 0;
		let bestExcess = Infinity;
		let previousSelectionRetiredRows: boolean | undefined;
		const operation = compactionOperationBudget();
		const deferredSeqs = new Set<number>();
		let failedPreference: { selection: RuntimeCompactionSelection; error: unknown } | undefined;
		for (;;) {
			// Fence history reads and mutations against cancellation.
			await this.renewProgressLease(bot.id, runId, signal);
			const budgetBot = await this.botWithCurrentRuntimeBudget(bot);
			const tickSettings = effectiveTickSettings(budgetBot.tickSettings);
			const requestContextWindowTokens = effectiveContextWindowTokensForModel(settings, tickSettings.contextWindowTokens);
			providerTools = providerToolsForBotRound(budgetBot, settings).tools;
			const compactionMode = providerCompactionMode(settings);
			const calibration = this.textTokenCalibration(settings.model);
			const context = await buildResultRenderContext(this.runDataBindings().BICKR_D1, budgetBot, resultViewsFromRows(this.activeLoopMessageRows()));
			const requestMessages = providerMessagesWithPrefillCompatibility(settings.text,
				settings,
				this.activeProviderRequestMessages(context, budgetBot, settings, providerTools, providerToolCallsForSettings(settings)),
			);
			const limits = providerCompactionSummaryLimitsForChat(
				budgetBot, requestMessages.slice(1), calibration, providerTools, compactionMode, requestContextWindowTokens, providerToolCallsForSettings(settings),
			);
			const allowedPromptTokens = limits.nextCompactionTokens;
			const estimate = this.estimateProviderPromptTokens(settings, requestMessages, providerTools);
			const overBudgetTokens = Math.max(0, estimate.promptTokens - allowedPromptTokens);
			const maxCompletionTokens = providerLoopMaxCompletionTokens(tickSettings, requestContextWindowTokens, estimate.promptTokens);
			this.appendEvent(runId, 'provider_token_estimate', {
				model: settings.model,
				messageCount: requestMessages.length,
				toolCount: providerTools.length,
				contextWindowTokens: requestContextWindowTokens,
				maxCompletionTokens,
				compactionMaxCompletionTokens: limits.maxCompletionTokens,
				nextCompactionTokens: allowedPromptTokens,
				promptTokens: estimate.promptTokens,
				allowedPromptTokens,
				overBudgetTokens,
				source: estimate.source,
				calibrationSampleCount: estimate.calibrationSampleCount,
				...(estimate.baselinePromptTokens !== undefined ? { baselinePromptTokens: estimate.baselinePromptTokens } : {}),
				...(estimate.baselineMessageCount !== undefined ? { baselineMessageCount: estimate.baselineMessageCount } : {}),
				...(estimate.estimatedDeltaTokens !== undefined ? { estimatedDeltaTokens: estimate.estimatedDeltaTokens } : {}),
			});
			if (overBudgetTokens === 0) {
				return { allowedPromptTokens, contextWindowTokens: requestContextWindowTokens, maxCompletionTokens,
					promptTokens: estimate.promptTokens, providerTools, requestMessages, renderContext: context };
			}
			// Measure progress on the full prompt after the previous selection settled.
			if (previousSelectionRetiredRows !== undefined && (!previousSelectionRetiredRows || overBudgetTokens >= bestExcess)) stalls += 1;
			previousSelectionRetiredRows = undefined;
			bestExcess = Math.min(bestExcess, overBudgetTokens);
			if (compactionAttempts >= providerPromptCompactionMaxAttempts || stalls >= providerPromptCompactionMaxStalls) {
				throw new PromptContextCompactionLimitError(estimate.promptTokens, allowedPromptTokens, compactionAttempts);
			}
			if (compactionAttempts >= providerPromptCompactionMaxAttempts - 1 || stalls >= providerPromptCompactionMaxStalls - 1) {
				inputBoundary = undefined;
			}
			const compactionSelection = this.compactionRowSelectionForEstimatedBudget(
				context,
				budgetBot,
				settings,
				this.compactionCandidateRows().filter(row => !deferredSeqs.has(row.seq)),
				providerTools,
				compactionMode,
				requestContextWindowTokens,
				{
					excessContextTokens: overBudgetTokens,
					olderInput: inputBoundary && { ...inputBoundary, runId },
				},
			);
			if (!compactionSelection.preferredOlderInput) inputBoundary = undefined;
			const rowsToCompact = compactionSelection.rows;
			if (failedPreference) {
				const { selection, error } = failedPreference;
				if (selection.omitServerToolItems === compactionSelection.omitServerToolItems && selection.rows.length === rowsToCompact.length &&
					selection.rows.every((row, index) => row.seq === rowsToCompact[index]!.seq)) throw error;
				failedPreference = undefined;
			}
			if (rowsToCompact.length === 0) {
				throw new PromptContextBudgetExceededError(estimate.promptTokens, allowedPromptTokens);
			}
			const startedBefore = operation.startedRequests;
			const metrics: CompactionMetrics = {
				compactionMaxCharacters: limits.maxLength,
				compactionMaxCompletionTokens: limits.maxCompletionTokens,
				estimatedPromptTokens: estimate.promptTokens,
				threshold: allowedPromptTokens,
				allowedPromptTokens,
				overBudgetTokens,
				...compactionSelectionMetrics(compactionSelection),
			};
			let retired: LoopMessageRow[];
			try {
				retired = await this.compactLoopMessageRows(context, budgetBot, settings, runId, signal, rowsToCompact, 'auto', metrics, undefined, operation, enlargement);
			} catch (error) {
				const original = error instanceof CompactionFallbackFailure ? error.originalError : error;
				if (!compactionSelection.preferredOlderInput || !(original instanceof PersistentCompactionReductionFailureError)) throw error;
				// The ordinary selection can summarize rows the preference held back.
				failedPreference = { selection: compactionSelection, error };
				if (operation.startedRequests > startedBefore) {
					compactionAttempts += 1;
					previousSelectionRetiredRows = false;
				}
				inputBoundary = undefined;
				continue;
			}
			if (retired?.length || operation.startedRequests > startedBefore) {
				compactionAttempts += 1;
				previousSelectionRetiredRows = Boolean(retired?.length);
			}
			if (retired?.length === 0) {
				// A protected source group can occupy the whole budgeted prefix.
				for (const row of rowsToCompact) deferredSeqs.add(row.seq);
				continue;
			}
			// The retired rows can release a dependency that blocked an earlier group.
			deferredSeqs.clear();
		}
	}

	private activeProviderRequestMessages(
		context: ResultRenderContext,
		bot: RuntimeBotDocument,
		settings: Pick<ProviderSettings, 'model' | 'baseUrl'>,
		providerTools: readonly ProviderToolDefinition[] = providerFunctionToolsForBot(bot),
		toolCalls: BotInferenceToolCalls = 'require',
	): ChatMessage[] {
		const systemContent = providerLoopSystemInstruction(bot.text, bot, bot.worldPrompt ?? '', providerTools, toolCalls);
		return [{ role: 'system', content: systemContent }, ...this.providerHistoryMessagesForRows(context, this.activeProviderHistoryLoopMessageRows(), settings)];
	}

	private estimateProviderPromptTokens(
		settings: LocalizedProviderSettings,
		requestMessages: ChatMessage[],
		providerTools: ProviderToolDefinition[],
	): ProviderPromptTokenEstimate {
		const calibration = this.textTokenCalibration(settings.model);
		const storedMessages = prepareInferenceSubmissionMessages(settings, requestMessages);
		const baseline = this.latestCompatiblePromptTokenBaseline(settings, storedMessages);
		if (baseline) {
			const deltaMessages = storedMessages.slice(baseline.messages.length);
			const estimatedDeltaTokens = estimateChatMessagesTokens(deltaMessages, calibration);
			return {
				promptTokens: baseline.promptTokens + estimatedDeltaTokens + providerPromptEstimateSafetyTokens,
				source: 'baseline_plus_delta',
				baselinePromptTokens: baseline.promptTokens,
				baselineMessageCount: baseline.messages.length,
				estimatedDeltaTokens,
				calibrationSampleCount: calibration.sampleCount,
			};
		}
		return {
			promptTokens:
				estimateChatMessagesTokens(storedMessages, calibration) +
				estimateTextTokensWithCalibration(JSON.stringify(providerTools), calibration) +
				providerPromptEstimateSafetyTokens,
			source: 'full_estimate',
			calibrationSampleCount: calibration.sampleCount,
		};
	}

	private latestCompatiblePromptTokenBaseline(
		settings: LocalizedProviderSettings,
		requestMessages: ChatMessage[],
	): { messages: ChatMessage[]; promptTokens: number } | null {
		const retained = this.state.storage.sql.exec<{ id: number; prompt_tokens: number }>(
			`SELECT a.id, u.prompt_tokens FROM inference_attempts a
			 JOIN inference_requests r ON r.id = a.request_id
			 JOIN provider_usage u ON u.request_seq = a.event_seq AND u.run_id = r.run_id
			 WHERE r.purpose = 'loop' AND u.requested_model = ? AND u.provider_base_url = ? AND u.prompt_tokens > 0
			 ORDER BY a.id DESC LIMIT 20`, settings.model, settings.baseUrl,
		).toArray();
		for (const row of retained) {
			const body = this.agentLogStore().body(row.id);
			if (!body) continue;
			const messages = parseChatMessagesJson(JSON.stringify(runtimeRecord(JSON.parse(body)).messages));
			if (messages && chatMessagesArePrefix(messages, requestMessages)) return { messages, promptTokens: row.prompt_tokens };
		}
		const rows = this.state.storage.sql
			.exec<PromptTokenBaselineRow>(
				`SELECT s.event_seq, s.run_id, s.purpose, s.messages_json, s.model, s.provider_base_url, u.prompt_tokens
				 FROM inference_submissions s
				 JOIN provider_usage u
				   ON u.request_seq = s.event_seq
				  AND u.run_id = s.run_id
				 WHERE s.purpose = 'loop'
				   AND s.model = ?
				   AND s.provider_base_url = ?
				   AND u.prompt_tokens > 0
				 ORDER BY s.event_seq DESC
				 LIMIT 20`,
				settings.model,
				settings.baseUrl,
			)
			.toArray();
		for (const row of rows) {
			const messages = parseChatMessagesJson(row.messages_json);
			if (messages && chatMessagesArePrefix(messages, requestMessages)) {
				return { messages, promptTokens: Math.max(0, Math.floor(row.prompt_tokens)) };
			}
		}
		return null;
	}

	private compactionRowSelectionForEstimatedBudget(
		context: ResultRenderContext,
		bot: RuntimeBotDocument,
		settings: Parameters<typeof providerToolCallsForSettings>[0],
		rows: readonly LoopMessageRow[],
		providerTools?: ProviderToolDefinition[],
		mode: ProviderCompactionMode = defaultCompactionMode,
		contextWindowTokens?: number,
		options: {
			/** How far the ordinary prompt is over its limit. */
			excessContextTokens?: number;
			requireMinimumSelectedTokens?: boolean;
			olderInput?: Readonly<CompactionInputBoundary> & { runId: string };
		} = {},
	): RuntimeCompactionSelection {
		const toolCalls = providerToolCallsForSettings(settings);
		const calibration = this.textTokenCalibration(settings.model);
		let { estimates, contextMessagesBySeq } = this.filteredProviderHistoryRowsForSelection(context, rows, settings, calibration);
		let preferredOlderInput = false;
		const { olderInput } = options;
		if (olderInput) {
			const olderGroups = loopMessageCompactionGroups(estimates).filter(group =>
				group.rows.every(row => row.run_id !== olderInput.runId || row.seq <= olderInput.seenThroughSeq),
			);
			const olderTokens = olderGroups.reduce((total, group) => total + group.contextTokens, 0);
			// If the older groups cannot cover the admission deficit, allow all groups immediately.
			if (olderTokens > (options.excessContextTokens ?? 0)) {
				const olderRows = new Set(olderGroups.flatMap(group => group.rows));
				if (olderRows.size < rows.length) {
					estimates = estimates.filter(({ row }) => olderRows.has(row));
					preferredOlderInput = true;
				}
			}
		}
		const selectionRows = preferredOlderInput ? estimates.map(({ row }) => row) : rows;
		const limitTokens = this.compactionPromptTokenLimit(bot, selectionRows, contextMessagesBySeq, calibration, providerTools, mode, contextWindowTokens, toolCalls);
		const selection = compactionRowSelectionForEstimatedBudget<LoopMessageRow>(estimates, limitTokens, {
			requireMinimumSelectedTokens: options.requireMinimumSelectedTokens,
			canIncludeRows: selectedRows =>
				this.compactionRowsLeaveOutputBudget(bot, selectedRows, contextMessagesBySeq, calibration, providerTools, mode, contextWindowTokens, toolCalls),
		});
		if (preferredOlderInput && selection.rows.length === 0) {
			return this.compactionRowSelectionForEstimatedBudget(context, bot, settings, rows, providerTools, mode, contextWindowTokens, {
				...options, olderInput: undefined,
			});
		}
		// Saved server tool results keep the request prefix cacheable, so leave them
		// out only when the selected rows do not fit with them.
		if (!selection.overBudgetFallback) return { rows: selection.rows, omitServerToolItems: false, requestOverBudget: false, preferredOlderInput };
		const requestMessagesBySeq = withoutServerToolItems(contextMessagesBySeq);
		const requestFits = (selectedRows: readonly LoopMessageRow[]) => {
			const requestTokens = estimateChatMessagesTokens(selectedRows.flatMap(row => requestMessagesBySeq.get(row.seq) ?? []), calibration);
			return requestTokens <= this.compactionPromptTokenLimit(bot, selectedRows, requestMessagesBySeq, calibration, providerTools, mode, contextWindowTokens, toolCalls) &&
				this.compactionRowsLeaveOutputBudget(bot, selectedRows, requestMessagesBySeq, calibration, providerTools, mode, contextWindowTokens, toolCalls);
		};
		const extended = extendedCompactionRows(estimates, selection.rows, options.excessContextTokens ?? 0, requestFits);
		return { rows: extended, omitServerToolItems: true, requestOverBudget: !requestFits(extended), preferredOlderInput };
	}

	// After the active-row census reaches zero, advance the view schema version
	// and remove these census and compaction methods with their maintenance routes.
	private legacyToolRowCount(): number {
		return this.state.storage.sql.exec<{ count: number }>(
			`SELECT COUNT(*) AS count FROM loop_messages
			 WHERE role = 'tool' AND tool_result_view_json IS NULL
			   AND compacted_by IS NULL AND deleted_at IS NULL`,
		).one().count;
	}

	private async compactLegacyHistory(botId: string): Promise<LegacyHistoryCompactionResult> {
		const cost: LegacyHistoryCost = { providerCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, usageMissingCalls: 0 };
		const before = this.legacyToolRowCount();
		if (before === 0) return { kind: 'unchanged', before, remaining: 0, ...cost };
		// The transition queue covers the status read and maintenance reservation.
		// Do not reap or stop a run, even when its lease looks stale.
		const reserved = await this.runtimeTransitionQueue().run(async () => {
			if (this.activeRunId || this.activeMaintenanceOperation || this.liveness.read()) return false;
			const status = await this.readStatus(botId);
			if (status.status === 'running' || this.activeRunId || this.activeMaintenanceOperation || this.liveness.read()) return false;
			this.requireWritableRuntimeStorage();
			this.activeMaintenanceOperation = 'manual_compaction';
			return true;
		});
		if (!reserved) return { kind: 'deferred', reason: 'busy', before, remaining: this.legacyToolRowCount(), ...cost };
		try {
			const bot = await this.botWithEffectivePostingSettings(await botById(this.env.BICKR_KV, this.env.BICKR_D1, botId));
			const owner = await userById(this.env.BICKR_KV, bot.ownerUserId);
			const settings = withProviderText((await this.effectiveProviderSettings(bot, owner)).settings, bot.text);
			if (!settings.apiKey && !settings.usesCustomBaseUrl) {
				return { kind: 'failed', errorKind: 'no_key', before, remaining: this.legacyToolRowCount(), ...cost };
			}
			const candidates = this.compactionCandidateRows();
			const groups = loopMessageCompactionGroups(candidates.map(row => ({ row, contextTokens: 1 })));
			const lastLegacyGroup = groups.findLastIndex(group => group.rows.some(row => row.role === 'tool' && row.tool_result_view_json == null));
			// Keep the final call and all its results together, including stored views.
			// Only groups after the last legacy result remain outside compaction.
			const rows = groups.slice(0, lastLegacyGroup + 1).flatMap(group => group.rows);
			const context = await buildResultRenderContext(this.env.BICKR_D1, bot, resultViewsFromRows(this.activeLoopMessageRows()));
			const retired = await this.compactLoopMessageRowsInBatches(context, bot, settings, crypto.randomUUID(), new AbortController().signal, rows, 'auto', {}, cost);
			const remaining = this.legacyToolRowCount();
			if (!retired.length && remaining >= before) return { kind: 'unchanged', before, remaining, ...cost };
			return remaining === 0
				? { kind: 'compacted', before, remaining, ...cost }
				: { kind: 'failed', errorKind: 'legacy_rows_remain', before, remaining, ...cost };
		} catch (error) {
			const rateLimit = legacyHistoryRateLimit(error);
			if (rateLimit) return { kind: 'deferred', reason: 'rate_limit', ...rateLimit, before, remaining: this.legacyToolRowCount(), ...cost };
			const cause = runtimeErrorCause(error);
			return { kind: 'failed', error: agentLogFailure(error), errorKind: typeof cause === 'string' ? error instanceof RepositoryError ? error.code : 'runtime_error' : cause.kind,
				before, remaining: this.legacyToolRowCount(), ...cost };
		} finally {
			this.finishMaintenanceOperation('manual_compaction');
		}
	}

	// Retention: one pointer per participant, replaced on acceptance and erased with history.
	private latestManualCompaction() {
		const id = this.runtimeStateValue('latest_async_manual_compaction');
		if (typeof id === 'string') return manualCompactionStatus(this.agentLogStore().sessionOutcome(id));
	}

	private async manualCompactLoopMessages(botId: string, asynchronous: boolean): Promise<Response> {
		await this.beginMaintenanceOperation(botId, 'manual_compaction', 'Cannot compact loop history while the bot is running.');
		let detached = false;
		try {
			const bot = await this.botWithEffectivePostingSettings(await botById(this.env.BICKR_KV, this.env.BICKR_D1, botId));
			const owner = await userById(this.env.BICKR_KV, bot.ownerUserId);
			const settings = withProviderText((await this.effectiveProviderSettings(bot, owner)).settings, bot.text);
			const rows = this.compactionCandidateRows();
			// A lone summary has no new history to combine. Automatic admission can
			// still shorten it when a changed context budget requires that work.
			if (rows.length === 0 || (rows.length === 1 && rows[0]!.origin === 'compaction')) {
				return asynchronous ? ok<{ compaction: ManualCompactionAcceptance }>({ compaction: { kind: 'skipped' } }) : ok({ compacted: { messageCount: 0 } });
			}
			const runId = crypto.randomUUID();
			const context = await buildResultRenderContext(this.env.BICKR_D1, bot, resultViewsFromRows(this.activeLoopMessageRows()));
			const sessionId = asynchronous ? this.runStorageTransactionSync(() => {
				const id = this.agentLogStore().startSession(runId, { kind: 'manual' });
				this.setRuntimeState('latest_async_manual_compaction', id);
				return id;
			}) : undefined;
			const controller = new AbortController();
			const execute = async () => {
				try {
					const retired = await this.compactLoopMessageRowsInBatches(context, bot, settings, runId, controller.signal, rows, 'manual', {}, undefined, sessionId);
					return { fromSeq: retired[0]?.seq, toSeq: retired.at(-1)?.seq, messageCount: retired.length };
				} finally {
					try {
						const exportStartedAt = new Date();
						await boundedCleanup('Provider usage export', (signal) => this.exportRecentProviderUsage(bot, exportStartedAt, signal));
					} catch (error) {
						console.warn('runtime cleanup failed', { runId, operation: 'provider_usage_export', cause: runtimeErrorCause(error) });
					}
				}
			};
			if (sessionId) {
				detached = true;
				this.state.waitUntil(execute().catch(error => {
					console.warn('manual compaction failed', { sessionId, runId, kind: agentLogFailure(error).kind });
				}).finally(() => this.finishMaintenanceOperation('manual_compaction')));
				return ok<{ compaction: ManualCompactionAcceptance }>({ compaction: { kind: 'accepted', sessionId, runId } }, { status: 202 });
			}
			return ok({ compacted: await execute() });
		} catch (error) {
			throw manualCompactionError(error) ?? error;
		} finally {
			if (!detached) this.finishMaintenanceOperation('manual_compaction');
		}
	}

	private async compactLoopMessageRowsInBatches(
		context: ResultRenderContext,
		bot: RuntimeBotDocument,
		settings: LocalizedProviderSettings,
		runId: string,
		signal: AbortSignal,
		rows: LoopMessageRow[],
		mode: 'auto' | 'manual',
		metrics: CompactionMetrics,
		legacyCost?: LegacyHistoryCost,
		existingSessionId?: string,
	): Promise<LoopMessageRow[]> {
		const sessionId = existingSessionId ?? this.agentLogStore().startSession(runId, { kind: legacyCost ? 'legacy_forced' : mode === 'manual' ? 'manual' : 'visit' });
		return compactionSessionScope.run({ id: sessionId }, async () => {
			try {
				const retired = await this.compactLoopMessageBatchesForSession(context, bot, settings, runId, signal, rows, mode, metrics, legacyCost);
				const summary = this.state.storage.sql.exec<{ seq: number }>("SELECT seq FROM loop_messages WHERE session_id = ? AND origin = 'compaction' ORDER BY seq DESC LIMIT 1", sessionId).toArray()[0];
				if (!summary && retired.length) {
					throw new CompactionSummaryMissingError();
				}
				if (summary) this.agentLogStore().settleSession(sessionId, { kind: 'succeeded', summarySeq: summary.seq });
				else this.agentLogStore().settleSession(sessionId, { kind: 'skipped' });
				return retired;
			} catch (error) {
				this.agentLogStore().settleSession(sessionId, { kind: 'failed', error: agentLogFailure(error) });
				throw error;
			}
		});
	}

	private async compactLoopMessageBatchesForSession(
		context: ResultRenderContext, bot: RuntimeBotDocument, settings: LocalizedProviderSettings, runId: string, signal: AbortSignal, rows: LoopMessageRow[], mode: 'auto' | 'manual', metrics: CompactionMetrics, legacyCost?: LegacyHistoryCost,
	): Promise<LoopMessageRow[]> {
		const deferred = new Set<number>();
		const operation = compactionOperationBudget();
		const enlargement: CompactionEnlargementAllowance | undefined = mode === 'manual' && !legacyCost ? { remaining: maxCompactionEnlargements } : undefined;
		const retired: LoopMessageRow[] = [];
		let remaining = rows;
		let batchIndex = 0;
		const providerTools = providerToolsForBotRound(bot, settings).tools;
		while (remaining.length > 0) {
			const requestContextWindowTokens = effectiveContextWindowTokensForModel(
				settings,
				effectiveTickSettings(bot.tickSettings).contextWindowTokens,
			);
			const available = remaining.filter(row => !deferred.has(row.seq));
			if (!available.length) break;
			const selection = this.compactionRowSelectionForEstimatedBudget(
				context, bot, settings, available, providerTools, providerCompactionMode(settings), requestContextWindowTokens,
			);
			// The selection takes the first group with content even when it does not fit.
			const selected = selection.rows;
			if (selected.length === 0) break;
			const compactedRows = await this.compactLoopMessageRows(context, bot, settings, runId, signal, selected, mode, {
				...metrics,
				...(rows.length !== selected.length ? { batchIndex } : {}),
				...compactionSelectionMetrics(selection),
			}, legacyCost, operation, enlargement);
			if (!compactedRows.length) {
				for (const row of selected) deferred.add(row.seq);
				continue;
			}
			retired.push(...compactedRows);
			const retiredSeqs = new Set(compactedRows.map(row => row.seq));
			// A committed batch changes both body dependencies and stored repairs.
			deferred.clear();
			remaining = this.runtimeMessageStore().reloadActiveLoopMessageRows(
				remaining.filter(row => !retiredSeqs.has(row.seq)).map(row => row.seq),
			);
			batchIndex += 1;
		}
		return retired.sort((left, right) => left.position - right.position || left.seq - right.seq);
	}

	private compactionRowsLeaveOutputBudget(
		bot: RuntimeBotDocument,
		rows: readonly LoopMessageRow[],
		requestMessagesBySeq: ReadonlyMap<number, ChatMessage>,
		calibration: TextTokenCalibration,
		providerTools?: ProviderToolDefinition[],
		mode: ProviderCompactionMode = defaultCompactionMode,
		contextWindowTokens?: number,
		toolCalls?: BotInferenceToolCalls,
	): boolean {
		const limits = this.compactionSummaryLimitsForRows(bot, rows, requestMessagesBySeq, calibration, providerTools, mode, contextWindowTokens, toolCalls);
		return limits.maxCompletionTokens >= providerCompactionRequiredCompletionTokens(limits);
	}

	private async compactLoopMessageRows(
		context: ResultRenderContext,
		bot: RuntimeBotDocument,
		settings: LocalizedProviderSettings,
		runId: string,
		signal: AbortSignal,
		compacted: LoopMessageRow[],
		mode: 'auto' | 'manual',
		metrics: CompactionMetrics,
		legacyCost?: LegacyHistoryCost,
		operation = compactionOperationBudget(),
		enlargement?: CompactionEnlargementAllowance,
		policy?: VisitEndCompactionPolicy,
	): Promise<LoopMessageRow[]> {
		if (compactionSessionScope.getStore()) return this.compactLoopMessageRowsForSession(context, bot, settings, runId, signal, compacted, mode, metrics, legacyCost, operation, enlargement);
		const store = this.agentLogStore();
		const trigger: AgentLogCompactionTrigger = { kind: legacyCost ? 'legacy_forced' : mode === 'manual' ? 'manual' : metrics.allowedPromptTokens !== undefined ? 'admission' : 'visit' };
		const sessionId = store.startSession(runId, trigger);
		const session: CompactionSessionContext = { id: sessionId, policy };
		return compactionSessionScope.run(session, async () => {
			try {
				const result = await this.compactLoopMessageRowsForSession(context, bot, settings, runId, signal, compacted, mode, metrics, legacyCost, operation, enlargement);
				const summary = this.state.storage.sql.exec<{ seq: number }>("SELECT seq FROM loop_messages WHERE session_id = ? AND origin = 'compaction' ORDER BY seq DESC LIMIT 1", sessionId).toArray()[0];
				if (summary) store.settleSession(sessionId, { kind: 'succeeded', summarySeq: summary.seq, ...(session.acceptedRepeat && { acceptedRepeat: true }) });
				else if (result.length) throw new CompactionSummaryMissingError();
				else store.settleSession(sessionId, { kind: 'skipped' });
				return result;
			} catch (error) {
				store.settleSession(sessionId, { kind: 'failed', error: agentLogFailure(error) });
				throw error;
			}
		});
	}

	private async resolveCompactionFallback(bot: RuntimeBotDocument, settings: LocalizedProviderSettings): Promise<CompactionFallbackResolution> {
		if (!this.env.BICKR_D1) return { kind: 'off' };
		const { BICKR_D1: db } = this.runDataBindings();
		const source = await canonicalBotInference(db, bot.ownerUserId, bot.id, this.env);
		const fallback = source?.resolution.effective.compactionFallback;
		if (fallback?.kind !== 'configuration') return { kind: 'off' };
		try {
			const destination = await canonicalConfigurationInference(db, bot.ownerUserId, fallback.configurationId, this.env);
			if (!destination || destination.resolution.path[0].kind !== 'custom' || destination.resolution.providerAuthorizationAdjustment) return { kind: 'unavailable' };
			const target = destination.providerSettings;
			if (!target.apiKey && (!target.usesCustomBaseUrl || isOpenRouterProviderBaseUrl(target.baseUrl) ||
				destination.resolution.effective.credential.kind !== 'explicit_none')) return { kind: 'unavailable' };
			const limits = compactionFallbackLimits(fallback, target.model, target.baseUrl);
			const reasoning = destination.resolution.effective.compactionReasoning;
			if (!limits || reasoning.kind === 'refused') return { kind: 'unavailable' };
			return { kind: 'ready', target: {
				settings: withProviderText({ ...target, prefillRequest: { kind: 'explicit', enabled: false } }, settings.text),
				reasoning: compactionAttemptReasoningStateFromResolution(reasoning), ...limits,
			} };
		} catch (error) {
			if ((error instanceof RepositoryError && error.status === 404) ||
				(error instanceof InferenceGraphRepositoryError && error.causeKind === 'cross_owner')) return { kind: 'unavailable' };
			throw error;
		}
	}

	private prepareCompactionFallback(context: ResultRenderContext, bot: RuntimeBotDocument, target: CompactionFallbackTarget,
		groups: LoopMessageRow[][], active: LoopMessageRow[], keptRows: LoopMessageRow[], replacedContextCharacters: number,
		omittedMemories?: ReadonlyMap<number, string>,
	) {
		const { settings, reasoning, contextWindowTokens, maxOutputTokens } = target;
		const calibration = this.textTokenCalibration(settings.model);
		const origins = legacyResultTools(active);
		const kept = new Set(keptRows.map(row => row.seq));
		const bySeq = new Map<number, ChatMessage>();
		const rendered = groups.filter(group => kept.has(group[0]!.seq))
			.map(group => group.filter(row => !omittedMemories?.has(row.seq)).map(row => {
				const message = this.renderLoopMessageRow(context, row, origins.get(row.seq));
				bySeq.set(row.seq, message);
				return message;
			}));
		const history = quotedCompactionHistory(settings.text, rendered);
		if (!history.length) return;
		const base = providerCompactionSummaryLimitsForChat(bot, history, calibration, [], 'tool_call', contextWindowTokens);
		const limits = { ...base, maxCompletionTokens: maxOutputTokens, replacedContextCharacters };
		const tools = providerCompactionToolsForMode(settings.text, limits, [], 'tool_call');
		const messages = providerCompactionMessages(settings.text, bot, history, limits, tools, 'tool_call', reasoning.selection);
		messages[0]!.content += '\n\n' + settings.text.format('compaction.fallback.system', { language: bot.language || settings.text.contentLanguage });
		const wire = providerCompactionRequest(settings, messages, limits, tools, 'tool_call', providerCompactionReasoningForSelection(reasoning.selection));
		const inputTokens = estimateChatMessagesTokens(wire.messages, calibration) +
			estimateTextTokensWithCalibration(JSON.stringify(wire.tools ?? []), calibration);
		// A split could spend admission attempts before the normal model can recover.
		if (inputTokens <= contextWindowTokens - maxOutputTokens - 512) {
			return { limits, tools, messages, calibration, inputTokens, memories: selectedCompactionMemories(keptRows, bySeq, history.length) };
		}
	}

	private async compactLoopMessageRowsForSession(
		context: ResultRenderContext, bot: RuntimeBotDocument, settings: LocalizedProviderSettings, runId: string, signal: AbortSignal, compacted: LoopMessageRow[], mode: 'auto' | 'manual', metrics: CompactionMetrics, legacyCost?: LegacyHistoryCost,
		operation = compactionOperationBudget(),
		enlargement?: CompactionEnlargementAllowance,
	): Promise<LoopMessageRow[]> {
		await this.renewProgressLease(bot.id, runId, signal);
		const session = compactionSessionScope.getStore();
		const visitEnd = session?.policy;
		let candidates = compacted.filter((row) => loopMessageContributesToCompactionProviderInput(row));
		if (candidates.length === 0) {
			return [];
		}
		const providerTools = providerToolsForBotRound(bot, settings).tools;
		const providerActive = Boolean(settings.apiKey || settings.usesCustomBaseUrl || this.env.BICKR_SIMULATION_MODE === 'provider');
		let response: CompactionResponse | null = null;
		let summaryEvent: BotRuntimeEvent | null = null;
		let compactionEventPayload: Record<string, unknown> | null = null;
		let compactionLimits: (ProviderCompactionSummaryLimits & Required<Pick<ProviderCompactionValidationLimits, 'replacedContextCharacters'>>) | null = null;
		let ledgerRows: LoopMessageRow[] = [];
		let recentActivity = '';
		let requestHistory: ChatMessage[] = [];
		let providerRowEstimates: CompactionCandidateEstimate<LoopMessageRow>[] = [];
		let providerRows: LoopMessageRow[];
		let repairs: CompactionResultRow[];
		let outputLimitShrinkAttempts = 0;
		// Keep the larger limit tied to the input that reached the limit.
		let largerOutput: { input: unknown; maxCompletionTokens: number } | 'spent' | undefined;
		let stalePlans = 0;
		// Keep the two recovery sends spent if the selected history needs a replan.
		let activityRecoverySent = false;
		let mergeRecoverySent = false;
		let acceptedRepeat = false;
		let successfulInput: unknown;
		const calibration = this.textTokenCalibration(settings.model);
		const configuredContextWindowTokens = effectiveTickSettings(bot.tickSettings).contextWindowTokens;
		const requestContextWindowTokens = effectiveContextWindowTokensForModel(settings, configuredContextWindowTokens);
		const compactionMode = providerCompactionMode(settings);
		const toolCalls = providerToolCallsForSettings(settings);
		let compactionReasoning: CompactionAttemptReasoningState | undefined;
		const historyChanged = () => {
			const error = new CompactionHistoryChangedError();
			if (summaryEvent) this.replaceEventPayload(summaryEvent, {
				...compactionEventPayload, inferenceAttribution: this.eventInferenceAttribution(summaryEvent.seq),
				status: 'failed', error: error.message, errorKind: error.kind,
			});
			else if (visitEnd) this.appendEvent(runId, 'compaction', { status: 'failed', error: error.message, errorKind: error.kind });
			return error;
		};

		const discardResponse = () => {
			// A deterministic summary costs nothing. Charge a provider response
			// once, when the current plan can no longer use it.
			if (response && providerActive && ++operation.invalidatedRequests >= maxInvalidatedCompactionRequests) throw historyChanged();
			response = null;
		};

		for (;;) {
			const active = this.activeLoopMessageRows();
			if (visitEnd && !sameCompactionHistory(visitEnd.history, active)) throw historyChanged();
			const candidateSeqs = new Set(candidates.map(row => row.seq));
			const providerCandidates = active.filter(loopMessageContributesToCompactionProviderInput);
			const groups = loopMessageCompactionGroups(providerCandidates.map(row => ({ row, contextTokens: 1 })))
				.map(group => group.rows).filter(rows => rows.every(row => candidateSeqs.has(row.seq)));
			const decoded = groups.length ? await prepareCompactionResults(active, context.text.format('result.comment.upthread.incomplete')) : [];
			if (signal.aborted) throw new TickStoppedError();
			if (!sameCompactionHistory(active, this.activeLoopMessageRows())) {
				if (visitEnd || ++stalePlans >= maxStaleCompactionPlans) throw historyChanged();
				continue;
			}
			const plan = planCompactionRestoration(groups, decoded);
			providerRows = plan.rows;
			repairs = plan.repairs;
			const planHistory = this.filteredProviderHistoryRowsForSelection(context, providerRows, settings, calibration);
			providerRowEstimates = planHistory.estimates;
			const messagesOf = (messagesBySeq: ReadonlyMap<number, ChatMessage>) => providerRows.flatMap(row => messagesBySeq.get(row.seq) ?? []);
			const contextMessages = messagesOf(planHistory.contextMessagesBySeq);
			const requestBySeq = metrics.compactionOmitsServerToolItems ? withoutServerToolItems(planHistory.contextMessagesBySeq) : planHistory.contextMessagesBySeq;
			requestHistory = messagesOf(requestBySeq);
			// The plan can hold back a group that later rows depend on. If only the
			// summaries remain, let the caller choose other rows.
			const onlySummariesRemain = providerRows.length < candidates.length && holdsOnlySummaries(loopMessageCompactionGroups(providerRowEstimates));
			if (contextMessages.length === 0 || onlySummariesRemain) {
				discardResponse();
				if (summaryEvent) this.replaceEventPayload(summaryEvent, {
					...compactionEventPayload, inferenceAttribution: this.eventInferenceAttribution(summaryEvent.seq), status: 'skipped',
				});
				return [];
			}
			let fallback = providerActive && enlargement && !legacyCost && requestHistory.length
				? await (enlargement.fallback ??= this.resolveCompactionFallback(bot, settings)) : { kind: 'off' as const };
			const target = fallback.kind === 'ready' ? fallback.target : undefined;
			const replacedContextCharacters = chatMessagesCharacterCount(contextMessages);
			const ordinaryMemories = selectedCompactionMemories(providerRows, requestBySeq);
			const fallbackPlan = target ? this.prepareCompactionFallback(context, bot, target, groups, active, providerRows, replacedContextCharacters) : undefined;
			if (!sameCompactionHistory(active, this.activeLoopMessageRows())) {
				if (visitEnd || ++stalePlans >= maxStaleCompactionPlans) throw historyChanged();
				continue;
			}
			let normalRefusal: CompactionReasoningRefusalError | undefined;
			try {
				compactionReasoning ??= this.compactionReasoningForSettings(settings);
			} catch (error) {
				if (visitEnd && error instanceof CompactionReasoningRefusalError) {
					this.appendEvent(runId, 'compaction', { status: 'failed', error: error.message, errorKind: error.kind });
				}
				if (!(error instanceof CompactionReasoningRefusalError) || !enlargement || legacyCost) throw error;
				if (!target || !fallbackPlan) throw new CompactionFallbackFailure(error, fallback.kind === 'unavailable' ? fallback.afterSwitch ?? 'unavailable' : fallback.kind === 'off' ? 'off' : 'unavailable');
				normalRefusal = error;
			}
			const plannedReasoning = compactionReasoning ?? target!.reasoning;
			ledgerRows = this.compactionLedgerRows(providerRows, active);
			recentActivity = requestHistory.map(message => truncateForContext(loopMessageContextLine(bot.text, message), 1_200)).join('\n');
			const baseLimits = providerCompactionSummaryLimitsForChat(
				bot,
				requestHistory,
				calibration,
				providerTools,
				compactionMode,
				requestContextWindowTokens,
				toolCalls,
			);
			const compactionTools = providerCompactionToolsForMode(settings.text, baseLimits, providerTools, compactionMode);
			const compactionMessages = providerCompactionMessages(settings.text,
				bot,
				requestHistory,
				baseLimits,
				providerTools,
				compactionMode,
				plannedReasoning.selection,
				toolCalls,
			);
			const compactionResponseFormat = providerCompactionResponseFormat(settings.text, baseLimits.maxLength, compactionMode);
			const overBudgetFallback = metrics.compactionOverBudgetFallback === true;
			const input = { messages: compactionMessages, tools: compactionTools, responseFormat: compactionResponseFormat };
			const enlargedCompletionTokens = largerOutput && largerOutput !== 'spent' && sameCompactionInput(largerOutput.input, input)
				? largerOutput.maxCompletionTokens
				: undefined;
			if (largerOutput && enlargedCompletionTokens === undefined) largerOutput = 'spent';
			const firstMaxCompletionTokens = overBudgetFallback
				? providerCompactionRequiredCompletionTokens(baseLimits)
				: providerCompactionMaxCompletionTokensForRequest(
						requestContextWindowTokens,
						compactionMessages,
						compactionTools,
						calibration,
						compactionResponseFormat,
					);
			compactionLimits = {
				...baseLimits,
				replacedContextCharacters,
				maxCompletionTokens: enlargedCompletionTokens ?? firstMaxCompletionTokens,
			};
			compactionEventPayload = {
				fromSeq: providerRows[0]?.seq,
				toSeq: providerRows[providerRows.length - 1]?.seq,
				messageCount: providerRows.length,
				mode,
				...metrics,
				...compactionLimitEventFields(compactionLimits),
				compactionMode,
				compactionReasoning: compactionReasoningDiagnostic(plannedReasoning),
				...(outputLimitShrinkAttempts > 0 ? { outputLimitShrinkAttempts } : {}),
				...(overBudgetFallback ? { overBudgetFallback: true } : {}),
			};
			if (!response || !sameCompactionInput(successfulInput, input)) {
				discardResponse();
				acceptedRepeat = false;
				if (!summaryEvent) {
					summaryEvent = this.appendEvent(runId, 'compaction', {
						...compactionEventPayload,
						status: 'pending',
					});
				} else {
					this.replaceEventPayload(summaryEvent, {
						...compactionEventPayload,
						inferenceAttribution: this.eventInferenceAttribution(summaryEvent.seq),
						status: 'pending',
					});
				}

				const { seq, createdAt } = summaryEvent;
				const eventPayload = compactionEventPayload;
				const tryFallback = async (failure: unknown, requestPlan = fallbackPlan, review = reviewFullCompactionAnswer(requestPlan?.memories)) => {
					if (fallback.kind !== 'ready' || !target || !requestPlan || !enlargement) return;
					const sendsBefore = enlargement.fallbackBudget?.sends ?? 0;
					const onDispatch = () => {
						if (!sameCompactionHistory(active, this.activeLoopMessageRows())) throw new CompactionHistoryChangedError();
						const now = Date.now();
						if (!fallbackDispatchAvailable(enlargement.fallbackBudget, now)) throw new CompactionFallbackFailure(failure, 'unavailable');
						(enlargement.fallbackBudget ??= { firstAt: now, sends: 0 }).sends += 1;
					};
					try {
						const winner = await this.callProviderForCompaction(target.settings, requestPlan.messages, runId, signal, requestPlan.limits,
							requestPlan.tools, 'tool_call', seq, createdAt, bot, target.reasoning,
							target.contextWindowTokens, undefined, requestPlan.calibration, { onDispatch }, review);
						if (!review?.onRecoveryDispatch || winner.kind === 'complete') {
							compactionLimits = requestPlan.limits;
							Object.assign(eventPayload, {
								...compactionLimitEventFields(compactionLimits, requestPlan.inputTokens), compactionMode: 'tool_call',
								compactionMaxCompletionTokens: winner.requestBody ? JSON.parse(winner.requestBody).max_completion_tokens : compactionLimits.maxCompletionTokens,
							});
						}
						return winner;
					} catch (error) {
						const providerFailure = compactionFailureClass(error) !== 'other';
						if (providerFailure && !sameCompactionHistory(active, this.activeLoopMessageRows())) throw new CompactionHistoryChangedError();
						if (!(error instanceof CompactionFallbackFailure) && !providerFailure) throw error;
						const sent = (enlargement.fallbackBudget?.sends ?? 0) > sendsBefore;
						fallback = { kind: 'unavailable', afterSwitch: sent ? 'failed' : 'unavailable' };
						enlargement.fallback = Promise.resolve(fallback);
					}
				};
				let recovering = false;
				try {
					if (providerActive && requestHistory.length) {
						let result: CompactionProviderResult | undefined;
						operation.startedRequests += 1;
						if (fallbackPlan) {
							const wire = providerCompactionRequest(settings, compactionMessages, compactionLimits, compactionTools, compactionMode,
								providerCompactionReasoningForSelection(plannedReasoning.selection));
							const room = providerCompactionMaxCompletionTokensForRequest(requestContextWindowTokens,
								wire.messages, wire.tools ?? [], calibration, wire.response_format);
							const required = providerCompactionRequiredCompletionTokens(baseLimits);
							if (normalRefusal || room < required) {
								result = await tryFallback(normalRefusal ?? new PromptContextBudgetExceededError(
									requestContextWindowTokens + required - room, requestContextWindowTokens));
							}
						}
						if (!result) {
							if (normalRefusal) throw normalRefusal;
							result = await this.callProviderForCompaction(settings, compactionMessages, runId, signal, compactionLimits,
								compactionTools, compactionMode, summaryEvent.seq, summaryEvent.createdAt, bot, plannedReasoning,
								requestContextWindowTokens, legacyCost, calibration, fallbackPlan ? { tryFallback } : undefined,
								reviewFullCompactionAnswer(ordinaryMemories));
						}
						response = result;
						if (result.kind === 'repeated') {
							recovering = true;
							const memories = result.writer === 'fallback' ? fallbackPlan?.memories : ordinaryMemories;
							if (!memories) throw new Error('A repeated summary has no selected memories.');
							const repeatError = new RepeatedCompactionSummaryError();
							const checkHistory = () => {
								if (!sameCompactionHistory(active, this.activeLoopMessageRows())) throw new CompactionHistoryChangedError();
							};
							const checkJoinLimits = (summary: string): CompactionJoinRejection | undefined => {
								if (summary.length > 3 * baseLimits.configuredMaxCharacters) return { kind: 'join_rejected', overCap: true };
								if (fallbackPlan && estimateTextTokensWithCalibration(summary, fallbackPlan.calibration) + providerPromptEstimateSafetyTokens > fallbackPlan.limits.maxCompletionTokens) {
									return { kind: 'join_rejected', overCap: false };
								}
								const cutoff = providerCompactionSummaryLimitsForChat(bot, [{ role: 'assistant', content: summary }], calibration,
									providerTools, compactionMode, requestContextWindowTokens, toolCalls).nextCompactionTokens;
								const parts = contextBudgetPromptParts(bot, settings);
								const withoutMemory = estimatedMinimumCompactedPromptTokens(parts, calibration, '');
								const memoryTokens = estimatedMinimumCompactedPromptTokens(parts, calibration, summary) - withoutMemory;
								// One quarter each for the input memory and an equally long copy leaves half the room for a tool exchange.
								if (memoryTokens > (cutoff - withoutMemory) / 4) return { kind: 'join_rejected', overCap: false };
							};
							const selectedMemory = memories.contents.join('\n\n');
							const reviewActivity: CompactionReview = {
								onRecoveryDispatch: () => { checkHistory(); activityRecoverySent = true; },
								answer: content => {
									if (memories.repeats(content)) return { kind: 'repeated' };
									const joined = `${selectedMemory}\n\n${content.trim()}`;
									const rejection = checkJoinLimits(joined);
									if (rejection) return rejection;
									const reduction = providerCompactionReductionCheck({ ...baseLimits, replacedContextCharacters });
									if (!reduction?.(joined).reduces) return { kind: 'join_rejected', overCap: false };
									return { kind: 'complete', content: joined };
								},
							};
							let recovery: CompactionProviderResult | CompactionJoinRejection | undefined = checkJoinLimits(selectedMemory);
							let fallbackEligible = true;
							let failure: unknown = repeatError;
							if (!recovery && !activityRecoverySent) {
								const activityRows = providerRows.filter(row => !memories.bySeq.has(row.seq));
								const activity = (bySeq: ReadonlyMap<number, ChatMessage>) => activityRows.flatMap(row => bySeq.get(row.seq) ?? []);
								try {
									if (result.writer === 'fallback') {
										const activityCharacters = chatMessagesCharacterCount(activity(planHistory.contextMessagesBySeq));
										const activityPlan = this.prepareCompactionFallback(context, bot, target!, groups, active, providerRows, activityCharacters, memories.bySeq);
										if (activityPlan) recovery = await tryFallback(repeatError, activityPlan, reviewActivity);
									} else {
										const history = activity(requestBySeq);
										const limits = providerCompactionSummaryLimitsForChat(bot, history, calibration, providerTools, compactionMode, requestContextWindowTokens, toolCalls);
										const tools = providerCompactionToolsForMode(settings.text, limits, providerTools, compactionMode);
										const messages = providerCompactionMessages(settings.text, bot, history, limits, providerTools, compactionMode, result.compactionReasoning.selection, toolCalls);
										const maxCompletionTokens = providerCompactionMaxCompletionTokensForRequest(requestContextWindowTokens,
											messages, tools, calibration, providerCompactionResponseFormat(settings.text, limits.maxLength, compactionMode));
										recovery = await this.callProviderForCompaction(settings, messages, runId, signal,
											{ ...limits, maxCompletionTokens, replacedContextCharacters: chatMessagesCharacterCount(history) },
											tools, compactionMode, seq, createdAt, bot, result.compactionReasoning, requestContextWindowTokens, legacyCost, calibration, undefined, reviewActivity);
									}
								} catch (error) {
									const kind = compactionFailureClass(error);
									if (kind === 'other' || (legacyCost && legacyHistoryRateLimit(error))) throw error;
									fallbackEligible = kind === 'provider' || kind === 'summary';
									failure = error;
								}
							}
							await this.renewProgressLease(bot.id, runId, signal);
							checkHistory();
							if (recovery?.kind !== 'complete' && !(recovery?.kind === 'join_rejected' && recovery.overCap) &&
								fallbackEligible && result.writer === 'normal' && fallbackPlan && !mergeRecoverySent) {
								recovery = await tryFallback(failure, fallbackPlan, {
									answer: content => memories.repeats(content) || fallbackPlan.memories?.repeats(content)
										? { kind: 'repeated' } : { kind: 'complete', content },
									onRecoveryDispatch: () => { mergeRecoverySent = true; },
								});
								await this.renewProgressLease(bot.id, runId, signal);
								checkHistory();
							}
							if (recovery?.kind === 'complete') response = recovery;
							else if (mode === 'auto' && !legacyCost && !visitEnd && metrics.allowedPromptTokens !== undefined) acceptedRepeat = true;
							else throw repeatError;
						}
					} else {
						response = { compactionReasoning: plannedReasoning, content: deterministicCompactionSummary('', recentActivity) };
					}
				} catch (error) {
					if (error instanceof CompactionHistoryChangedError && !visitEnd && (recovering || fallbackPlan) && !sameCompactionHistory(active, this.activeLoopMessageRows())) {
						if (++stalePlans >= maxStaleCompactionPlans) throw historyChanged();
						if (recovering) discardResponse();
						continue;
					}
					if (!visitEnd && isProviderCompactionOutputLimitFailure(error)) {
						const reducedRows = reducedCompactionRowsAfterOutputLimit(providerRowEstimates);
						if (reducedRows.length > 0 && reducedRows.length < providerRows.length) {
							outputLimitShrinkAttempts += 1;
							candidates = reducedRows;
							continue;
						}
						if (!largerOutput && enlargement && enlargement.remaining > 0) {
							// Measure the initial wire request, including compatibility prefill.
							const request = providerCompactionRequest(settings, compactionMessages, compactionLimits, compactionTools,
								compactionMode, providerCompactionReasoningForSelection(plannedReasoning.selection));
							const largerMaxCompletionTokens = providerCompactionLargerCompletionTokens(
								configuredContextWindowTokens,
								modelContextWindowTokensForModel(settings.model, settingsUseOpenRouter(settings)),
								request.messages,
								request.tools ?? [],
								calibration,
								request.response_format,
							);
							if (largerMaxCompletionTokens > compactionLimits.maxCompletionTokens) {
								enlargement.remaining -= 1;
								largerOutput = { input, maxCompletionTokens: largerMaxCompletionTokens };
								continue;
							}
						}
					}
					const failureClass = compactionFailureClass(error);
					const afterSwitch = fallback.kind === 'unavailable' ? fallback.afterSwitch : undefined;
					const terminal = enlargement && !legacyCost && (afterSwitch ? failureClass !== 'other' : failureClass === 'summary')
						? new CompactionFallbackFailure(error, afterSwitch ?? (fallback.kind === 'off' ? 'off' : 'unavailable')) : error;
					const failedReasoning = failedCompactionReasoningDiagnostic(error);
					this.replaceEventPayload(summaryEvent, {
						...compactionEventPayload,
						inferenceAttribution: this.eventInferenceAttribution(summaryEvent.seq),
						...(failedReasoning ? { compactionReasoning: failedReasoning } : {}),
						status: 'failed',
						error: terminal instanceof CompactionFallbackFailure || isProviderCompactionOutputLimitFailure(terminal)
							? ownerFacingRuntimeErrorMessage(runtimeErrorCause(terminal))
							: runtimeErrorText(terminal),
					});
					throw terminal;
				}
				await this.renewProgressLease(bot.id, runId, signal);
				successfulInput = recovering || compactionLimits === fallbackPlan?.limits ? undefined : input;
			}
			// The provider call can overlap an owner deleting or restoring old history.
			// Replan from the current rows before publishing any summary or repairs.
			if (sameCompactionHistory(active, this.activeLoopMessageRows())) break;
			if (visitEnd || ++stalePlans >= maxStaleCompactionPlans) throw historyChanged();
		}
		if (!summaryEvent || !compactionEventPayload || !compactionLimits || !response) {
			throw new Error('Context compaction did not produce a summary event.');
		}
		const finalResponse = response;
		const summary = finalResponse.content ? storedCompactionSummary(finalResponse.content) : deterministicCompactionSummary('', recentActivity);
		const summaryPosition = providerRows[providerRows.length - 1]?.position ?? this.nextLoopMessagePosition();
		let summaryMessage!: BotLoopMessage;
		const commit = () => {
			if (ledgerRows[0]) this.agentLogStore().anchorUnattachedNotices(ledgerRows[0].seq, summaryPosition, summaryEvent.createdAt);
			summaryMessage = this.insertLoopMessage(context, {
				runId,
				message: { role: 'assistant', content: summary },
				origin: 'compaction',
				status: 'complete',
				position: summaryPosition,
				streamSeq: summaryEvent.seq,
				broadcast: false,
			});
			// Anchor the pending session to its first summary in the commit itself.
			// The summary outlives its compacted children, so later retention cannot
			// move the notice to the newest page before settleSession runs.
			if (session) this.state.storage.sql.exec("UPDATE compaction_sessions SET anchor_seq = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM loop_messages WHERE session_id = ? AND origin = 'compaction' AND seq < ?)", summaryMessage.seq, session.id, session.id, summaryMessage.seq);
			if (session) this.state.storage.sql.exec('UPDATE loop_messages SET session_id = ? WHERE seq = ?', session.id, summaryMessage.seq);
			this.agentLogStore().inheritCompactionHistory(summaryMessage.seq, ledgerRows.map(row => row.seq));
			this.writeCompactionResultRepairs(context, repairs);
			for (const row of ledgerRows) {
				this.state.storage.sql.exec(
					`UPDATE loop_messages
					 SET compacted_by = ?
					 WHERE seq = ?
					   AND compacted_by IS NULL`,
					summaryMessage.seq,
					row.seq,
				);
			}
			this.recordLoopMessageLog(summaryMessage.seq, 'message', JSON.stringify(summaryMessage.message));
			if (finalResponse.inferenceAttribution) this.recordLoopMessageLog(summaryMessage.seq, 'inference_attribution', JSON.stringify(finalResponse.inferenceAttribution));
			if (finalResponse.rawResponse) {
				this.recordLoopMessageLog(summaryMessage.seq, 'compaction_response', finalResponse.rawResponse);
			}
			this.replaceEventPayloadWithoutBroadcast(summaryEvent, {
				...compactionEventPayload,
					inferenceAttribution: finalResponse.inferenceAttribution ?? this.eventInferenceAttribution(summaryEvent.seq),
				compactionReasoning: compactionReasoningDiagnostic(finalResponse.compactionReasoning),
				status: 'complete',
				summary,
				summaryMessageSeq: summaryMessage.seq,
			});
		};
		this.runStorageTransactionSync(commit);
		if (session && acceptedRepeat) session.acceptedRepeat = true;
		this.broadcastControl({ type: 'loop_messages_reset' });
		return providerRows;
	}

	private compactionLedgerRows(providerRows: readonly LoopMessageRow[], activeRows: readonly LoopMessageRow[]): LoopMessageRow[] {
		if (providerRows.length === 0) {
			return [];
		}
		const providerSeqs = new Set(providerRows.map((row) => row.seq));
		const lastProviderPosition = Math.max(...providerRows.map((row) => row.position));
		const rowsBySeq = new Map<number, LoopMessageRow>();
		for (const row of activeRows) {
			const message = loopMessageStructureFromRow(row);
			if (
				providerSeqs.has(row.seq) ||
				(row.position <= lastProviderPosition && !loopMessageContributesToProviderHistory(row.origin, message))
			) {
				rowsBySeq.set(row.seq, row);
			}
		}
		for (const row of providerRows) {
			rowsBySeq.set(row.seq, row);
		}
		return [...rowsBySeq.values()].sort((left, right) => left.position - right.position || left.seq - right.seq);
	}

	private writeCompactionResultRepairs(context: ResultRenderContext, repairs: readonly CompactionResultRow[]): void {
		for (const repair of repairs) {
			const { row } = repair;
			if (repair.kind === 'typed') {
				const { view } = repair;
				if (jsonSize(view, storedReadViewByteLimit) === Infinity) continue;
				const json = JSON.stringify(view);
				if (json !== row.tool_result_view_json) {
					const content = renderToolResultView(view, context);
					this.state.storage.sql.exec('UPDATE loop_messages SET tool_result_view_json = ?, token_estimate = ? WHERE seq = ?', json, estimateTextTokens(content), row.seq);
				}
				continue;
			}
			const content = repair.projection.updatedContent();
			if (content === undefined) continue;
			const message = { ...repair.message, content };
			const json = JSON.stringify(message);
			this.state.storage.sql.exec('UPDATE loop_messages SET message_json = ?, token_estimate = ? WHERE seq = ?', json, estimateLoopMessageTokens(message), row.seq);
			this.recordLoopMessageLog(row.seq, 'message', json);
			this.recordLoopMessageLog(row.seq, 'tool_result', content);
		}
	}

	private compactionCandidateRows(): LoopMessageRow[] {
		return this.activeProviderHistoryLoopMessageRows();
	}

	private filteredProviderHistoryRowsForSelection(
		context: ResultRenderContext,
		rows: readonly LoopMessageRow[],
		settings: Pick<ProviderSettings, 'model' | 'baseUrl'>,
		calibration: TextTokenCalibration,
	): ContextHistoryRows {
		const origins = legacyResultTools(rows);
		const writers = this.agentLogStore().reasoningWritersForMessages(rows.map(row => row.seq));
		const rowsWithHistory = rows.map(row => ({
			row,
			history: {
				kind: 'provider_history',
				message: this.renderLoopMessageRow(context, row, origins.get(row.seq)),
				writer: writers.get(row.seq) ?? { kind: 'unknown' },
			} satisfies ProviderHistoryMessage,
		}));
		const rowByHistory = new Map(rowsWithHistory.map(({ row, history }) => [history, row]));
		const sanitized = sanitizeProviderMessageSourcesForRequest(
			rowsWithHistory.map(({ history }) => history),
			providerReasoningHistoryReplay(settings),
			{ model: settings.model, openRouter: settingsUseOpenRouter(settings) },
		);
		const contextMessagesBySeq = new Map<number, ChatMessage>();
		for (const { message, history } of sanitized) {
			const row = history ? rowByHistory.get(history) : undefined;
			if (row) contextMessagesBySeq.set(row.seq, message);
		}
		return {
			estimates: rows.map(row => ({
				row,
				contextTokens: contextMessagesBySeq.has(row.seq) ? estimateChatMessageTokens(contextMessagesBySeq.get(row.seq)!, calibration) : 0,
			})),
			contextMessagesBySeq,
		};
	}

	private compactionSummaryLimitsForRows(
		bot: RuntimeBotDocument,
		rows: readonly LoopMessageRow[],
		requestMessagesBySeq: ReadonlyMap<number, ChatMessage>,
		calibration: TextTokenCalibration,
		providerTools?: ProviderToolDefinition[],
		mode: ProviderCompactionMode = defaultCompactionMode,
		contextWindowTokens?: number,
		toolCalls?: BotInferenceToolCalls,
	): ProviderCompactionSummaryLimits {
		return providerCompactionSummaryLimitsForChat(
			bot,
			rows.flatMap(row => requestMessagesBySeq.has(row.seq) ? [requestMessagesBySeq.get(row.seq)!] : []),
			calibration,
			providerTools,
			mode,
			contextWindowTokens,
			toolCalls,
		);
	}

	private nextCompactionTokens(context: ResultRenderContext, bot: RuntimeBotDocument, settings: Pick<ProviderSettings, 'model' | 'baseUrl'>, contextWindowTokens?: number): number {
		const tickSettings =
			contextWindowTokens === undefined
				? bot.tickSettings
				: { ...bot.tickSettings, contextWindowTokens: Math.max(1, Math.floor(contextWindowTokens)) };
		// The cutoff reserves space for the summary length and loop reply. Request
		// format and tool overhead only affect the separate compaction input limit.
		return providerCompactionSummaryLimitsForChat(
			{ ...bot, tickSettings },
			this.hasRuntimeStorage() ? this.providerHistoryMessagesForRows(context, this.activeProviderHistoryLoopMessageRows(), settings) : [],
			this.textTokenCalibration(settings.model),
		).nextCompactionTokens;
	}

	private compactionPromptTokenLimit(
		bot: RuntimeBotDocument,
		rows: readonly LoopMessageRow[],
		requestMessagesBySeq: ReadonlyMap<number, ChatMessage>,
		calibration: TextTokenCalibration,
		providerTools?: ProviderToolDefinition[],
		mode: ProviderCompactionMode = defaultCompactionMode,
		contextWindowTokens?: number,
		toolCalls?: BotInferenceToolCalls,
	): number {
		const limits = this.compactionSummaryLimitsForRows(bot, rows, requestMessagesBySeq, calibration, providerTools, mode, contextWindowTokens, toolCalls);
		return Math.max(1, Math.min(providerCompactionMaxPromptEstimateTokens, limits.compactionInputTokens));
	}

	private textTokenCalibration(requestedModel?: string): TextTokenCalibration {
		if (!requestedModel) {
			return textTokenCalibrationFromProviderTokenCalibrationSamples([]);
		}
		const rows = this.state.storage.sql
			.exec<ProviderTokenCalibrationSampleRow>(
				`SELECT id, run_id, request_seq, attempt, purpose, requested_model, response_model,
				        provider_base_url, prompt_tokens, request_characters, created_at
				 FROM provider_token_calibration_samples
				 WHERE requested_model = ?
				   AND prompt_tokens > 0
				   AND request_characters > 0
				 ORDER BY id DESC
				 LIMIT 50`,
				requestedModel,
			)
			.toArray();
		return textTokenCalibrationFromProviderTokenCalibrationSamples(rows);
	}

	private runtimeEventsStore(): RuntimeEventsStore {
		return new RuntimeEventsStore(this.state.storage, (event) => this.broadcast(event));
	}

	private appendEvent(runId: string, type: BotRuntimeEventType, payload: unknown): BotRuntimeEvent {
		assertExecutionPublication();
		const event = this.runtimeEventsStore().appendEvent(runId, type, payload);
		if (isRunProgressEvent(type)) this.liveness.progress(runId);
		return event;
	}

	private replaceEventPayload(event: BotRuntimeEvent, payload: unknown): BotRuntimeEvent {
		assertExecutionPublication();
		return this.runtimeEventsStore().replaceEventPayload(event, payload);
	}

	private replaceEventPayloadWithoutBroadcast(event: BotRuntimeEvent, payload: unknown): BotRuntimeEvent {
		assertExecutionPublication();
		return this.runtimeEventsStore().replaceEventPayloadWithoutBroadcast(event, payload);
	}

	private followerActivityDelivery(): RuntimeFollowerActivityDelivery {
		return new RuntimeFollowerActivityDelivery(this.state.storage, () => !this.runtimeStorageClearedAt);
	}

	private storedNotificationDelivery(): RuntimeStoredNotificationDelivery {
		return new RuntimeStoredNotificationDelivery(this.state.storage, () => !this.runtimeStorageClearedAt);
	}

	private async settleStoredNotificationDelivery(delivery: RuntimeStoredNotificationDelivery, signal?: AbortSignal, db: D1DatabaseLike = this.env.BICKR_D1, kv: KVNamespaceLike = this.env.BICKR_KV): Promise<void> {
		await delivery.settle(async (receipt, activeSignal) => {
			await markBotSeenContent(db, receipt.botId, receipt.seenItems, 'notification', receipt.runId, receipt.seenAt, activeSignal, true);
			activeSignal?.throwIfAborted();
			await deleteDeliveredNotificationIds(kv, db, receipt.botId, receipt.ids);
		}, signal);
	}

	private async clearHistory(
		botId: string,
	): Promise<{ events: number; injections: number; runtimeState: number; submissions: number; messages: number; logs: number }> {
		await this.beginMaintenanceOperation(botId, 'clear_history', 'Cannot erase chat history while the bot is running.');
		try {
			const acknowledged = await boundedCleanup('Follower activity acknowledgement', signal => this.followerActivityDelivery().acknowledge(this.env.BICKR_D1, signal));
			// The erase below deletes the receipt journal. Maintenance that started
			// after the request check held the receipts, so refuse the erase as any
			// other change during maintenance, and keep the journal.
			if (acknowledged === 'held_by_maintenance') throw new MaintenanceModeEnabledError(await readMaintenanceState(this.env.BICKR_D1));
			const submissions = this.clearInferenceSubmissions();
			this.agentLogStore().clear();
			this.state.storage.sql.exec(`DELETE FROM loop_message_log_chunks`);
			this.state.storage.sql.exec(`DELETE FROM loop_message_logs`);
			const logs = this.state.storage.sql.exec<{ count: number }>(`SELECT changes() AS count`).one().count;
			this.state.storage.sql.exec(`DELETE FROM loop_messages`);
			const messages = this.state.storage.sql.exec<{ count: number }>(`SELECT changes() AS count`).one().count;
			this.state.storage.sql.exec(`DELETE FROM events`);
			const events = this.state.storage.sql.exec<{ count: number }>(`SELECT changes() AS count`).one().count;
			this.state.storage.sql.exec(`DELETE FROM injections`);
			const injections = this.state.storage.sql.exec<{ count: number }>(`SELECT changes() AS count`).one().count;
			this.state.storage.sql.exec(`DELETE FROM runtime_state`);
			const runtimeState = this.state.storage.sql.exec<{ count: number }>(`SELECT changes() AS count`).one().count;
			this.broadcastControl({ type: 'history_cleared', botId });
			return { events, injections, runtimeState, submissions, messages, logs };
		} finally {
			this.finishMaintenanceOperation('clear_history');
		}
	}

	private async deleteLoopMessage(
		botId: string,
		seq: number,
	): Promise<{ seq: number; runId: string; origin: BotLoopMessageOrigin; deletedAt: string; changedContext: boolean }> {
		if (!Number.isInteger(seq) || seq <= 0) {
			throw new RepositoryError('bad_request', 'Loop message sequence is invalid.', 400);
		}
		const messageStore = this.runtimeMessageStore();
		const row = messageStore.loopMessageRow(seq);
		if (!row) {
			throw new RepositoryError('not_found', 'Loop message was not found.', 404);
		}
		const current = await this.readStatus(botId);
		if (current.status === 'running' && current.activeRunId === row.run_id) {
			throw new RepositoryError('conflict', 'Cannot delete a message from the currently running tick.', 409);
		}
		const deleted = messageStore.softDeleteLoopMessage(seq);
		if (!deleted) {
			throw new RepositoryError('not_found', 'Loop message was not found.', 404);
		}
		const { deletedAt } = deleted;
		this.broadcastControl({ type: 'loop_message_deleted', seq, deletedAt });
		// Deleting a summary restores its rows, so it changes the context even when it is empty.
		const contributed = deleted.row.origin === 'compaction' || loopMessageContributesToProviderHistory(deleted.row.origin, loopMessageStructureFromRow(deleted.row));
		return { seq, runId: deleted.row.run_id, origin: deleted.row.origin, deletedAt, changedContext: deleted.row.deleted_at === null && deleted.row.compacted_by === null && contributed };
	}

	private async deleteEvent(botId: string, seq: number): Promise<{ seq: number; runId: string; type: BotRuntimeEventType }> {
		if (!Number.isInteger(seq) || seq <= 0) {
			throw new RepositoryError('bad_request', 'Runtime event sequence is invalid.', 400);
		}
		const row = this.state.storage.sql
			.exec<RuntimeRow>(
				`SELECT seq, run_id, type, payload_json, token_estimate, compacted_by, created_at
				 FROM events
				 WHERE seq = ?
				 LIMIT 1`,
				seq,
			)
			.toArray()[0];
		if (!row) {
			throw new RepositoryError('not_found', 'Runtime event was not found.', 404);
		}
		const current = await this.readStatus(botId);
		if (current.status === 'running' && current.activeRunId === row.run_id) {
			throw new RepositoryError('conflict', 'Cannot delete an event from the currently running tick.', 409);
		}
		if (row.type === 'compaction') {
			this.state.storage.sql.exec(`UPDATE events SET compacted_by = NULL WHERE compacted_by = ?`, seq);
		}
		this.state.storage.sql.exec(`DELETE FROM events WHERE seq = ?`, seq);
		const deleted = this.state.storage.sql.exec<{ count: number }>(`SELECT changes() AS count`).one().count;
		if (deleted !== 1) {
			throw new RepositoryError('not_found', 'Runtime event was not found.', 404);
		}
		this.deleteInferenceSubmissionsForSeq(seq);
		this.broadcastControl({ type: 'event_deleted', seq });
		return { seq, runId: row.run_id, type: row.type };
	}

	private eventsAfter(afterSeq: number, initialLimit?: number): BotRuntimeEvent[] {
		return this.runtimeEventsStore().eventsAfter(afterSeq, initialLimit);
	}

	private broadcast(event: BotRuntimeEvent): void {
		this.broadcastControl({ type: 'event', event });
	}

	private broadcastControl(message: unknown): void {
		const data = JSON.stringify(message);
		const sockets = typeof this.state.getWebSockets === 'function' ? this.state.getWebSockets() : [];
		for (const socket of sockets) {
			if (socket.readyState === WebSocket.OPEN) {
				socket.send(data);
			}
		}
	}

	/** Best-effort. A slow D1 release can leave the screen on "running" after the terminal event. */
	private notifyRuntimeReleased(runId: string): void {
		const data = JSON.stringify({ type: 'runtime_released', runId });
		let sockets: WebSocket[] = [];
		try {
			sockets = typeof this.state.getWebSockets === 'function' ? this.state.getWebSockets() : [];
		} catch (error) {
			console.warn('bot runtime release notice failed', error);
			return;
		}
		for (const socket of sockets) {
			try {
				if (socket.readyState === WebSocket.OPEN) socket.send(data);
			} catch (error) {
				console.warn('bot runtime release notice failed', error);
			}
		}
	}

	private async runtimeStatusIndexRow(botId: string): Promise<RuntimeStatusIndexRow | null> {
		return this.env.BICKR_D1.prepare(
			`SELECT
				enabled,
				status,
				active_run_id AS activeRunId,
				active_run_trigger AS activeRunTrigger,
				lease_expires_at AS leaseExpiresAt,
				next_due_at AS nextDueAt,
				last_error AS lastError,
				tick_interval_seconds AS tickIntervalSeconds,
				admission_token AS admissionToken
			 FROM bot_runtime_index
			 WHERE bot_id = ?`,
		)
			.bind(botId)
			.first<RuntimeStatusIndexRow>();
	}

	private async readStatus(botId: string): Promise<BotRuntimeStatus> {
		return this.statusFromIndexRow(botId, await this.runtimeStatusIndexRow(botId));
	}

	private statusFromIndexRow(botId: string, row: RuntimeStatusIndexRow | null): BotRuntimeStatus {
		const enabled = row?.enabled === 1;
		const stopRequest = this.runtimeStorageClearedAt ? undefined : this.stopRequestState();
		const pendingStopRunId = row?.status === 'running' && row.activeRunId && stopRequest?.runId === row.activeRunId
			? row.activeRunId
			: undefined;
		return {
			botId,
			enabled,
			status: row?.status ?? 'idle',
			...(row?.activeRunId ? { activeRunId: row.activeRunId } : {}),
			...(pendingStopRunId ? {
				pendingStopRunId,
				stopState: this.activeRunId === pendingStopRunId ? 'stopping' as const : 'recovery_pending' as const,
			} : {}),
			...(enabled && row?.nextDueAt ? { nextDueAt: row.nextDueAt } : {}),
			...(row?.lastError ? { lastError: row.lastError } : {}),
		};
	}

	/**
	 * `keepSnapshot` receives the index row when the reap only read it and
	 * wrote nothing, so the caller can use that read instead of a second one.
	 */
	private async reapStaleRun(
		botId: string, staleCutoff = new Date().toISOString(), keepSnapshot?: (row: RuntimeStatusIndexRow | null) => void,
	): Promise<boolean> {
		if (this.liveness.read()) {
			await this.reconcileRunJournal();
			return !this.liveness.read();
		}
		const row = await this.runtimeStatusIndexRow(botId);
		if (row?.status !== 'running') {
			keepSnapshot?.(row);
			return false;
		}
		// Every branch must win the D1 ownership transition before changing the
		// local event stream. The active_run_id CAS makes concurrent reapers
		// idempotent and leaves exactly one winner to append a terminal event.
		const enabled = row.enabled === 1;
		const runId = row.activeRunId;
		// Reaping is a release like any other, so the run's recorded trigger decides
		// the schedule here too: a spotlight visit that was stopped or ran past its
		// lease must leave the participant's own rhythm where it found it. Proposing
		// nothing is what preserves it (see releaseRuntimeRun).
		const keepsStandingSchedule = runKeepsStandingSchedule(recordedRunTrigger(row.activeRunTrigger));
		const rescheduleAfterReap = (now: string): string | null =>
			enabled && !keepsStandingSchedule ? new Date(Date.parse(now) + row.tickIntervalSeconds * 1000).toISOString() : null;
		if (runId && this.hasStopRequest(runId) && this.activeRunId !== runId) {
			const now = new Date().toISOString();
			const nextDueAt = rescheduleAfterReap(now);
			const reaped = await releaseRuntimeRun(this.env.BICKR_D1, {
				botId,
				runId,
				status: 'idle',
				nextDueAt,
				lastError: null,
				now,
			});
			if (!reaped || this.runtimeStorageClearedAt) return reaped;
			this.markPendingCompactionEventsFailed(runId, 'This Bickr visit was stopped.');
			if (!this.hasTerminalEvent(runId)) {
				this.appendEvent(runId, 'tick_stopped', { message: 'This Bickr visit was stopped.' });
			}
			this.clearStopRequest(runId);
			if (runId) this.notifyRuntimeReleased(runId);
			return true;
		}

		if (row.leaseExpiresAt !== null && row.leaseExpiresAt > staleCutoff) {
			keepSnapshot?.(row);
			return false;
		}
		const message = 'This Bickr visit took too long and closed before completion.';
		const now = new Date().toISOString();
		const nextDueAt = rescheduleAfterReap(now);
		const reaped = await releaseStaleRuntimeRun(this.env.BICKR_D1, {
			botId,
			runId,
			status: 'idle',
			nextDueAt,
			lastError: message,
			now,
			staleCutoff,
		});
		if (!reaped || this.runtimeStorageClearedAt) return reaped;
		if (runId && !this.hasTerminalEvent(runId)) {
			const context = await this.resultRenderContextForRows(botId, this.activeLoopMessageRows());
			if (this.runtimeStorageClearedAt) {
				this.notifyRuntimeReleased(runId);
				return true;
			}
			this.recordTickFailure(context, runId, {
				message,
				leaseExpiresAt: row.leaseExpiresAt,
			});
		}
		if (
			runId &&
			this.activeRunId === runId &&
			this.activeAbortController &&
			!this.activeAbortController.signal.aborted
		) {
			this.setStopRequest(runId);
			this.activeAbortController.abort();
		}
		if (runId) this.notifyRuntimeReleased(runId);
		return true;
	}

	private async releaseStaleRuntimeRow(
		botId: string,
		row: RuntimeStatusIndexRow,
		lastError: string | null,
		staleCutoff: string,
	): Promise<boolean> {
		const now = new Date().toISOString();
		const trigger = recordedRunTrigger(row.activeRunTrigger);
		const nextDueAt = row.enabled === 1 && !runKeepsStandingSchedule(trigger)
			? new Date(Date.parse(now) + row.tickIntervalSeconds * 1000).toISOString()
			: null;
		const released = await releaseStaleRuntimeRun(this.env.BICKR_D1, {
			botId,
			runId: row.activeRunId,
			status: 'idle',
			nextDueAt,
			lastError,
			now,
			staleCutoff,
		});
		if (released && row.activeRunId) this.notifyRuntimeReleased(row.activeRunId);
		return released;
	}

	private hasTerminalEvent(runId: string): boolean {
		const row = this.state.storage.sql
			.exec<{ found: number }>(
				`SELECT 1 AS found
				 FROM events
				 WHERE run_id = ?
				   AND type IN ('tick_completed', 'tick_failed', 'tick_stopped')
				 LIMIT 1`,
				runId,
			)
			.toArray()[0];
		return Boolean(row);
	}

	private async pauseBotAfterRuntimeFailure(
		botId: string, runId: string, pause: RuntimePauseIntent, signal: AbortSignal,
	): Promise<'confirmed' | 'superseded'> {
		const headers = new Headers({
			'content-type': 'application/json',
			'idempotency-key': `runtime-pause:${botId}:${runId}`,
			'x-bickr-user-id': pause.ownerUserId,
			'if-match': String(pause.revision),
			'x-bickr-scheduler': '1',
		});
		addInternalServiceAuthHeader(headers, this.env.INTERNAL_SERVICE_SECRET);
		const coordinatorId = this.env.USER_BOTS.idFromName(pause.ownerUserId);
		const response = await this.env.USER_BOTS.get(coordinatorId).fetch(new Request(
			internalServiceUrl(`/users/${encodeURIComponent(pause.ownerUserId)}/bots/${encodeURIComponent(botId)}`),
			{
				method: 'PATCH',
				signal,
				headers,
				body: JSON.stringify({ tickSettings: { enabled: false } }),
			},
		));
		// A changed revision means either our earlier attempt committed or a newer
		// owner edit supersedes it. Both retire the old pause intent.
		if (response.status === 412) return 'superseded';
		if (!response.ok) {
			throw new RepositoryError('server_error', 'Participant pause coordinator request failed.', response.status || 500);
		}
		return 'confirmed';
	}

	/**
	 * Maintenance routes are reachable only by this deployment's own schedulers
	 * and lifecycle operations. `fetch` has already established that the request
	 * carries the internal service secret; this additionally refuses a request
	 * forwarded on an owner's behalf, which no owner route ever sets.
	 */
	private requireInternalMaintenance(request: Request): void {
		if (request.headers.get('x-bickr-scheduler') !== '1') {
			throw new RepositoryError('forbidden', 'Runtime maintenance is internal only.', 403);
		}
	}

	private async requireOwnerOrInternal(request: Request, botId: string): Promise<void> {
		if (request.headers.get('x-bickr-scheduler') === '1') {
			return;
		}
		const userId = request.headers.get('x-bickr-user-id');
		if (!userId) {
			throw new RepositoryError('unauthorized', 'Authentication is required.', 401);
		}
		const row = await this.env.BICKR_D1.prepare(
			`SELECT owner_user_id AS ownerUserId FROM bots_index WHERE bot_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active'`,
		)
			.bind(botId)
			.first<{ ownerUserId: string }>();
		if (!row) {
			throw new RepositoryError('not_found', 'Bot not found.', 404);
		}
		if (row.ownerUserId !== userId) {
			throw new RepositoryError('forbidden', 'You can only inspect your own bots.', 403);
		}
	}
}

export function loopInputAudit(input: LoopInput): VisitAudit {
	return {
		kind: 'visit_audit',
		notificationCount: input.notifications.length,
		notifications: input.notifications.slice(0, 6).map(event => ({ id: event.id, type: event.type, kind: event.kind })),
		injectionCount: input.injections.length,
		injections: input.injections.slice(0, 4).map(text => truncateForContext(text, 1_200)),
		spotlightCount: input.spotlightContexts.length,
		ping: input.ping,
		...(input.toolUseReminder ? { toolUseReminder: truncateForContext(input.toolUseReminder, 1_200) } : {}),
	};
}

export async function buildRuntimeLoopInput(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	botId: string,
	notifications: NotificationDocument[],
	injections: string[],
	toolUseReminder?: string,
): Promise<RuntimeLoopInputBuild> {
	const notificationSeenItemsById: Record<string, SeenContentItem[]> = {};
	const messages: LoopNotification[] = [];
	for (const notification of notifications) {
		const forumContext = notification.event
			? null
			: await buildNotificationForumContext(kv, db, notification);
		const notificationSeenItems = new Map<string, SeenContentItem>();
		const sourceSeenItem = seenItemFromSource(notification.sourceObjectId);
		if (sourceSeenItem) {
			notificationSeenItems.set(`${sourceSeenItem.type}:${sourceSeenItem.id}`, sourceSeenItem);
		}
		const event = storedNotificationEvent(notification.event) ?? legacyNotificationEvent(notification, forumContext);
		if (event.id !== notification.id) throw new Error('Notification event ID does not match its document ID.');
		if (providerNotificationEventVisibleForBot(event, botId)) {
			messages.push(event);
			notificationSeenItemsById[event.id] = [...notificationSeenItems.values()];
		}
	}
	const spotlightContexts: SpotlightSyntheticContext[] = [];
	const manualInjections: string[] = [];
	for (const injection of injections) {
		const spotlightContext = parseSpotlightSyntheticContext(injection);
		if (spotlightContext) {
			spotlightContexts.push(spotlightContext);
		} else {
			manualInjections.push(injection);
		}
	}
	return {
		input: {
			notifications: messages,
			injections: manualInjections,
			spotlightContexts,
			ping: notifications.length === 0 && injections.length === 0,
			...(toolUseReminder ? { toolUseReminder } : {}),
		},
		notificationSeenItemsById,
	};
}

function spotlightActionScopeFromContexts(contexts: SpotlightSyntheticContext[]): SpotlightActionScope | undefined {
	const commentIds = new Set<string>();
	const authorBotIds = new Set<string>();
	const authorHandles = new Set<string>();
	for (const context of contexts) {
		for (const item of spotlightSyntheticToolChains(context).flatMap(chain => chain.content)) {
			commentIds.add(item.id);
			if (item.commentId) {
				commentIds.add(item.commentId);
			}
			authorBotIds.add(item.authorBotId);
			const handle = spotlightScopeHandle(item.authorHandle);
			if (handle) {
				authorHandles.add(handle);
			}
		}
	}
	if (commentIds.size === 0 && authorBotIds.size === 0 && authorHandles.size === 0) {
		return undefined;
	}
	return { commentIds, authorBotIds, authorHandles };
}

function spotlightScopeHandle(value: string | undefined): string | undefined {
	const stripped = value?.trim().replace(/^u\//i, '');
	return stripped ? normalizeHandleText(stripped) : undefined;
}

/**
 * Current payloads are built for exactly one recipient, so they are always
 * theirs to see. Only the pre-redesign fan-out could put somebody else's
 * follow or unfollow of a third party in a participant's list, and those
 * documents are hidden unless the participant is the one who was followed.
 */
export function providerNotificationEventVisibleForBot(event: StoredNotificationEvent, botId: string): boolean {
	if (event.kind !== 'legacy') {
		return true;
	}
	if (event.type !== 'profile_followed' && event.type !== 'profile_unfollowed') {
		return true;
	}
	if (event.deliveryReasons.some((reason) => reason !== 'followed_profile_activity')) {
		return true;
	}
	const target = runtimeRecord(event.target);
	const targetProfile = runtimeRecord(event.targetProfile);
	return stringValue(target.id) === botId || stringValue(targetProfile.id) === botId;
}

/**
 * Documents old enough to hold no stored event at all: the payload is rebuilt
 * from the forum context and stays in the legacy shape, which is the only one
 * that can express "whatever the notification type implies".
 */
function legacyNotificationEvent(notification: NotificationDocument, context: ForumContextResult | null): LegacyNotificationEvent {
	const content = context?.content ?? [];
	const rootCommentItem = content.find((item) => item.threadId === context?.threadId && !item.parentCommentId);
	const commentItem = context?.commentId ? content.find((item) => item.id === context.commentId) : undefined;
	const actorItem = commentItem ?? rootCommentItem;
	return {
		kind: 'legacy',
		id: notification.id,
		type: legacyNotificationEventType(notification.notificationType),
		createdAt: notification.createdAt,
		deliveryReasons: [legacyNotificationDeliveryReason(notification.notificationType)],
		message: notification.message,
		...(actorItem ? { actor: notificationProfileRefFromReadContent(actorItem) } : {}),
		...(notification.sourceObjectId ? { sourceObjectId: notification.sourceObjectId } : {}),
		...(context
			? {
					world: {
						id: context.worldId,
						handle: `w/${context.worldHandle}`,
					},
					forum: {
						id: context.forumId,
						handle: `f/${context.forumHandle}`,
					},
					thread: {
						id: context.threadId,
						title: context.title,
						...(rootCommentItem
							? {
									author: notificationProfileRefFromReadContent(rootCommentItem),
									text: rootCommentItem.body,
								}
							: {}),
					},
				}
			: {}),
		...(commentItem
			? {
					comment: {
						id: commentItem.id,
						threadId: commentItem.threadId,
						...(commentItem.parentCommentId ? { parentCommentId: commentItem.parentCommentId } : {}),
						author: notificationProfileRefFromReadContent(commentItem),
						text: commentItem.body,
					},
				}
			: {}),
	};
}

function legacyNotificationEventType(type: NotificationDocument['notificationType']): string {
	switch (type) {
		case 'reply':
		case 'mention':
			return 'comment_created';
		case 'personal_forum_post':
			return 'thread_created';
		case 'follow':
			return 'profile_followed';
		case 'unfollow':
			return 'profile_unfollowed';
		case 'vote':
			return 'vote_cast';
		case 'bootstrap':
			return 'bootstrap';
		case 'followed_activity':
		case 'interest':
		case 'system':
			return 'system';
	}
}

function legacyNotificationDeliveryReason(type: NotificationDocument['notificationType']): string {
	switch (type) {
		case 'reply':
			return 'direct_reply';
		case 'mention':
			return 'mention';
		case 'personal_forum_post':
			return 'personal_forum_post';
		case 'follow':
			return 'profile_followed_you';
		case 'unfollow':
			return 'profile_unfollowed_you';
		case 'vote':
			return 'vote_on_your_content';
		case 'followed_activity':
			return 'followed_profile_activity';
		case 'bootstrap':
			return 'bootstrap';
		case 'interest':
		case 'system':
			return 'system';
	}
}

function notificationProfileRefFromReadContent(item: SpotlightIncludedContent): NotificationProfileRef {
	return {
		id: item.authorBotId,
		username: `u/${item.authorHandle}`,
		displayName: item.authorDisplayName,
	};
}

export function parseSpotlightSyntheticContext(text: string): SpotlightSyntheticContext | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return null;
	}
	const record = runtimeRecord(parsed);
	if (record.kind !== 'spotlight_context' || !Array.isArray(record.content)) {
		return null;
	}
	const world = runtimeRecord(record.world);
	const forum = runtimeRecord(record.forum);
	const worldId = stringValue(world.id);
	const worldHandle = stringValue(world.handle);
	const forumId = stringValue(forum.id);
	const forumHandle = stringValue(forum.handle);
	const targetType = record.targetType === 'comments' ? 'comments' : record.targetType === 'threads' ? 'threads' : null;
	if (!worldId || !worldHandle || !forumId || !forumHandle || !targetType) {
		return null;
	}
	return {
		kind: 'spotlight_context',
		world: {
			id: worldId,
			handle: worldHandle,
			...(stringValue(world.name) ? { name: localizedTextValue(world.name) } : {}),
		},
		forum: {
			id: forumId,
			handle: forumHandle,
			...(stringValue(forum.description) ? { description: localizedTextValue(forum.description) } : {}),
		},
		targetType,
		...(typeof record.focus === 'string' && record.focus.trim() ? { focus: record.focus } : {}),
		threads: Array.isArray(record.threads)
			? record.threads
					.map(runtimeRecord)
					.map((thread) => ({
						id: stringValue(thread.id) ?? stringValue(thread.threadId) ?? '',
						threadId: stringValue(thread.threadId) ?? stringValue(thread.id) ?? '',
						// Old snapshots can lack a title. Do not invent authored content.
						title: localizedTextValue(thread.title),
						rootCommentId: stringValue(thread.rootCommentId) ?? '',
					}))
					.filter((thread) => thread.id && thread.threadId && thread.rootCommentId)
			: undefined,
		commentTargets: Array.isArray(record.commentTargets) ? record.commentTargets.flatMap<NonNullable<SpotlightSyntheticContext['commentTargets']>[number]>(value => {
			const target = runtimeRecord(value);
			const commentId = stringValue(target.commentId);
			const topCommentId = stringValue(target.topCommentId);
			if (!commentId || !topCommentId) return [];
			const ancestry = runtimeRecord(target.ancestry);
			const count = ancestry.count;
			const mine = ancestry.mine;
			if (ancestry.kind === 'complete' && typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
				&& count <= maxCommentReadDepth && typeof mine === 'number' && Number.isSafeInteger(mine) && mine >= 0 && mine <= count) {
				return [{ commentId, topCommentId, ancestry: { kind: 'complete' as const, count, mine } }];
			}
			return [{ commentId, topCommentId, ancestry: { kind: 'incomplete' as const } }];
		}) : undefined,
		content: record.content
			.map(runtimeRecord)
			.map(spotlightIncludedContentFromRecord)
			.filter((item): item is SpotlightIncludedContent => Boolean(item)),
	};
}

function isRuntimeReplyTool(name: string): boolean {
	return name === 'reply_to_comment' || name === 'make_additional_reply_to_the_same_comment';
}

function spotlightIncludedContentFromRecord(record: Record<string, unknown>): SpotlightIncludedContent | null {
	const type = record.type === 'comment' || record.type === 'thread' ? 'comment' : null;
	const id = stringValue(record.id);
	const threadId = stringValue(record.threadId);
	const authorBotId = stringValue(record.authorBotId);
	const authorHandle = stringValue(record.authorHandle);
	const authorDisplayName = localizedTextValue(record.authorDisplayName);
	const body = localizedTextValue(record.body);
	const createdAt = stringValue(record.createdAt);
	if (!type || !id || !threadId || !authorBotId || !authorHandle || !authorDisplayName.text || !body.text || !createdAt) {
		return null;
	}
	return {
		type,
		id,
		threadId,
		...(stringValue(record.commentId) ? { commentId: stringValue(record.commentId)! } : {}),
		...(stringValue(record.parentCommentId) ? { parentCommentId: stringValue(record.parentCommentId)! } : {}),
		authorBotId,
		authorHandle,
		authorDisplayName,
		...(stringValue(record.authorShortBio) ? { authorShortBio: localizedTextValue(record.authorShortBio) } : {}),
		...(typeof record.authorFollowing === 'boolean' ? { authorFollowing: record.authorFollowing } : {}),
		...(stringValue(record.title) ? { title: localizedTextValue(record.title) } : {}),
		body,
		createdAt,
		...(record.focused === true || legacyReadContentFocus(record) || record.target === true ? { focused: true as const } : {}),
		...(record.ancestorOnly === true ? { ancestorOnly: true } : {}),
		...(typeof record.hiddenDirectReplies === 'number' && Number.isSafeInteger(record.hiddenDirectReplies) && record.hiddenDirectReplies > 0 ? { hiddenDirectReplies: record.hiddenDirectReplies } : {}),
		...(record.alreadySeen === true ? { alreadySeen: true } : {}),
	};
}

type SyntheticReadToolChain = {
	toolName: 'read_thread_by_id' | 'read_comment_by_id';
	args: Record<string, unknown>;
	context: SpotlightSyntheticContext;
	targetCommentId?: string;
	targetThreadId: string;
	content: SpotlightIncludedContent[];
	upthread?: UpthreadNote;
};

function syntheticToolCall(runId: string, name: SyntheticToolCall['function']['name'], index: number, args: Record<string, unknown>): SyntheticToolCall {
	return {
		id: syntheticToolCallId(runId, index),
		type: 'function',
		function: {
			name,
			arguments: JSON.stringify(args),
		},
	};
}

function syntheticToolCallId(runId: string, index: number): string {
	return `synthetic_${runId}_${index}`;
}

function profileUsernamesFromToolResultContent(content: string | null | undefined): string[] {
	if (!content) {
		return [];
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return [];
	}
	const record = runtimeRecord(parsed);
	const handles = new Set<string>();
	if (Array.isArray(record.profiles)) {
		for (const profile of record.profiles) {
			const handle = profileHandleFromProfileRecord(runtimeRecord(profile));
			if (handle) {
				handles.add(handle);
			}
		}
	}
	const rootHandle = profileHandleFromProfileRecord(record);
	if (rootHandle) {
		handles.add(rootHandle);
	}
	return [...handles];
}

function profileHandleFromProfileRecord(record: Record<string, unknown>): string | null {
	if (!('displayName' in record) || !('shortBio' in record)) {
		return null;
	}
	return profileHandleFromUsername(record.username);
}

function profileHandleFromUsername(value: unknown): string | null {
	if (typeof value !== 'string') {
		return null;
	}
	let text = value.trim();
	while (text.toLowerCase().startsWith('u/')) {
		text = text.slice(2).trim();
	}
	try {
		return normalizeHandle(text);
	} catch {
		return null;
	}
}

export function spotlightSyntheticToolChains(context: SpotlightSyntheticContext): SyntheticReadToolChain[] {
	const byThread = Map.groupBy(context.content.filter(item => parseThreadRef(item.threadId) && parseCommentRef(item.id)), item => item.threadId);
	const rootByThread = new Map((context.threads ?? []).filter(thread => parseThreadRef(thread.threadId)).map(thread => [thread.threadId, thread.rootCommentId]));
	if (context.targetType === 'comments') {
		const linksByThread = new Map([...byThread].map(([threadId, items]) => [threadId, indexCommentLinks(items)]));
		const saved = new Map((context.commentTargets ?? []).map(target => [target.commentId, target]));
		return context.content.filter(item => (item.focused || item.target) && parseCommentRef(item.id) && parseThreadRef(item.threadId)).map(item => {
			const target = saved.get(item.id);
			const links = linksByThread.get(item.threadId)!;
			// Delivery of an old snapshot leaves its historical seen rows intact (issue #373).
			const { path, end } = commentParentPath(item, links.byId, target?.topCommentId ?? rootByThread.get(item.threadId));
			const content = path.reverse().map((comment, index): SpotlightIncludedContent => ({
				...comment, focused: comment.id === item.id ? true : undefined, target: undefined,
				ancestorOnly: comment.id !== item.id,
				...(index === 0 ? { parentCommentId: undefined } : {}),
			}));
			const focused = content.at(-1)!;
			if (path.length - 1 === maxCommentReadDepth) {
				const pathIds = new Set(path.map(comment => comment.id));
				const count = (links.children.get(focused.id) ?? []).filter(child => !pathIds.has(child.id)).length;
				if (count) focused.hiddenDirectReplies = Math.max(focused.hiddenDirectReplies ?? 0, count);
			}
			const ancestry = target?.ancestry;
			const upthread: UpthreadNote | undefined = end === 'depth' || ancestry?.kind === 'incomplete'
				? { kind: 'incomplete' }
				: ancestry?.kind === 'complete' && ancestry.count > 0
					? { kind: 'complete', count: ancestry.count, mine: ancestry.mine, topCommentId: content[0]!.id, next: ancestry.count }
					: undefined;
			return {
				toolName: 'read_comment_by_id', args: { form: 'single', commentIds: [item.id], includeParentComments: content.length - 1 },
				context, targetCommentId: item.id, targetThreadId: item.threadId, content, upthread,
			};
		});
	}
	const threadIds = new Set([...rootByThread.keys(), ...byThread.keys()]);
	return [...threadIds].map(threadId => {
		const rootId = rootByThread.get(threadId);
		const content = commentForest(byThread.get(threadId) ?? [], rootId).map(({ comment, hiddenDirectReplies }) => ({
			...comment,
			...(comment.id === rootId ? { parentCommentId: undefined } : {}),
			hiddenDirectReplies: Math.max(comment.hiddenDirectReplies ?? 0, hiddenDirectReplies),
		}));
		return { toolName: 'read_thread_by_id', args: { threadId }, context, targetThreadId: threadId, content };
	});
}

function spotlightFocusAssistantContent(text: BotText, contexts: readonly SpotlightSyntheticContext[]): string | null {
	// Focus text is validated at submission; preserve it verbatim through dedupe
	// and narration, including whitespace and the end of a long thought.
	const focuses = [...new Set(
		contexts
			.map((context) => context.focus)
			.filter((focus): focus is string => Boolean(focus?.trim())),
	)];
	if (focuses.length === 0) {
		return null;
	}
	if (focuses.length === 1) {
		return text.format('synthetic.spotlight.focus_one', { focus: focuses[0]! });
	}
	return text.format('synthetic.spotlight.focus_many', { focusList: focuses.map((focus) => `- ${focus}`).join('\n') });
}

export function spotlightReadInput(chain: SyntheticReadToolChain, tokenBudget: number): import('@bickr/shared/tool-results').ToolResultRead {
	const { context, toolName: operation, targetCommentId, targetThreadId, content } = chain;
	return {
		operation,
		context: '',
		contextDecision: { operation, tokenBudget, omittedReplyCount: 0, trimmedBodyCount: 0 },
		contextGuidance: { collapsedReplies: false, trimmedBodies: false },
		thread: spotlightThreadSummaryRecord(context, targetThreadId, content),
		...(targetCommentId ? { targetCommentId } : {}),
		...(chain.upthread ? { upthread: chain.upthread } : {}),
		content: readContentItemTree(content.map(item => spotlightReadContentItem(context, item))),
	};
}

function spotlightReadContentItem(context: SpotlightSyntheticContext, item: SpotlightIncludedContent): ReadContentItem {
	return {
		type: 'comment',
		id: item.id,
		threadId: item.threadId,
		...(item.commentId ? { commentId: item.commentId } : {}),
		...(item.parentCommentId ? { parentCommentId: item.parentCommentId } : {}),
		worldId: context.world.id,
		worldHandle: stripTypedHandle(context.world.handle, 'w'),
		forumId: context.forum.id,
		forumHandle: stripTypedHandle(context.forum.handle, 'f'),
		authorBotId: item.authorBotId,
		authorHandle: item.authorHandle,
		authorDisplayName: item.authorDisplayName,
		...(item.authorShortBio ? { authorShortBio: item.authorShortBio } : {}),
		...(typeof item.authorFollowing === 'boolean' ? { authorFollowing: item.authorFollowing } : {}),
		...(item.title ? { title: item.title } : {}),
		body: item.body,
		createdAt: item.createdAt,
		...(item.focused === true || item.target === true ? { focused: true as const } : {}),
		...(item.ancestorOnly ? { ancestorOnly: true } : {}),
		...(item.hiddenDirectReplies ? { replies: item.hiddenDirectReplies } : {}),
	};
}

function spotlightThreadSummaryRecord(
	context: SpotlightSyntheticContext,
	threadId: string,
	content: SpotlightIncludedContent[],
): import('@bickr/shared/tool-results').ToolResultRead['thread'] {
	const thread = (context.threads ?? []).find((item) => item.threadId === threadId || item.id === threadId);
	const root = content.find((item) => item.id === thread?.rootCommentId) ?? content.find((item) => !item.parentCommentId);
	const activityTimes = content
		.map((item) => item.createdAt)
		.filter(Boolean)
		.sort();
	const lastActivityAt = activityTimes[activityTimes.length - 1];
	return {
		id: threadId,
		worldId: context.world.id,
		forumId: context.forum.id,
		rootCommentId: thread?.rootCommentId,
		worldHandle: stripTypedHandle(context.world.handle, 'w'),
		forumHandle: stripTypedHandle(context.forum.handle, 'f'),
		title: stringValue(thread?.title) ?? stringValue(root?.title),
		authorBotId: root?.authorBotId,
		authorHandle: root?.authorHandle,
		authorDisplayName: root?.authorDisplayName,
		authorShortBio: root?.authorShortBio,
		authorFollowing: root?.authorFollowing,
		commentCount: content.filter((item) => item.type === 'comment').length,
		lastActivityAt,
	};
}

function stripTypedHandle(value: string, prefix: 'f' | 'u' | 'w'): string {
	const marker = `${prefix}/`;
	return value.toLowerCase().startsWith(marker) ? value.slice(marker.length) : value;
}

type TranslationInput = {
	text: string;
};

export function parseTranslationInput(input: unknown): TranslationInput {
	const record = runtimeRecord(input);
	return {
		text: requiredText(record.text, 'Translation text', 16_000),
	};
}

export type RuntimeMonitorBackfillCursor = {
	afterSeq: number;
	initialLimit?: number;
};

export function runtimeMonitorBackfillCursor(url: URL, cursorName: 'afterMessage' | 'afterEvent'): RuntimeMonitorBackfillCursor {
	const afterSeq = positiveCursorValue(url.searchParams.get(cursorName)) ?? positiveCursorValue(url.searchParams.get('after')) ?? 0;
	return afterSeq > 0 ? { afterSeq } : { afterSeq: 0, initialLimit: runtimeMonitorInitialBackfillLimit };
}

/** A missing or non-digit cursor is the first panel load. Zero is a real cursor. */
export function panelAfterEvent(value: string | null): number | undefined {
	if (value === null || !/^\d+$/.test(value)) return undefined;
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed)) return undefined;
	return parsed;
}

function panelAuthor(author: AgentLogAuthor): AgentLogAuthor {
	if (author.kind === 'tool_result') return { kind: 'tool_result', synthetic: author.synthetic };
	return { kind: author.kind };
}

function panelFailure(failure: AgentLogFailure): AgentLogFailure {
	switch (failure.kind) {
		case 'unknown': return { kind: 'unknown' };
		case 'timeout': return { kind: 'timeout' };
		case 'runtime_error': return { kind: 'runtime_error', message: failure.message };
		case 'provider_error': return { kind: 'provider_error', status: failure.status, errorType: failure.errorType, message: failure.message };
		case 'validation': return { kind: 'validation', issue: failure.issue, message: failure.message };
		case 'interrupted': return failure.response !== undefined ? { kind: 'interrupted', response: failure.response } : { kind: 'interrupted' };
		case 'dropped_invalid_output': return {
			kind: 'dropped_invalid_output',
			droppedCalls: failure.droppedCalls.map((call) => ({
				id: call.id,
				name: call.name,
				reason: call.reason,
				argumentsPreview: call.argumentsPreview,
			})),
		};
	}
}

function panelAttemptSummary(attempts: AgentLogAttemptSummary): AgentLogAttemptSummary {
	return {
		count: attempts.count,
		failures: attempts.failures.map((failure) => ({
			attemptId: failure.attemptId,
			outcome: panelFailure(failure.outcome),
		})),
	};
}

function panelCompactionOutcome(outcome: AgentLogCompactionOutcome): AgentLogCompactionOutcome {
	switch (outcome.kind) {
		case 'pending': return { kind: 'pending' };
		case 'skipped': return { kind: 'skipped' };
		case 'succeeded': return { kind: 'succeeded', summarySeq: outcome.summarySeq };
		case 'failed': return { kind: 'failed', error: panelFailure(outcome.error) };
		case 'partial': return {
			kind: 'partial',
			summarySeqs: [...outcome.summarySeqs],
			failedBatchCount: outcome.failedBatchCount,
			error: panelFailure(outcome.error),
		};
	}
}

function panelNotice(notice: AgentLogNotice): AgentLogNotice {
	switch (notice.kind) {
		case 'runtime_error':
			return { kind: 'runtime_error', message: notice.message, messageSeq: notice.messageSeq, sessionId: notice.sessionId };
		case 'dropped_output':
			return { kind: 'dropped_output', message: notice.message, messageSeq: notice.messageSeq };
		case 'request_failed':
			return { kind: 'request_failed', requestId: notice.requestId, attempts: panelAttemptSummary(notice.attempts) };
		case 'compaction_started':
			return {
				kind: 'compaction_started',
				sessionId: notice.sessionId,
				outcome: panelCompactionOutcome(notice.outcome),
				createdAt: notice.createdAt,
				requestCount: notice.requestCount,
				attemptCount: notice.attemptCount,
			};
	}
}

/** Message rows keep their text in `messages`. A message entry carries the sequence only. */
function panelLogEntry(entry: AgentLogEntry): PanelLogEntry {
	if (entry.kind === 'message') {
		return {
			kind: 'message',
			position: entry.position,
			messageSeq: entry.message.seq,
			author: panelAuthor(entry.author),
			requestId: entry.requestId,
			sessionId: entry.sessionId,
			attempts: entry.attempts ? panelAttemptSummary(entry.attempts) : null,
		};
	}
	if (entry.kind === 'live') {
		return {
			kind: 'live',
			position: entry.position,
			requestId: entry.requestId,
			runId: entry.runId,
			attempts: panelAttemptSummary(entry.attempts),
			partialResponse: entry.partialResponse,
			response: entry.response,
			...(entry.deltaRevision !== undefined ? { deltaRevision: entry.deltaRevision } : {}),
			...(entry.attemptId !== undefined ? { attemptId: entry.attemptId } : {}),
		};
	}
	return { kind: 'notice', position: entry.position, notice: panelNotice(entry.notice) };
}

function panelStatusReply(status: BotRuntimeStatus): PanelRuntimeStatus {
	return {
		botId: status.botId,
		enabled: status.enabled,
		status: status.status,
		...(status.activeRunId !== undefined ? { activeRunId: status.activeRunId } : {}),
		...(status.pendingStopRunId !== undefined ? { pendingStopRunId: status.pendingStopRunId } : {}),
		...(status.stopState !== undefined ? { stopState: status.stopState } : {}),
		...(status.nextDueAt !== undefined ? { nextDueAt: status.nextDueAt } : {}),
		...(status.manualCompaction ? { manualCompaction: status.manualCompaction } : {}),
	};
}

function positiveCursorValue(value: string | null): number | undefined {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return undefined;
	}
	return Math.floor(parsed);
}

export async function readOptionalJsonBody(request: Request): Promise<unknown> {
	const contentType = request.headers.get('content-type')?.toLowerCase() ?? '';
	if (!contentType.includes('application/json')) {
		return {};
	}
	const text = await request.text();
	if (!text.trim()) {
		return {};
	}
	try {
		return JSON.parse(text) as unknown;
	} catch (error) {
		if (error instanceof SyntaxError) {
			throw new InputError('Request body must be valid JSON.');
		}
		throw error;
	}
}

export async function translateForUser(
	env: Pick<Env, 'BICKR_D1' | 'BICKR_KV' | 'OPENROUTER_API_KEY' | 'OPENROUTER_BASE_URL' | 'OPENROUTER_MODEL'>,
	userId: string,
	text: string,
): Promise<string> {
	const user = await userById(env.BICKR_KV, userId);
	const version = await inferenceGraphReadVersion(env.BICKR_D1, userId);
	let settings: TranslationProviderSettings | null;
	if (version.cutoverVersion === 0) {
		settings = effectiveProviderSettingsForTranslation(user, env);
	} else {
		const graph = await canonicalTranslationInference(
			env.BICKR_D1,
			userId,
			env,
			Boolean(user.inferenceSettings?.translation?.enabled),
		);
		const prompt = trimmed(user.inferenceSettings?.translation?.prompt
			? localizedTextString(user.inferenceSettings.translation.prompt)
			: undefined) ?? botText(automaticInstructionLocale(user.language)).format('factory.translationPrompt');
		settings = graph ? {
			...graph.providerSettings,
			text: botText(automaticInstructionLocale(user.language)),
			prompt,
			// The applied structured-role value narrows from the resolved graph
			// settings; the requested intent is taken from the resolution itself,
			// where it is a required typed field rather than an optional one.
			toolCalls: translationToolCallStrategy(graph.providerSettings.toolCalls),
			toolCallRequest: graph.resolution.effective.toolCallIntent,
		} : null;
	}
	if (!settings) {
		throw new InputError('Enable inline translations in profile inference settings before translating text.');
	}
	return fetchProviderTranslation(settings, text, `user:${userId}:translation`);
}

async function fetchProviderTranslation(settings: TranslationProviderSettings, text: string, explicitSessionId: string): Promise<string> {
	const endpoint = providerChatCompletionsUrl(settings.baseUrl);
	const signal = new AbortController().signal;
	const headers: Record<string, string> = {
		'content-type': 'application/json',
	};
	if (settings.apiKey) {
		headers.authorization = `Bearer ${settings.apiKey}`;
	}
	const sessionId = await providerRequestSessionId('translation', providerTranslationRequest(settings, text).messages, explicitSessionId);
	let requestMessages = providerTranslationRequest(settings, text, sessionId).messages;
	let lastValidationError: ProviderStructuredOutputValidationError | null = null;
	for (let schemaAttempt = 0; schemaAttempt <= providerStructuredOutputRepairAttempts; schemaAttempt += 1) {
		const requestBody = {
			...providerTranslationRequest(settings, text, sessionId),
			messages: sanitizeProviderMessagesForRequest(requestMessages, providerReasoningHistoryReplay(settings)),
		};
		const response = await providerFetchWithHeaderTimeout(
			endpoint,
			{
				method: 'POST',
				headers,
				body: JSON.stringify(requestBody),
			},
			signal,
			providerRequestTimeoutMs,
		);
		if (!response.ok) {
			const bodyText = await readProviderErrorBody(response, signal);
			throw providerRequestErrorFromBody(response.status, settings.model, endpoint, bodyText);
		}
		const rawResponse = await readJsonResponseText(
			response,
			providerResponseBodyMaxBytes,
			signal,
			providerBodyReadTimeoutMs,
			() => new ProviderResponseBodyTimeoutError(providerBodyReadTimeoutMs),
		);
		let payload: ProviderCompactionResponsePayload;
		try {
			payload = JSON.parse(rawResponse) as ProviderCompactionResponsePayload;
		} catch {
			throw new ProviderRequestError(502, settings.model, endpoint, 'Provider translation response was not valid JSON.', { rawResponse });
		}
		try {
			return providerTranslationFromToolMessage(settings.text, payload.choices?.[0]?.message, rawResponse);
		} catch (error) {
			if (!(error instanceof ProviderStructuredOutputValidationError)) {
				throw error;
			}
			lastValidationError = error;
			if (schemaAttempt >= providerStructuredOutputRepairAttempts) {
				throw new ProviderRequestError(502, settings.model, endpoint, error.message, { rawResponse: error.rawResponse });
			}
			requestMessages = [...requestMessages, ...structuredOutputRepairMessages(error)];
		}
	}
	throw new ProviderRequestError(
		502,
		settings.model,
		endpoint,
		lastValidationError?.message ?? 'Provider translation response did not include translation.',
	);
}

export function sortBotsForCascadeDelete(bots: BotSummary[]): BotSummary[] {
	const byId = new Map(bots.map((bot) => [bot.id, bot]));
	const depthCache = new Map<string, number>();
	function cloneDepth(bot: BotSummary, visiting = new Set<string>()): number {
		const cached = depthCache.get(bot.id);
		if (cached !== undefined) {
			return cached;
		}
		if (visiting.has(bot.id)) {
			return 0;
		}
		visiting.add(bot.id);
		const sourceId = bot.cloneSource?.linked ? bot.cloneSource.sourceBotId : undefined;
		const source = sourceId ? byId.get(sourceId) : undefined;
		const depth = source ? cloneDepth(source, visiting) + 1 : 0;
		visiting.delete(bot.id);
		depthCache.set(bot.id, depth);
		return depth;
	}
	return [...bots].sort((left, right) => cloneDepth(right) - cloneDepth(left));
}

const avatarProviderRuntime = {
	chatCompletionsUrl: providerChatCompletionsUrl,
	imagesUrl: providerImagesUrl,
	fetchWithHeaderTimeout: providerFetchWithHeaderTimeout,
	readProviderErrorBody,
	requestErrorFromBody: providerRequestErrorFromBody,
	readJsonResponseText,
	responseBodyTimeoutError: (timeoutMs) => new ProviderResponseBodyTimeoutError(timeoutMs),
	requestError: (status, model, endpoint, body, options) => new ProviderRequestError(status, model, endpoint, body, options),
	isResponseBodySizeLimitError: (error): error is ResponseBodySizeLimitError => error instanceof ResponseBodySizeLimitError,
	isRequestError: (error): error is ProviderRequestError => error instanceof ProviderRequestError,
	isStructuredOutputValidationError: (error): error is ProviderStructuredOutputValidationError =>
		error instanceof ProviderStructuredOutputValidationError,
	sanitizeMessages: (messages, settings) => sanitizeProviderMessagesForRequest(messages, providerReasoningHistoryReplay(settings)),
	reasoningForSettings: providerReasoningForSettings,
	structuredOutputReasoningForSettings: providerAvatarDescriptionReasoningForSettings,
	readSse,
	streamErrorFromChunk: providerStreamErrorFromChunk,
	usageFromValue: providerUsageFromValue,
	metadataProviderName: openRouterMetadataProviderName,
	singleStringResponseFromMessage: providerSingleStringResponseFromMessage,
	isStoppedError: (error) => error instanceof TickStoppedError || isAbortError(error),
} satisfies AvatarProviderRuntime;

export const avatarProvider = createAvatarProvider(avatarProviderRuntime);

export function providerAvatarImageStreamChunk(chunk: unknown): ProviderAvatarImageStreamChunk {
	return avatarProvider.streamChunk(chunk);
}

export const avatarPromptSettingsRuntime = {
	effectiveProviderSettingsForBot,
	effectiveProviderSettingsForWorldPrompt,
	canonicalPromptProviderSettingsWithOverride,
	publicPromptProviderSettings,
} satisfies AvatarPromptSettingsRuntime;

export function requireAvatarBucket(env: Pick<Env, 'BICKR_R2'>): R2BucketLike {
	if (!env.BICKR_R2) {
		throw new InputError('BICKR_R2 must be configured before storing avatars.');
	}
	return env.BICKR_R2 as R2BucketLike;
}


function numberValue(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function integerValue(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
}

function providerUsageFromValue(value: unknown): ProviderUsage | undefined {
	const record = runtimeRecord(value);
	const promptTokens = integerValue(record.prompt_tokens);
	const completionTokens = integerValue(record.completion_tokens);
	const totalTokens = integerValue(record.total_tokens);
	if (promptTokens === undefined || completionTokens === undefined || totalTokens === undefined) {
		return undefined;
	}
	const promptDetails = runtimeRecord(record.prompt_tokens_details);
	const completionDetails = runtimeRecord(record.completion_tokens_details);
	return {
		promptTokens,
		completionTokens,
		totalTokens,
		cachedTokens: integerValue(promptDetails.cached_tokens) ?? 0,
		reasoningTokens: integerValue(completionDetails.reasoning_tokens) ?? 0,
		cost: numberValue(record.cost) ?? null,
		raw: record,
	};
}

function providerJsonRequestHeaders(settings: Pick<ProviderSettings, 'apiKey' | 'baseUrl'>): Record<string, string> {
	const headers: Record<string, string> = {
		'content-type': 'application/json',
	};
	if (settings.apiKey) {
		headers.authorization = `Bearer ${settings.apiKey}`;
	}
	if (isOpenRouterProviderBaseUrl(settings.baseUrl)) {
		headers[openRouterExperimentalMetadataHeader] = 'enabled';
	}
	return headers;
}

function providerStreamFetchResponse(response: ProviderStreamFetchResponse): Readonly<{
	stream: ReadableStream<Uint8Array>;
	responseId?: string;
	transportStatus?: number;
}> {
	if (response && typeof response === 'object' && 'stream' in response) {
		return response;
	}
	return { stream: response };
}

function openRouterGenerationIdFromHeaders(headers: Headers): string | undefined {
	return trimmed(headers.get(openRouterGenerationIdHeader) ?? undefined);
}

function openRouterMetadataProviderName(payload: unknown): string | null {
	const metadata = runtimeRecord(payload);
	const direct = normalizedProviderName(
		stringValue(metadata.provider_name) ?? stringValue(metadata.provider) ?? stringValue(metadata.selected_provider),
	);
	if (direct) {
		return direct;
	}

	const endpoints = runtimeRecord(metadata.endpoints);
	const available = Array.isArray(endpoints.available) ? endpoints.available.map(runtimeRecord) : [];
	const selectedEndpoint = available.find((item) => item.selected === true) ?? (available.length === 1 ? available[0] : undefined);
	const selectedProvider = normalizedProviderName(stringValue(selectedEndpoint?.provider) ?? stringValue(selectedEndpoint?.provider_name));
	if (selectedProvider) {
		return selectedProvider;
	}

	const attempts = Array.isArray(metadata.attempts) ? metadata.attempts.map(runtimeRecord) : [];
	const successfulAttempt = attempts.find((item) => {
		const status = numberValue(item.status);
		return status !== undefined && status >= 200 && status < 300;
	});
	const attemptProvider = normalizedProviderName(
		stringValue(successfulAttempt?.provider) ??
			stringValue(successfulAttempt?.provider_name) ??
			stringValue(attempts.at(-1)?.provider) ??
			stringValue(attempts.at(-1)?.provider_name),
	);
	return attemptProvider;
}

async function fetchOpenRouterGenerationProviderName(baseUrl: string, apiKey: string, providerResponseId: string): Promise<string | null> {
	const endpoint = openRouterGenerationMetadataUrl(baseUrl, providerResponseId);
	const signal = new AbortController().signal;
	const response = await providerFetchWithHeaderTimeout(
		endpoint,
		{
			method: 'GET',
			headers: {
				accept: 'application/json',
				authorization: `Bearer ${apiKey}`,
			},
		},
		signal,
		openRouterGenerationMetadataTimeoutMs,
	);
	if (!response.ok) {
		await readLimitedText(response.body, openRouterGenerationMetadataMaxBytes, {
			signal,
			timeoutMs: openRouterGenerationMetadataTimeoutMs,
			timeoutError: () => new ProviderResponseBodyTimeoutError(openRouterGenerationMetadataTimeoutMs),
		});
		return null;
	}
	return openRouterGenerationProviderNameFromPayload(
		await readJsonResponse(
			response,
			openRouterGenerationMetadataMaxBytes,
			signal,
			openRouterGenerationMetadataTimeoutMs,
			() => new ProviderResponseBodyTimeoutError(openRouterGenerationMetadataTimeoutMs),
		),
	);
}

function openRouterGenerationMetadataUrl(baseUrl: string, providerResponseId: string): string {
	const url = new URL(baseUrl);
	url.pathname = '/api/v1/generation';
	url.search = '';
	url.searchParams.set('id', providerResponseId.trim());
	return url.toString();
}

function openRouterGenerationProviderNameFromPayload(payload: unknown): string | null {
	return normalizedProviderName(stringValue(runtimeRecord(runtimeRecord(payload).data).provider_name));
}

function providerNameFromBaseUrl(baseUrl: string): string | null {
	try {
		return normalizedProviderName(new URL(baseUrl).hostname);
	} catch {
		return null;
	}
}

function normalizedProviderName(value: string | undefined): string | null {
	const trimmed = value?.trim();
	if (!trimmed) {
		return null;
	}
	return trimmed.slice(0, 120);
}

export function providerStreamErrorFromChunk(chunk: {
	id?: unknown;
	model?: unknown;
	usage?: unknown;
	error?: unknown;
}, transportStatus = 200): ProviderRequestError | null {
	return providerErrorFromEnvelope(chunk, transportStatus);
}

function providerErrorFromEnvelope(chunk: { id?: unknown; model?: unknown; usage?: unknown; error?: unknown }, transportStatus: number): ProviderRequestError | null {
	const error = runtimeRecord(chunk.error);
	if (Object.keys(error).length === 0) {
		return null;
	}
	const status = providerErrorStatus(error.code);
	const providerError = providerErrorCauseFromPayload(error, status);
	const message = providerError?.message ?? 'Provider returned error';
	const errorType = providerError?.errorType;
	const body = providerErrorExcerpt(errorType ? `${message} (${errorType})` : message);
	const responseId = stringValue(chunk.id);
	const responseModel = stringValue(chunk.model);
	const usage = providerUsageFromValue(chunk.usage);
	return new ProviderRequestError(status, responseModel ?? 'unknown', 'stream', body, {
		transportStatus,
		retryBody: providerErrorRetryBody(JSON.stringify(error)),
		...(providerError ? { providerError } : {}),
		rawResponse: JSON.stringify(chunk),
		...(responseId ? { responseId } : {}),
		...(responseModel ? { responseModel } : {}),
		...(usage ? { usage } : {}),
	});
}

function providerErrorStatus(value: unknown): number {
	const parsed = providerErrorStatusValue(value);
	return parsed ?? 502;
}

function providerErrorStatusValue(value: unknown): number | undefined {
	if (typeof value === 'number' && Number.isFinite(value)) {
		return Math.max(400, Math.floor(value));
	}
	if (typeof value === 'string' && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) {
			return Math.max(400, Math.floor(parsed));
		}
	}
	return undefined;
}

function providerResponseLogPayload(
	response: ProviderResponse,
	status: BotLoopMessageStatus,
	dropped: readonly DroppedProviderToolCall[] = [],
): Record<string, unknown> {
	return {
		status,
		...(response.responseId ? { responseId: response.responseId } : {}),
		...(response.responseModel ? { responseModel: response.responseModel } : {}),
		...(status === 'invalid' && response.responseProviderName
			? { responseProviderName: response.responseProviderName }
			: {}),
		...(status === 'invalid' && response.rawResponse
			? { rawResponse: response.rawResponse }
			: response.skippedRawResponse ? { rawResponse: response.skippedRawResponse } : {}),
		...(status === 'invalid' && response.skippedRawResponse
			? { skippedRawResponse: response.skippedRawResponse }
			: {}),
		...(dropped.length > 0
			? {
					droppedToolCalls: dropped.map((call) => ({
						id: call.id,
						name: call.name,
						reason: call.reason,
					})),
				}
			: {}),
		message: {
			role: 'assistant',
			content: response.content || null,
			...(response.reasoning || response.reasoningFormat === readableReasoningFormat ? { reasoning: response.reasoning } : {}),
			...(response.reasoningFormat === readableReasoningFormat ? { reasoning_format: readableReasoningFormat } : {}),
			...(response.reasoningDetails.length > 0 ? { reasoning_details: response.reasoningDetails } : {}),
			...(response.toolCalls.length > 0 ? { tool_calls: response.toolCalls } : {}),
		},
		...(response.usage
			? {
					usage: {
						promptTokens: response.usage.promptTokens,
						completionTokens: response.usage.completionTokens,
						totalTokens: response.usage.totalTokens,
						cachedTokens: response.usage.cachedTokens,
						reasoningTokens: response.usage.reasoningTokens,
						cost: response.usage.cost,
						raw: response.usage.raw,
					},
				}
			: {}),
	};
}

function centralInferenceUsageRecord(bot: BotDocument, row: ProviderUsageExportRow, exportedAt: string): BotInferenceUsageRecord {
	return {
		botId: bot.id,
		ownerUserId: bot.ownerUserId,
		homeWorldId: bot.homeWorldId,
		homeWorldHandle: bot.homeWorldHandle,
		sourceUsageId: row.id,
		runId: row.run_id,
		requestSeq: row.request_seq,
		createdAt: row.created_at,
		requestedModel: row.requested_model,
		responseModel: row.response_model,
		model: row.model,
		contextWindowTokens: row.context_window_tokens,
		providerBaseUrl: row.provider_base_url,
		providerName: row.provider_name,
		promptTokens: row.prompt_tokens,
		completionTokens: row.completion_tokens,
		totalTokens: row.total_tokens,
		cachedTokens: row.cached_tokens,
		reasoningTokens: row.reasoning_tokens,
		cost: row.cost,
		exportedAt,
	};
}

function emptyUsageTotals(): BotTokenUsageTotals {
	return {
		requestCount: 0,
		promptTokens: 0,
		completionTokens: 0,
		totalTokens: 0,
		cachedTokens: 0,
		reasoningTokens: 0,
		cost: null,
	};
}

function addUsageRow(total: BotTokenUsageTotals, row: ProviderUsageRow): void {
	total.requestCount += 1;
	total.promptTokens += row.prompt_tokens;
	total.completionTokens += row.completion_tokens;
	total.totalTokens += row.total_tokens;
	total.cachedTokens += row.cached_tokens;
	total.reasoningTokens += row.reasoning_tokens;
	if (row.cost !== null) {
		total.cost = (total.cost ?? 0) + row.cost;
	}
}

function compareTokenUsageModelBreakdowns(left: BotTokenUsageModelBreakdown, right: BotTokenUsageModelBreakdown): number {
	const model = left.model.localeCompare(right.model);
	if (model !== 0) {
		return model;
	}
	const tokens = right.totalTokens - left.totalTokens;
	if (tokens !== 0) {
		return tokens;
	}
	return left.providerName.localeCompare(right.providerName);
}

function sevenDayUsageBuckets(windowStartMs: number, rows: ProviderUsageRow[]): BotTokenUsageBucket[] {
	const buckets = Array.from({ length: 7 }, (_, index) => {
		const bucketStartMs = windowStartMs + index * dayMs;
		return {
			...emptyUsageTotals(),
			bucketStart: new Date(bucketStartMs).toISOString(),
			bucketEnd: new Date(bucketStartMs + dayMs).toISOString(),
		};
	});
	for (const row of rows) {
		const usedAt = Date.parse(row.created_at);
		if (!Number.isFinite(usedAt) || usedAt < windowStartMs) {
			continue;
		}
		const bucketIndex = Math.min(6, Math.max(0, Math.floor((usedAt - windowStartMs) / dayMs)));
		const bucket = buckets[bucketIndex];
		if (bucket) {
			addUsageRow(bucket, row);
		}
	}
	return buckets;
}

function tokenUsageAverageDays(rows: ProviderUsageRow[], windowEndMs: number): number {
	if (rows.length === 0) {
		return 0;
	}
	const firstUsedAt = Date.parse(rows[0]?.created_at ?? '');
	if (!Number.isFinite(firstUsedAt) || !Number.isFinite(windowEndMs) || firstUsedAt >= windowEndMs) {
		return 1;
	}
	return Math.min(7, Math.max(1, Math.ceil((windowEndMs - firstUsedAt) / dayMs)));
}

function compactedSummaryForContext(payload: unknown): string {
	const summary = stringValue(runtimeRecord(payload).summary);
	if (!summary) {
		return '';
	}
	return storedCompactionSummary(summary);
}

function deterministicCompactionSummary(previousSummary: string, recentActivity: string): string {
	return storedCompactionSummary([previousSummary.trim(), recentActivity.trim()].filter(Boolean).join('\n'));
}

function storedCompactionSummary(summary: string): string {
	return summary.trim();
}

// Used only by migrateLegacyLoopMessages. Retire with its legacyHistoryDone census gate.
function storedMemorySummary(summary: string): string {
 const memory = storedCompactionSummary(summary);
 return memory ? botText('en').format('compaction.legacy.memory', { memory }) : '';
}

function injectedThoughtAssistantContent(context: BotText, value: string, payload: Record<string, unknown>): string {
	const kind = stringValue(payload.kind) ?? 'manual';
	const normalized = normalizeInjectedThoughtText(value);
	if (kind === 'spotlight') {
		return context.format('synthetic.spotlight.attention', { thought: truncateForContext(normalized, 8_000) });
	}
	return truncateForContext(normalized, 8_000);
}

function normalizeInjectedThoughtText(text: string): string {
	return text;
}

export function apiErrorPayload(value: unknown): ApiErrorPayload | null {
	const record = runtimeRecord(value);
	const code = stringValue(record.error);
	const message = stringValue(record.message);
	if (record.ok !== false || !code || !message || (code !== 'maintenance' && !apiErrorCodes.has(code as ApiErrorPayload['error']))) {
		return null;
	}
	let details = apiErrorDetails(record.details);
	if (code === 'maintenance' && !details?.botIssue) {
		details = { ...details, botIssue: botServiceIssue('issue.service.maintenanceUnavailable', {}) };
	}
	return {
		ok: false,
		// Maintenance is a known service refusal with its own typed issue.
		error: code === 'maintenance' ? 'server_error' : code as ApiErrorPayload['error'],
		message,
		...(details ? { details } : {}),
	};
}

const apiErrorCodes = new Set<ApiErrorPayload['error']>([
	'bad_request',
	'client_outdated',
	'conflict',
	'forbidden',
	'not_found',
	'oauth_error',
	'server_error',
	'service_busy',
	'service_busy_unknown_outcome',
	'unauthorized',
]);

/**
 * Typed error details this runtime understands, revalidated on the way in.
 *
 * The service boundary is untyped JSON, so each detail is validated
 * independently and an unrecognized one is dropped rather than trusted. A
 * detail that fails validation must not take the others with it: a read-only
 * conflict carries no existingThread, and a duplicate-title conflict carries no
 * forumWriteCause.
 */
function apiErrorDetails(value: unknown): ApiErrorPayload['details'] | undefined {
	const details = runtimeRecord(value);
	const existingThread = apiErrorExistingThread(details.existingThread);
	const forumWriteCause = apiErrorForumWriteCause(details.forumWriteCause);
	const followCause = details.followCause === 'self_follow' || details.followCause === 'batch_rolled_back' ? details.followCause : undefined;
	const botIssue = details.botIssue !== undefined ? projectPublicBotServiceIssue(details.botIssue) : null;
	const instructionLanguageCause = details.instructionLanguageCause === 'source_not_linked' ? details.instructionLanguageCause : undefined;
	if (!existingThread && !forumWriteCause && !followCause && !botIssue && !instructionLanguageCause) {
		return undefined;
	}
	return {
		...(botIssue ? { botIssue } : {}),
		...(instructionLanguageCause ? { instructionLanguageCause } : {}),
		...(existingThread ? { existingThread } : {}),
		...(forumWriteCause ? { forumWriteCause } : {}),
		...(followCause ? { followCause } : {}),
	};
}

function apiErrorExistingThread(value: unknown): NonNullable<ApiErrorPayload['details']>['existingThread'] {
	const existingThread = runtimeRecord(value);
	const id = stringValue(existingThread.id);
	const title = stringValue(existingThread.title);
	const worldHandle = stringValue(existingThread.worldHandle);
	const forumHandle = stringValue(existingThread.forumHandle);
	const urlPath = stringValue(existingThread.urlPath);
	if (!id || !title || !worldHandle || !forumHandle || !urlPath) {
		return undefined;
	}
	return {
		id,
		title: localizedTextValue(existingThread.title, title),
		worldHandle,
		forumHandle,
		urlPath,
	};
}

const forumWriteErrorCauses = new Set<ForumWriteErrorCause>(['forum_read_only']);

function apiErrorForumWriteCause(value: unknown): ForumWriteErrorCause | undefined {
	const cause = stringValue(value);
	return cause && forumWriteErrorCauses.has(cause as ForumWriteErrorCause) ?
		cause as ForumWriteErrorCause
	:	undefined;
}

export function repositoryErrorCode(code: ApiErrorPayload['error']): RepositoryError['code'] {
	if (code === 'oauth_error' || code === 'service_busy' || code === 'service_busy_unknown_outcome') {
		return 'server_error';
	}
	if (code === 'client_outdated') {
		return 'bad_request';
	}
	return code;
}

function runtimeContextLine(row: RuntimeRow, selfBotId?: string): string {
	const payload = parsePayloadJson(row.payload_json);
	return formatRuntimeEventForContext(row.type, payload, {
		selfBotId,
		runId: row.run_id,
		seq: row.seq,
	});
}

/** One-time adapter for pre-localization events. Unsupported diagnostic events never enter memory.
 * Retire with migrateLegacyLoopMessages after the legacyHistoryDone fleet census
 * and retirement of old history writers from the rollback window.
 */
export function formatRuntimeEventForContext(
 type: BotRuntimeEventType,
 payload: Record<string, unknown>,
 details: { runId?: string; seq?: number; selfBotId?: string } = {},
): string {
 // The retained source events come from releases whose instructions were English.
 const text = botText('en');
 const quoted = (value: string) => markdownQuoteForContext(value, 700);
 // Old events can lack identity. An empty ID cannot match a stored author ID,
 // so these records retain handles without guessing which author is the reader.
 const context = providerSerializationContext(text, { botId: details.selfBotId ?? '' }, undefined, null);
 const data = (value: unknown) => quoted(JSON.stringify(value) ?? '');
 switch (type) {
  case 'tool_call': {
   const toolName = canonicalToolName(stringValue(payload.name) ?? 'unknown_tool');
   return text.format('compaction.history.action', { toolName, arguments: safeContextText(JSON.stringify(providerToolArgs(toolName, runtimeRecord(payload.args))), 700) });
  }
  case 'tool_result': return text.format('compaction.legacy.result', { toolName: canonicalToolName(stringValue(payload.name) ?? 'unknown_tool'), result: data(providerLegacyToolResultPayload(canonicalToolName(stringValue(payload.name) ?? 'unknown_tool'), payload.result, runtimeRecord(payload.args), context, payload.envelope)) });
  case 'reasoning_message': return text.format('compaction.history.thought', { content: quoted(stringValue(payload.content) ?? '') });
  case 'assistant_message': return text.format('compaction.history.written', { content: quoted(stringValue(payload.content) ?? '') });
  case 'thought_injected': return text.format('compaction.legacy.thought', { thought: quoted(stringValue(payload.text) ?? '') });
  case 'input': return text.format('compaction.legacy.input', { input: data(providerLegacyInputPayload(payload, context)) });
  default: return '';
 }
}

function toolFailureAssistantContent(text: BotText, failure: ToolFailurePayload): string | null {
	return selfCorrectionMessageForToolFailurePayload(text, failure);
}

export function selfCorrectionMessageForToolFailurePayload(text: BotText, failure: ToolFailurePayload): string | null {
	const join = (sentences: readonly string[]) => sentences.join(text.format('formatting.sentenceSeparator'));
	const location = (path: string | undefined) => path ? [text.format('recovery.location', { path })] : [];
	if (failure.forumWriteCause === 'forum_read_only') {
		const forum = stringValue(failure.args.forumHandle)?.replace(/^f\//, '');
		return forum ? text.format('recovery.read_only.named', { forum }) : text.format('recovery.read_only.unnamed');
	}
	if (failure.toolName === 'create_thread' && failure.code === 'conflict' && (failure.existingThreadRef || failure.existingThreadId)) {
		const threadRef = failure.existingThreadRef ?? formatThreadRef(failure.existingThreadId!);
		return join([failure.existingForumHandle
			? text.format('recovery.duplicate_title.named', { threadRef, forum: failure.existingForumHandle })
			: text.format('recovery.duplicate_title.unnamed', { threadRef }), ...location(failure.existingUrlPath)]);
	}
	if (failure.toolName === 'reply_to_comment' && failure.code === 'already_replied') {
		const commentRef = failure.targetCommentRef ?? (failure.targetCommentId ? formatCommentRef(failure.targetCommentId) : null);
		const threadRef = failure.existingThreadRef ?? (failure.existingThreadId ? formatThreadRef(failure.existingThreadId) : null);
		const firstReply = failure.existingReplies?.[0];
		const replyRef = firstReply?.commentRef ?? (firstReply?.commentId ? formatCommentRef(firstReply.commentId) : null);
		return join([commentRef ? text.format('recovery.already_replied.comment', { ref: commentRef })
			: threadRef ? text.format('recovery.already_replied.thread', { ref: threadRef }) : text.format('recovery.already_replied.there'),
			...(replyRef ? [text.format('recovery.already_replied.reply', { ref: replyRef })] : []),
			...location(firstReply?.urlPath), text.format('recovery.already_replied.next')]);
	}
	if (failure.toolName === 'reply_to_comment' && failure.code === 'duplicate_comment') {
		const commentRef = failure.existingCommentRef ?? (failure.existingCommentId ? formatCommentRef(failure.existingCommentId) : null);
		const threadRef = failure.existingThreadRef ?? (failure.existingThreadId ? formatThreadRef(failure.existingThreadId) : null);
		return join([text.format('recovery.duplicate_comment.base'),
			...(commentRef ? [text.format('recovery.duplicate_comment.comment', { ref: commentRef })] : []),
			...(threadRef ? [text.format('recovery.duplicate_comment.thread', { ref: threadRef })] : []),
			...location(failure.existingUrlPath), text.format('recovery.duplicate_comment.next')]);
	}
	if (failure.toolName === 'follow_profile' && failure.followCause === 'self_follow') {
		return followToolSelfCorrectionMessage(text, 'follow_profile', historyUsernames(failure.args).map((username) => ({ username, reason: 'self_follow' })));
	}
	if ((failure.toolName === 'follow_profile' || failure.toolName === 'unfollow_profile') && failure.code === 'not_found') {
		return followToolSelfCorrectionMessage(text, failure.toolName, historyUsernames(failure.args).map((username) => ({ username, reason: 'profile_not_found' })));
	}
	return null;
}

function safeContextText(text: string, limit: number): string {
	return truncateForContext(text.replace(/\s+/g, ' ').trim(), limit);
}

function markdownQuoteForContext(text: string, limit: number): string {
	const prepared = truncateForContext(text.trim(), limit).trim();
	if (!prepared) {
		return '> (empty)';
	}
	return prepared
		.split(/\r?\n/)
		.map((line) => `> ${line}`)
		.join('\n');
}

function historyUsernames(args: Record<string, unknown>): string[] {
	return historyProfileTargets(args).map((target) => target.username);
}

function historyProfileTargets(args: Record<string, unknown>): FollowToolHistoryTarget[] {
	if (Array.isArray(args.targets)) {
		return args.targets
			.map((item) => {
				const record = runtimeRecord(item);
				const username = stringValue(record.username) ?? stringValue(record.handle);
				if (!username) {
					return null;
				}
				const reason = localizedArgumentText(record.reason);
				return {
					username: `u/${username.replace(/^u\//i, '')}`,
					...(reason ? { reason } : {}),
				};
			})
			.filter((item): item is FollowToolHistoryTarget => item !== null);
	}
	const usernames = Array.isArray(args.usernames) ? args.usernames : [args.username];
	const reason = localizedArgumentText(args.reason);
	return usernames
		.map((value) => stringValue(value))
		.filter((value): value is string => Boolean(value))
		.map((value) => ({
			username: `u/${value.replace(/^u\//i, '')}`,
			...(reason ? { reason } : {}),
		}));
}

const botEmbeddingModel = '@cf/google/embeddinggemma-300m';

type EmbeddingResponse = {
	data?: number[][];
	shape?: number[];
};

type BotVectorEnv = Pick<Env, 'AI' | 'BICKR_SEARCH_VECTORIZE' | 'BICKR_D1' | 'BICKR_KV'>;

export async function upsertBotVector(env: BotVectorEnv, bot: BotSummary): Promise<void> {
	await upsertBotSearchVector(env, bot);
}

export async function deleteBotVector(env: BotVectorEnv, botId: string): Promise<void> {
	await deleteSearchVector(env, 'bot', botId);
}

async function vectorSearchBots(
	env: RuntimeDataBindings & Pick<Env, 'AI' | 'BICKR_SEARCH_VECTORIZE'>, worldId: string, query: string, limit: number, beforeDispatch: () => void,
): Promise<BotSearchResult[]> {
	if (!env.AI || !env.BICKR_SEARCH_VECTORIZE || !query.trim()) {
		return [];
	}
	const vectorIndex = env.BICKR_SEARCH_VECTORIZE;
	try {
		const vector = await embedText(env, query, beforeDispatch);
		if (!vector) {
			return [];
		}
		const matches = await retryIdempotentCloudflareBinding('Profile vector query', () =>
			withStandaloneTimeout('Profile vector query', vectorBindingTimeoutMs, () => {
				beforeDispatch();
				return vectorIndex.query(vector, {
					topK: Math.max(1, Math.min(50, limit)),
					returnMetadata: true,
					filter: { worldId },
				});
			}),
		);
		const results: BotSearchResult[] = [];
		for (const match of matches.matches) {
			const bot = await botById(env.BICKR_KV, env.BICKR_D1, match.id);
			if (bot.homeWorldId === worldId) {
				results.push({
					...botPublicProfile(bot),
					score: match.score,
					source: 'vector',
				});
			}
		}
		return results;
	} catch (error) {
		if (error instanceof TickStoppedError) throw error;
		console.warn('bot vector search failed; falling back to text search', error);
		return [];
	}
}

async function embedText(env: Pick<Env, 'AI'>, text: string, beforeDispatch: () => void): Promise<number[] | null> {
	if (!env.AI) {
		return null;
	}
	const ai = env.AI;
	const response = await retryIdempotentCloudflareBinding('Profile embedding', () =>
		withStandaloneTimeout(
			'Profile embedding',
			vectorBindingTimeoutMs,
			() => {
				beforeDispatch();
				return ai.run(botEmbeddingModel, { text: [text] }) as Promise<EmbeddingResponse>;
			},
		),
	);
	return response.data?.[0] ?? null;
}

function retryIdempotentCloudflareBinding<T>(operation: string, run: () => Promise<T>): Promise<T> {
	return retryCloudflareOperation({
		operation,
		run,
		maxAttempts: cloudflareBindingRetryMaxAttempts,
		initialDelayMs: cloudflareBindingRetryInitialDelayMs,
		maxDelayMs: cloudflareBindingRetryMaxDelayMs,
		shouldRetry: isCloudflareRateLimitError,
	});
}

function seenItemFromSource(sourceObjectId: string | undefined): { type: 'thread' | 'comment'; id: string } | null {
	return parseObjectRef(sourceObjectId) ?? null;
}

function uniqueSeenContentItems(items: SeenContentItem[]): SeenContentItem[] {
	const byKey = new Map<string, SeenContentItem>();
	for (const item of items) {
		byKey.set(`${item.type}:${item.id}`, item);
	}
	return [...byKey.values()];
}

function providerChatCompletionsUrl(baseUrl: string): string {
	const normalized = baseUrl.replace(/\/+$/, '');
	return normalized.endsWith('/chat/completions') ? normalized : `${normalized}/chat/completions`;
}

function providerImagesUrl(baseUrl: string): string {
	const normalized = baseUrl.replace(/\/+$/, '');
	if (normalized.endsWith('/images')) {
		return normalized;
	}
	if (normalized.endsWith('/chat/completions')) {
		return `${normalized.slice(0, -'/chat/completions'.length)}/images`;
	}
	return `${normalized}/images`;
}

function estimateTextTokens(text: string): number {
	return approximateTextTokens(text);
}

function providerTokenCalibrationRequestCharacterCount(request: ProviderTokenCalibrationRequestShape): number {
	return (
		chatMessagesCharacterCount(request.messages) +
		JSON.stringify(request.tools ?? []).length +
		JSON.stringify(request.response_format ?? {}).length
	);
}

function isProviderCompactionOutputLimitFailure(error: unknown): boolean {
	return (
		error instanceof ProviderCompactionOutputLimitError ||
		(error instanceof ProviderCompactionRequestError && error.originalError instanceof ProviderCompactionOutputLimitError)
	);
}

function requestIncludesOpenRouterServerTools(request?: Pick<ProviderCompactionRequest, 'tools'>): boolean {
	return request?.tools?.some((tool) => tool.type.startsWith('openrouter:')) === true;
}

export function textTokenCalibrationFromProviderTokenCalibrationSamples(
	rows: readonly {
		prompt_tokens: number;
		request_characters: number;
	}[],
): TextTokenCalibration {
	const samples: number[] = [];
	for (const row of rows) {
		const promptTokens = Math.max(0, Number(row.prompt_tokens));
		const requestCharacters = Math.max(0, Number(row.request_characters));
		addTokenCalibrationSample(samples, promptTokens, requestCharacters);
	}

	if (samples.length === 0) {
		return {
			tokensPerCharacter: fallbackTokensPerCharacter,
			sampleCount: 0,
		};
	}
	const sortedSamples = [...samples].sort((left, right) => left - right);
	const middle = Math.floor(sortedSamples.length / 2);
	const median = sortedSamples.length % 2 === 1 ? sortedSamples[middle]! : (sortedSamples[middle - 1]! + sortedSamples[middle]!) / 2;
	return {
		tokensPerCharacter: clampNumber(median, minCalibratedTokensPerCharacter, maxCalibratedTokensPerCharacter),
		sampleCount: sortedSamples.length,
	};
}

export function textTokenCalibrationFromPromptHistory(
	rows: readonly {
		event_seq: number;
		run_id: string;
		purpose: BotInferenceSubmissionPurpose;
		messages_json: string;
		prompt_tokens: number;
	}[],
): TextTokenCalibration {
	return textTokenCalibrationFromProviderTokenCalibrationSamples(
		rows.map((row) => ({
			prompt_tokens: row.prompt_tokens,
			request_characters: chatMessagesCharacterCountFromJson(row.messages_json),
		})),
	);
}

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function parsePayloadJson(payloadJson: string): Record<string, unknown> {
	try {
		return runtimeRecord(JSON.parse(payloadJson) as unknown);
	} catch {
		return {};
	}
}

function addTokenCalibrationSample(samples: number[], tokens: number, characters: number): void {
	if (tokens <= 0 || characters < 80) {
		return;
	}
	samples.push(clampNumber(tokens / characters, minCalibratedTokensPerCharacter, maxCalibratedTokensPerCharacter));
}

function chatMessagesCharacterCountFromJson(messagesJson: string): number {
	const messages = parseChatMessagesJson(messagesJson);
	return messages ? chatMessagesCharacterCount(messages) : 0;
}

function parseChatMessagesJson(messagesJson: string): ChatMessage[] | null {
	try {
		const parsed = JSON.parse(messagesJson) as unknown;
		return Array.isArray(parsed) ? (parsed as ChatMessage[]) : null;
	} catch {
		return null;
	}
}

function chatMessagesArePrefix(prefix: readonly ChatMessage[], messages: readonly ChatMessage[]): boolean {
	if (prefix.length > messages.length) {
		return false;
	}
	for (let index = 0; index < prefix.length; index += 1) {
		if (JSON.stringify(prefix[index]) !== JSON.stringify(messages[index])) {
			return false;
		}
	}
	return true;
}

function clampNumber(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

export function truncateForContext(text: string, maxLength: number): string {
	const repaired = repairInvalidUnicodeText(text);
	if (repaired.length <= maxLength) {
		return repaired;
	}
	return `${unicodeSafeSlice(repaired, Math.max(0, maxLength - 1))}…`;
}

export function providerRequestErrorFromBody(
	status: number,
	model: string,
	endpoint: string,
	body: ProviderErrorBody,
): ProviderRequestError {
	const providerError = body.truncated ? undefined : providerErrorCauseFromPayload(parseJsonValue(body.text), status);
	return new ProviderRequestError(status, model, endpoint, body.excerpt, {
		retryBody: providerErrorRetryBody(body.text || body.excerpt, body.truncated),
		// An empty raw response keeps the diagnostic separate from provider output.
		...(body.text === '' ? { rawResponse: '' } : {}),
		...(providerError ? { providerError } : {}),
	});
}

const openRouterRoutingSteps = new Map<string, 'allowed_providers' | 'ignored_providers' | 'tool_compatibility'>([
	['Filter by Allowed Providers', 'allowed_providers'],
	['Filter by Ignored Providers', 'ignored_providers'],
	['Filter by Tool Compatibility', 'tool_compatibility'],
]);

function providerErrorList(value: unknown): string[] | undefined {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined;
}

function providerErrorCauseFromPayload(payload: unknown, fallbackStatus: number): ProviderErrorCause | undefined {
	const payloadRecord = runtimeRecord(payload);
	const errorRecord = runtimeRecord(payloadRecord.error);
	const record = Object.keys(errorRecord).length > 0 ? errorRecord : payloadRecord;
	if (Object.keys(record).length === 0) {
		return undefined;
	}
	const metadata = runtimeRecord(record.metadata);
	const status = providerErrorStatusValue(record.code) ?? fallbackStatus;
	const message = stringValue(record.message);
	const errorType = stringValue(metadata.error_type);
	const providerName = normalizedProviderName(
		stringValue(metadata.provider_name) ?? stringValue(metadata.provider) ?? stringValue(metadata.selected_provider),
	);
	const providerErrorCode = stringValue(metadata.provider_error_code);
	const step = metadata.failed_routing_step;
	const routingStep = typeof step === 'string' ? { kind: openRouterRoutingSteps.get(step) ?? 'unknown' as const, value: step } : undefined;
	const requestedProviders = providerErrorList(metadata.requested_providers);
	const availableProviders = providerErrorList(metadata.available_providers);
	const rawText = stringValue(metadata.raw);
	if (!message && !errorType && !providerName && !providerErrorCode && !routingStep && !requestedProviders && !availableProviders && !rawText && status === fallbackStatus) {
		return undefined;
	}
	return {
		kind: 'provider_error',
		status,
		...(message ? { message } : {}),
		...(errorType ? { errorType } : {}),
		...(providerName ? { providerName } : {}),
		...(providerErrorCode ? { providerErrorCode } : {}),
		...(routingStep ? { routingStep } : {}),
		...(requestedProviders ? { requestedProviders } : {}),
		...(availableProviders ? { availableProviders } : {}),
		...(rawText ? { rawText } : {}),
	};
}

function parseJsonValue(text: string | undefined): unknown | undefined {
	if (text === undefined || !text.trim()) {
		return undefined;
	}
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function providerFailureResponseText(error: unknown): string | undefined {
	if (error instanceof ProviderStructuredOutputValidationError) {
		return error.rawResponse;
	}
	if (error instanceof ProviderCompactionOutputLimitError) {
		return error.rawResponse;
	}
	if (error instanceof ProviderRequestError) {
		return error.rawResponse ?? (error.body ? error.body : undefined);
	}
	if (error instanceof ProviderEmptyResponseError) {
		return error.rawResponse;
	}
	return undefined;
}

function rejectedProviderFailure(error: unknown, source: 'body' | 'excerpt') {
	const failure = agentLogFailure(error);
	const text = providerFailureResponseText(error);
	const kind = error instanceof ProviderRequestError && error.rawResponse === undefined ? 'excerpt' : source;
	return text ? { ...failure, rejectedResponse: { kind, text, truncated: kind === 'excerpt' || error instanceof ProviderCompactionOutputLimitError } } : failure;
}

function rejectedProviderStream(response: ProviderResponse, truncated: boolean) {
	const { content, reasoning, reasoningFormat, toolCalls } = response;
	if (!content && !reasoning && !toolCalls.length) return {};
	// Preserve the original call arguments without copying opaque response metadata.
	const text = JSON.stringify(providerResponseLogPayload({
		content, reasoning, reasoningFormat, reasoningDetails: [],
		toolCalls: toolCalls.map(call => ({ id: call.id, type: call.type,
			function: { name: call.function.name, arguments: call.function.arguments } })),
	}, 'invalid'));
	return { rejectedResponse: { kind: 'stream' as const, text, truncated } };
}

function providerTokenUsageMetadataFromError(
	error: unknown,
): { responseId?: string; responseModel?: string; usage?: ProviderUsage } | null {
	if (
		error instanceof ProviderRequestError ||
		error instanceof ProviderStructuredOutputValidationError ||
		error instanceof ProviderCompactionOutputLimitError ||
		error instanceof ProviderEmptyResponseError
	) {
		return {
			...(error.responseId ? { responseId: error.responseId } : {}),
			...(error.responseModel ? { responseModel: error.responseModel } : {}),
			...(error.usage ? { usage: error.usage } : {}),
		};
	}
	if (error instanceof ProviderResponseInterruptedError) {
		return {
			...(error.response.responseId ? { responseId: error.response.responseId } : {}),
			...(error.response.responseModel ? { responseModel: error.response.responseModel } : {}),
			...(error.response.usage ? { usage: error.response.usage } : {}),
		};
	}
	return null;
}

function providerCompactionFailureResponseText(error: unknown): string | undefined {
	return providerFailureResponseText(error);
}

export function runtimeFailureLogs(error: unknown): RuntimeFailureLog[] {
	if (error instanceof CompactionFallbackFailure) return runtimeFailureLogs(error.originalError);
	if (error instanceof ToolOutcomeUnknownError) return runtimeFailureLogs(error.originalError);
	if (error instanceof ProviderLoopRequestError) {
		return [
			{ kind: 'provider_request', text: error.requestBody },
			...(error.responseBody ? [{ kind: 'provider_response' as const, text: error.responseBody }] : []),
		];
	}
	if (error instanceof PersistentCompactionReductionFailureError) {
		return [
			{ kind: 'compaction_request', text: error.requestBody },
			...(error.responseBody ? [{ kind: 'compaction_response' as const, text: error.responseBody }] : []),
		];
	}
	if (error instanceof ProviderCompactionRequestError) {
		return [
			{ kind: 'compaction_request', text: error.requestBody },
			...(error.responseBody ? [{ kind: 'compaction_response' as const, text: error.responseBody }] : []),
		];
	}
	return [];
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) {
		throw new TickStoppedError();
	}
	await new Promise<void>((resolve, reject) => {
		const timeout = setTimeout(() => {
			signal.removeEventListener('abort', abort);
			resolve();
		}, ms);
		const abort = () => {
			clearTimeout(timeout);
			signal.removeEventListener('abort', abort);
			reject(new TickStoppedError());
		};
		signal.addEventListener('abort', abort, { once: true });
	});
}

/** Owner-scoped receipt lookup: `GET /bots/:id/spotlights/:spotlightId/delivery`. */
const spotlightDeliveryPath = /^\/bots\/[^/]+\/spotlights\/([^/]+)\/delivery$/;

type InjectionOutcome =
	| { kind: 'created'; injectionId: string; event: BotRuntimeEvent }
	| { kind: 'existing'; receipt: Exclude<SpotlightReceipt, { kind: 'absent' }> };

/** Seen keys of a stored Spotlight snapshot. A legacy plain-text snapshot has none. */
function spotlightSnapshotSeenKeys(text: string): SeenContentItem[] {
	const context = parseSpotlightSyntheticContext(text);
	return context ? spotlightSeenItems(context.content) : [];
}

function spotlightReceiptReply(receipt: SpotlightReceipt): SpotlightReceiptReply {
	return receipt.kind === 'absent' ? { kind: 'absent' } : spotlightKnownReceiptReply(receipt);
}

/** Built field by field: a receipt never carries stored text. */
function spotlightKnownReceiptReply(receipt: Exclude<SpotlightReceipt, { kind: 'absent' }>): SpotlightKnownReceiptReply {
	switch (receipt.kind) {
		case 'injected':
			return { kind: 'injected', injectionId: receipt.injectionId, seenKeys: receipt.seenKeys.map((key) => ({ type: key.type, id: key.id })) };
		case 'queued':
			return { kind: 'queued', injectionId: receipt.injectionId };
		case 'read':
			return { kind: 'read', injectionId: receipt.injectionId };
		default:
			return assertNeverSpotlightReceipt(receipt);
	}
}

function assertNeverSpotlightReceipt(receipt: never): never {
	throw new Error(`Unhandled spotlight receipt: ${JSON.stringify(receipt)}`);
}

function assertNeverInjectionOutcome(outcome: never): never {
	throw new Error(`Unhandled injection outcome: ${JSON.stringify(outcome)}`);
}

function assertNeverSpotlightNoVisit(disposition: never): never {
	throw new Error(`Unhandled spotlight no-visit disposition: ${JSON.stringify(disposition)}`);
}

function assertNeverInjectionState(state: never): never {
	throw new Error(`Unhandled spotlight injection state: ${JSON.stringify(state)}`);
}

function assertNeverSpotlightAppend(result: never): never {
	throw new Error(`Unhandled spotlight queue result: ${JSON.stringify(result)}`);
}

function pausedTickResult(): TickRunResult {
	return {
		runId: 'paused',
		status: 'paused',
		error: 'This participant is paused. Unpause it before starting a loop run.',
	};
}

async function readTickOptions(request: Request): Promise<TickOptions> {
	const contentType = request.headers.get('content-type') ?? '';
	if (!contentType.includes('application/json')) {
		return {};
	}
	const body = (await request.json()) as unknown;
	const record = runtimeRecord(body);
	const mode = record.mode === 'spotlight' ? 'spotlight' : 'normal';
	const injectionIds = Array.isArray(record.injectionIds)
		? record.injectionIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())).map((id) => id.trim())
		: undefined;
	const spotlightId = stringValue(record.spotlightId);
	const background = record.background === true;
	const deferred = record.deferred === true;
	const spreadStart = record.spreadStart === true;
	return {
		mode,
		...(injectionIds ? { injectionIds } : {}),
		...(spotlightId ? { spotlightId } : {}),
		...(background ? { background } : {}),
		...(deferred ? { deferred } : {}),
		...(spreadStart ? { spreadStart } : {}),
	};
}

function localizedTextValue(value: unknown, fallback = ''): LocalizedText {
	const record = runtimeRecord(value);
	const text = typeof record.text === 'string' ? record.text : (stringValue(value) ?? fallback);
	return { lang: optionalLanguageTagValue(record.lang), text };
}

function optionalLanguageTagValue(value: unknown): LanguageTag | null {
	if (typeof value !== 'string' || !value.trim() || value.trim().toLowerCase() === 'und') {
		return null;
	}
	try {
		return (Intl.getCanonicalLocales(value.trim())[0] ?? null) as LanguageTag | null;
	} catch {
		return null;
	}
}

function toolFailureMessageText(error: unknown): ResultText {
	if (error instanceof ToolCallArgumentValidationError || error instanceof AgentInputError || error instanceof AgentRepositoryError) return resultDescriptor(error.issue);
	if (error instanceof RepositoryError && error.details?.botIssue) return resultDescriptor(error.details.botIssue);
	if (error instanceof InputError && error.botIssue) return resultDescriptor(error.botIssue);
	if (error instanceof DuplicateReplyError) return resultMessage('issue.tool.duplicateReply', { commentRef: formatCommentRef(error.duplicate.commentId), urlPath: error.duplicate.urlPath });
	if (error instanceof RepositoryError && error.details?.runtimeStorageCause === 'storage_cleared') return resultMessage('issue.service.runtimeStorageCleared', {});
	return resultMessage(error instanceof ToolPreparationError ? 'recovery.preparationFailure' : 'recovery.genericError');
}

export function toolFailurePayload(text: BotText, name: string, args: Record<string, unknown>, error: unknown): ToolFailurePayload {
	const canonical = canonicalToolName(name);
	const duplicate = error instanceof DuplicateReplyError ? error.duplicate : undefined;
	const prior = error instanceof PriorTargetReplyError ? error.prior : undefined;
	const existingThread = error instanceof RepositoryError ? error.details?.existingThread : undefined;
	const forumWriteCause = error instanceof RepositoryError ? error.details?.forumWriteCause : undefined;
	const followCause = error instanceof RepositoryError ? error.details?.followCause : undefined;
	return {
		ok: false,
		code: toolFailureCode(error),
		message: renderResultText(toolFailureMessageText(error), text),
		toolName: canonical || 'unknown_tool',
		args: providerToolArgs(canonical, safelyNormalizeFailureArgs(canonical, args)),
		...(toolFailureGuidance(text, canonical, error) ? { guidance: toolFailureGuidance(text, canonical, error) } : {}),
		...(forumWriteCause ? { forumWriteCause } : {}),
		...(followCause ? { followCause } : {}),
		...(existingThread
			? {
					existingUrlPath: existingThread.urlPath,
					existingThreadRef: formatThreadRef(existingThread.id),
					existingThreadTitle: stringValue(existingThread.title),
					existingWorldHandle: existingThread.worldHandle,
					existingForumHandle: existingThread.forumHandle,
				}
			: {}),
		...(duplicate
			? {
					existingUrlPath: duplicate.urlPath,
					existingThreadRef: formatThreadRef(duplicate.threadId),
					existingCommentRef: formatCommentRef(duplicate.commentId),
				}
			: {}),
		...(prior
			? {
					existingThreadRef: formatThreadRef(prior.threadId),
					...(prior.targetCommentId ? { targetCommentRef: formatCommentRef(prior.targetCommentId) } : {}),
					existingReplies: prior.replies.map((reply) => ({
						commentRef: formatCommentRef(reply.commentId),
						body: reply.body,
						urlPath: reply.urlPath,
						createdAt: reply.createdAt,
					})),
				}
			: {}),
	};
}

function safelyNormalizeFailureArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
	try {
		return normalizeToolArgs(name, args);
	} catch {
		return { ...args };
	}
}

function providerToolCallDropPayloadHasReason(payload: Record<string, unknown>, reason: ProviderToolCallDropReason): boolean {
	const topLevelReasons = stringValue(payload.reason)?.split(',').map((item) => item.trim()).filter(Boolean) ?? [];
	if (topLevelReasons.includes(reason)) {
		return true;
	}
	const calls = Array.isArray(payload.calls) ? payload.calls : [];
	return calls.some((call) => stringValue(runtimeRecord(call).reason) === reason);
}

function toolFailureCode(error: unknown): string {
	if (error instanceof ToolPreparationError) return "preparation_failed";
	if (error instanceof PriorTargetReplyError) {
		return 'already_replied';
	}
	if (error instanceof DuplicateReplyError) {
		return 'duplicate_comment';
	}
	if (error instanceof RepositoryError) {
		return error.code;
	}
	if (error instanceof InputError) {
		return 'bad_request';
	}
	if (error instanceof ToolCallArgumentValidationError) {
		return error.code;
	}
	if (error instanceof RuntimeOperationTimeoutError) {
		return 'timeout';
	}
	return 'tool_error';
}


function trimmed(value: string | undefined): string | undefined {
	const text = value?.trim();
	return text ? text : undefined;
}

function uniqueStrings(values: string[]): string[] {
	return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function stringValue(value: unknown): string | undefined {
	if (typeof value === 'string' && value.trim()) {
		return value.trim();
	}
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		const text = (value as { text?: unknown }).text;
		if (typeof text === 'string' && text.trim()) {
			return text.trim();
		}
	}
	if (typeof value === 'number' || typeof value === 'boolean') {
		return String(value);
	}
	return undefined;
}

export function runtimeRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function loopMessageContextLine(text: BotText, message: ChatMessage): string {
	const content = typeof message.content === 'string' ? message.content : '';
	if (message.role === 'user') {
		return text.format('compaction.history.app', { content: markdownQuoteForContext(content, 1_500) });
	}
	if (message.role === 'assistant') {
		const toolCalls =
			message.tool_calls?.map(
				(toolCall) =>
					text.format('compaction.history.action', { toolName: canonicalToolName(toolCall.function.name || 'unknown_tool'), arguments: safeContextText(toolCall.function.arguments, 800) }),
			) ?? [];
		const reasoning = message.reasoning_format === readableReasoningFormat ? message.reasoning : message.reasoning_details
			? reasoningTextFromDetails(message.reasoning_details as ReasoningDetail[])
			: message.reasoning;
		return [
			reasoning ? text.format('compaction.history.thought', { content: markdownQuoteForContext(reasoning, 1_000) }) : '',
			content ? text.format('compaction.history.written', { content: markdownQuoteForContext(content, 1_500) }) : '',
			...toolCalls,
		]
			.filter(Boolean)
			.join('\n');
	}
	if (message.role === 'tool') {
		return message.tool_call_id ? text.format('compaction.history.toolResult', { callId: message.tool_call_id, content: markdownQuoteForContext(content, 1_500) }) : text.format('compaction.history.toolResultUnnamed', { content: markdownQuoteForContext(content, 1_500) });
	}
	return text.format('compaction.history.other', { role: message.role, content: markdownQuoteForContext(content, 1_000) });
}

function retentionPruneChangeCount(pruned: RuntimeStorageRetentionResult): number {
	return pruned.events + pruned.providerUsage + pruned.loopMessages.deletedMessages + pruned.loopMessages.deletedLogs +
		pruned.loopMessages.stampedSummaries + pruned.injections.deletedInjections + pruned.injections.droppedQueueEntries;
}

function botIdFromPath(pathname: string): string {
	const match = /^\/bots\/([^/]+)/.exec(pathname);
	if (!match) {
		throw new RepositoryError('bad_request', 'Bot ID is required.', 400);
	}
	return decodeURIComponent(match[1] ?? '');
}

function eventSeqFromPath(pathname: string): number | null {
	const match = /^\/bots\/[^/]+\/events\/(\d+)$/.exec(pathname);
	return match ? Number(match[1]) : null;
}

function messageSeqFromPath(pathname: string): number | null {
	const match = /^\/bots\/[^/]+\/messages\/(\d+)$/.exec(pathname);
	return match ? Number(match[1]) : null;
}

function messageLogsSeqFromPath(pathname: string): number | null {
	const match = /^\/bots\/[^/]+\/messages\/(\d+)\/logs$/.exec(pathname);
	return match ? Number(match[1]) : null;
}

function submissionSeqFromPath(pathname: string): number | null {
	const match = /^\/bots\/[^/]+\/submissions\/(\d+)$/.exec(pathname);
	return match ? Number(match[1]) : null;
}

export function requireUserMatch(request: Request, pathUserId: string): string {
	const headerUserId = request.headers.get('x-bickr-user-id');
	if (!headerUserId || headerUserId !== pathUserId) {
		throw new RepositoryError('unauthorized', 'Authentication is required.', 401);
	}

	return headerUserId;
}

export function requireAuthenticatedServiceRequest(request: Request): void {
	if (request.headers.get('x-bickr-user-id')) {
		return;
	}
	throw new RepositoryError('unauthorized', 'Authentication is required.', 401);
}

export function requireSchedulerServiceRequest(request: Request): void {
	if (request.headers.get('x-bickr-scheduler') === '1') {
		return;
	}
	throw new RepositoryError('unauthorized', 'Authentication is required.', 401);
}

export function agentRuntimeNotFoundResponse(): Response {
	return json(
		{
			ok: false,
			error: 'not_found',
			runtime: 'agent-runtime-worker',
		},
		{ status: 404 },
	);
}

export { isBotRuntimePureReadRoute } from '@bickr/shared/service-route-policy';
import { isBotRuntimePureReadRoute } from '@bickr/shared/service-route-policy';

export function errorResponse(
	error: unknown,
	options?: { pureRead?: boolean; includeInternalOverloadHeader?: boolean },
): Response {
	if (error instanceof MaintenanceModeEnabledError || error instanceof MaintenanceControlUnavailableError) {
		return maintenanceFailureResponse(error, options);
	}
	if (error instanceof RepositoryError) {
		return fail(error.code, error.message, error.status, error.details);
	}
	if (error instanceof ProviderRequestError) {
		return fail('server_error', error.message, 502);
	}
	if (error instanceof ProviderRequestTimeoutError || error instanceof ProviderResponseBodyTimeoutError) {
		return fail('server_error', error.message, 502);
	}
	if (error instanceof ResponseBodySizeLimitError) {
		return fail('server_error', error.message, 502);
	}
	if (error instanceof InputError) {
		return fail('bad_request', error.message, 400, error.botIssue ? { botIssue: error.botIssue } : undefined);
	}
	if (isD1UniqueConstraintError(error)) {
		return fail('conflict', 'That handle is already in use.', 409);
	}
	if (isOverloadError(error)) {
		const overloadHeader: Record<string, string> = options?.includeInternalOverloadHeader === true
			? { [internalServiceOverloadHeader]: '1' }
			: {};
		if (options?.pureRead === true) {
			return fail('service_busy', serviceBusyMessage, 503, undefined, {
				'retry-after': String(serviceBusyRetryAfterSeconds),
				...overloadHeader,
			});
		}
		return fail(
			'service_busy_unknown_outcome',
			serviceBusyUnknownOutcomeMessage,
			503,
			undefined,
			options?.includeInternalOverloadHeader === true ? overloadHeader : undefined,
		);
	}

	console.error('agent runtime error', error);
	return fail('server_error', 'Unexpected agent runtime error.', 500);
}
