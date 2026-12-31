import { forumEditFields, isOwnerEdit, worldEditFields, type OwnerEdit } from "./owner-edit";
import { compareAndApplyOwnerEdit, currentEditDocument, editTargetChanged, requireEditTarget } from "./owner-edit-server";
import { parseUpdateForumInput, parseUpdateWorldInput } from "./validation";
import { resolveLiveWorldAndForumByHandles } from "./bounded-search";
import { governanceDeletionIntentStatement } from "./governance-deletion-intents";
import {
	avatarCropJson,
	type AvatarImage,
	type ForumDocument,
	type ForumSummary,
	type ThreadDocument,
	type UpdateForumInput,
	type UpdateWorldInput,
	type WorldDocument,
	type WorldSummary,
} from "./model";
import { tombstoneHandle } from "./handles";
import { humanSubscriptionScopeDeleteStatements } from "./human-subscriptions";
import { isD1UniqueConstraintError } from "./d1-errors";
import { objectIndexScopeStaleStatement } from "./object-index-scope";
import { entityIndexVersions } from "./index-versions";
import {
	mergePostingSettings,
	postingSettingsHasValues,
} from "./posting";
import {
	effectiveThreadSettings,
	mergeThreadSettings,
	threadSettingsHasValues,
} from "./thread-policy";
import {
	assertWorldRecurringPromptConfiguration,
	assertThreadSettingsInputWithinLimit,
	booleanSql,
	mergeImageGenerationSettings,
	normalizeForumDefaults,
	normalizeWorldDefaults,
	RepositoryError,
	softDeleteBotGroupsForWorld,
	worldIndexProjectionStatement,
	worldSummaryFromDocument,
} from "./repository";
import { upsertForumSearchIndex, upsertWorldSearchIndex } from "./search";
import {
	editCommentBody,
	readThread,
	recordWorldSettingsChangedHumanNotifications,
	rootCommentForThread,
	softDeleteComment,
	softDeleteThread,
	type HumanNotificationEventOptions,
} from "./social";
import {
	type D1DatabaseLike,
	type KVNamespaceLike,
	kvKeys,
	putObjectIndex,
	readJson,
	writeJson,
} from "./storage";
import type { LifecycleFailurePoint } from "./entity-lifecycle";

type DeleteWorldOptions = {
	now?: string;
	worldId?: string;
	checkpoint?: (point: LifecycleFailurePoint) => Promise<void>;
};

async function updateWorld(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	userId: string,
	requested: UpdateWorldInput | OwnerEdit,
	now = new Date().toISOString(),
	options: HumanNotificationEventOptions = {},
): Promise<WorldSummary> {
	const edit = isOwnerEdit(requested) ? requested : null;
	const world = await currentEditDocument(db, async () => {
		const current = edit ? await worldDocumentById(kv, edit.id) : await worldDocumentByHandle(kv, db, worldHandle);
		assertWorldOwner(current, userId);
		return current;
	});
	const input = isOwnerEdit(requested) ? compareAndApplyOwnerEdit(requested, worldEditFields, world, parseUpdateWorldInput) : requested;
	if (edit && Object.keys(input).length === 0) return worldSummaryFromDocument(world);
	const nextHandle = input.handle ?? world.handle;
	const postingSettings = mergePostingSettings(world.postingSettings, input.postingSettings);
	const threadSettings = mergeThreadSettings(world.threadSettings, input.threadSettings);
	const imageGeneration = input.imageGeneration === undefined ?
		world.imageGeneration
	:	mergeImageGenerationSettings(world.imageGeneration, input.imageGeneration);
	const updated: WorldDocument = {
		...world,
		...input,
		handle: nextHandle,
		...(postingSettingsHasValues(postingSettings) ? { postingSettings } : { postingSettings: undefined }),
		...(threadSettingsHasValues(threadSettings) ? { threadSettings } : { threadSettings: undefined }),
		...(imageGeneration ? { imageGeneration } : { imageGeneration: undefined }),
		revision: world.revision + 1,
		updatedAt: now,
	};
	assertWorldRecurringPromptConfiguration(updated);
	if (nextHandle !== world.handle) {
		const results = await (async () => {
			try {
				return await db.batch([
				db.prepare(
					`INSERT INTO entity_lifecycle_identity_claims (
						key_kind, key_scope, key_value, entity_kind, entity_id,
						owner_user_id, claim_state, operation_id, created_at, updated_at
					) VALUES ('world_handle', 'global', ?, 'world', ?, ?, 'active', NULL, ?, ?)
					ON CONFLICT(key_kind, key_scope, key_value) DO UPDATE SET
						updated_at = excluded.updated_at
					WHERE entity_lifecycle_identity_claims.entity_kind = 'world'
					  AND entity_lifecycle_identity_claims.entity_id = excluded.entity_id
					  AND entity_lifecycle_identity_claims.claim_state = 'active'`,
				).bind(nextHandle, updated.id, updated.createdByUserId, now, now),
					worldIndexProjectionStatement(db, updated),
					db.prepare(
						`UPDATE forums_index
					 SET world_handle = ?, updated_at = ?
					 WHERE world_id = ? AND deleted_at IS NULL
					   AND EXISTS (SELECT 1 FROM worlds_index WHERE world_id = ? AND deleted_at IS NULL)`,
					).bind(updated.handle, now, updated.id, updated.id),
					db.prepare(
						`UPDATE bots_index
					 SET home_world_handle = ?, updated_at = ?
					 WHERE home_world_id = ? AND deleted_at IS NULL
					   AND EXISTS (SELECT 1 FROM worlds_index WHERE world_id = ? AND deleted_at IS NULL)`,
					).bind(updated.handle, now, updated.id, updated.id),
					db.prepare(
						`UPDATE threads_index
					 SET world_handle = ?
					 WHERE world_id = ? AND deleted_at IS NULL
					   AND EXISTS (SELECT 1 FROM worlds_index WHERE world_id = ? AND deleted_at IS NULL)`,
					).bind(updated.handle, updated.id, updated.id),
					objectIndexScopeStaleStatement(
						db,
						{ kind: "world", worldId: updated.id },
						{ includeScopeRoot: false, requireLiveScopeRoot: true },
					),
					db.prepare(
						`DELETE FROM entity_lifecycle_identity_claims
						 WHERE key_kind = 'world_handle' AND key_scope = 'global' AND key_value = ?
						   AND entity_kind = 'world' AND entity_id = ?`,
					).bind(world.handle, updated.id),
				]);
			} catch (error) {
				const claim = await db.prepare(
				`SELECT entity_kind AS entityKind, entity_id AS entityId
				 FROM entity_lifecycle_identity_claims
				 WHERE key_kind = 'world_handle' AND key_scope = 'global' AND key_value = ?
				 LIMIT 1`,
				).bind(nextHandle).first<{ entityKind: string; entityId: string }>();
				if (isD1UniqueConstraintError(error) || claim && (claim.entityKind !== "world" || claim.entityId !== updated.id)) {
					throw new RepositoryError("conflict", "A world with that handle already exists.", 409);
				}
				throw error;
			}
		})();
		const projectionResult = results[1];
		if ((projectionResult?.meta?.changes ?? 0) < 1) {
			throw new RepositoryError("not_found", "World not found.", 404);
		}
		await writeJson(kv, kvKeys.world(updated.id), updated);
	} else {
		const projectionResult = await worldIndexProjectionStatement(db, updated).run();
		if ((projectionResult.meta?.changes ?? 0) < 1) {
			throw new RepositoryError("not_found", "World not found.", 404);
		}
		await writeJson(kv, kvKeys.world(updated.id), updated);
	}
	await upsertWorldSearchIndex(db, updated);
	await putObjectIndex(db, updated, "world", entityIndexVersions.world, updated.id);
	await recordWorldSettingsChangedHumanNotifications(db, { previous: world, updated, editorUserId: userId, now }, options);
	return worldSummaryFromDocument(updated);
}

async function updateWorldAvatar(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	userId: string,
	avatar: AvatarImage | undefined,
	now = new Date().toISOString(),
	options: HumanNotificationEventOptions = {},
): Promise<WorldSummary> {
	const world = await worldDocumentByHandle(kv, db, worldHandle);
	assertWorldOwner(world, userId);
	const updated: WorldDocument = {
		...world,
		...(avatar ? { avatar } : { avatar: undefined }),
		revision: world.revision + 1,
		updatedAt: now,
	};
	await writeJson(kv, kvKeys.world(updated.id), updated);
	await db
		.prepare(
			`UPDATE worlds_index
			 SET avatar_url = ?, avatar_crop = ?, updated_at = ?
			 WHERE world_id = ? AND deleted_at IS NULL`,
		)
		.bind(updated.avatar?.url ?? null, avatarCropJson(updated.avatar?.crop), now, updated.id)
		.run();
	await upsertWorldSearchIndex(db, updated);
	await putObjectIndex(db, updated, "world", entityIndexVersions.world, updated.id);
	await recordWorldSettingsChangedHumanNotifications(db, { previous: world, updated, editorUserId: userId, now }, options);
	return worldSummaryFromDocument(updated);
}

async function deleteWorld(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	userId: string,
	options: DeleteWorldOptions | string = {},
): Promise<WorldSummary> {
	const deleteOptions = typeof options === "string" ? { now: options } : options;
	const now = deleteOptions.now ?? new Date().toISOString();
	const world = await worldDocumentForDeletion(kv, db, worldHandle, deleteOptions.worldId);
	assertWorldOwner(world, userId);
	const activeBots = await db
		.prepare(
			`SELECT COUNT(*) AS count
			 FROM bots_index
			 WHERE home_world_id = ? AND deleted_at IS NULL`,
		)
		.bind(world.id)
		.first<{ count: number }>();
	if ((activeBots?.count ?? 0) > 0) {
		throw new RepositoryError("forbidden", "Worlds can only be deleted after all bots in them are deleted.", 403);
	}

	const tombstonedHandle = tombstoneHandle(world.id);
	const deleted: WorldDocument = world.deletedAt ? world : {
		...world,
		handle: tombstonedHandle,
		handleAtDeletion: world.handleAtDeletion ?? world.handle,
		revision: world.revision + 1,
		updatedAt: now,
		deletedAt: now,
	};
	await softDeleteBotGroupsForWorld(db, world.id, deleted.deletedAt);
	// The tombstone and the subscription rows it orphans go in one batch, so a
	// crash between them cannot strand rows on a world nothing can reach. Only
	// the world's own scope, for the same reason as the forum delete: the forums
	// under it are deleted by the world lifecycle's own cascade.
	await db.batch([
		db
			.prepare(`UPDATE worlds_index SET handle = ?, updated_at = ?, deleted_at = ? WHERE world_id = ?`)
			.bind(tombstonedHandle, deleted.updatedAt, deleted.deletedAt, deleted.id),
		...humanSubscriptionScopeDeleteStatements(db, [{ scopeType: "world", scopeId: deleted.id }]),
		governanceDeletionIntentStatement(db, deleted),
	]);
	await writeJson(kv, kvKeys.world(deleted.id), deleted);
	await deleteOptions.checkpoint?.("world.delete.kv");
	await upsertWorldSearchIndex(db, deleted);
	await putObjectIndex(db, deleted, "world", entityIndexVersions.world, deleted.id);
	await deleteOptions.checkpoint?.("world.delete.indexes.d1");
	return worldSummaryFromDocument(deleted);
}

async function worldDocumentForDeletion(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	worldId?: string,
): Promise<WorldDocument> {
	const row = await db
		.prepare(`SELECT world_id AS id FROM worlds_index WHERE ${worldId ? "world_id" : "handle"} = ? LIMIT 1`)
		.bind(worldId ?? worldHandle)
		.first<{ id: string }>();
	if (!row) {
		throw new RepositoryError("not_found", "World not found.", 404);
	}
	const world = await readJson<WorldDocument>(kv, kvKeys.world(row.id));
	if (!world) {
		throw new RepositoryError("not_found", "World not found.", 404);
	}
	const normalized = normalizeWorldDefaults(world);
	if ((normalized.handleAtDeletion ?? normalized.handle) !== worldHandle) {
		throw new RepositoryError("conflict", "World deletion identity changed during retry.", 409);
	}
	return normalized;
}

async function updateForum(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	forumHandle: string,
	userId: string,
	requested: UpdateForumInput | OwnerEdit,
	now = new Date().toISOString(),
): Promise<ForumSummary> {
	const edit = isOwnerEdit(requested) ? requested : null;
	const forum = await currentEditDocument(db, async () => {
		const current = edit ? await forumDocumentById(kv, db, edit.id, userId) : await forumDocumentByHandle(kv, db, worldHandle, forumHandle);
		await assertCanModerateForum(db, current, userId);
		return current;
	});
	if (edit) requireEditTarget(forum.worldId, edit.worldId ?? "");
	const world = edit ? await worldDocumentById(kv, forum.worldId, db) : await worldDocumentByHandle(kv, db, worldHandle);
	if (world.id !== forum.worldId) {
		throw new RepositoryError("not_found", "Forum not found in this world.", 404);
	}
	const input = isOwnerEdit(requested) ? compareAndApplyOwnerEdit(requested, forumEditFields, forum, parseUpdateForumInput) : requested;
	if (edit && Object.keys(input).length === 0) return forumSummary({ ...forum, worldHandle: world.handle });
	assertThreadSettingsInputWithinLimit(
		input.threadSettings,
		effectiveThreadSettings(world.threadSettings, undefined).commentLimit,
	);
	const nextHandle = input.handle ?? forum.handle;
	if (nextHandle !== forum.handle) {
		await assertForumHandleAvailable(db, forum.worldId, forum.id, nextHandle);
	}
	const threadSettings = mergeThreadSettings(forum.threadSettings, input.threadSettings);
	const updated: ForumDocument = {
		...forum,
		...input,
		worldHandle: world.handle,
		handle: nextHandle,
		...(threadSettingsHasValues(threadSettings) ? { threadSettings } : { threadSettings: undefined }),
		revision: forum.revision + 1,
		updatedAt: now,
	};
	// One settings statement for both paths, so a newly persisted forum column
	// cannot be carried by the rename branch and dropped by the other. The
	// projection is written before the KV document and its row count is checked,
	// so a PATCH never reports success while `forums_index` still holds the
	// previous settings; read-only enforcement reads that committed column.
	const renaming = nextHandle !== forum.handle;
	const projectionStatement = db
		.prepare(
			`UPDATE forums_index
			 SET ${renaming ? "handle = ?, " : ""}language = ?, description = ?, description_lang = ?,
			     thread_comment_limit = ?, read_only = ?, updated_at = ?
			 WHERE forum_id = ? AND deleted_at IS NULL`,
		)
		.bind(
			...(renaming ? [updated.handle] : []),
			updated.language,
			updated.description.text,
			updated.description.lang,
			updated.threadSettings?.commentLimit ?? null,
			booleanSql(updated.readOnly),
			now,
			updated.id,
		);
	if (renaming) {
		const results = await db.batch([
			projectionStatement,
			db
				.prepare(`UPDATE threads_index SET forum_handle = ? WHERE forum_id = ? AND deleted_at IS NULL`)
				.bind(updated.handle, updated.id),
			objectIndexScopeStaleStatement(db, { kind: "forum", forumId: updated.id }, { includeScopeRoot: false }),
		]);
		assertForumProjectionApplied(results[0]?.meta?.changes ?? 0);
	} else {
		const projectionResult = await projectionStatement.run();
		assertForumProjectionApplied(projectionResult.meta?.changes ?? 0);
	}
	await writeJson(kv, kvKeys.forum(updated.id), updated);
	await upsertForumSearchIndex(db, updated);
	await putObjectIndex(db, updated, "forum", entityIndexVersions.forum, updated.worldId);
	return forumSummary(updated);
}

function assertForumProjectionApplied(changes: number): void {
	if (changes < 1) {
		throw new RepositoryError("not_found", "Forum not found.", 404);
	}
}

async function deleteForum(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	forumHandle: string,
	userId: string,
	now = new Date().toISOString(),
): Promise<ForumSummary> {
	const forum = await forumDocumentByHandle(kv, db, worldHandle, forumHandle);
	await assertCanModerateForum(db, forum, userId);
	const deleted = await markForumDeleted(kv, db, forum, now);
	return forumSummary(deleted);
}

async function deleteForumForWorld(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldId: string,
	forumId: string,
	now: string,
): Promise<ForumDocument> {
	const forum = await readJson<ForumDocument>(kv, kvKeys.forum(forumId));
	if (!forum || forum.id !== forumId || forum.worldId !== worldId) {
		throw new RepositoryError("not_found", "Forum not found in this world.", 404);
	}
	const normalized = normalizeForumDefaults(forum);
	return markForumDeleted(kv, db, normalized, normalized.deletedAt ?? now);
}

export async function deleteThread(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	forumId: string,
	threadId: string,
	userId: string,
	now = new Date().toISOString(),
	options: { thread?: ThreadDocument } = {},
): Promise<ThreadDocument> {
	const thread = options.thread?.id === threadId ? options.thread : await readThread(kv, threadId);
	if (thread.forumId !== forumId) {
		throw new RepositoryError("not_found", "Thread not found in this forum.", 404);
	}
	if (!(await canModerateForumId(db, forumId, userId)) && !(await userOwnsBot(db, userId, rootCommentForThread(thread).authorBotId))) {
		throw new RepositoryError("forbidden", "You cannot delete this thread.", 403);
	}
	return softDeleteThread(kv, db, thread, now);
}

export async function deleteComment(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	forumId: string,
	threadId: string,
	commentId: string,
	userId: string,
	now = new Date().toISOString(),
	options: { thread?: ThreadDocument } = {},
): Promise<ThreadDocument> {
	const thread = options.thread?.id === threadId ? options.thread : await readThread(kv, threadId);
	if (thread.forumId !== forumId) {
		throw new RepositoryError("not_found", "Thread not found in this forum.", 404);
	}
	const comment = thread.comments.find((item) => item.id === commentId);
	if (!comment) {
		throw new RepositoryError("not_found", "Comment not found.", 404);
	}
	if (!(await canModerateForumId(db, forumId, userId)) && !(await userOwnsBot(db, userId, comment.authorBotId))) {
		throw new RepositoryError("forbidden", "You cannot delete this comment.", 403);
	}
	return softDeleteComment(kv, db, thread, commentId, now);
}

/**
 * Only the owner of the author bot can edit a comment. Forum moderators can
 * delete content, but an edit would put new words under another owner's
 * participant, so moderation does not grant it.
 */
export async function editComment(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	forumId: string,
	threadId: string,
	commentId: string,
	userId: string,
	input: { text: string; expectedBody: string },
	now = new Date().toISOString(),
	options: { thread?: ThreadDocument } = {},
): Promise<ThreadDocument> {
	const thread = options.thread?.id === threadId ? options.thread : await readThread(kv, threadId);
	if (thread.forumId !== forumId) {
		throw new RepositoryError("not_found", "Thread not found in this forum.", 404);
	}
	const comment = thread.comments.find((item) => item.id === commentId);
	if (!comment) {
		throw new RepositoryError("not_found", "Comment not found.", 404);
	}
	if (!(await userOwnsBot(db, userId, comment.authorBotId))) {
		throw new RepositoryError("forbidden", "Only the owner of the participant that wrote this comment can edit it.", 403);
	}
	return editCommentBody(kv, db, thread, { commentId, ...input }, now);
}

async function markForumDeleted(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	forum: ForumDocument,
	now: string,
): Promise<ForumDocument> {
	const tombstonedHandle = tombstoneHandle(forum.id);
	const deleted: ForumDocument = forum.deletedAt ? forum : {
		...forum,
		handle: tombstonedHandle,
		handleAtDeletion: forum.handleAtDeletion ?? forum.handle,
		revision: forum.revision + 1,
		updatedAt: now,
		deletedAt: now,
	};
	// One batch, so the tombstone and the rows it orphans land together. Only the
	// forum's own scope: its threads (and their comments) are soft deleted by the
	// governance deletion sweep this delete schedules, and each of those clears
	// its own scopes.
	await db.batch([
		db
			.prepare(`UPDATE forums_index SET handle = ?, handle_at_deletion = ?, updated_at = ?, deleted_at = ? WHERE forum_id = ? AND deleted_at IS NULL`)
			.bind(tombstonedHandle, deleted.handleAtDeletion ?? null, now, now, deleted.id),
		...humanSubscriptionScopeDeleteStatements(db, [{ scopeType: "forum", scopeId: deleted.id }]),
		governanceDeletionIntentStatement(db, deleted),
	]);
	await writeJson(kv, kvKeys.forum(deleted.id), deleted);
	await upsertForumSearchIndex(db, deleted);
	await putObjectIndex(db, deleted, "forum", entityIndexVersions.forum, deleted.worldId);
	return deleted;
}

async function worldDocumentByHandle(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
): Promise<WorldDocument> {
	const row = await db
		.prepare(
			`SELECT world_id AS id, deleted_at AS deletedAt
			 FROM worlds_index
			 WHERE handle = ?`,
		)
		.bind(worldHandle)
		.first<{ id: string; deletedAt: string | null }>();
	if (!row || row.deletedAt) {
		throw new RepositoryError("not_found", "World not found.", 404);
	}
	return worldDocumentById(kv, row.id);
}

async function worldDocumentById(kv: KVNamespaceLike, id: string, db?: D1DatabaseLike): Promise<WorldDocument> {
	if (db && !await db.prepare(
		`SELECT 1 FROM worlds_index WHERE world_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active' LIMIT 1`,
	).bind(id).first()) throw new RepositoryError("not_found", "World not found.", 404);
	const world = await readJson<WorldDocument>(kv, kvKeys.world(id));
	if (!world || world.deletedAt) {
		throw new RepositoryError("not_found", "World not found.", 404);
	}
	return normalizeWorldDefaults(world);
}

async function forumDocumentByHandle(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	forumHandle: string,
): Promise<ForumDocument> {
	const resolved = await resolveLiveWorldAndForumByHandles(db, worldHandle, forumHandle);
	if (!resolved?.forumId) {
		throw new RepositoryError("not_found", "Forum not found.", 404);
	}
	return forumDocumentById(kv, db, resolved.forumId);
}

async function forumDocumentById(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	forumId: string,
	editingUserId?: string,
): Promise<ForumDocument> {
	const row = await db
		.prepare(`SELECT handle, created_by_user_id AS ownerId, deleted_at AS deletedAt FROM forums_index WHERE forum_id = ?`)
		.bind(forumId)
		.first<{ handle: string; ownerId: string; deletedAt: string | null }>();
	if (!row || row.deletedAt) {
		if (editingUserId && row?.deletedAt && row.ownerId === editingUserId) editTargetChanged();
		throw new RepositoryError("not_found", "Forum not found.", 404);
	}
	const forum = await readJson<ForumDocument>(kv, kvKeys.forum(forumId));
	if (!forum || forum.deletedAt) {
		throw new RepositoryError("not_found", "Forum not found.", 404);
	}
	// The participant rename publishes both handles atomically before KV convergence.
	return normalizeForumDefaults(forum.personalBotId ? { ...forum, handle: row.handle } : forum);
}

function assertWorldOwner(world: WorldDocument, userId: string): void {
	if (world.createdByUserId !== userId) {
		throw new RepositoryError("forbidden", "Only this world's owner can change it.", 403);
	}
}

async function assertCanModerateForum(
	db: D1DatabaseLike,
	forum: ForumDocument,
	userId: string,
): Promise<void> {
	if (forum.createdByUserId === userId || (await userOwnsWorld(db, userId, forum.worldId))) {
		return;
	}
	throw new RepositoryError("forbidden", "Only this forum's owner or world owner can change it.", 403);
}

async function canModerateForumId(
	db: D1DatabaseLike,
	forumId: string,
	userId: string,
): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT
				f.created_by_user_id AS forumOwnerUserId,
				w.created_by_user_id AS worldOwnerUserId
			 FROM forums_index f
			 JOIN worlds_index w ON w.world_id = f.world_id
			 WHERE f.forum_id = ?
			   AND f.deleted_at IS NULL
			   AND w.deleted_at IS NULL`,
		)
		.bind(forumId)
		.first<{ forumOwnerUserId: string; worldOwnerUserId: string }>();
	return Boolean(row && (row.forumOwnerUserId === userId || row.worldOwnerUserId === userId));
}

async function userOwnsWorld(
	db: D1DatabaseLike,
	userId: string,
	worldId: string,
): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT world_id AS id
			 FROM worlds_index
			 WHERE world_id = ? AND created_by_user_id = ? AND deleted_at IS NULL`,
		)
		.bind(worldId, userId)
		.first<{ id: string }>();
	return Boolean(row);
}

async function assertForumHandleAvailable(
	db: D1DatabaseLike,
	worldId: string,
	currentForumId: string,
	handle: string,
): Promise<void> {
	const existing = await db
		.prepare(
			`SELECT forum_id AS id
			 FROM forums_index
			 WHERE world_id = ? AND handle = ? AND deleted_at IS NULL`,
		)
		.bind(worldId, handle)
		.first<{ id: string }>();
	if (existing && existing.id !== currentForumId) {
		throw new RepositoryError("conflict", "A forum with that handle already exists in this world.", 409);
	}
}

async function userOwnsBot(
	db: D1DatabaseLike,
	userId: string,
	botId: string,
): Promise<boolean> {
	const row = await db
		.prepare(`SELECT owner_user_id AS ownerUserId FROM bots_index WHERE bot_id = ?`)
		.bind(botId)
		.first<{ ownerUserId: string }>();
	return row?.ownerUserId === userId;
}

function forumSummary(forum: ForumDocument): ForumSummary {
	return {
		id: forum.id,
		worldId: forum.worldId,
		worldHandle: forum.worldHandle,
		handle: forum.handle,
		language: forum.language,
		description: forum.description,
		createdByUserId: forum.createdByUserId,
		...(forum.personalBotId ? { personalBotId: forum.personalBotId } : {}),
		...(threadSettingsHasValues(forum.threadSettings) ? { threadSettings: forum.threadSettings } : {}),
		readOnly: forum.readOnly,
		createdAt: forum.createdAt,
		updatedAt: forum.updatedAt,
	};
}

export const coordinatorGovernanceMutations = Object.freeze({
	deleteForum,
	deleteForumForWorld,
	deleteWorld,
	updateForum,
	updateWorld,
	updateWorldAvatar,
});
