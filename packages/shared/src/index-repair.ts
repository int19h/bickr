import { backfillOwnedDeletedReferenceHandle } from "./deleted-reference-handles";
import { migrateParticipantTime } from "./participant-time-migration";
import { projectIndexedDocument } from "./internal-documents";
import { addInternalServiceAuthHeader, decodeInternalServiceResponse, internalServiceUrl } from "./internal-service";
import { entityIndexVersions, type IndexedEntityType } from "./index-versions";
import { RepositoryError } from "./repository-error";
import { type ObjectIndexRepairScope } from "./object-index-scope";
import {
	avatarCropFromJson,
	avatarCropJson,
	type BotDocument,
	type EffectiveBotDocument,
	type ForumDocument,
	localizedTextFromStored,
	type ThreadDocument,
	type UserDocument,
	type WorldDocument,
} from "./model";
import {
	linkedCloneRepairDeferralReasons,
	type LinkedCloneRepairDeferralReason,
	readCloneRepairDocument,
	resolveLinkedCloneForIndexRepair,
	upsertBotIndexProjection,
	upsertForumIndexProjection,
	upsertUserIndexProjection,
	upsertWorldIndexProjection,
	validatedCloneRepairDocument,
	writeComparedCloneIndexProjection,
} from "./repository";
import {
	deleteSearchVector,
	type SearchVectorEnv,
	upsertBotSearchVector,
	upsertForumSearchVector,
	upsertWorldSearchVector,
} from "./search";
import { upsertThreadIndexProjection } from "./social";
import {
	deleteKey,
	type D1DatabaseLike,
	kvKeys,
	type KVNamespaceLike,
	putObjectIndex,
	readJson,
	writeJson,
} from "./storage";
import { runBoundedSweep } from "./sweep";
import { parseLanguageTag, tryNormalizeHandleText } from "./validation";

export type { ObjectIndexRepairScope } from "./object-index-scope";

// This sweep shares the daily invocation with other daily maintenance tasks.
// Notification pruning uses a separate cron invocation and subrequest budget.
// Each invocation scans at most 500 rows and dispatches at most 150 repairs.
export const objectIndexRepairChunkSize = 25;
export const objectIndexRepairMaxRowsPerRun = 500;
export const objectIndexRepairMaxRepairsPerRun = 150;

export function isCloneRepairOwnerId(value: unknown): value is string {
	// The coordinator forwards this stored ID in an HTTP header as well as
	// the URL. Reject characters that throw or change meaning in the header.
	return typeof value === "string" && /^[\x21-\x7e]+$/.test(value);
}

export type ObjectIndexRepairResult = {
	scanned: number;
	repaired: number;
	attempted: number;
	deferred: Partial<Record<LinkedCloneRepairDeferralReason, number>>;
	budgetExhausted: boolean;
	afterObjectId?: string;
};

export type ObjectIndexConvergenceTask = {
	kind: "object_index_convergence";
	scope: ObjectIndexRepairScope;
	updatedAt: string;
	afterObjectId?: string;
};

export type ObjectIndexRepairOwnerEnv = SearchVectorEnv & {
	BICKR_D1: D1DatabaseLike;
	BICKR_KV: KVNamespaceLike;
};

// Remove deletedReferenceHandle after both handle censuses reach zero and the
// tool-result view schema version advances. Delete its backfill reader with it.
export type OwnedObjectIndexRepairRequest = { entityType: IndexedEntityType; id: string; documentUpdatedAt?: string; deletedReferenceHandle?: true; compareLinkedClone?: true };
export type OwnedObjectIndexRepairResult =
	| { kind: "missing" | "unchanged" }
	| { kind: "deferred"; reason: LinkedCloneRepairDeferralReason }
	| { kind: "repaired"; document: IndexedDocument };

export type ObjectIndexRepairEnv = ObjectIndexRepairOwnerEnv & {
	/** Send the identity to its sole writer. Never send a KV snapshot to repair. */
	repairOwnedObject: (request: OwnedObjectIndexRepairRequest) => Promise<OwnedObjectIndexRepairResult>;
};

type ObjectIndexRow = {
	projectionHidden: number;
	objectId: string;
	objectType: string;
	revision: number;
	indexVersion: number;
	canonicalWorldHandle: string | null;
	canonicalForumHandle: string | null;
	indexedForumHandle: string | null;
	indexedForumLanguage: string | null;
	indexedForumDescription: string | null;
	indexedForumDescriptionLang: string | null;
	linkedClone: number;
	botOwnerId: string | null;
	botHomeWorldId: string | null;
	botDisplayName: string | null;
	botDisplayNameLang: string | null;
	botShortBio: string | null;
	botShortBioLang: string | null;
	botAvatarUrl: string | null;
	botAvatarCrop: string | null;
};

type ObjectIndexRepairCursor = {
	afterObjectId: string;
};

export type IndexedDocument = BotDocument | ForumDocument | ThreadDocument | UserDocument | WorldDocument;

export async function repairObjectIndexes(
	env: ObjectIndexRepairEnv,
	options: {
		chunkSize?: number;
		maxRowsPerRun?: number;
		maxRepairsPerRun?: number;
		scope?: ObjectIndexRepairScope;
		afterObjectId?: string;
		documentUpdatedAt?: string;
	} = {},
): Promise<ObjectIndexRepairResult> {
	const storedCursor = options.scope ? null : await readObjectIndexRepairCursor(env.BICKR_KV);
	const initialCursor = options.afterObjectId ?? storedCursor?.afterObjectId;
	const maxRepairsPerRun = positiveInteger(
		options.maxRepairsPerRun ?? objectIndexRepairMaxRepairsPerRun,
		"maxRepairsPerRun",
	);
	let repaired = 0;
	let attempted = 0;
	const deferred: ObjectIndexRepairResult["deferred"] = {};
	let afterObjectId: string | undefined;
	const iteration = await runBoundedSweep<ObjectIndexRow, string>({
		chunkSize: options.chunkSize ?? objectIndexRepairChunkSize,
		maxItemsPerRun: options.maxRowsPerRun ?? objectIndexRepairMaxRowsPerRun,
		...(initialCursor ? { initialCursor } : {}),
		loadChunk: (cursor, limit) => loadObjectIndexChunk(env.BICKR_D1, cursor, limit, options.scope),
		processChunk: async (rows) => {
			const documents = await Promise.all(rows.map((row) =>
				row.linkedClone ? null : readIndexedDocument(env.BICKR_KV, row)));
			for (let index = 0; index < rows.length; index += 1) {
				const row = rows[index];
				const storedDocument = documents[index];
				if (!row || !isIndexedEntityType(row.objectType)) {
					continue;
				}
				const currentIndexVersion = entityIndexVersions[row.objectType];
				if (!row.linkedClone && (!storedDocument ||
					(storedDocument.revision <= row.revision && row.indexVersion >= currentIndexVersion))) {
					continue;
				}
				const repairRequest: OwnedObjectIndexRepairRequest = {
					entityType: row.objectType,
					id: row.objectId,
					...(row.linkedClone ? { compareLinkedClone: true } : {}),
					...(options.documentUpdatedAt ? { documentUpdatedAt: options.documentUpdatedAt } : {}),
				};
				attempted += 1;
				const rawResult = await env.repairOwnedObject(repairRequest);
				const result = parseOwnedObjectIndexRepairResult(rawResult, repairRequest);
				if (!result) {
					throw new RepositoryError("server_error", "Object index repair returned an invalid result.", 502);
				}
				if (result.kind === "repaired") repaired += 1;
				if (result.kind === "deferred") deferred[result.reason] = (deferred[result.reason] ?? 0) + 1;
				if (attempted >= maxRepairsPerRun) {
					return {
						kind: "stop",
						processedItems: index + 1,
						cursor: row.objectId,
					};
				}
			}
			return { kind: "continue" };
		},
		checkpoint: async (cursor) => {
			afterObjectId = cursor;
			if (!options.scope) {
				await writeJson(
					env.BICKR_KV,
					kvKeys.objectIndexRepairCursor,
					{ afterObjectId: cursor } satisfies ObjectIndexRepairCursor,
				);
			}
		},
		complete: async () => {
			afterObjectId = undefined;
			if (!options.scope) {
				await deleteKey(env.BICKR_KV, kvKeys.objectIndexRepairCursor);
			}
		},
	});

	return {
		scanned: iteration.scanned,
		repaired,
		attempted,
		deferred,
		budgetExhausted: iteration.budgetExhausted,
		...(options.scope && afterObjectId ? { afterObjectId } : {}),
	};
}

/** Call only while holding the entity owner's mutation queue. */
export async function repairOwnedObjectIndex(
	env: ObjectIndexRepairOwnerEnv,
	request: OwnedObjectIndexRepairRequest,
	options: { document?: IndexedDocument } = {},
): Promise<OwnedObjectIndexRepairResult> {
	if (request.deletedReferenceHandle) return backfillOwnedDeletedReferenceHandle(env.BICKR_KV, env.BICKR_D1, request);
	const row = (await loadObjectIndexChunk(env.BICKR_D1, undefined, 1, undefined, request.id, request.compareLinkedClone)).items[0];
	if (!row || row.objectType !== request.entityType) return { kind: "missing" };
	// Lifecycle transitions publish their visibility fence before KV. Only the
	// lifecycle operation may finish that transition; repair must not activate it.
	if (row.projectionHidden) return { kind: "unchanged" };
	if (request.compareLinkedClone && row.objectType === "bot") {
		return repairComparedClone(env, row, request.documentUpdatedAt);
	}
	const stored = options.document ?? await readIndexedDocument(env.BICKR_KV, row);
	if (!stored || stored.id !== request.id || stored.type !== request.entityType) return { kind: "missing" };
	// KV can lag the committed index even inside the owning writer. A stale
	// snapshot must never overwrite a newer projection or gain a new revision.
	if (stored.revision < row.revision) return { kind: "unchanged" };
	const ordinaryRepair = stored.revision > row.revision || row.indexVersion < entityIndexVersions[stored.type];
	if (!ordinaryRepair) return { kind: "unchanged" };
	const document = await convergeDerivedRouteFields(env.BICKR_KV, stored, row, request.documentUpdatedAt);
	await repairIndexProjection(env, document, entityIndexVersions[document.type]);
	return { kind: "repaired", document };
}

async function repairComparedClone(
	env: ObjectIndexRepairOwnerEnv,
	row: ObjectIndexRow,
	updatedAt?: string,
): Promise<OwnedObjectIndexRepairResult> {
	const invalid = { kind: "deferred", reason: "invalid_candidate" } as const;
	const read = await readCloneRepairDocument(env.BICKR_KV, row.objectId);
	if (read.kind === "missing") return { kind: "missing" };
	if (read.kind !== "document" || !validCloneComparisonRow(row)) return invalid;
	const { document: bot, stored } = read;
	if (bot.deletedAt || bot.revision < row.revision) return { kind: "unchanged" };
	if (bot.ownerUserId !== row.botOwnerId || bot.homeWorldId !== row.botHomeWorldId) return invalid;

	const resolution = await resolveLinkedCloneForIndexRepair(env.BICKR_KV, env.BICKR_D1, bot);
	if (resolution.kind === "deferred") return resolution;
	const indexVersion = entityIndexVersions.bot;
	const ordinaryRepair = bot.revision > row.revision || row.indexVersion < indexVersion;
	if (!ordinaryRepair && (!resolution.linked || linkedProfileMatches(row, resolution.bot))) {
		return { kind: "unchanged" };
	}

	const converged = derivedRouteFields(stored, row, updatedAt);
	const effective = {
		...resolution.bot,
		homeWorldHandle: converged.homeWorldHandle,
		revision: converged.revision,
		updatedAt: converged.updatedAt,
	};
	// Validate the coordinator reply and the exact effective projection before
	// either route convergence or index writes can change stored data.
	const document = validatedCloneRepairDocument(converged);
	if (!document || !validatedCloneRepairDocument(effective)) return invalid;
	const outcome = await writeComparedCloneIndexProjection(env.BICKR_D1, effective, async () => {
		if (converged !== stored) await writeJson(env.BICKR_KV, kvKeys.bot(bot.id), converged);
	});
	if (outcome === "invalid_claim") return invalid;
	if (outcome === "hidden") return { kind: "unchanged" };
	await upsertBotSearchVector(env, effective);
	await putObjectIndex(env.BICKR_D1, effective, "bot", indexVersion, effective.homeWorldId);
	return { kind: "repaired", document };
}

function validCloneComparisonRow(row: ObjectIndexRow): boolean {
	const nonblank = (value: unknown) => typeof value === "string" && Boolean(value.trim());
	const nullableText = (value: unknown) => value === null || nonblank(value);
	return Number.isSafeInteger(row.revision) && row.revision >= 0 &&
		Number.isSafeInteger(row.indexVersion) && row.indexVersion >= 0 &&
		nonblank(row.botOwnerId) && nonblank(row.botHomeWorldId) &&
		typeof row.botDisplayName === "string" && typeof row.botShortBio === "string" &&
		nullableText(row.botDisplayNameLang) && nullableText(row.botShortBioLang) && nullableText(row.botAvatarUrl) &&
		(row.botAvatarCrop === null || (typeof row.botAvatarCrop === "string" && Boolean(avatarCropFromJson(row.botAvatarCrop)))) &&
		typeof row.canonicalWorldHandle === "string" && tryNormalizeHandleText(row.canonicalWorldHandle) !== null;
}

function linkedProfileMatches(row: ObjectIndexRow, bot: EffectiveBotDocument): boolean {
	return bot.displayName.text === row.botDisplayName && bot.displayName.lang === row.botDisplayNameLang &&
		bot.shortBio.text === row.botShortBio && bot.shortBio.lang === row.botShortBioLang &&
		(bot.avatar?.url ?? null) === row.botAvatarUrl &&
		avatarCropJson(avatarCropFromJson(avatarCropJson(bot.avatar?.crop))) === avatarCropJson(avatarCropFromJson(row.botAvatarCrop));
}

export async function runObjectIndexConvergenceBatch(
	env: ObjectIndexRepairEnv,
	task: ObjectIndexConvergenceTask,
	options: {
		chunkSize?: number;
		maxRowsPerRun?: number;
		maxRepairsPerRun?: number;
	} = {},
): Promise<ObjectIndexConvergenceTask | null> {
	assertObjectIndexConvergenceTask(task);
	const result = await repairObjectIndexes(env, {
		...options,
		scope: task.scope,
		...(task.afterObjectId ? { afterObjectId: task.afterObjectId } : {}),
		documentUpdatedAt: task.updatedAt,
	});
	if (!result.budgetExhausted) {
		return null;
	}
	if (!result.afterObjectId) {
		throw new Error("Scoped object-index repair exhausted its budget without a continuation cursor.");
	}
	return { ...task, afterObjectId: result.afterObjectId };
}

async function loadObjectIndexChunk(
	db: D1DatabaseLike,
	cursor: string | undefined,
	limit: number,
	scope?: ObjectIndexRepairScope,
	objectId?: string,
	compareLinkedClone = !scope && !objectId,
) {
	const { clause, values } = objectId ? { clause: "oi.object_id = ?", values: [objectId] } : objectIndexScopeClause(scope);
	const cursorClause = cursor ? " AND oi.object_id > ?" : "";
	const statement = db
		.prepare(
			`SELECT oi.object_id AS objectId,
			        oi.object_type AS objectType,
			        oi.revision,
			        oi.index_version AS indexVersion,
			        CASE oi.object_type
			          WHEN 'user' THEN object_user.deleted_at IS NOT NULL OR object_user.lifecycle_state <> 'active'
			          WHEN 'world' THEN object_world.deleted_at IS NOT NULL OR object_world.lifecycle_state <> 'active'
			          WHEN 'bot' THEN object_bot.deleted_at IS NOT NULL OR object_bot.lifecycle_state <> 'active'
			          WHEN 'forum' THEN object_forum.deleted_at IS NOT NULL
			          WHEN 'thread' THEN object_thread.deleted_at IS NOT NULL
			          ELSE 0 END AS projectionHidden,
			        canonical_world.handle AS canonicalWorldHandle,
			        canonical_forum.handle AS canonicalForumHandle,
			        object_forum.handle AS indexedForumHandle,
			        object_forum.language AS indexedForumLanguage,
			        object_forum.description AS indexedForumDescription,
			        object_forum.description_lang AS indexedForumDescriptionLang,
			        ${compareLinkedClone ? `CASE WHEN object_bot.lifecycle_state = 'active'
			          AND object_bot.deleted_at IS NULL AND clone.linked = 1 THEN 1 ELSE 0 END AS linkedClone,
			          object_bot.owner_user_id AS botOwnerId, object_bot.home_world_id AS botHomeWorldId,
			          object_bot.display_name AS botDisplayName, object_bot.display_name_lang AS botDisplayNameLang,
			          object_bot.short_bio AS botShortBio, object_bot.short_bio_lang AS botShortBioLang,
			          object_bot.avatar_url AS botAvatarUrl, object_bot.avatar_crop AS botAvatarCrop` : "0 AS linkedClone"}
			 FROM objects_index oi
			 LEFT JOIN users_index object_user
			   ON oi.object_type = 'user' AND object_user.user_id = oi.object_id
			 LEFT JOIN worlds_index object_world
			   ON oi.object_type = 'world' AND object_world.world_id = oi.object_id
			 LEFT JOIN forums_index object_forum
			   ON oi.object_type = 'forum' AND object_forum.forum_id = oi.object_id
			 LEFT JOIN bots_index object_bot
			   ON oi.object_type = 'bot' AND object_bot.bot_id = oi.object_id
			 ${compareLinkedClone ? "LEFT JOIN bot_clone_sources clone ON clone.bot_id = object_bot.bot_id" : ""}
			 LEFT JOIN threads_index object_thread
			   ON oi.object_type = 'thread' AND object_thread.thread_id = oi.object_id
			 LEFT JOIN worlds_index canonical_world
			   ON canonical_world.world_id = COALESCE(object_forum.world_id, object_bot.home_world_id, object_thread.world_id)
			 LEFT JOIN forums_index canonical_forum
			   ON canonical_forum.forum_id = object_thread.forum_id
			 WHERE (${clause})${cursorClause}
			 ORDER BY oi.object_id ASC
			 LIMIT ?`,
		)
		.bind(...values, ...(cursor ? [cursor] : []), limit);
	const result = await statement.all<ObjectIndexRow>();
	const items = result.results ?? [];
	const nextCursor = items.at(-1)?.objectId;
	return {
		items,
		done: items.length < limit,
		...(nextCursor ? { nextCursor } : {}),
	};
}

function objectIndexScopeClause(scope: ObjectIndexRepairScope | undefined): {
	clause: string;
	values: string[];
} {
	if (!scope) {
		return { clause: "1 = 1", values: [] };
	}
	if (scope.kind === "world") {
		return { clause: "oi.world_id = ?", values: [scope.worldId] };
	}
	return {
		clause: `(oi.object_type = 'forum' AND oi.object_id = ?)
			OR (oi.object_type = 'thread' AND object_thread.forum_id = ?)`,
		values: [scope.forumId, scope.forumId],
	};
}

async function readObjectIndexRepairCursor(kv: KVNamespaceLike): Promise<ObjectIndexRepairCursor | null> {
	const value = await readJson<unknown>(kv, kvKeys.objectIndexRepairCursor);
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const afterObjectId = (value as Record<string, unknown>).afterObjectId;
	return typeof afterObjectId === "string" && afterObjectId.length > 0 ? { afterObjectId } : null;
}

async function readIndexedDocument(
	kv: KVNamespaceLike,
	row: ObjectIndexRow,
): Promise<IndexedDocument | null> {
	if (!isIndexedEntityType(row.objectType)) {
		return null;
	}
	const key = indexedDocumentKey(row.objectType, row.objectId);
	let value: unknown;
	try {
		value = await readJson<unknown>(kv, key);
	} catch (error) {
		// Invalid stored JSON cannot repair this row. A linked descendant can
		// still report its typed deferral when visited under the owner queue.
		if (error instanceof SyntaxError) return null;
		throw error;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const document = value as Record<string, unknown>;
	if (
		document.id !== row.objectId ||
		document.type !== row.objectType ||
		typeof document.revision !== "number"
	) {
		return null;
	}
	return value as IndexedDocument;
}

async function convergeDerivedRouteFields(
	kv: KVNamespaceLike,
	document: IndexedDocument,
	row: ObjectIndexRow,
	updatedAt?: string,
): Promise<IndexedDocument> {
	const converged = derivedRouteFields(document, row, updatedAt);
	if (converged !== document) {
		await writeJson(kv, indexedDocumentKey(converged.type, converged.id), converged);
	}
	return converged;
}

function derivedRouteFields(document: BotDocument, row: ObjectIndexRow, updatedAt?: string): BotDocument;
function derivedRouteFields(document: IndexedDocument, row: ObjectIndexRow, updatedAt?: string): IndexedDocument;
function derivedRouteFields(
	document: IndexedDocument,
	row: ObjectIndexRow,
	updatedAt = new Date().toISOString(),
): IndexedDocument {
	// KV remains authoritative for entity-owned content. These route fields are
	// different: they are denormalized from a parent whose rename batch already
	// committed in D1. Personal-forum profile fields are likewise derived from
	// their participant. Reconcile only those fields before projecting the now-
	// canonical document back into D1, FTS, and Vectorize.
	let converged: IndexedDocument = document;
	switch (document.type) {
		case "forum": {
			const worldHandle = row.canonicalWorldHandle ?? document.worldHandle;
			const handle = document.personalBotId ? row.indexedForumHandle ?? document.handle : document.handle;
			const language = document.personalBotId && row.indexedForumLanguage !== null ?
				parseLanguageTag(row.indexedForumLanguage)
			: document.language;
			const description = document.personalBotId && row.indexedForumDescription !== null ?
				localizedTextFromStored({
					text: row.indexedForumDescription,
					lang: row.indexedForumDescriptionLang,
				})
			: document.description;
			if (
				worldHandle !== document.worldHandle ||
				handle !== document.handle ||
				language !== document.language ||
				description.text !== document.description.text ||
				description.lang !== document.description.lang
			) {
				converged = {
					...document,
					worldHandle,
					handle,
					language,
					description,
					revision: document.revision + 1,
					updatedAt,
				};
			}
			break;
		}
		case "bot": {
			const homeWorldHandle = row.canonicalWorldHandle ?? document.homeWorldHandle;
			if (homeWorldHandle !== document.homeWorldHandle) {
				converged = { ...migrateParticipantTime(document), homeWorldHandle, revision: document.revision + 1, updatedAt };
			}
			break;
		}
		case "thread": {
			const worldHandle = row.canonicalWorldHandle ?? document.worldHandle;
			const forumHandle = row.canonicalForumHandle ?? document.forumHandle;
			if (worldHandle !== document.worldHandle || forumHandle !== document.forumHandle) {
				converged = { ...document, worldHandle, forumHandle, revision: document.revision + 1, updatedAt };
			}
			break;
		}
		case "user":
		case "world":
			break;
		default: {
			const exhaustive: never = document;
			return exhaustive;
		}
	}
	return converged;
}

function assertObjectIndexConvergenceTask(task: ObjectIndexConvergenceTask): void {
	if (
		task.kind !== "object_index_convergence" ||
		!Number.isFinite(Date.parse(task.updatedAt)) ||
		(task.afterObjectId !== undefined && !task.afterObjectId)
	) {
		throw new Error("Invalid persisted object-index convergence task.");
	}
	if (
		(task.scope.kind === "world" && task.scope.worldId) ||
		(task.scope.kind === "forum" && task.scope.forumId)
	) {
		return;
	}
	throw new Error("Invalid persisted object-index convergence task scope.");
}

function indexedDocumentKey(type: IndexedEntityType, id: string): string {
	switch (type) {
		case "user": return kvKeys.user(id);
		case "world": return kvKeys.world(id);
		case "forum": return kvKeys.forum(id);
		case "bot": return kvKeys.bot(id);
		case "thread": return kvKeys.thread(id);
	}
}

async function repairIndexProjection(
	env: ObjectIndexRepairOwnerEnv,
	document: IndexedDocument,
	indexVersion: number,
): Promise<void> {
	switch (document.type) {
		case "user": {
			const projected = await upsertUserIndexProjection(env.BICKR_D1, document);
			await putObjectIndex(env.BICKR_D1, projected, "user", indexVersion);
			return;
		}
		case "world": {
			const projected = await upsertWorldIndexProjection(env.BICKR_D1, document);
			if (projected.deletedAt) {
				await deleteSearchVector(env, "world", projected.id);
			} else {
				await upsertWorldSearchVector(env, projected);
			}
			await putObjectIndex(env.BICKR_D1, projected, "world", indexVersion, projected.id);
			return;
		}
		case "forum": {
			const projected = await upsertForumIndexProjection(env.BICKR_D1, document);
			if (projected.deletedAt) {
				await deleteSearchVector(env, "forum", projected.id);
			} else {
				await upsertForumSearchVector(env, projected);
			}
			await putObjectIndex(env.BICKR_D1, projected, "forum", indexVersion, projected.worldId);
			return;
		}
		case "bot": {
			const projected = await upsertBotIndexProjection(env.BICKR_KV, env.BICKR_D1, document);
			if (projected.deletedAt) {
				await deleteSearchVector(env, "bot", projected.id);
			} else {
				await upsertBotSearchVector(env, projected);
			}
			await putObjectIndex(env.BICKR_D1, projected, "bot", indexVersion, projected.homeWorldId);
			return;
		}
		case "thread": {
			const projected = await upsertThreadIndexProjection(env.BICKR_D1, document);
			await putObjectIndex(env.BICKR_D1, projected, "thread", indexVersion, projected.worldId);
			return;
		}
		default: {
			const exhaustive: never = document;
			return exhaustive;
		}
	}
}

function isIndexedEntityType(value: string): value is IndexedEntityType {
	return Object.prototype.hasOwnProperty.call(entityIndexVersions, value);
}

function positiveInteger(value: number, name: string): number {
	if (!Number.isInteger(value) || value <= 0) {
		throw new Error(`${name} must be a positive integer.`);
	}
	return value;
}

export function parseOwnedObjectIndexRepairResult(
	value: unknown,
	expected: Pick<OwnedObjectIndexRepairRequest, "entityType" | "id">,
): OwnedObjectIndexRepairResult | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const record = value as Record<string, unknown>;
	if (record.kind === "missing" || record.kind === "unchanged") {
		return { kind: record.kind };
	}
	if (record.kind === "deferred") {
		const reason = linkedCloneRepairDeferralReasons.find((reason) => reason === record.reason);
		return expected.entityType === "bot" && reason ? { kind: "deferred", reason } : null;
	}
	if (record.kind === "repaired") {
		const document = projectIndexedDocument(record.document, expected.entityType, expected.id);
		if (!document) {
			return null;
		}
		return { kind: "repaired", document };
	}
	return null;
}

/** The service routes each identity to its sole writer before rereading data. */
export async function requestObjectIndexRepair(
	service: { fetch(request: Request): Promise<Response> },
	secret: string | undefined,
	request: OwnedObjectIndexRepairRequest,
): Promise<OwnedObjectIndexRepairResult> {
	const headers = new Headers({ "content-type": "application/json" });
	addInternalServiceAuthHeader(headers, secret);
	const response = await service.fetch(new Request(internalServiceUrl(`/maintenance/indexes/${request.entityType}/${encodeURIComponent(request.id)}`), {
		method: "POST", headers, body: JSON.stringify({ documentUpdatedAt: request.documentUpdatedAt, deletedReferenceHandle: request.deletedReferenceHandle, compareLinkedClone: request.compareLinkedClone }),
	}));
	return decodeInternalServiceResponse(
		response,
		`Object index repair coordinator returned HTTP ${response.status}.`,
		{
			allowOmittedOk: true,
			parseData: (data) => {
				if (!data || typeof data !== "object" || Array.isArray(data)) {
					return null;
				}
				return parseOwnedObjectIndexRepairResult((data as { repair?: unknown }).repair, request);
			},
		},
	);
}
