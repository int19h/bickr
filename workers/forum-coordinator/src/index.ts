import { resolveLiveWorldAndForumByHandles } from "@bickr/shared/bounded-search";
import { pruneFollowerActivity } from "@bickr/shared/follower-activity";
import { parseDrawingPreviewInput, renderDrawingPreview } from "./drawing-preview";
import { botServiceIssue, isCommittedBotServiceIssue } from '@bickr/shared/bot-service-issues';
import { runHumanNotificationFanout, scheduleHumanNotificationFanout } from "@bickr/shared/human-notification-fanout";
import { finishForumCreation, readForumCreationIntent } from "@bickr/shared/forum-creation";
import { maintainSearchFtsIndexes } from "@bickr/shared/fts-maintenance";
import { runBotNotificationFanout } from "@bickr/shared/bot-notification-fanout";
import { commitThreadMutation, nextThreadMutationAlarm, pruneThreadMutationReceipts, readCanonicalThread, replayThreadMutation, replayThreadMutationReceipt, restoreResponse, saveResponse, stageThreadMutation, ThreadKvWriter, threadMutationIdentity, type ThreadMutationPlan, type CompactThreadMutationReply, type ThreadMutationReply } from "./thread-mutations";
import { projectGovernanceDeletionIntent, readGovernanceDeletionIntent, type GovernanceDeletionIntent } from "@bickr/shared/governance-deletion-intents";
import { parseInferenceAttribution } from "@bickr/shared/inference-attribution";
import { isMadeId } from "@bickr/shared/ids";
import { legacyReplyRoute, liveReplyParent, runtimeReplyRoute, type RuntimeReplyCommand } from "@bickr/shared/runtime-reply";
import { fail, ok, readJsonBody } from "@bickr/shared/api";
import { withD1OverloadBoundary } from "@bickr/shared/d1-boundary";
import {
	enforceForwardedServiceBusyPolicy,
	internalServiceOverloadHeader,
	isD1UniqueConstraintError,
	isOverloadError,
	serviceBusyMessage,
	serviceBusyRetryAfterSeconds,
	serviceBusyUnknownOutcomeMessage,
} from "@bickr/shared/d1-errors";
import { ExclusiveOperationQueue } from "@bickr/shared/exclusive-operation-queue";
import {
	InjectedLifecycleFailure,
	lifecycleCheckpoint,
	serializedInjectedLifecycleFailure,
	type LifecycleFailureInjector,
} from "@bickr/shared/entity-lifecycle";
import {
	deleteComment,
	editComment,
	deleteThread,
	coordinatorGovernanceMutations,
} from "@bickr/shared/governance";
import { worldCoordinatorRepositoryMutations, RepositoryError, rawForumSummaryById } from "@bickr/shared/repository";
import { forumEditFields, isOwnerEdit, parseOwnerEdit } from "@bickr/shared/owner-edit";
import { editTargetChanged, requireEditTarget } from "@bickr/shared/owner-edit-server";
import { parseOwnerWorldMutation, type BotGroupMutationOperation, type BotGroupWriteReply, type OwnerWorldMutationResult } from "@bickr/shared/owner-world-mutation";
import type { WorldLifecycleMutationResult } from "@bickr/shared/world-lifecycle-protocol";
import { deleteSearchVector, upsertForumSearchVector, upsertWorldSearchVector } from "@bickr/shared/search";
import { isForumCoordinatorPureReadRoute } from "@bickr/shared/service-route-policy";
import {
	assertRuntimeReplyVisibility,
	commentAvatarOverlay,
	commentWithCurrentAvatar,
	createComment,
	createThread,
	normalizeThreadDefaults,
	pruneExpiredBotSeenContent,
	pruneExpiredNotifications,
	pruneExpiredSpotlightDeliveries,
	pruneHumanNotifications,
	readThread,
	refreshThreadHotScores,
	repairCommentSearchIndexProjection,
	repairThreadSearchIndexProjection,
	rootCommentForThread,
	setVote,
	softDeleteThreadForForum,
	threadWithCurrentAvatars,
	type CommentAvatarOverlay,
} from "@bickr/shared/social";
import { pruneBotInferenceUsage } from "@bickr/shared/token-spend";
import { type CommentDocument, type LocalizedText, type LanguageTag, type ThreadDocument, type WorldDocument } from "@bickr/shared/model";
import {
	addInternalServiceAuthHeader,
	decodeInternalServiceResponse,
	type InternalServiceAuthEnv,
	internalServiceUrl,
	isTrustedInternalServiceRequest,
	projectForumDocument,
	projectThreadDocument,
} from "@bickr/shared/internal-service";
import {
	deferAlarmDuringMaintenance,
	MaintenanceControlUnavailableError,
	maintenanceFailureResponse,
	MaintenanceModeEnabledError,
	mutationMaintenanceResponse,
	readMaintenanceState,
} from "@bickr/shared/maintenance";
import { forumCoordinatorCronTaskSet } from "./cron";
import {
	InputError,
	normalizeHandle,
	parseCreateCommentInput,
	parseEditCommentInput,
	parseCreateForumInput,
	parseCreateThreadInput,
	parseCreateWorldInput,
	parseUpdateForumInput,
	parseUpdateWorldInput,
	parseVoteInput,
} from "@bickr/shared/validation";
import { json } from "@bickr/shared/http";
import {
	parseOwnedObjectIndexRepairResult,
	type ObjectIndexConvergenceTask,
	repairObjectIndexes,
	repairOwnedObjectIndex,
	requestObjectIndexRepair,
	type OwnedObjectIndexRepairRequest,
	type OwnedObjectIndexRepairResult,
	runObjectIndexConvergenceBatch,
} from "@bickr/shared/index-repair";
import {
	kvNormalizationEntityTypes,
	kvNormalizationSweepMaxRowsPerRun,
	kvNormalizationSweepMaxWritesPerRun,
	isDocumentNormalizationOutcome,
	isWithinKvNormalizationQuietPeriod,
	normalizeKvDocuments,
	type BotNormalizationRequest,
	type KvNormalizationEntityType,
	type DocumentNormalizationOutcome,
	type ThreadNormalizationRequest,
} from "@bickr/shared/kv-normalization-sweep";
import {
	personalForumDescriptionSweepMaxRowsPerRun,
	personalForumDescriptionSweepMaxWritesPerRun,
	resyncPersonalForumDescriptions,
} from "@bickr/shared/personal-forum-description-sweep";
import { deleteKey, kvKeys, readJson, writeJson } from "@bickr/shared/storage";
import {
	type ForumThreadDeletionRequest,
	runForumThreadDeletionSweep,
	runWorldForumDeletionSweep,
	type WorldForumDeletionRequest,
} from "@bickr/shared/governance-deletion-sweep";

const {
	addBotGroupMembers,
	createBotGroup,
	createForum,
	createWorld,
	deleteBotGroup,
	removeBotGroupMember,
	updateBotGroup,
} = worldCoordinatorRepositoryMutations;
const {
	deleteForum,
	deleteForumForWorld,
	deleteWorld,
	updateForum,
	updateWorld,
	updateWorldAvatar,
} = coordinatorGovernanceMutations;

export interface Env {
	BICKR_D1: D1Database;
	BICKR_KV: KVNamespace;
	AI?: Ai;
	BICKR_SEARCH_VECTORIZE?: Vectorize;
	INTERNAL_SERVICE_SECRET?: string;
	AGENT_RUNTIME_SERVICE: Fetcher;
	WORLD_COORDINATOR: DurableObjectNamespace;
	FORUM_COORDINATOR: DurableObjectNamespace;
	/** Browser Run and its render budget, for drawing link previews. Tests run without them. */
	BROWSER?: BrowserRun;
	DRAWING_PREVIEW_LIMITER?: RateLimit;
	DRAWING_PREVIEW_AUTHOR_LIMITER?: RateLimit;
}

type ForumCoordinatorEnv = Pick<Env, "AI" | "BICKR_D1" | "BICKR_KV" | "BICKR_SEARCH_VECTORIZE"> &
	Partial<Pick<Env, "FORUM_COORDINATOR" | "WORLD_COORDINATOR" | "AGENT_RUNTIME_SERVICE" | "INTERNAL_SERVICE_SECRET">> & { contentIdDb?: Env["BICKR_D1"] };

type CoordinatorContext = {
	threadKvWriter?: ThreadKvWriter;
	receiptReply?: CompactThreadMutationReply;
	stagingMutation?: boolean;
	cache?: ThreadFreshCacheRef;
	objectId: string;
	queue?: ExclusiveOperationQueue;
	storage?: DurableObjectStorage;
	waitUntil?: (promise: Promise<unknown>) => void;
	humanNotificationEventIds?: string[];
	failureInjector?: LifecycleFailureInjector;
};

type ThreadFreshCacheEntry = {
	expiresAt: string;
	thread: ThreadDocument;
	writtenAt: string;
};

type ThreadFreshCacheRef = {
	entry: ThreadFreshCacheEntry | null;
};

const threadFreshCacheStorageKey = "thread-fresh-cache";
const threadFreshCacheTtlMs = 5 * 60 * 1000;
// One task record is retained only until the owning coordinator's bounded
// governance fan-out completes. The shared alarm is deleted once neither a
// deletion nor an index-convergence task remains.
const governanceDeletionTaskStorageKey = "governance-deletion-task";
const governanceDeletionAlarmDelayMs = 1_000;
// One task record is retained only until every stale object in the renamed
// scope has been reprojected; a newer rename safely replaces it because the
// scope repair converges every row to the latest canonical parent handles.
const objectIndexConvergenceTaskStorageKey = "object-index-convergence-task";

type GovernanceDeletionTask =
	| { kind: "forum_threads"; deletedAt: string; forumId: string }
	| { kind: "world_forums"; deletedAt: string; worldId: string };

export class WorldCoordinator {
	private readonly state: DurableObjectState;
	private readonly env: Env;
	private readonly queue = new ExclusiveOperationQueue();

	constructor(state: DurableObjectState, env: Env) {
		this.state = state;
		this.env = withD1Boundary(env);
	}

	async fetch(request: Request): Promise<Response> {
		if (!isTrustedInternalServiceRequest(request, this.env.INTERNAL_SERVICE_SECRET)) {
			return forumCoordinatorNotFoundResponse();
		}
		return handleForumCoordinatorRequest(request, this.env, {
			objectId: this.state.id.toString(),
			queue: this.queue,
			storage: this.state.storage,
			waitUntil: promise => this.state.waitUntil(promise),
		});
	}

	async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
		await runCoordinatorAlarm(this.env, {
			objectId: this.state.id.toString(),
			queue: this.queue,
			storage: this.state.storage,
			waitUntil: promise => this.state.waitUntil(promise),
		}, alarmInfo);
	}
}

export class ForumCoordinator {
	private readonly state: DurableObjectState;
	private readonly env: Env;
	private readonly queue = new ExclusiveOperationQueue();
	private readonly threadKvWriter = new ThreadKvWriter();
	private readonly threadFreshCache: ThreadFreshCacheRef = { entry: null };

	constructor(state: DurableObjectState, env: Env) {
		this.state = state;
		this.env = withD1Boundary(env);
	}

	async fetch(request: Request): Promise<Response> {
		if (!isTrustedInternalServiceRequest(request, this.env.INTERNAL_SERVICE_SECRET)) {
			return forumCoordinatorNotFoundResponse();
		}
		return handleForumCoordinatorRequest(request, this.env, {
			cache: this.threadFreshCache,
			threadKvWriter: this.threadKvWriter,
			objectId: this.state.id.toString(),
			queue: this.queue,
			storage: this.state.storage,
			waitUntil: promise => this.state.waitUntil(promise),
		});
	}

	async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
		await runCoordinatorAlarm(this.env, {
			cache: this.threadFreshCache,
			threadKvWriter: this.threadKvWriter,
			objectId: this.state.id.toString(),
			queue: this.queue,
			storage: this.state.storage,
			waitUntil: promise => this.state.waitUntil(promise),
		}, alarmInfo);
	}
}

/**
 * Give every D1 call a typed overload error and read retries. The Worker entry
 * and both Durable Objects apply it once to the env they receive.
 */
function withD1Boundary(env: Env): Env {
	return { ...env, BICKR_D1: withD1OverloadBoundary(env.BICKR_D1) };
}

function scheduleHumanNotificationEvents(env: ForumCoordinatorEnv, coordinator: CoordinatorContext, eventIds: string[]) {
	if (!coordinator.waitUntil) return;
	for (const eventId of eventIds) scheduleHumanNotificationFanout({ waitUntil: coordinator.waitUntil }, env.BICKR_D1, eventId);
}

function humanNotificationEventOptions(env: ForumCoordinatorEnv, coordinator: CoordinatorContext) {
	return {
		onHumanNotificationEvent: (eventId: string) => {
			if (coordinator.stagingMutation) coordinator.humanNotificationEventIds?.push(eventId);
			else scheduleHumanNotificationEvents(env, coordinator, [eventId]);
		},
	};
}

export async function handleForumCoordinatorRequest(
	request: Request,
	env: ForumCoordinatorEnv,
	context: CoordinatorContext | string = "direct",
): Promise<Response> {
	const coordinator: CoordinatorContext = typeof context === "string" ? { objectId: context } : context;
	// The Worker may have admitted this write before maintenance began.
	// Check again only after the preceding operation releases the queue.
	const operation = async () => {
		const blocked = await mutationMaintenanceResponse(request, env.BICKR_D1);
		return blocked ?? handleForumCoordinatorRequestExclusive(request, env, coordinator);
	};
	return coordinator.queue ? coordinator.queue.run(operation) : operation();
}

async function handleForumCoordinatorRequestExclusive(
	request: Request,
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
): Promise<Response> {
	try {
		const url = new URL(request.url);
		if (coordinator.storage && !coordinator.stagingMutation && isThreadMutationRequest(request, url)) {
			return await executeDurableThreadMutation(request, env, coordinator);
		}
		if (request.method === "POST" && url.pathname === "/maintenance/thread-mutations/recover" && coordinator.storage) {
			await replayCoordinatorThreadMutation(env, coordinator);
			await scheduleCoordinatorAlarmForPendingTasks(coordinator);
			return ok({ recovered: true });
		}
		if (request.method === "POST" && url.pathname === "/maintenance/thread-mutations/commit" && coordinator.storage) {
			const plan = await readJsonBody(request) as ThreadMutationPlan;
			if (!plan.thread || plan.handoffThreadId || !plan.id || !plan.receiptKey.startsWith("thread-mutation/receipt/")) throw new InputError("Invalid thread mutation handoff.");
			await replayCoordinatorThreadMutation(env, coordinator);
			const receipt = await replayThreadMutationReceipt(coordinator.storage, plan);
			if (!receipt) {
				const existing = await readCanonicalThread(coordinator.storage);
				if (existing?.id === plan.thread.id) return ok({ committed: true, threadId: plan.thread.id });
				if (existing) throw new RepositoryError("conflict", "This coordinator already owns a different thread.", 409);
				await commitThreadMutation(coordinator.storage, env.BICKR_D1, coordinator.objectId, plan);
				await replayCoordinatorThreadMutation(env, coordinator);
			}
			await scheduleCoordinatorAlarmForPendingTasks(coordinator);
			return ok({ committed: true, threadId: plan.thread.id });
		}
		if (request.method === "POST" && url.pathname === "/maintenance/search-index/repair-thread") {
			const input = parseThreadSearchIndexRepairInput(await readJsonBody(request));
			const outcome = await repairPostSearchIndexInThreadQueue(env, coordinator, input);
			return ok({ outcome });
		}
		const repairInput = await objectIndexRepairInput(request, url);
		if (repairInput) {
			const document = repairInput.entityType === "thread" ? await readFreshThreadDocument(coordinator, repairInput.id) : null;
			const repair = await repairOwnedObjectIndex(env, repairInput, { ...(document ? { document } : {}) });
			if (repair.kind === "repaired" && repair.document.type === "thread") {
				await writeFreshThread(coordinator, repair.document);
				coordinator.receiptReply = { kind: "repair", threadId: repair.document.id };
			}
			return ok({ repair });
		}
		const creationRecovery = /^\/maintenance\/forum-creations\/([^/]+)$/.exec(url.pathname);
		if (request.method === "POST" && creationRecovery) {
			const intent = await readForumCreationIntent(env.BICKR_D1, decodeURIComponent(creationRecovery[1] ?? ""));
			if (!intent || intent.state !== "pending") return ok({ recovered: true });
			try {
				const forum = await finishForumCreation(env.BICKR_KV, env.BICKR_D1, intent);
				await upsertForumSearchVector(env, forum);
			} catch (error) {
				if (!(error instanceof RepositoryError) || ![403, 409, 410].includes(error.status)) throw error;
			}
			return ok({ recovered: true });
		}
		const recovery = /^\/maintenance\/deletions\/(world|forum)\/([^/]+)$/.exec(url.pathname);
		if (request.method === "POST" && recovery) {
			const kind = recovery[1] as "world" | "forum";
			const id = decodeURIComponent(recovery[2] ?? "");
			const intent = await readGovernanceDeletionIntent(env.BICKR_D1, kind, id);
			if (intent) {
				await projectGovernanceDeletionIntent(env.BICKR_KV, env.BICKR_D1, intent);
				await deleteSearchVector(env, kind, id);
				await startGovernanceDeletionTask(env, coordinator, kind === "world"
					? { kind: "world_forums", worldId: id, deletedAt: intent.deletedAt }
					: { kind: "forum_threads", forumId: id, deletedAt: intent.deletedAt });
			}
			return ok({ recovered: !!intent });
		}
		const response =
			await handleWorldCoordinatorMutation(request, env, coordinator, url) ??
			await handleForumCoordinatorMutation(request, env, coordinator, url) ??
			await handleThreadCoordinatorMutation(request, env, coordinator, url) ??
			await handleCommentCoordinatorMutation(request, env, coordinator, url) ??
			await handleThreadCoordinatorRead(request, env, coordinator, url) ??
			await handleVoteCoordinatorMutation(request, env, coordinator, url);
		if (response) {
			return response;
		}

		return fail("not_found", "Forum coordinator route not found.", 404);
	} catch (error) {
		if (error instanceof InjectedLifecycleFailure && new URL(request.url).pathname.startsWith("/lifecycle/worlds/")) {
			return Response.json({
				ok: false,
				error: "server_error",
				message: "Injected world lifecycle failure.",
				lifecycleFailure: serializedInjectedLifecycleFailure(error),
			}, { status: error.failure.retryable ? 503 : 422 });
		}
		return errorResponse(error, {
			pureRead: isPureReadCoordinatorRequest(request),
			includeInternalOverloadHeader: true,
		});
	}
}

async function runCommittedFollowUp(label: string, fn: () => Promise<void>): Promise<void> {
	try {
		await fn();
	} catch (error) {
		console.error(`${label} committed, but follow-up step failed`, error);
		throw new RepositoryError(
			"server_error",
			"The mutation committed, but its result is unavailable.",
			503,
			{ botIssue: botServiceIssue("issue.service.mutationReceiptUnavailable", {}) },
		);
	}
}

function sendGroupMutationReply(
	coordinator: string | undefined,
	worldId: string,
	operation: BotGroupMutationOperation,
	reply: BotGroupWriteReply,
): Response {
	const result: OwnerWorldMutationResult = reply.kind === "group_id"
		? { kind: "bot_group_short", operation, worldId, groupId: reply.groupId }
		: { kind: operation, group: reply.group };
	return ok({ result, coordinator }, { status: operation === "bot_group_created" ? 201 : 200 });
}

async function handleWorldCoordinatorMutation(
	request: Request,
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	url: URL,
): Promise<Response | null> {
	if ((url.pathname.startsWith("/lifecycle/worlds/") || url.pathname.startsWith("/owner/worlds/") || /^\/worlds\/[^/]+$/.test(url.pathname)) && request.headers.get("x-bickr-user-coordinator") !== "1") {
		throw new RepositoryError("forbidden", "Owner world mutations must enter through the user coordinator.", 403);
	}
	const lifecycleMaterializeMatch = /^\/lifecycle\/worlds\/([^/]+)\/materialize$/.exec(url.pathname);
	if (request.method === "POST" && lifecycleMaterializeMatch) {
		const worldId = decodeURIComponent(lifecycleMaterializeMatch[1] ?? "");
		const userId = requireUserHeader(request);
		const body = await readJsonBody(request);
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			throw new InputError("World lifecycle input must be an object.");
		}
		const record = body as Record<string, unknown>;
		if (record.kind !== "world_materialize" || record.userId !== userId || typeof record.introForumId !== "string" || typeof record.createdAt !== "string") {
			throw new InputError("World lifecycle identity is invalid.");
		}
		const input = parseCreateWorldInput(record.input);
		const world = await createWorld(env.BICKR_KV, env.BICKR_D1, input, userId, {
			now: record.createdAt,
			worldId,
			introForumId: record.introForumId,
			lifecycleState: "pending",
			checkpoint: (point) => lifecycleCheckpoint(coordinator.failureInjector, point),
		});
		await upsertWorldSearchVector(env, world);
		await upsertForumSearchVector(env, await rawForumSummaryById(env.BICKR_KV, env.BICKR_D1, record.introForumId));
		await lifecycleCheckpoint(coordinator.failureInjector, "world.materialize.search");
		const result = { kind: "world_materialized", world } satisfies WorldLifecycleMutationResult;
		return ok({ ...result, coordinator: coordinator.objectId }, { status: 201 });
	}

	const lifecycleCompensateMatch = /^\/lifecycle\/worlds\/([^/]+)\/compensate$/.exec(url.pathname);
	if (request.method === "POST" && lifecycleCompensateMatch) {
		const worldId = decodeURIComponent(lifecycleCompensateMatch[1] ?? "");
		const body = await readJsonBody(request);
		if (!body || typeof body !== "object" || Array.isArray(body) || (body as { kind?: unknown }).kind !== "world_compensate" || typeof (body as { introForumId?: unknown }).introForumId !== "string") {
			throw new InputError("World compensation identity is invalid.");
		}
		const introForumId = (body as { introForumId: string }).introForumId;
		await deleteSearchVector(env, "forum", introForumId);
		await deleteSearchVector(env, "world", worldId);
		await deleteKey(env.BICKR_KV, kvKeys.forum(introForumId));
		await deleteKey(env.BICKR_KV, kvKeys.world(worldId));
		await env.BICKR_D1.batch([
			env.BICKR_D1.prepare(`DELETE FROM search_entities_fts WHERE entity_type = 'forum' AND entity_id = ?`).bind(introForumId),
			env.BICKR_D1.prepare(`DELETE FROM objects_index WHERE object_id = ?`).bind(introForumId),
			env.BICKR_D1.prepare(`DELETE FROM forums_index WHERE forum_id = ? AND world_id = ?`).bind(introForumId, worldId),
			env.BICKR_D1.prepare(`DELETE FROM search_entities_fts WHERE entity_type = 'world' AND entity_id = ?`).bind(worldId),
			env.BICKR_D1.prepare(`DELETE FROM objects_index WHERE object_id = ?`).bind(worldId),
			env.BICKR_D1.prepare(`DELETE FROM worlds_index WHERE world_id = ? AND lifecycle_state != 'active'`).bind(worldId),
		]);
		const result = { kind: "world_compensated", worldId } satisfies WorldLifecycleMutationResult;
		return ok({ ...result, coordinator: coordinator.objectId });
	}

	const lifecycleDeleteMatch = /^\/lifecycle\/worlds\/([^/]+)\/delete$/.exec(url.pathname);
	if (request.method === "POST" && lifecycleDeleteMatch) {
		const worldId = decodeURIComponent(lifecycleDeleteMatch[1] ?? "");
		const userId = requireUserHeader(request);
		const body = await readJsonBody(request);
		if (!body || typeof body !== "object" || Array.isArray(body) || (body as { kind?: unknown }).kind !== "world_delete" || typeof (body as { worldHandle?: unknown }).worldHandle !== "string") {
			throw new InputError("World deletion identity is invalid.");
		}
		const world = await readJson<WorldDocument>(env.BICKR_KV, kvKeys.world(worldId));
		if (!world) {
			throw new RepositoryError("not_found", "World not found.", 404);
		}
		if ((world.handleAtDeletion ?? world.handle) !== (body as { worldHandle: string }).worldHandle) {
			throw new RepositoryError("conflict", "World deletion identity changed before materialization.", 409);
		}
		const deletedAt = world.deletedAt ?? new Date().toISOString();
		const deleted = await deleteWorld(env.BICKR_KV, env.BICKR_D1, (body as { worldHandle: string }).worldHandle, userId, {
			now: deletedAt,
			worldId,
			checkpoint: (point) => lifecycleCheckpoint(coordinator.failureInjector, point),
		});
		await deleteSearchVector(env, "world", worldId);
		await startGovernanceDeletionTask(env, coordinator, {
			kind: "world_forums",
			deletedAt,
			worldId,
		});
		await lifecycleCheckpoint(coordinator.failureInjector, "world.delete.forum_search");
		const result = { kind: "world_deleted", world: deleted } satisfies WorldLifecycleMutationResult;
		return ok({ ...result, coordinator: coordinator.objectId });
	}

	const ownerMutationMatch = /^\/owner\/worlds\/([^/]+)\/mutate$/.exec(url.pathname);
	if (request.method === "POST" && ownerMutationMatch) {
		const worldId = decodeURIComponent(ownerMutationMatch[1] ?? "");
		const userId = requireUserHeader(request);
		const mutation = parseOwnerWorldMutation(await readJsonBody(request));
		const edit = mutation.kind === "world_update" && isOwnerEdit(mutation.input) ? mutation.input : null;
		if (edit) requireEditTarget(worldId, edit.id);
		const world = await env.BICKR_D1
			.prepare(
				`SELECT handle, created_by_user_id AS ownerUserId, deleted_at AS deletedAt
				 FROM worlds_index
				 WHERE world_id = ? AND (lifecycle_state = 'active' OR deleted_at IS NOT NULL)
				 LIMIT 1`,
			)
			.bind(worldId)
			.first<{ handle: string; ownerUserId: string; deletedAt: string | null }>();
		if (!world || world.deletedAt) {
			if (edit && world?.deletedAt && world.ownerUserId === userId) editTargetChanged();
			throw new RepositoryError("not_found", "World not found.", 404);
		}
		// Existing group mutation endpoints intentionally hide group existence
		// from non-owners with a 404. Let their owner-scoped repository queries
		// preserve that public contract after the serialized coordinator hop.
		const hidesMissingGroup =
			mutation.kind === "bot_group_update" ||
			mutation.kind === "bot_group_delete" ||
			mutation.kind === "bot_group_members_add" ||
			mutation.kind === "bot_group_member_remove";
		if (world.ownerUserId !== userId && !hidesMissingGroup) {
			throw new RepositoryError("forbidden", "Only the world owner can change world settings.", 403);
		}
		let repositoryWorldHandle = world.handle;
		if (!edit && world.handle !== mutation.worldHandle) {
			const staleDocument = mutation.kind === "world_update" && !isOwnerEdit(mutation.input) && mutation.input.handle === world.handle
				? await readJson<WorldDocument>(env.BICKR_KV, kvKeys.world(worldId))
				: null;
			if (!staleDocument || staleDocument.deletedAt || staleDocument.handle !== mutation.worldHandle) {
				throw new RepositoryError("conflict", "World mutation identity does not match its coordinator.", 409);
			}
			// D1 committed the rename but KV did not. The stable world-id route,
			// requested new handle, and stale document together identify the one
			// replay that may resume without weakening coordinator ownership.
			repositoryWorldHandle = world.handle;
		}
		switch (mutation.kind) {
			case "world_update": {
				const updatedAt = new Date().toISOString();
				const humanNotificationEventIds: string[] = [];
				const updated = await updateWorld(env.BICKR_KV, env.BICKR_D1, repositoryWorldHandle, userId, mutation.input, updatedAt, {
					onHumanNotificationEvent: eventId => { humanNotificationEventIds.push(eventId); },
				});
				await runCommittedFollowUp("World update", async () => {
					await upsertWorldSearchVector(env, updated);
					if (updated.handle !== world.handle || (!edit && updated.handle !== mutation.worldHandle)) {
						await startObjectIndexConvergenceTask(env, coordinator, {
							kind: "object_index_convergence",
							scope: { kind: "world", worldId: updated.id },
							updatedAt,
						});
					}
				});
				scheduleHumanNotificationEvents(env, coordinator, humanNotificationEventIds);
				return ok({ result: { kind: "world_updated", world: updated }, coordinator: coordinator.objectId });
			}
			case "avatar_update":
				return ok({ result: {
					kind: "world_updated",
					world: await updateWorldAvatar(env.BICKR_KV, env.BICKR_D1, mutation.worldHandle, userId, mutation.avatar, undefined, humanNotificationEventOptions(env, coordinator)),
				},
					coordinator: coordinator.objectId,
				});
			case "bot_group_create":
				return sendGroupMutationReply(coordinator.objectId, worldId, "bot_group_created",
					await createBotGroup(env.BICKR_KV, env.BICKR_D1, mutation.worldHandle, userId, mutation.input, mutation.shortReply === true),
				);
			case "bot_group_update":
				return sendGroupMutationReply(coordinator.objectId, worldId, "bot_group_updated",
					await updateBotGroup(env.BICKR_KV, env.BICKR_D1, mutation.worldHandle, userId, mutation.groupId, mutation.input, mutation.shortReply === true),
				);
			case "bot_group_delete":
				return sendGroupMutationReply(coordinator.objectId, worldId, "bot_group_deleted",
					await deleteBotGroup(env.BICKR_KV, env.BICKR_D1, mutation.worldHandle, userId, mutation.groupId, mutation.shortReply === true),
				);
			case "bot_group_members_add":
				return sendGroupMutationReply(coordinator.objectId, worldId, "bot_group_updated",
					await addBotGroupMembers(env.BICKR_KV, env.BICKR_D1, mutation.worldHandle, userId, mutation.groupId, mutation.input, mutation.shortReply === true),
				);
			case "bot_group_member_remove":
				return sendGroupMutationReply(coordinator.objectId, worldId, "bot_group_updated",
					await removeBotGroupMember(env.BICKR_KV, env.BICKR_D1, mutation.worldHandle, userId, mutation.groupId, mutation.botId, mutation.shortReply === true),
				);
		}
	}

	const worldMatch = /^\/worlds\/([^/]+)$/.exec(url.pathname);
	if (!worldMatch || (request.method !== "PATCH" && request.method !== "DELETE")) {
		return null;
	}
	const userId = requireUserHeader(request);
	const worldHandle = normalizeHandle(decodeURIComponent(worldMatch[1] ?? ""));
	const expectedWorldId = url.searchParams.get("expectedWorldId")?.trim() || null;
	if (expectedWorldId) {
		const currentRow = await env.BICKR_D1
			.prepare("SELECT world_id AS id FROM worlds_index WHERE handle = ? AND deleted_at IS NULL AND lifecycle_state = 'active' LIMIT 1")
			.bind(worldHandle)
			.first<{ id: string }>();
		if (currentRow && currentRow.id !== expectedWorldId) {
			throw new RepositoryError("conflict", "World handle now refers to a different world.", 409);
		}
	}
	if (request.method === "PATCH") {
		const input = parseUpdateWorldInput(await readJsonBody(request));
		const updatedAt = new Date().toISOString();
		const humanNotificationEventIds: string[] = [];
		const world = await updateWorld(env.BICKR_KV, env.BICKR_D1, worldHandle, userId, input, updatedAt, {
			onHumanNotificationEvent: eventId => { humanNotificationEventIds.push(eventId); },
		});
		await runCommittedFollowUp("World update", async () => {
			await upsertWorldSearchVector(env, world);
			if (input.handle && input.handle !== worldHandle) {
				await startObjectIndexConvergenceTask(env, coordinator, {
					kind: "object_index_convergence",
					scope: { kind: "world", worldId: world.id },
					updatedAt,
				});
			}
		});
		scheduleHumanNotificationEvents(env, coordinator, humanNotificationEventIds);
		return ok({ world, coordinator: coordinator.objectId });
	}
	if (request.method === "DELETE") {
		const deletedAt = new Date().toISOString();
		const world = await deleteWorld(env.BICKR_KV, env.BICKR_D1, worldHandle, userId, deletedAt);
		await deleteSearchVector(env, "world", world.id);
		await startGovernanceDeletionTask(env, coordinator, {
			kind: "world_forums",
			deletedAt,
			worldId: world.id,
		});
		return ok({ world, coordinator: coordinator.objectId });
	}
	return null;
}

async function handleForumCoordinatorMutation(
	request: Request,
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	url: URL,
): Promise<Response | null> {
	const internalForumDeleteMatch = /^\/forums\/([^/]+)\/soft-delete$/.exec(url.pathname);
	if (request.method === "POST" && internalForumDeleteMatch) {
		const forumId = decodeURIComponent(internalForumDeleteMatch[1] ?? "");
		const input = parseWorldForumDeletionRequest(await readJsonBody(request), forumId);
		const forum = await deleteForumForWorld(env.BICKR_KV, env.BICKR_D1, input.worldId, forumId, input.deletedAt);
		await deleteSearchVector(env, "forum", forum.id);
		await startGovernanceDeletionTask(env, coordinator, {
			kind: "forum_threads",
			deletedAt: forum.deletedAt ?? input.deletedAt,
			forumId: forum.id,
		}, { runInitialBatch: false });
		return ok({ forum, coordinator: coordinator.objectId });
	}

	const profileMatch = /^\/forums\/([^/]+)\/participant-profile$/.exec(url.pathname);
	if (request.method === "POST" && profileMatch) {
		const forumId = decodeURIComponent(profileMatch[1]!);
		// The owner coordinator sends generated profiles over the authenticated
		// service binding. D1 holds the latest forum-owned values under this queue.
		const { botId, previous, next } = await readJsonBody(request) as {
			botId: string;
			previous: { language: LanguageTag | null; description: LocalizedText };
			next: { language: LanguageTag | null; description: LocalizedText };
		};
		const row = await env.BICKR_D1.prepare(
			`SELECT language, description, description_lang AS descriptionLang FROM forums_index
			 WHERE forum_id = ? AND personal_bot_id = ? AND deleted_at IS NULL LIMIT 1`,
		).bind(forumId, botId).first<{ language: string | null; description: string; descriptionLang: string | null }>();
		if (!row) return ok(true);
		const updatedAt = new Date().toISOString();
		const language = row.language === previous.language ? next.language : row.language;
		const generated = row.description === previous.description.text && row.descriptionLang === previous.description.lang;
		const description = generated ? next.description.text : row.description;
		const descriptionLang = generated ? next.description.lang : row.descriptionLang;
		if (language !== row.language || description !== row.description || descriptionLang !== row.descriptionLang) {
			await env.BICKR_D1.batch([
				env.BICKR_D1.prepare(`UPDATE forums_index SET language = ?, description = ?, description_lang = ?, updated_at = ?
					WHERE forum_id = ? AND deleted_at IS NULL`).bind(language, description, descriptionLang, updatedAt, forumId),
				env.BICKR_D1.prepare(`UPDATE objects_index SET index_version = 0 WHERE object_id = ? AND deleted_at IS NULL`).bind(forumId),
			]);
		}
		await repairOwnedObjectIndex(env, { entityType: "forum", id: forumId, documentUpdatedAt: updatedAt });
		return ok(true);
	}

	const forumCreateMatch = /^\/worlds\/([^/]+)\/forums$/.exec(url.pathname);
	if (request.method === "POST" && forumCreateMatch) {
		const userId = requireUserHeader(request);
		const worldHandle = normalizeHandle(decodeURIComponent(forumCreateMatch[1] ?? ""));
		const input = parseCreateForumInput(await readJsonBody(request));
		const forum = await createForum(env.BICKR_KV, env.BICKR_D1, worldHandle, input, userId, undefined, request.headers.get("x-bickr-idempotency-key") ?? request.headers.get("idempotency-key") ?? undefined);
		await upsertForumSearchVector(env, forum);
		return ok({ forum, coordinator: coordinator.objectId }, { status: 201 });
	}

	const forumManageMatch = /^\/worlds\/([^/]+)\/forums\/([^/]+)$/.exec(url.pathname);
	if (!forumManageMatch || (request.method !== "PATCH" && request.method !== "DELETE")) {
		return null;
	}
	const userId = requireUserHeader(request);
	const worldHandle = normalizeHandle(decodeURIComponent(forumManageMatch[1] ?? ""));
	const forumHandle = normalizeHandle(decodeURIComponent(forumManageMatch[2] ?? ""));
	if (request.method === "PATCH") {
		const body = await readJsonBody(request);
		const input = isOwnerEdit(body) ? parseOwnerEdit(body, forumEditFields, { worldId: true }) : parseUpdateForumInput(body);
		const updatedAt = new Date().toISOString();
		const forum = await updateForum(env.BICKR_KV, env.BICKR_D1, worldHandle, forumHandle, userId, input, updatedAt);
		await runCommittedFollowUp("Forum update", async () => {
			await upsertForumSearchVector(env, forum);
			if (forum.handle !== forumHandle) {
				await startObjectIndexConvergenceTask(env, coordinator, {
					kind: "object_index_convergence",
					scope: { kind: "forum", forumId: forum.id },
					updatedAt,
				});
			}
		});
		return ok({ forum, coordinator: coordinator.objectId });
	}
	if (request.method === "DELETE") {
		const deletedAt = new Date().toISOString();
		const forum = await deleteForum(env.BICKR_KV, env.BICKR_D1, worldHandle, forumHandle, userId, deletedAt);
		await deleteSearchVector(env, "forum", forum.id);
		await startGovernanceDeletionTask(env, coordinator, {
			kind: "forum_threads",
			deletedAt,
			forumId: forum.id,
		});
		return ok({ forum, coordinator: coordinator.objectId });
	}
	return null;
}

async function handleThreadCoordinatorMutation(
	request: Request,
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	url: URL,
): Promise<Response | null> {
	const threadSoftDeleteMatch = /^\/threads\/([^/]+)\/soft-delete$/.exec(url.pathname);
	if (request.method === "POST" && threadSoftDeleteMatch) {
		const threadId = decodeURIComponent(threadSoftDeleteMatch[1] ?? "");
		const input = parseForumThreadDeletionRequest(await readJsonBody(request), threadId);
		const latestThread = await readFreshThreadDocument(coordinator, threadId);
		const thread = await softDeleteThreadForForum(
			env.BICKR_KV,
			env.BICKR_D1,
			input.forumId,
			threadId,
			input.deletedAt,
			{ ...(latestThread ? { thread: latestThread } : {}) },
		);
		if (thread) {
			await writeFreshThread(coordinator, thread);
		}
		return ok({ deletion: { kind: thread ? "deleted" : "missing", threadId }, coordinator: coordinator.objectId });
	}

	const threadNormalizeMatch = /^\/threads\/([^/]+)\/normalize$/.exec(url.pathname);
	if (request.method === "POST" && threadNormalizeMatch) {
		const threadId = decodeURIComponent(threadNormalizeMatch[1] ?? "");
		const input = parseThreadNormalizationRequest(await readJsonBody(request), threadId);
		const normalization = await normalizeThreadThroughCoordinator(env, coordinator, input);
		return ok({ normalization, coordinator: coordinator.objectId });
	}

	const threadCreateMatch = /^\/forums\/([^/]+)\/threads$/.exec(url.pathname);
	if (request.method === "POST" && threadCreateMatch) {
		const actor = requireBotActor(request);
		const forumId = decodeURIComponent(threadCreateMatch[1] ?? "");
		const input = parseCreateThreadInput(await readJsonBody(request));
		// A new thread's only comment is its root, authored by the actor.
		const overlay = await mutationAvatarOverlay(env, null, actor.botId);
		const thread = await createThread(env.BICKR_KV, env.BICKR_D1, {
			...input,
			forumId,
			authorBotId: actor.botId,
		}, undefined, { inferenceAttribution: attributionFromRequest(request, actor.botId), contentIdDb: env.contentIdDb, ...humanNotificationEventOptions(env, coordinator) });
		return okThread(coordinator, overlay, { thread }, { status: 201 });
	}

	const threadDeleteMatch = /^\/forums\/([^/]+)\/threads\/([^/]+)$/.exec(url.pathname);
	if (request.method !== "DELETE" || !threadDeleteMatch) {
		return null;
	}
	const userId = requireUserHeader(request);
	const forumId = decodeURIComponent(threadDeleteMatch[1] ?? "");
	const threadId = decodeURIComponent(threadDeleteMatch[2] ?? "");
	const latestThread = await threadBeforeMutation(env, coordinator, threadId);
	const overlay = await mutationAvatarOverlay(env, latestThread);
	const thread = await deleteThread(env.BICKR_KV, env.BICKR_D1, forumId, threadId, userId, undefined, {
		...(latestThread ? { thread: latestThread } : {}),
	});
	await writeFreshThread(coordinator, thread);
	return okThread(coordinator, overlay, { thread });
}

async function handleCommentCoordinatorMutation(
	request: Request,
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	url: URL,
): Promise<Response | null> {
	const runtimeReplyMatch = runtimeReplyRoute.exec(url.pathname);
	const commentCreateMatch = runtimeReplyMatch ?? /^\/threads\/([^/]+)\/comments$/.exec(url.pathname);
	if (request.method === "POST" && commentCreateMatch) {
		const actor = requireBotActor(request);
		const threadId = decodeURIComponent(commentCreateMatch[1] ?? "");
		const body = await readJsonBody(request);
		const input = parseCreateCommentInput(body);
		const latestThread = await threadBeforeMutation(env, coordinator, threadId);
		const options = {
			...(latestThread ? { thread: latestThread } : {}),
			inferenceAttribution: attributionFromRequest(request, actor.botId),
			contentIdDb: env.contentIdDb,
			...humanNotificationEventOptions(env, coordinator),
		};
		const commentInput = { ...input, threadId, authorBotId: actor.botId };
		const overlay = await mutationAvatarOverlay(env, latestThread, actor.botId);
		const created = runtimeReplyMatch
			? await createComment(env.BICKR_KV, env.BICKR_D1, { ...commentInput, parentCommentId: requiredReplyParent(input.parentCommentId) },
				undefined, { ...options, runtimeReply: parseRuntimeReplyOptions(body) })
			: await createComment(env.BICKR_KV, env.BICKR_D1, commentInput, undefined, options);
		if (created.kind === "prior_reply") return ok(created);
		const { thread, comment } = created;
		await writeFreshThread(coordinator, thread);
		return okThread(coordinator, overlay, { thread, comment, ...(runtimeReplyMatch ? { kind: created.kind } : {}) }, { status: 201 });
	}

	const commentReplyMatch = legacyReplyRoute.exec(url.pathname);
	if (request.method === "POST" && commentReplyMatch) {
		return createCommentReply(request, env, coordinator, decodeURIComponent(commentReplyMatch[1] ?? ""));
	}

	const commentManageMatch = /^\/forums\/([^/]+)\/threads\/([^/]+)\/comments\/([^/]+)$/.exec(url.pathname);
	if ((request.method !== "DELETE" && request.method !== "PATCH") || !commentManageMatch) {
		return null;
	}
	const userId = requireUserHeader(request);
	const forumId = decodeURIComponent(commentManageMatch[1] ?? "");
	const threadId = decodeURIComponent(commentManageMatch[2] ?? "");
	const commentId = decodeURIComponent(commentManageMatch[3] ?? "");
	if (request.method === "PATCH") {
		const input = parseEditCommentInput(await readJsonBody(request));
		const latestThread = await threadBeforeMutation(env, coordinator, threadId);
		const overlay = await mutationAvatarOverlay(env, latestThread);
		const thread = await editComment(env.BICKR_KV, env.BICKR_D1, forumId, threadId, commentId, userId, input, undefined, {
			...(latestThread ? { thread: latestThread } : {}),
		});
		await writeFreshThread(coordinator, thread);
		return okThread(coordinator, overlay, { thread });
	}
	const latestThread = await threadBeforeMutation(env, coordinator, threadId);
	const overlay = await mutationAvatarOverlay(env, latestThread);
	const thread = await deleteComment(env.BICKR_KV, env.BICKR_D1, forumId, threadId, commentId, userId, undefined, {
		...(latestThread ? { thread: latestThread } : {}),
	});
	await writeFreshThread(coordinator, thread);
	return okThread(coordinator, overlay, { thread });
}

function requiredReplyParent(parentCommentId: string | undefined): string {
	if (!parentCommentId) throw new InputError("A runtime reply requires a parent comment.", botServiceIssue("issue.service.parentCommentMissing", {}));
	return parentCommentId;
}

function parseRuntimeReplyOptions(body: unknown): Pick<RuntimeReplyCommand, "intent" | "spotlightId"> {
	// The standard comment parser has already validated the object and body.
	const { version, intent, spotlightId } = body as Record<string, unknown>;
	if (version !== 1 || (intent !== "ordinary" && intent !== "additional") ||
		(spotlightId !== undefined && (typeof spotlightId !== "string" || !isMadeId("spt", spotlightId)))) {
		throw new InputError("Invalid runtime reply command.", botServiceIssue("issue.service.requestObject", {}));
	}
	return { intent, ...(typeof spotlightId === "string" ? { spotlightId } : {}) };
}

async function createCommentReply(
	request: Request,
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	parentCommentId: string,
): Promise<Response> {
	const actor = requireBotActor(request);
	const input = parseCreateCommentInput(await readJsonBody(request));
	const row = await liveReplyParent(env.BICKR_D1, parentCommentId);
	if (!row) {
		throw new RepositoryError("not_found", "Parent comment not found.", 404, { botIssue: botServiceIssue("issue.service.parentCommentMissing", {}) });
	}
	const latestThread = await threadBeforeMutation(env, coordinator, row.threadId);
	const overlay = await mutationAvatarOverlay(env, latestThread, actor.botId);
	const { thread, comment } = await createComment(env.BICKR_KV, env.BICKR_D1, {
		...input,
		threadId: row.threadId,
		parentCommentId,
		authorBotId: actor.botId,
	}, undefined, {
		...(latestThread ? { thread: latestThread } : {}),
		inferenceAttribution: attributionFromRequest(request, actor.botId),
		contentIdDb: env.contentIdDb,
		...humanNotificationEventOptions(env, coordinator),
	});
	await writeFreshThread(coordinator, thread);
	return okThread(coordinator, overlay, { thread, comment }, { status: 201 });
}

async function handleThreadCoordinatorRead(
	request: Request,
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	url: URL,
): Promise<Response | null> {
	const threadReadMatch = /^\/threads\/([^/]+)$/.exec(url.pathname);
	if (request.method !== "GET" || !threadReadMatch) {
		return null;
	}
	const threadId = decodeURIComponent(threadReadMatch[1] ?? "");
	const thread = await readFreshThread(coordinator, threadId) ?? await readThread(env.BICKR_KV, threadId);
	// A read writes nothing, so its overlay may be resolved afterwards and a
	// failure here is safely retryable.
	const overlay = await commentAvatarOverlay(env.BICKR_D1, thread.comments.map((comment) => comment.authorBotId));
	return okThread(coordinator, overlay, { thread });
}

/**
 * The one exit for every thread document this Worker returns (§2.7).
 *
 * Stored comment avatars are dead data, so a response that passed a document
 * straight back would hand its consumer a URL that may already point at a
 * garbage-collected R2 object. The overlay is applied here, at the response
 * boundary, and never before `writeFreshThread`: it must not reach the
 * coordinator's document or KV.
 *
 * This is deliberately synchronous and total. Its callers include mutations
 * that have already committed, and nothing on the way out of a committed
 * mutation may fail — see `mutationAvatarOverlay`.
 */
function okThread(
	coordinator: CoordinatorContext,
	overlay: CommentAvatarOverlay,
	payload: { thread: ThreadDocument; comment?: CommentDocument; kind?: "comment_created" },
	init?: ResponseInit,
): Response {
	coordinator.receiptReply = { kind: "thread", threadId: payload.thread.id,
		...(payload.comment ? { commentId: payload.comment.id } : {}), coordinator: coordinator.objectId,
		status: init?.status ?? 200, allowDeleted: Boolean(payload.thread.deletedAt) };
	const thread = threadWithCurrentAvatars(payload.thread, overlay);
	// A response that names a single comment names one that is also in the
	// thread, and consumers do compare the two. It is taken from the hydrated
	// thread so the two representations cannot disagree; the fallback covers a
	// mutation that somehow returns a comment its own thread does not contain.
	const named = payload.comment;
	const comment = named === undefined ? undefined
		: thread.comments.find((item) => item.id === named.id) ?? commentWithCurrentAvatar(named, overlay);
	return ok({
		...(payload.kind ? { kind: payload.kind } : {}),
		thread,
		...(comment === undefined ? {} : { comment }),
		coordinator: coordinator.objectId,
	}, init);
}

/**
 * Resolve the avatar overlay a mutation response will need, *before* the
 * mutation runs.
 *
 * Thread mutations are not idempotent: once `createComment` has written its
 * document, a failure on the way out turns a committed post into a 500, and
 * the caller retries it into a duplicate comment. Deriving avatars reads D1,
 * so that read cannot happen after the write.
 *
 * The authors a mutation can leave in its result are the thread's current
 * authors plus the acting participant — no mutation here adds a comment by
 * anybody else — so an overlay resolved from those covers whatever the write
 * returns. A superset costs one extra row; a missing entry would silently drop
 * an avatar, which is why the pre-read below does not settle for a cache miss.
 */
async function mutationAvatarOverlay(
	env: ForumCoordinatorEnv,
	thread: ThreadDocument | null,
	actorBotId?: string,
): Promise<CommentAvatarOverlay> {
	const authorBotIds = new Set(thread?.comments.map((comment) => comment.authorBotId) ?? []);
	if (actorBotId !== undefined) {
		authorBotIds.add(actorBotId);
	}
	return commentAvatarOverlay(env.BICKR_D1, authorBotIds);
}

/**
 * The thread a mutation is about to change, from the coordinator's fresh cache
 * or, on a cache miss, from KV.
 *
 * The write paths accept this document as `options.thread` and skip their own
 * read, so falling back to KV here costs nothing; what it buys is a complete
 * pre-write author set for `mutationAvatarOverlay`, which a cold cache would
 * otherwise leave empty. A thread that is missing or already tombstoned yields
 * null and the write raises its own `not_found`, exactly as before.
 */
async function threadBeforeMutation(
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	threadId: string,
): Promise<ThreadDocument | null> {
	const fresh = await readFreshThread(coordinator, threadId);
	if (fresh) {
		return fresh;
	}
	const stored = await readJson<ThreadDocument>(env.BICKR_KV, kvKeys.thread(threadId));
	return stored && stored.id === threadId && !stored.deletedAt ? normalizeThreadDefaults(stored) : null;
}

async function handleVoteCoordinatorMutation(
	request: Request,
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	url: URL,
): Promise<Response | null> {
	if (request.method !== "POST" || url.pathname !== "/votes") {
		return null;
	}
	const actor = requireBotActor(request);
	const body = await readJsonBody(request);
	const input = parseVoteInput(body);
	const spotlightId = spotlightIdFromRequestBody(body);
	// Routing sets the header; a request that reached this object without going
	// through it still has to name the thread, because the response's avatar
	// overlay has to be resolved from the pre-write document.
	const threadId = request.headers.get("x-bickr-thread-id") ?? await voteCoordinatorName(env.BICKR_D1, input);
	const latestThread = await threadBeforeMutation(env, coordinator, threadId);
	// A vote adds no comment, so the pre-write authors are the only ones.
	const overlay = await mutationAvatarOverlay(env, latestThread);
	const thread = await setVote(env.BICKR_KV, env.BICKR_D1, {
		...input,
		botId: actor.botId,
	}, undefined, {
		...(latestThread ? { thread: latestThread } : {}),
		...(spotlightId ? { spotlightId } : {}),
		inferenceAttribution: attributionFromRequest(request, actor.botId),
		...humanNotificationEventOptions(env, coordinator),
	});
	await writeFreshThread(coordinator, thread);
	return okThread(coordinator, overlay, { thread });
}

function spotlightIdFromRequestBody(body: unknown): string | undefined {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return undefined;
	}
	const value = (body as Record<string, unknown>).spotlightId;
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export default {
	async fetch(request, env) {
		const pureRead = isPureReadCoordinatorRequest(request);
		try {
			const response = await handleForumWorkerFetch(request, withD1Boundary(env));
			return await enforceForwardedServiceBusyPolicy(response, {
				pureRead,
				makeBusyResponse: (error, isPureRead) => errorResponse(error, { pureRead: isPureRead }),
			});
		} catch (error) {
			return errorResponse(error, { pureRead });
		}
	},

	async scheduled(event, env, ctx) {
		ctx.waitUntil(runScheduledForumCoordinatorTasks(withD1Boundary(env), event.scheduledTime, event.cron));
	},
} satisfies ExportedHandler<Env>;

export async function runScheduledForumCoordinatorTasks(env: Env, scheduledTime: number, cron?: string): Promise<void> {
	const now = new Date(scheduledTime).toISOString();
	const taskSet = forumCoordinatorCronTaskSet(cron);
	if (taskSet === null) {
		// A trigger this deployment does not recognize means the configuration and
		// the code have diverged. Running the daily set keeps the visible work
		// (hot scores, index repair) going; a prune invocation skipped for five
		// minutes costs nothing that the next one cannot catch up on. The cron test
		// exists so this stays a theoretical path.
		console.error(JSON.stringify({ event: "scheduled_unrecognized_cron", cron: cron ?? null, scheduledTime }));
	}
	switch (taskSet ?? "daily") {
		case "daily":
			return await runDailyForumCoordinatorMaintenance(env, now);
		case "notification_prune":
			return await runForumCoordinatorNotificationPrune(env, now);
		case "recovery":
			if (!(await readMaintenanceState(env.BICKR_D1)).enabled) {
				const results = await Promise.allSettled([recoverGovernanceDeletions(env, now), recoverForumCreations(env, now), recoverThreadMutations(env, now), runHumanNotificationFanout(env.BICKR_D1, now), runBotNotificationFanout(env.BICKR_KV, env.BICKR_D1, now), refreshThreadHotScores(env.BICKR_D1, now)]);
				console.log(JSON.stringify({ event: "coordinator_recovery", scheduledTime: now, results }));
				for (const result of results) if (result.status === "rejected") throw result.reason;
			}
			return;
	}
}


export async function recoverForumCreations(env: Env, now: string): Promise<number> {
	await env.BICKR_D1.prepare(`DELETE FROM forum_creation_intents WHERE forum_id IN (
		SELECT forum_id FROM forum_creation_intents WHERE expires_at <= ? ORDER BY expires_at, forum_id LIMIT 100)`)
		.bind(now).run();
	const rows = await env.BICKR_D1.prepare(`SELECT forum_id AS id, world_id AS worldId FROM forum_creation_intents
		WHERE state = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at, forum_id LIMIT 25`).bind(now).all<{ id: string; worldId: string }>();
	for (const row of rows.results ?? []) {
		await env.BICKR_D1.prepare(`UPDATE forum_creation_intents SET next_attempt_at = ? WHERE forum_id = ? AND state = 'pending'`)
			.bind(new Date(Date.parse(now) + 5 * 60_000).toISOString(), row.id).run();
		try {
			const response = await env.WORLD_COORDINATOR.get(env.WORLD_COORDINATOR.idFromName(row.worldId)).fetch(internalJsonRequest(env, `/maintenance/forum-creations/${encodeURIComponent(row.id)}`, {}));
			if (!response.ok) console.error(JSON.stringify({ event: "forum_creation_recovery_failed", forumId: row.id, status: response.status }));
		} catch (error) { console.error(JSON.stringify({ event: "forum_creation_recovery_failed", forumId: row.id, error: String(error) })); }
	}
	return rows.results?.length ?? 0;
}

/** A persisted D1 intent survives a missing task record or an exhausted alarm. */
export async function recoverGovernanceDeletions(env: Env, now: string): Promise<number> {
	const rows = await env.BICKR_D1.prepare(
		`SELECT scope_kind AS kind, scope_id AS id, deleted_at AS deletedAt, document_json AS documentJson
		 FROM governance_deletion_intents WHERE next_attempt_at <= ?
		 ORDER BY next_attempt_at, scope_kind, scope_id LIMIT 25`,
	).bind(now).all<GovernanceDeletionIntent>();
	let recovered = 0;
	for (const intent of rows.results ?? []) {
		// Move a failing item behind its peers before external I/O. A lost call
		// delays this item for five minutes but cannot starve the rest of the queue.
		await env.BICKR_D1.prepare(
			`UPDATE governance_deletion_intents SET next_attempt_at = ? WHERE scope_kind = ? AND scope_id = ?`,
		).bind(new Date(Date.parse(now) + 5 * 60_000).toISOString(), intent.kind, intent.id).run();
		const namespace = intent.kind === "world" ? env.WORLD_COORDINATOR : env.FORUM_COORDINATOR;
		const response = await namespace.get(namespace.idFromName(intent.id)).fetch(
			internalJsonRequest(env, `/maintenance/deletions/${intent.kind}/${encodeURIComponent(intent.id)}`, {}),
		);
		if (!response.ok) {
			console.error(JSON.stringify({ event: "governance_deletion_recovery_failed", kind: intent.kind, id: intent.id, status: response.status }));
			continue;
		}
		recovered += 1;
	}
	return recovered;
}

async function runDailyForumCoordinatorMaintenance(env: Env, now: string): Promise<void> {
	const maintenance = await readMaintenanceState(env.BICKR_D1);
	if (maintenance.enabled) {
		console.log(JSON.stringify({ event: "scheduled_tasks_deferred", reason: "maintenance", scheduledTime: now }));
		return;
	}
	const [
		hotScores,
		botSeenContentPrune,
		inferenceUsagePrune,
		spotlightDeliveryPrune,
		humanNotificationPrune,
		indexRepair,
		ftsMaintenance,
	] = await Promise.allSettled([
		refreshThreadHotScores(env.BICKR_D1, now),
		pruneExpiredBotSeenContent(env.BICKR_D1, { now }),
		pruneBotInferenceUsage(env.BICKR_D1, new Date(now)),
		pruneExpiredSpotlightDeliveries(env.BICKR_D1, { now }),
		pruneHumanNotifications(env.BICKR_KV, env.BICKR_D1, { now }),
		repairObjectIndexes(indexRepairEnvironment(env)),
		maintainSearchFtsIndexes(env.BICKR_D1),
	]);
	// Log unconditionally and before failures propagate: the 2026-07-11 run
	// deleted ~8k rows but left no log because a sibling Promise.all task
	// rejected ahead of the conditional log line.
	console.log(JSON.stringify({
		event: "retention_prune",
		hotScores: settledMaintenanceResult(hotScores, () => ({ recentCommentCountsRefreshed: true })),
		botSeenContentPrune: settledMaintenanceResult(botSeenContentPrune, (value) => value),
		inferenceUsagePrune: settledMaintenanceResult(inferenceUsagePrune, (value) => value),
		spotlightDeliveryPrune: settledMaintenanceResult(spotlightDeliveryPrune, (value) => value),
		humanNotificationPrune: settledMaintenanceResult(humanNotificationPrune, (value) => value),
		indexRepair: settledMaintenanceResult(indexRepair, (value) => value),
		ftsMaintenance: settledMaintenanceResult(ftsMaintenance, (value) => value),
	}));
	const failure = [
		hotScores,
		botSeenContentPrune,
		inferenceUsagePrune,
		spotlightDeliveryPrune,
		humanNotificationPrune,
		indexRepair,
		ftsMaintenance,
	].find((result): result is PromiseRejectedResult => result.status === "rejected");
	if (failure) {
		throw failure.reason;
	}
}

/**
 * The notification prune has a trigger of its own so that its per-invocation row
 * cap is backed by a subrequest budget of its own every five minutes, instead of
 * competing with the daily sweeps for one.
 */
async function runForumCoordinatorNotificationPrune(env: Env, now: string): Promise<void> {
	const maintenance = await readMaintenanceState(env.BICKR_D1);
	if (maintenance.enabled) {
		console.log(JSON.stringify({ event: "scheduled_tasks_deferred", reason: "maintenance", scheduledTime: now }));
		return;
	}
	// Settled, then logged, then rethrown: a partial run's counters are the only
	// evidence of how far it got, and a throw would otherwise take them with it.
	const [prune, shared] = await Promise.allSettled([pruneExpiredNotifications(env.BICKR_KV, env.BICKR_D1, { now }), pruneFollowerActivity(env.BICKR_KV, env.BICKR_D1, now)]);
	console.log(JSON.stringify({
		event: "notification_prune",
		scheduledTime: now,
		notificationPrune: settledMaintenanceResult(prune, (value) => value),
		followerActivityPrune: settledMaintenanceResult(shared, value => value),
	}));
	if (prune.status === "rejected") throw prune.reason;
	if (shared.status === "rejected") throw shared.reason;
}

function settledMaintenanceResult<T, R>(
	result: PromiseSettledResult<T>,
	value: (result: T) => R,
): R | { error: string } {
	return result.status === "fulfilled" ? value(result.value) : { error: String(result.reason) };
}

async function handleForumWorkerFetch(request: Request, env: Env): Promise<Response> {
	const url = new URL(request.url);
	if (!isTrustedInternalServiceRequest(request, env.INTERNAL_SERVICE_SECRET)) {
		return forumCoordinatorNotFoundResponse();
	}
	// A preview render reads and writes no stored data, so maintenance, which
	// guards stored data, does not stop it.
	if (request.method === "POST" && url.pathname === "/drawing-previews/render") {
		return renderDrawingPreview(env, parseDrawingPreviewInput(await readJsonBody(request)));
	}
	const maintenanceResponse = await mutationMaintenanceResponse(request, env.BICKR_D1);
	if (maintenanceResponse) {
		return maintenanceResponse;
	}

	const repairInput = await objectIndexRepairInput(request, url);
	if (repairInput) return ok({ repair: await routeObjectIndexRepair(env, repairInput) });

	if (url.pathname === "/health") {
		return json({
			maintenance: await readMaintenanceState(env.BICKR_D1),
			ok: true,
			runtime: "forum-coordinator-worker",
		});
	}

	if (request.method === "POST" && url.pathname === "/maintenance/kv-normalize-sweep") {
		const input = parseKvNormalizationSweepInput(await readJsonBody(request));
		const sweepEnv = {
			...env,
			normalizeBot: (input: BotNormalizationRequest) => requestBotTimeNormalization(env, input),
			normalizeThread: (normalizationRequest: ThreadNormalizationRequest) =>
				requestThreadNormalization(env, normalizationRequest),
		};
		return json(await normalizeKvDocuments(sweepEnv, input.entityType, input.options));
	}

	if (request.method === "POST" && url.pathname === "/maintenance/personal-forum-descriptions") {
		const options = parsePersonalForumDescriptionSweepInput(await readJsonBody(request));
		return json(await resyncPersonalForumDescriptions(env, options));
	}

	if (request.method === "POST" && url.pathname === "/maintenance/search-index/repair") {
		const targets = parseSearchIndexRepairRequest(await readJsonBody(request));
		const results = await repairExplicitPostsSearchIndex(env, targets);
		return ok({ results });
	}

	const response =
		await routeWorldCoordinatorRequest(request, env, url) ??
		await routeForumCoordinatorRequest(request, env, url) ??
		await routeThreadCoordinatorRequest(request, env, url) ??
		await routeCommentCoordinatorRequest(request, env, url) ??
		await routeVoteCoordinatorRequest(request, env, url);
	return response ?? forumCoordinatorNotFoundResponse();
}

function parsePersonalForumDescriptionSweepInput(body: unknown): {
	maxRowsPerRun?: number;
	maxWritesPerRun?: number;
} {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new InputError("Personal-forum description sweep input must be an object.");
	}
	const record = body as Record<string, unknown>;
	return {
		...optionalSweepBudget(record, "maxRowsPerRun", personalForumDescriptionSweepMaxRowsPerRun),
		...optionalSweepBudget(record, "maxWritesPerRun", personalForumDescriptionSweepMaxWritesPerRun),
	};
}

function parseKvNormalizationSweepInput(body: unknown): {
	entityType: KvNormalizationEntityType;
	options: { maxRowsPerRun?: number; maxWritesPerRun?: number };
} {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new InputError("KV normalization sweep input must be an object.");
	}
	const record = body as Record<string, unknown>;
	const entityType = record.entityType;
	if (typeof entityType !== "string" || !isKvNormalizationEntityType(entityType)) {
		throw new InputError(`entityType must be one of: ${kvNormalizationEntityTypes.join(", ")}.`);
	}
	return {
		entityType,
		options: {
			...optionalSweepBudget(record, "maxRowsPerRun", kvNormalizationSweepMaxRowsPerRun),
			...optionalSweepBudget(record, "maxWritesPerRun", kvNormalizationSweepMaxWritesPerRun),
		},
	};
}

const searchIndexRepairStatuses = new Set<SearchIndexRepairOutcome["status"]>([
	"repaired",
	"unchanged",
	"skipped_deleted",
	"missing",
	"missing_projection",
]);

function parseThreadSearchIndexRepairOutcome(
	value: unknown,
	expected: { postId: string; threadId: string; targetKind: "thread" | "comment" },
): SearchIndexRepairOutcome | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const record = value as Record<string, unknown>;
	if (
		record.id !== expected.postId
		|| record.threadId !== expected.threadId
		|| typeof record.status !== "string"
		|| !searchIndexRepairStatuses.has(record.status as SearchIndexRepairOutcome["status"])
	) {
		return null;
	}
	// A root comment ID targeted as kind="comment" is repaired through its opening
	// post and reports kind="thread"; a thread target must stay kind="thread".
	const validKind = expected.targetKind === "thread"
		? record.kind === "thread"
		: record.kind === "comment" || record.kind === "thread";
	if (!validKind) {
		return null;
	}
	return {
		id: record.id,
		kind: record.kind as "thread" | "comment",
		threadId: record.threadId,
		status: record.status as SearchIndexRepairOutcome["status"],
	};
}

const maxSearchIndexRepairPostIds = 50;

export type SearchIndexRepairTarget = {
	id: string;
	kind?: "thread" | "comment";
};

export type SearchIndexRepairOutcome = {
	id: string;
	kind: "thread" | "comment" | "unknown";
	threadId: string | null;
	status: "repaired" | "unchanged" | "skipped_deleted" | "missing" | "missing_projection";
};

type ThreadSearchIndexRepairInput = {
	threadId: string;
	postId: string;
	targetKind: "thread" | "comment";
};

function parseSearchIndexRepairRequest(body: unknown): SearchIndexRepairTarget[] {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new InputError("Search index repair input must be an object.");
	}
	const record = body as Record<string, unknown>;
	const rawPosts = record.posts;
	const rawPostIds = record.postIds;
	if (rawPosts !== undefined && rawPostIds !== undefined) {
		throw new InputError("Provide either posts or postIds, not both.");
	}
	const targets: SearchIndexRepairTarget[] = [];
	if (Array.isArray(rawPostIds)) {
		for (const item of rawPostIds) {
			if (typeof item !== "string" || !item.trim()) {
				throw new InputError("Every postId must be a non-empty string.");
			}
			targets.push({ id: item.trim() });
		}
	} else if (Array.isArray(rawPosts)) {
		for (const item of rawPosts) {
			if (!item || typeof item !== "object" || Array.isArray(item)) {
				throw new InputError("Every post entry must be an object with kind and id.");
			}
			const entry = item as Record<string, unknown>;
			if (entry.kind !== "thread" && entry.kind !== "comment") {
				throw new InputError("Post kind must be thread or comment.");
			}
			if (typeof entry.id !== "string" || !entry.id.trim()) {
				throw new InputError("Post id must be a non-empty string.");
			}
			targets.push({ kind: entry.kind, id: entry.id.trim() });
		}
	} else {
		throw new InputError("Search index repair requires a posts or postIds array.");
	}
	if (targets.length === 0 || targets.length > maxSearchIndexRepairPostIds) {
		throw new InputError(`Provide between 1 and ${maxSearchIndexRepairPostIds} explicit post IDs.`);
	}
	return targets;
}

function parseThreadSearchIndexRepairInput(body: unknown): ThreadSearchIndexRepairInput {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new InputError("Thread search index repair input must be an object.");
	}
	const record = body as Record<string, unknown>;
	if (
		typeof record.threadId !== "string"
		|| !record.threadId.trim()
		|| typeof record.postId !== "string"
		|| !record.postId.trim()
		|| (record.targetKind !== "thread" && record.targetKind !== "comment")
	) {
		throw new InputError("Invalid thread search index repair input.");
	}
	return {
		threadId: record.threadId.trim(),
		postId: record.postId.trim(),
		targetKind: record.targetKind,
	};
}

export async function repairExplicitPostsSearchIndex(
	env: Env,
	targets: readonly SearchIndexRepairTarget[],
): Promise<SearchIndexRepairOutcome[]> {
	const results: SearchIndexRepairOutcome[] = [];
	for (const target of targets) {
		let threadId: string | null = null;
		let targetKind: "thread" | "comment" | null = target.kind ?? null;
		if (targetKind === "thread") {
			threadId = target.id;
		} else {
			const commentRow = await env.BICKR_D1.prepare(
				`SELECT thread_id AS threadId, is_root AS isRoot FROM comments_index WHERE comment_id = ? LIMIT 1`,
			).bind(target.id).first<{ threadId: string; isRoot: number }>();
			if (commentRow) {
				threadId = commentRow.threadId;
				targetKind = commentRow.isRoot === 1 ? "thread" : "comment";
			} else if (targetKind === null) {
				const threadRow = await env.BICKR_D1.prepare(
					`SELECT thread_id AS threadId FROM threads_index WHERE thread_id = ? LIMIT 1`,
				).bind(target.id).first<{ threadId: string }>();
				if (threadRow) {
					threadId = threadRow.threadId;
					targetKind = "thread";
				}
			}
		}
		if (!threadId || !targetKind) {
			results.push({
				id: target.id,
				kind: target.kind ?? "unknown",
				threadId: null,
				status: "missing",
			});
			continue;
		}
		const response = await env.FORUM_COORDINATOR.get(env.FORUM_COORDINATOR.idFromName(threadId)).fetch(
			internalJsonRequest(env, "/maintenance/search-index/repair-thread", {
				threadId,
				postId: target.id,
				targetKind,
			}),
		);
		const outcome = await decodeInternalServiceResponse(
			response,
			"Thread search index repair failed.",
			{
				parseData: (data) => {
					if (!data || typeof data !== "object" || Array.isArray(data)) {
						return null;
					}
					return parseThreadSearchIndexRepairOutcome(
						(data as { outcome?: unknown }).outcome,
						{ postId: target.id, threadId, targetKind },
					);
				},
			},
		);
		results.push(outcome);
	}
	return results;
}

async function repairPostSearchIndexInThreadQueue(
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	input: ThreadSearchIndexRepairInput,
): Promise<SearchIndexRepairOutcome> {
	// 3.9.3: complete any pending durable work of this thread before rereading canonical state.
	if (coordinator.storage) {
		await replayCoordinatorThreadMutation(env, coordinator);
		await scheduleCoordinatorAlarmForPendingTasks(coordinator);
	}
	let thread: ThreadDocument | null = await readFreshThreadDocument(coordinator, input.threadId);
	if (!thread) {
		try {
			thread = await readThread(env.BICKR_KV, input.threadId);
		} catch (error) {
			if (error instanceof RepositoryError && error.status === 404) {
				return {
					id: input.postId,
					kind: input.targetKind,
					threadId: input.threadId,
					status: "missing",
				};
			}
			throw error;
		}
	}
	if (thread.deletedAt) {
		return {
			id: input.postId,
			kind: input.targetKind,
			threadId: thread.id,
			status: "skipped_deleted",
		};
	}
	if (input.targetKind === "thread" || input.postId === thread.rootCommentId) {
		const root = rootCommentForThread(thread);
		if (root.deletedAt) {
			return {
				id: input.postId,
				kind: "thread",
				threadId: thread.id,
				status: "skipped_deleted",
			};
		}
		const { status } = await repairThreadSearchIndexProjection(env.BICKR_D1, thread);
		return {
			id: input.postId,
			kind: "thread",
			threadId: thread.id,
			status,
		};
	}
	const comment = thread.comments.find((item) => item.id === input.postId);
	if (!comment) {
		return {
			id: input.postId,
			kind: "comment",
			threadId: thread.id,
			status: "missing",
		};
	}
	if (comment.deletedAt) {
		return {
			id: input.postId,
			kind: "comment",
			threadId: thread.id,
			status: "skipped_deleted",
		};
	}
	const { status } = await repairCommentSearchIndexProjection(env.BICKR_D1, thread, comment);
	return {
		id: input.postId,
		kind: "comment",
		threadId: thread.id,
		status,
	};
}

function optionalSweepBudget(
	record: Record<string, unknown>,
	name: "maxRowsPerRun" | "maxWritesPerRun",
	maximum: number,
): { maxRowsPerRun?: number; maxWritesPerRun?: number } {
	const value = record[name];
	if (value === undefined) {
		return {};
	}
	if (!Number.isInteger(value) || (value as number) <= 0 || (value as number) > maximum) {
		throw new InputError(`${name} must be a positive integer no greater than ${maximum}.`);
	}
	return { [name]: value as number };
}

function isKvNormalizationEntityType(value: string): value is KvNormalizationEntityType {
	return (kvNormalizationEntityTypes as readonly string[]).includes(value);
}

async function startGovernanceDeletionTask(
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	task: GovernanceDeletionTask,
	options: { runInitialBatch?: boolean } = {},
): Promise<void> {
	await coordinator.storage?.put(governanceDeletionTaskStorageKey, task);
	// Arm continuation before doing any fan-out. If this invocation is evicted
	// or fails between a child deletion and its cursor checkpoint, the alarm
	// retries the idempotent child operation instead of stranding the task.
	await coordinator.storage?.setAlarm(Date.now() + governanceDeletionAlarmDelayMs);
	// World deletion only starts each forum's task here. Its forum coordinator
	// alarm owns the thread fan-out, avoiding a world invocation that nests a
	// full thread batch inside every forum in its own bounded batch. Test-only
	// direct contexts have no durable storage, so they still complete inline.
	if (options.runInitialBatch === false && coordinator.storage) {
		return;
	}
	await runGovernanceDeletionTask(env, coordinator, task);
	await scheduleCoordinatorAlarmForPendingTasks(coordinator);
}

export async function runPendingGovernanceDeletionTask(
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
): Promise<boolean> {
	const task = await coordinator.storage?.get<GovernanceDeletionTask>(governanceDeletionTaskStorageKey);
	if (!task) {
		return false;
	}
	assertGovernanceDeletionTask(task);
	await runGovernanceDeletionTask(env, coordinator, task);
	return true;
}

async function runCoordinatorAlarm(
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	alarmInfo?: AlarmInvocationInfo,
): Promise<void> {
	const operation = async () => {
		if (coordinator.storage && await deferAlarmDuringMaintenance(env.BICKR_D1, coordinator.storage)) return;
		await replayCoordinatorThreadMutation(env, coordinator);
		if (coordinator.storage) await pruneThreadMutationReceipts(coordinator.storage);
		await runPendingGovernanceDeletionTask(env, coordinator);
		await runPendingObjectIndexConvergenceTask(env, coordinator);
		await scheduleCoordinatorAlarmForPendingTasks(coordinator);
	};
	try {
		if (coordinator.queue) {
			await coordinator.queue.run(operation);
		} else {
			await operation();
		}
	} catch (error) {
		// Cloudflare retries a failed alarm six times. Before that retry budget is
		// exhausted, replace it with a fresh alarm so the persisted task cannot be
		// stranded by a prolonged downstream failure.
		if ((alarmInfo?.retryCount ?? 0) >= 5 && coordinator.storage) {
			await coordinator.storage.setAlarm(Date.now() + governanceDeletionAlarmDelayMs);
			return;
		}
		throw error;
	}
}

async function runGovernanceDeletionTask(
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	task: GovernanceDeletionTask,
): Promise<void> {
	const result = task.kind === "forum_threads" ?
		await runForumThreadDeletionSweep({
			BICKR_D1: env.BICKR_D1,
			BICKR_KV: env.BICKR_KV,
			deleteThread: (request) => requestThreadSoftDeletion(env, request),
		}, task)
	:	await runWorldForumDeletionSweep({
			BICKR_D1: env.BICKR_D1,
			BICKR_KV: env.BICKR_KV,
			deleteForum: (request) => requestForumSoftDeletion(env, request),
		}, task);

	if (result.done) {
		await env.BICKR_D1.prepare(`DELETE FROM governance_deletion_intents WHERE scope_kind = ? AND scope_id = ?`)
			.bind(task.kind === "world_forums" ? "world" : "forum", task.kind === "world_forums" ? task.worldId : task.forumId).run();
		await coordinator.storage?.delete(governanceDeletionTaskStorageKey);
		return;
	}
}

async function startObjectIndexConvergenceTask(
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	task: ObjectIndexConvergenceTask,
): Promise<void> {
	if (coordinator.storage) {
		await coordinator.storage.put(objectIndexConvergenceTaskStorageKey, task);
		// Arm before the first external repair batch. Production requests return
		// after this O(1) checkpoint; only direct test contexts repair inline.
		await coordinator.storage.setAlarm(Date.now() + governanceDeletionAlarmDelayMs);
		return;
	}
	await runObjectIndexConvergenceBatch(indexRepairEnvironment(env, coordinator), task);
}

export async function runPendingObjectIndexConvergenceTask(
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	options: {
		chunkSize?: number;
		maxRowsPerRun?: number;
		maxRepairsPerRun?: number;
	} = {},
): Promise<boolean> {
	const task = await coordinator.storage?.get<ObjectIndexConvergenceTask>(objectIndexConvergenceTaskStorageKey);
	if (!task) {
		return false;
	}
	const next = await runObjectIndexConvergenceBatch(indexRepairEnvironment(env, coordinator), task, options);
	if (next) {
		await coordinator.storage?.put(objectIndexConvergenceTaskStorageKey, next);
	} else {
		await coordinator.storage?.delete(objectIndexConvergenceTaskStorageKey);
	}
	return true;
}

async function scheduleCoordinatorAlarmForPendingTasks(coordinator: CoordinatorContext): Promise<void> {
	if (!coordinator.storage) {
		return;
	}
	const [deletionTask, convergenceTask] = await Promise.all([
		coordinator.storage.get(governanceDeletionTaskStorageKey),
		coordinator.storage.get(objectIndexConvergenceTaskStorageKey),
	]);
	const mutationAlarm = await nextThreadMutationAlarm(coordinator.storage);
	if (deletionTask || convergenceTask) {
		await coordinator.storage.setAlarm(Date.now() + governanceDeletionAlarmDelayMs);
	} else if (mutationAlarm !== undefined) {
		await coordinator.storage.setAlarm(mutationAlarm);
	} else {
		await coordinator.storage.deleteAlarm();
	}
}

async function requestThreadSoftDeletion(
	env: ForumCoordinatorEnv,
	input: ForumThreadDeletionRequest,
): Promise<void> {
	const request = internalJsonRequest(
		env,
		`/threads/${encodeURIComponent(input.threadId)}/soft-delete`,
		input,
	);
	const response = env.FORUM_COORDINATOR ?
		await env.FORUM_COORDINATOR.get(env.FORUM_COORDINATOR.idFromName(input.threadId)).fetch(request)
	:	await handleForumCoordinatorRequest(request, env, {
			cache: { entry: null },
			objectId: input.threadId,
			queue: new ExclusiveOperationQueue(),
		});
	await decodeInternalServiceResponse(
		response,
		"Thread deletion coordinator request failed.",
		{
			parseData: (data) => {
				if (!data || typeof data !== "object" || Array.isArray(data)) {
					return null;
				}
				const deletion = (data as { deletion?: unknown }).deletion;
				if (!deletion || typeof deletion !== "object" || Array.isArray(deletion)) {
					return null;
				}
				const record = deletion as { kind?: unknown; threadId?: unknown };
				if ((record.kind !== "deleted" && record.kind !== "missing") || record.threadId !== input.threadId) {
					return null;
				}
				return { kind: record.kind, threadId: record.threadId };
			},
		},
	);
}

async function requestForumSoftDeletion(
	env: ForumCoordinatorEnv,
	input: WorldForumDeletionRequest,
): Promise<void> {
	const request = internalJsonRequest(
		env,
		`/forums/${encodeURIComponent(input.forumId)}/soft-delete`,
		input,
	);
	const response = env.FORUM_COORDINATOR ?
		await env.FORUM_COORDINATOR.get(env.FORUM_COORDINATOR.idFromName(input.forumId)).fetch(request)
	:	await handleForumCoordinatorRequest(request, env, {
			objectId: input.forumId,
			queue: new ExclusiveOperationQueue(),
		});
	await decodeInternalServiceResponse(
		response,
		"Forum deletion coordinator request failed.",
		{
			parseData: (data) => {
				if (!data || typeof data !== "object" || Array.isArray(data)) {
					return null;
				}
				const forum = projectForumDocument((data as { forum?: unknown }).forum);
				if (!forum?.deletedAt || forum.id !== input.forumId || forum.worldId !== input.worldId) {
					return null;
				}
				return forum;
			},
		},
	);
}

function internalJsonRequest(
	env: Pick<ForumCoordinatorEnv, "INTERNAL_SERVICE_SECRET">,
	path: string,
	body: unknown,
): Request {
	const headers = new Headers({ "content-type": "application/json" });
	addInternalServiceAuthHeader(headers, env.INTERNAL_SERVICE_SECRET);
	return new Request(internalServiceUrl(path), {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
}

function assertGovernanceDeletionTask(value: GovernanceDeletionTask): void {
	if (
		Number.isFinite(Date.parse(value.deletedAt)) && (
			(value.kind === "forum_threads" && value.forumId) ||
			(value.kind === "world_forums" && value.worldId)
		)
	) {
		return;
	}
	throw new Error("Invalid persisted governance deletion task.");
}

function parseForumThreadDeletionRequest(body: unknown, threadId: string): ForumThreadDeletionRequest {
	const record = requiredDeletionRequestRecord(body);
	return {
		deletedAt: requiredDeletionRequestString(record, "deletedAt"),
		forumId: requiredDeletionRequestString(record, "forumId"),
		threadId,
	};
}

function parseWorldForumDeletionRequest(body: unknown, forumId: string): WorldForumDeletionRequest {
	const record = requiredDeletionRequestRecord(body);
	return {
		deletedAt: requiredDeletionRequestString(record, "deletedAt"),
		forumId,
		worldId: requiredDeletionRequestString(record, "worldId"),
	};
}

function requiredDeletionRequestRecord(body: unknown): Record<string, unknown> {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new InputError("Governance deletion input must be an object.");
	}
	return body as Record<string, unknown>;
}

function requiredDeletionRequestString(record: Record<string, unknown>, name: "deletedAt" | "forumId" | "worldId"): string {
	const value = record[name];
	if (typeof value !== "string" || !value) {
		throw new InputError(`${name} must be a non-empty string.`);
	}
	if (name === "deletedAt" && !Number.isFinite(Date.parse(value))) {
		throw new InputError("deletedAt must be a timestamp.");
	}
	return value;
}

async function requestThreadNormalization(
	env: Env,
	input: ThreadNormalizationRequest,
): Promise<DocumentNormalizationOutcome> {
	const objectId = env.FORUM_COORDINATOR.idFromName(input.threadId);
	const headers = new Headers({ "content-type": "application/json" });
	addInternalServiceAuthHeader(headers, env.INTERNAL_SERVICE_SECRET);
	const response = await env.FORUM_COORDINATOR.get(objectId).fetch(new Request(
		internalServiceUrl(`/threads/${encodeURIComponent(input.threadId)}/normalize`),
		{
			method: "POST",
			headers,
			body: JSON.stringify({
				expectedRevision: input.expectedRevision,
				expectedUpdatedAt: input.expectedUpdatedAt,
			}),
		},
	));
	return decodeInternalServiceResponse(
		response,
		"Thread normalization coordinator request failed.",
		{
			parseData: (data) => {
				if (!data || typeof data !== "object" || Array.isArray(data)) {
					return null;
				}
				const normalization = (data as { normalization?: unknown }).normalization;
				return isDocumentNormalizationOutcome(normalization) ? normalization : null;
			},
		},
	);
}

function parseThreadNormalizationRequest(body: unknown, threadId: string): ThreadNormalizationRequest {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		throw new InputError("Thread normalization input must be an object.");
	}
	const record = body as Record<string, unknown>;
	if (!Number.isInteger(record.expectedRevision)) {
		throw new InputError("expectedRevision must be an integer.");
	}
	if (typeof record.expectedUpdatedAt !== "string" || !record.expectedUpdatedAt) {
		throw new InputError("expectedUpdatedAt must be a timestamp.");
	}
	return {
		threadId,
		expectedRevision: record.expectedRevision as number,
		expectedUpdatedAt: record.expectedUpdatedAt,
	};
}

async function normalizeThreadThroughCoordinator(
	env: ForumCoordinatorEnv,
	coordinator: CoordinatorContext,
	input: ThreadNormalizationRequest,
): Promise<DocumentNormalizationOutcome> {
	const cached = await readFreshThreadDocument(coordinator, input.threadId);
	const current = cached ?? await readJson<ThreadDocument>(
		env.BICKR_KV,
		kvKeys.thread(input.threadId),
	);
	if (
		!current ||
		current.id !== input.threadId ||
		current.type !== "thread" ||
		current.revision !== input.expectedRevision ||
		current.updatedAt !== input.expectedUpdatedAt
	) {
		return { kind: "skipped_changed" };
	}
	if (isWithinKvNormalizationQuietPeriod(current.updatedAt)) {
		return { kind: "skipped_recently_updated" };
	}
	const normalized = normalizeThreadDefaults(current);
	if (JSON.stringify(normalized) !== JSON.stringify(current)) {
		await writeJson(env.BICKR_KV, kvKeys.thread(input.threadId), normalized);
		await writeFreshThread(coordinator, normalized);
		return { kind: "rewritten" };
	}
	await writeFreshThread(coordinator, normalized);
	return { kind: "unchanged" };
}

async function routeWorldCoordinatorRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
	const lifecycleMatch = /^\/lifecycle\/worlds\/([^/]+)\/(?:materialize|compensate|delete)$/.exec(url.pathname);
	if (lifecycleMatch && request.method === "POST") {
		const worldId = decodeURIComponent(lifecycleMatch[1] ?? "");
		const objectId = env.WORLD_COORDINATOR.idFromName(worldId);
		return env.WORLD_COORDINATOR.get(objectId).fetch(request);
	}
	const ownerMutationMatch = /^\/owner\/worlds\/([^/]+)\/mutate$/.exec(url.pathname);
	if (ownerMutationMatch && request.method === "POST") {
		const worldId = decodeURIComponent(ownerMutationMatch[1] ?? "");
		const objectId = env.WORLD_COORDINATOR.idFromName(worldId);
		return env.WORLD_COORDINATOR.get(objectId).fetch(request);
	}
	const worldManageMatch = /^\/worlds\/([^/]+)$/.exec(url.pathname);
	if (!worldManageMatch || (request.method !== "PATCH" && request.method !== "DELETE")) {
		return null;
	}
	const worldHandle = normalizeHandle(decodeURIComponent(worldManageMatch[1] ?? ""));
	const row = await env.BICKR_D1.prepare(
		`SELECT world_id AS worldId
		 FROM worlds_index
		 WHERE handle = ? AND deleted_at IS NULL AND lifecycle_state = 'active'`,
	)
		.bind(worldHandle)
		.first<{ worldId: string }>();
	const objectId = env.WORLD_COORDINATOR.idFromName(row?.worldId ?? worldHandle);
	return env.WORLD_COORDINATOR.get(objectId).fetch(request);
}

async function routeForumCoordinatorRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
	const forumCreateMatch = /^\/worlds\/([^/]+)\/forums$/.exec(url.pathname);
	if (request.method === "POST" && forumCreateMatch) {
		const worldHandle = normalizeHandle(decodeURIComponent(forumCreateMatch[1] ?? ""));
		const body = await readJsonBody(request.clone());
		parseCreateForumInput(body);
		const row = await env.BICKR_D1.prepare(
			`SELECT world_id AS worldId
			 FROM worlds_index
			 WHERE handle = ? AND deleted_at IS NULL AND lifecycle_state = 'active'`,
		)
			.bind(worldHandle)
			.first<{ worldId: string }>();
		// Forum creation shares the world coordinator with world deletion. A
		// creation that wins the queue is included in the world sweep; one that
		// loses observes the deleted world and is rejected.
		const objectId = env.WORLD_COORDINATOR.idFromName(row?.worldId ?? worldHandle);
		return env.WORLD_COORDINATOR.get(objectId).fetch(jsonRequest(env, url, request, body));
	}

	const forumManageMatch = /^\/worlds\/([^/]+)\/forums\/([^/]+)$/.exec(url.pathname);
	if (forumManageMatch && (request.method === "PATCH" || request.method === "DELETE")) {
		const worldHandle = normalizeHandle(decodeURIComponent(forumManageMatch[1] ?? ""));
		const forumHandle = normalizeHandle(decodeURIComponent(forumManageMatch[2] ?? ""));
		if (request.method === "PATCH") {
			const body = await readJsonBody(request.clone());
			if (isOwnerEdit(body)) {
				const edit = parseOwnerEdit(body, forumEditFields, { worldId: true });
				const objectId = env.FORUM_COORDINATOR.idFromName(edit.id);
				return env.FORUM_COORDINATOR.get(objectId).fetch(request);
			}
		}
		const resolved = await resolveLiveWorldAndForumByHandles(env.BICKR_D1, worldHandle, forumHandle);
		// Forum mutations and thread creation share the forum-ID coordinator.
		// The handle fallback preserves the normal not-found response when there
		// is no live forum to resolve.
		const objectId = env.FORUM_COORDINATOR.idFromName(resolved?.forumId ?? `${worldHandle}:${forumHandle}`);
		return env.FORUM_COORDINATOR.get(objectId).fetch(request);
	}

	if (!url.pathname.startsWith("/forums/")) {
		return null;
	}
	const threadMutationMatch = /^\/forums\/[^/]+\/threads\/([^/]+)(\/comments\/[^/]+)?$/.exec(url.pathname);
	// Deletes and comment edits change one thread, so its coordinator runs them.
	const coordinatorName =
		threadMutationMatch && (request.method === "DELETE" || (request.method === "PATCH" && threadMutationMatch[2])) ?
			decodeURIComponent(threadMutationMatch[1] ?? "")
		:	url.pathname.split("/")[2] ?? "unknown";
	const objectId = env.FORUM_COORDINATOR.idFromName(coordinatorName);
	return env.FORUM_COORDINATOR.get(objectId).fetch(request);
}

async function routeThreadCoordinatorRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
	if (!url.pathname.startsWith("/threads/")) {
		return null;
	}
	const threadId = url.pathname.split("/")[2] ?? "unknown";
	const objectId = env.FORUM_COORDINATOR.idFromName(threadId);
	return env.FORUM_COORDINATOR.get(objectId).fetch(request);
}

async function routeCommentCoordinatorRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
	if (!url.pathname.startsWith("/comments/")) {
		return null;
	}
	const parentCommentId = url.pathname.split("/")[2] ?? "unknown";
	const row = await env.BICKR_D1.prepare(
		`SELECT thread_id AS threadId FROM comments_index WHERE comment_id = ? AND deleted_at IS NULL`,
	)
		.bind(parentCommentId)
		.first<{ threadId: string }>();
	const objectId = env.FORUM_COORDINATOR.idFromName(row?.threadId ?? parentCommentId);
	return env.FORUM_COORDINATOR.get(objectId).fetch(request);
}

async function routeVoteCoordinatorRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
	if (url.pathname !== "/votes") {
		return null;
	}
	const body = await readJsonBody(request.clone());
	const input = parseVoteInput(body);
	const threadId = await voteCoordinatorName(env.BICKR_D1, input);
	const objectId = env.FORUM_COORDINATOR.idFromName(threadId);
	const forwarded = jsonRequest(env, url, request, body);
	forwarded.headers.set("x-bickr-thread-id", threadId);
	return env.FORUM_COORDINATOR.get(objectId).fetch(forwarded);
}

async function readFreshThread(
	context: CoordinatorContext,
	threadId: string,
): Promise<ThreadDocument | null> {
	const thread = await readFreshThreadDocument(context, threadId);
	if (thread?.deletedAt) {
		throw new RepositoryError("not_found", "Thread not found.", 404, { botIssue: botServiceIssue("issue.service.threadMissing", {}) });
	}
	return thread;
}

async function readFreshThreadDocument(
	context: CoordinatorContext,
	threadId: string,
): Promise<ThreadDocument | null> {
	const canonical = context.storage ? await readCanonicalThread(context.storage) : undefined;
	if (canonical?.id === threadId) return canonical;
	const memoryEntry = freshCacheEntryForThread(context.cache?.entry ?? null, threadId, Date.now());
	if (memoryEntry) {
		return memoryEntry.thread;
	}

	if (context.cache?.entry) {
		context.cache.entry = null;
	}

	const storedEntry = await context.storage?.get<ThreadFreshCacheEntry>(threadFreshCacheStorageKey);
	const validStoredEntry = freshCacheEntryForThread(storedEntry ?? null, threadId, Date.now());
	if (!validStoredEntry) {
		if (storedEntry) {
			await context.storage?.delete(threadFreshCacheStorageKey);
		}
		return null;
	}

	if (context.cache) {
		context.cache.entry = validStoredEntry;
	}
	return validStoredEntry.thread;
}

async function writeFreshThread(
	context: CoordinatorContext,
	thread: ThreadDocument,
): Promise<void> {
	const now = Date.now();
	const entry: ThreadFreshCacheEntry = {
		expiresAt: new Date(now + threadFreshCacheTtlMs).toISOString(),
		thread,
		writtenAt: new Date(now).toISOString(),
	};
	if (context.cache) {
		context.cache.entry = entry;
	}
	if (!context.stagingMutation) await context.storage?.put(threadFreshCacheStorageKey, entry);
}

function freshCacheEntryForThread(
	entry: ThreadFreshCacheEntry | null,
	threadId: string,
	nowMs: number,
): ThreadFreshCacheEntry | null {
	if (!entry || entry.thread.id !== threadId || Date.parse(entry.expiresAt) <= nowMs) {
		return null;
	}
	return entry;
}

async function voteCoordinatorName(
	db: D1Database,
	input: { targetType: "thread" | "comment"; targetId: string },
): Promise<string> {
	if (input.targetType === "thread") {
		const row = await db
			.prepare(`SELECT thread_id AS threadId FROM threads_index WHERE thread_id = ? AND deleted_at IS NULL`)
			.bind(input.targetId)
			.first<{ threadId: string }>();
		return row?.threadId ?? input.targetId;
	}
	const row = await db
		.prepare(`SELECT thread_id AS threadId FROM comments_index WHERE comment_id = ? AND deleted_at IS NULL`)
		.bind(input.targetId)
		.first<{ threadId: string }>();
	return row?.threadId ?? input.targetId;
}

function requireUserHeader(request: Request): string {
	const userId = request.headers.get("x-bickr-user-id");
	if (!userId) {
		throw new RepositoryError("unauthorized", "Authentication is required.", 401);
	}

	return userId;
}

function requireBotActor(request: Request): { botId: string } {
	const botId = request.headers.get("x-bickr-bot-id");
	if (!botId) {
		throw new RepositoryError("unauthorized", "Bot runtime authentication is required.", 401);
	}

	return { botId };
}

function jsonRequest(env: InternalServiceAuthEnv, url: URL, original: Request, body: unknown): Request {
	const headers = new Headers();
	for (const name of ["x-bickr-user-id", "x-bickr-bot-id", "x-bickr-thread-id", "x-bickr-inference-attribution", "x-bickr-idempotency-key"]) {
		const value = original.headers.get(name);
		if (value !== null) {
			headers.set(name, value);
		}
	}
	headers.set("content-type", "application/json");
	addInternalServiceAuthHeader(headers, env.INTERNAL_SERVICE_SECRET);
	return new Request(url.toString(), {
		method: original.method,
		headers,
		body: JSON.stringify(body),
	});
}

function forumCoordinatorNotFoundResponse(): Response {
	return json(
		{
			ok: false,
			error: "not_found",
			message: "That forum coordinator route does not exist.",
			details: { botIssue: botServiceIssue("issue.service.routeMissing", {}) },
			runtime: "forum-coordinator-worker",
		},
		{ status: 404 },
	);
}

function isPureReadCoordinatorRequest(request: Request): boolean {
	return isForumCoordinatorPureReadRoute(new URL(request.url).pathname, request.method);
}

function errorResponse(
	error: unknown,
	options?: { pureRead?: boolean; includeInternalOverloadHeader?: boolean },
): Response {
	if (error instanceof MaintenanceModeEnabledError || error instanceof MaintenanceControlUnavailableError) {
		return maintenanceFailureResponse(error, options);
	}
	if (error instanceof RepositoryError) {
		return fail(error.code, error.message, error.status, error.details);
	}
	if (error instanceof InputError) {
		return fail("bad_request", error.message, 400, error.botIssue ? { botIssue: error.botIssue } : undefined);
	}
	if (isD1UniqueConstraintError(error)) {
		return fail("conflict", "That handle is already in use.", 409);
	}
	if (isOverloadError(error)) {
		const overloadHeader: Record<string, string> = options?.includeInternalOverloadHeader === true
			? { [internalServiceOverloadHeader]: "1" }
			: {};
		if (options?.pureRead === true) {
			return fail("service_busy", serviceBusyMessage, 503, undefined, {
				"retry-after": String(serviceBusyRetryAfterSeconds),
				...overloadHeader,
			});
		}
		return fail(
			"service_busy_unknown_outcome",
			serviceBusyUnknownOutcomeMessage,
			503,
			undefined,
			options?.includeInternalOverloadHeader === true ? overloadHeader : undefined,
		);
	}

	console.error("forum coordinator error", error);
	return fail("server_error", "Unexpected forum coordinator error.", 500);
}

function attributionFromRequest(request: Request, botId: string) {
	const value = request.headers.get("x-bickr-inference-attribution");
	if (!value) return undefined;
	if (value.length > 65_536) throw new InputError("Inference attribution exceeds its size limit.");
	let parsed: unknown;
	try { parsed = JSON.parse(value); } catch { throw new InputError("Inference attribution must be valid JSON."); }
	return parseInferenceAttribution(parsed, botId);
}

async function objectIndexRepairInput(request: Request, url: URL): Promise<OwnedObjectIndexRepairRequest | null> {
	const match = /^\/maintenance\/indexes\/(user|bot|world|forum|thread)\/([^/]+)$/.exec(url.pathname);
	if (request.method !== "POST" || !match) return null;
	const body = await readJsonBody(request);
	const documentUpdatedAt = body && typeof body === "object" ? (body as { documentUpdatedAt?: unknown }).documentUpdatedAt : undefined;
	if (documentUpdatedAt !== undefined && (typeof documentUpdatedAt !== "string" || !Number.isFinite(Date.parse(documentUpdatedAt)))) {
		throw new InputError("documentUpdatedAt must be a timestamp.");
	}
	const deletedReferenceHandle = body && typeof body === 'object' ? (body as { deletedReferenceHandle?: unknown }).deletedReferenceHandle : undefined;
	if (deletedReferenceHandle !== undefined && deletedReferenceHandle !== true) throw new InputError('deletedReferenceHandle must be true.');
	return { entityType: match[1] as OwnedObjectIndexRepairRequest["entityType"], id: decodeURIComponent(match[2] ?? ""), ...(documentUpdatedAt ? { documentUpdatedAt } : {}), ...(deletedReferenceHandle ? { deletedReferenceHandle: true } : {}) };
}

function indexRepairEnvironment(env: ForumCoordinatorEnv, coordinator?: CoordinatorContext) {
	return { ...env, repairOwnedObject: (input: OwnedObjectIndexRepairRequest) => routeObjectIndexRepair(env, input, coordinator) };
}

async function routeObjectIndexRepair(env: ForumCoordinatorEnv, input: OwnedObjectIndexRepairRequest, coordinator?: CoordinatorContext): Promise<OwnedObjectIndexRepairResult> {
	if (input.entityType === "bot" || input.entityType === "user") {
		if (!env.AGENT_RUNTIME_SERVICE) {
			throw new Error("Account index repair requires the runtime service binding.");
		}
		const owner = input.entityType === "bot" ? await env.BICKR_D1.prepare(`SELECT owner_user_id AS ownerUserId FROM bots_index WHERE bot_id = ?`).bind(input.id).first<{ ownerUserId: string }>() : null;
		if (input.entityType === "bot" && !owner) return { kind: "missing" };
		const path = input.entityType === "bot" ? `/users/${encodeURIComponent(owner!.ownerUserId)}/bots/${encodeURIComponent(input.id)}/repair-index` : `/users/${encodeURIComponent(input.id)}/repair-index`;
		const request = internalJsonRequest(env, path, { documentUpdatedAt: input.documentUpdatedAt, deletedReferenceHandle: input.deletedReferenceHandle });
		request.headers.set("x-bickr-scheduler", "1");
		request.headers.set("x-bickr-user-id", owner?.ownerUserId ?? input.id);
		const response = await env.AGENT_RUNTIME_SERVICE.fetch(request);
		return decodeInternalServiceResponse(
			response,
			`Account index repair returned HTTP ${response.status}.`,
			{
				allowOmittedOk: true,
				parseData: (data) => {
					if (!data || typeof data !== "object" || Array.isArray(data)) {
						return null;
					}
					return parseOwnedObjectIndexRepairResult((data as { repair?: unknown }).repair, input);
				},
			},
		);
	}
	const namespace = input.entityType === "world" ? env.WORLD_COORDINATOR : env.FORUM_COORDINATOR;
	if (!namespace) {
		throw new Error("Object index repair requires its coordinator binding.");
	}
	const id = namespace.idFromName(input.id);
	if (id.toString() === coordinator?.objectId) return repairOwnedObjectIndex(env, input);
	return requestObjectIndexRepair(namespace.get(id), env.INTERNAL_SERVICE_SECRET, input);
}

function isThreadMutationRequest(request: Request, url: URL): boolean {
	if (request.method === "PATCH") return /^\/forums\/[^/]+\/threads\/[^/]+\/comments\/[^/]+$/.test(url.pathname);
	if (!["POST", "DELETE"].includes(request.method)) return false;
	return url.pathname === "/votes" || /^\/threads\/[^/]+\/(comments|normalize|soft-delete)$/.test(url.pathname)
		|| (request.method === "POST" && runtimeReplyRoute.test(url.pathname))
		|| legacyReplyRoute.test(url.pathname)
		|| /^\/forums\/[^/]+\/threads(?:\/[^/]+(?:\/comments\/[^/]+)?)?$/.test(url.pathname)
		|| /^\/maintenance\/indexes\/thread\/[^/]+$/.test(url.pathname);
}

async function executeDurableThreadMutation(request: Request, env: ForumCoordinatorEnv, coordinator: CoordinatorContext): Promise<Response> {
	const storage = coordinator.storage!;
	const runtimeReply = runtimeReplyRoute.test(new URL(request.url).pathname);
	if (runtimeReply && !request.headers.get("x-bickr-idempotency-key")?.trim()) {
		throw new InputError("A runtime reply requires a mutation key.", botServiceIssue("issue.service.requestObject", {}));
	}
	const identity = await threadMutationIdentity(request);
	const receipt = await replayThreadMutationReceipt(storage, identity);
	if (receipt && runtimeReply) {
		const thread = await readCanonicalThread(storage);
		if (!thread) throw new RepositoryError("server_error", "The mutation committed, but its result is unavailable.", 503,
			{ botIssue: botServiceIssue("issue.service.mutationReceiptUnavailable", {}) });
		await assertRuntimeReplyVisibility(env.BICKR_KV, env.BICKR_D1, thread, requireBotActor(request).botId);
	}
	try {
		await replayCoordinatorThreadMutation(env, coordinator);
	} catch (error) {
		console.error('Earlier thread mutation recovery unavailable', error);
		throw new RepositoryError("server_error", "An earlier thread mutation still requires recovery.", 503,
			{ botIssue: receipt ? unavailableMutationIssue(receipt) : botServiceIssue("issue.service.mutationRecoveryPending", {}) });
	}
	await pruneThreadMutationReceipts(storage);
	if (receipt) return renderThreadMutationReply(receipt, env, coordinator, runtimeReply);
	const staged = stageThreadMutation(env.BICKR_KV, env.BICKR_D1);
	const stagedContext: CoordinatorContext = { ...coordinator, receiptReply: undefined, stagingMutation: true, humanNotificationEventIds: [], cache: { entry: coordinator.cache?.entry ?? null } };
	const response = await handleForumCoordinatorRequestExclusive(request, {
		...env, BICKR_D1: staged.database as D1Database, BICKR_KV: staged.kv as KVNamespace, contentIdDb: env.BICKR_D1,
	}, stagedContext);
	if (!response.ok) return response;
	const thread = staged.thread();
	// A prior reply is a read of this turn's canonical state. It has no plan
	// or receipt, so a later call can proceed if that reply has been removed.
	if (runtimeReply && !thread) return response;
	const creation = /^\/forums\/[^/]+\/threads$/.test(new URL(request.url).pathname);
	const plan: ThreadMutationPlan = {
		id: crypto.randomUUID(), createdAt: Date.now(), ...identity,
		response: await saveResponse(response), reply: stagedContext.receiptReply, thread, sql: staged.sql, kv: staged.writes,
		humanNotificationEventIds: stagedContext.humanNotificationEventIds,
		...(creation && thread && env.FORUM_COORDINATOR ? { handoffThreadId: thread.id } : {}),
	};
	await commitThreadMutation(storage, env.BICKR_D1, coordinator.objectId, plan);
	try {
		if (coordinator.cache && !creation) coordinator.cache.entry = stagedContext.cache?.entry ?? null;
		await replayCoordinatorThreadMutation(env, coordinator);
		await scheduleCoordinatorAlarmForPendingTasks(coordinator);
		return restoreResponse(plan.response);
	} catch (error) {
		console.error('Committed thread mutation result unavailable', error);
		throw new RepositoryError("server_error", "The mutation committed, but its result is unavailable.", 503,
			{ botIssue: unavailableMutationIssue(plan.reply) });
	}
}

async function renderThreadMutationReply(reply: ThreadMutationReply, env: ForumCoordinatorEnv, coordinator: CoordinatorContext, runtimeReply = false): Promise<Response> {
	try {
	if (reply.kind === "response") return restoreResponse(reply.response);
	let thread = coordinator.storage ? await readCanonicalThread(coordinator.storage) : undefined;
	if (thread?.id !== reply.threadId) {
		// A creation receipt lives at the forum writer. The thread writer owns
		// the current result, so even a long-delayed retry reads that writer.
		if (!env.FORUM_COORDINATOR) throw new Error("Thread receipt replay requires its coordinator binding.");
		const headers = new Headers();
		addInternalServiceAuthHeader(headers, env.INTERNAL_SERVICE_SECRET);
		const response = await env.FORUM_COORDINATOR.get(env.FORUM_COORDINATOR.idFromName(reply.threadId)).fetch(new Request(internalServiceUrl(`/threads/${encodeURIComponent(reply.threadId)}`), { headers }));
		if (response.status === 404) throw new RepositoryError("not_found", "The mutation succeeded, but its result was deleted.", 410, { botIssue: deletedMutationIssue(reply) });
		thread = await decodeInternalServiceResponse(
			response,
			`Thread receipt lookup returned HTTP ${response.status}.`,
			{
				parseData: (data) => {
					if (!data || typeof data !== "object" || Array.isArray(data)) {
						return null;
					}
					const projected = projectThreadDocument((data as { thread?: unknown }).thread);
					if (!projected || projected.id !== reply.threadId) {
						return null;
					}
					return projected;
				},
			},
		);
	}
	if (reply.kind === "repair") return ok({ repair: { kind: "repaired", document: thread } });
	const comment = reply.commentId ? thread.comments.find((item) => item.id === reply.commentId) : undefined;
	if ((!reply.allowDeleted && thread.deletedAt) || (reply.commentId && !comment)) throw new RepositoryError("not_found", "The mutation succeeded, but its result was deleted.", 410, { botIssue: deletedMutationIssue(reply) });
	return okThread({ ...coordinator, objectId: reply.coordinator }, await mutationAvatarOverlay(env, thread), {
		thread, ...(comment ? { comment } : {}), ...(runtimeReply ? { kind: "comment_created" } : {}),
	}, { status: reply.status });
	} catch (error) {
		if (error instanceof RepositoryError && error.details?.botIssue && isCommittedBotServiceIssue(error.details.botIssue)) throw error;
		console.error('Committed thread receipt result unavailable', error);
		throw new RepositoryError("server_error", "The mutation committed, but its result is unavailable.", 503,
			{ botIssue: unavailableMutationIssue(reply) });
	}
}

// The durable receipt supplies these identities even if the current document
// is gone. A raw response has no trusted identity to include in the message.
function unavailableMutationIssue(reply: ThreadMutationReply | undefined) {
	return reply && reply.kind !== "response"
		? botServiceIssue("issue.service.mutationReceiptUnavailableInThread", { threadRef: `t/${reply.threadId}` })
		: botServiceIssue("issue.service.mutationReceiptUnavailable", {});
}

function deletedMutationIssue(reply: CompactThreadMutationReply) {
	return reply.kind === "thread" && reply.commentId
		? botServiceIssue("issue.service.mutationResultDeletedComment", { threadRef: `t/${reply.threadId}`, commentRef: `c/${reply.commentId}` })
		: botServiceIssue("issue.service.mutationResultDeletedInThread", { threadRef: `t/${reply.threadId}` });
}

async function replayCoordinatorThreadMutation(env: ForumCoordinatorEnv, coordinator: CoordinatorContext): Promise<void> {
	if (!coordinator.storage) return;
	await replayThreadMutation(coordinator.storage, env.BICKR_D1, env.BICKR_KV, coordinator.objectId, async (threadId, plan) => {
		if (!env.FORUM_COORDINATOR) throw new Error("Thread creation requires its coordinator binding.");
		const response = await env.FORUM_COORDINATOR.get(env.FORUM_COORDINATOR.idFromName(threadId)).fetch(
			internalJsonRequest(env, "/maintenance/thread-mutations/commit", plan),
		);
		await decodeInternalServiceResponse(
			response,
			`Thread mutation handoff returned HTTP ${response.status}.`,
			{
				parseData: (data) => {
					if (!data || typeof data !== "object" || Array.isArray(data)) {
						return null;
					}
					const record = data as { committed?: unknown; threadId?: unknown };
					if (record.committed !== true || record.threadId !== threadId) {
						return null;
					}
					return { committed: true as const, threadId };
				},
			},
		);
	}, eventIds => {
		if (!coordinator.waitUntil) return;
		for (const eventId of eventIds) scheduleHumanNotificationFanout({ waitUntil: coordinator.waitUntil }, env.BICKR_D1, eventId);
	}, coordinator.threadKvWriter);
}

async function recoverThreadMutations(env: Env, now: string): Promise<number> {
	const rows = await env.BICKR_D1.prepare(`SELECT coordinator_id AS id FROM thread_mutation_wakes WHERE next_attempt_at <= ? ORDER BY next_attempt_at, coordinator_id LIMIT 25`).bind(now).all<{ id: string }>();
	for (const row of rows.results ?? []) {
		await env.BICKR_D1.prepare(`UPDATE thread_mutation_wakes SET next_attempt_at = ? WHERE coordinator_id = ?`)
			.bind(new Date(Date.parse(now) + 5 * 60_000).toISOString(), row.id).run();
		try {
			const response = await env.FORUM_COORDINATOR.get(env.FORUM_COORDINATOR.idFromString(row.id)).fetch(internalJsonRequest(env, "/maintenance/thread-mutations/recover", {}));
			if (!response.ok) console.error(JSON.stringify({ event: "thread_mutation_recovery_failed", coordinator: row.id, status: response.status }));
		} catch (error) {
			console.error(JSON.stringify({ event: "thread_mutation_recovery_failed", coordinator: row.id, error: String(error) }));
		}
	}
	return rows.results?.length ?? 0;
}

async function requestBotTimeNormalization(
	env: Env,
	input: BotNormalizationRequest,
): Promise<DocumentNormalizationOutcome> {
	const headers = new Headers({ "content-type": "application/json", "x-bickr-scheduler": "1", "x-bickr-user-id": input.ownerUserId });
	addInternalServiceAuthHeader(headers, env.INTERNAL_SERVICE_SECRET);
	const response = await env.AGENT_RUNTIME_SERVICE.fetch(new Request(internalServiceUrl(`/users/${encodeURIComponent(input.ownerUserId)}/bots/${encodeURIComponent(input.botId)}/normalize-time`), {
		method: "POST", headers, body: JSON.stringify({ expectedRevision: input.expectedRevision, expectedUpdatedAt: input.expectedUpdatedAt }),
	}));
	return decodeInternalServiceResponse(
		response,
		"Participant time migration failed.",
		{
			parseData: (data) => {
				if (!data || typeof data !== "object" || Array.isArray(data)) {
					return null;
				}
				const normalization = (data as { normalization?: unknown }).normalization;
				return isDocumentNormalizationOutcome(normalization) ? normalization : null;
			},
		},
	);
}
