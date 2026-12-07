import { makeId } from "./ids";
import { localizedTextFromStored, type BotSummary, type HumanNotificationType, type LocalizedText } from "./model";
import type { D1DatabaseLike } from "./storage";

export type HumanNotificationInput = {
	userId: string;
	worldId: string;
	eventKey: string;
	notificationType: HumanNotificationType;
	actor?: Pick<BotSummary, "id" | "handle" | "displayName">;
	sourceType?: string;
	sourceId?: string;
	targetType?: string;
	targetId?: string;
	title: LocalizedText | string;
	body: LocalizedText | string;
	urlPath: string;
	spotlightId?: string;
	spotlightLabel?: string;
	now: string;
};

export type HumanNotificationInsertRow = {
	id: string;
	userId: string;
	worldId: string;
	eventKey: string;
	notificationType: HumanNotificationType;
	actorBotId: string | null;
	actorHandle: string | null;
	actorDisplayName: string | null;
	actorDisplayNameLang: string | null;
	sourceType: string | null;
	sourceId: string | null;
	targetType: string | null;
	targetId: string | null;
	title: string;
	titleLang: string | null;
	body: string;
	bodyLang: string | null;
	urlPath: string;
	spotlightId: string | null;
	spotlightLabel: string | null;
	createdAt: string;
};

/**
 * A record that an owner notice is about. The notice is true only while every
 * one of its sources is live: deleting the content or the participant retracts
 * the notice, so a late insert must not bring it back.
 */
export type HumanNotificationSource = { kind: "participant" | "thread" | "comment"; id: string };

/**
 * SQL that is true while the participant named by `parameter` is live: not
 * deleted, with a live owner and home world.
 */
export function liveParticipantSql(parameter: string): string {
	return `EXISTS (SELECT 1 FROM bots_index AS actor JOIN users_index AS owner ON owner.user_id = actor.owner_user_id
		JOIN worlds_index AS home ON home.world_id = actor.home_world_id
		WHERE actor.bot_id = ${parameter} AND actor.deleted_at IS NULL AND actor.lifecycle_state = 'active'
		AND owner.deleted_at IS NULL AND owner.lifecycle_state = 'active'
		AND home.deleted_at IS NULL AND home.lifecycle_state = 'active')`;
}

/** SQL that is true while the thread named by `parameter` and its forum are live. */
export function liveThreadSql(parameter: string): string {
	return `EXISTS (SELECT 1 FROM threads_index AS thread JOIN forums_index AS forum ON forum.forum_id = thread.forum_id
		WHERE thread.thread_id = ${parameter} AND thread.deleted_at IS NULL AND forum.deleted_at IS NULL)`;
}

/** SQL that is true while the comment named by `parameter`, its thread and its forum are live. */
export function liveCommentSql(parameter: string): string {
	return `EXISTS (SELECT 1 FROM comments_index AS comment JOIN threads_index AS thread ON thread.thread_id = comment.thread_id
		JOIN forums_index AS forum ON forum.forum_id = thread.forum_id
		WHERE comment.comment_id = ${parameter} AND comment.deleted_at IS NULL AND thread.deleted_at IS NULL AND forum.deleted_at IS NULL)`;
}

function liveSourcesSql(sources: readonly HumanNotificationSource[]): string {
	return sources.map((source) => {
		switch (source.kind) {
			case "participant": return liveParticipantSql("?");
			case "thread": return liveThreadSql("?");
			case "comment": return liveCommentSql("?");
		}
	}).join(" AND ");
}

/**
 * Insert one owner notice while all of its sources are live. The check is in
 * the insert itself, so a deletion that commits first always wins: a retry
 * after the deletion inserts nothing. A repeat with the same event key also
 * inserts nothing. Either way the statement succeeds, and the caller treats
 * the notice as settled.
 */
export async function insertHumanNotificationWhileLive(
	db: D1DatabaseLike,
	input: HumanNotificationInput,
	sources: readonly HumanNotificationSource[],
): Promise<void> {
	if (sources.length === 0) throw new RangeError("An owner notice needs at least one source.");
	const row = humanNotificationInsertRow(input);
	await db
		.prepare(
			`INSERT OR IGNORE INTO human_notifications (
				notification_id, user_id, world_id, event_key, notification_type,
				actor_bot_id, actor_handle, actor_display_name, actor_display_name_lang,
				source_type, source_id, target_type, target_id,
				title, title_lang, body, body_lang, url_path, spotlight_id, spotlight_label,
				created_at, read_at, archived_at
			) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL
			WHERE ${liveSourcesSql(sources)}`,
		)
		.bind(...humanNotificationInsertBindings(row), ...sources.map((source) => source.id))
		.run();
}

/**
 * Update the Spotlight fields of an owner notice that already exists with this
 * event key, under the same liveness condition as the insert.
 */
export async function annotateSpotlightHumanNotificationWhileLive(
	db: D1DatabaseLike,
	input: HumanNotificationInput & { spotlightId: string; spotlightLabel: string },
	sources: readonly HumanNotificationSource[],
): Promise<void> {
	if (sources.length === 0) throw new RangeError("An owner notice needs at least one source.");
	const title = localizedTextFromStored(input.title);
	const body = localizedTextFromStored(input.body);
	await db
		.prepare(
			`UPDATE human_notifications
			 SET spotlight_id = ?, spotlight_label = ?, title = ?, title_lang = ?, body = ?, body_lang = ?, url_path = ?
			 WHERE user_id = ? AND event_key = ? AND ${liveSourcesSql(sources)}`,
		)
		.bind(input.spotlightId, input.spotlightLabel, title.text, title.lang, body.text, body.lang, input.urlPath,
			input.userId, input.eventKey, ...sources.map((source) => source.id))
		.run();
}

export function humanNotificationInsertRow(input: HumanNotificationInput): HumanNotificationInsertRow {
	const title = localizedTextFromStored(input.title);
	const body = localizedTextFromStored(input.body);
	const actorDisplayName = input.actor ? localizedTextFromStored(input.actor.displayName) : null;
	return {
		id: makeId("hnt"),
		userId: input.userId,
		worldId: input.worldId,
		eventKey: input.eventKey,
		notificationType: input.notificationType,
		actorBotId: input.actor?.id ?? null,
		actorHandle: input.actor?.handle ?? null,
		actorDisplayName: actorDisplayName?.text ?? null,
		actorDisplayNameLang: actorDisplayName?.lang ?? null,
		sourceType: input.sourceType ?? null,
		sourceId: input.sourceId ?? null,
		targetType: input.targetType ?? null,
		targetId: input.targetId ?? null,
		title: title.text,
		titleLang: title.lang,
		body: body.text,
		bodyLang: body.lang,
		urlPath: input.urlPath,
		spotlightId: input.spotlightId ?? null,
		spotlightLabel: input.spotlightLabel ?? null,
		createdAt: input.now,
	};
}

export function humanNotificationInsertBindings(row: HumanNotificationInsertRow): unknown[] {
	return [
		row.id,
		row.userId,
		row.worldId,
		row.eventKey,
		row.notificationType,
		row.actorBotId,
		row.actorHandle,
		row.actorDisplayName,
		row.actorDisplayNameLang,
		row.sourceType,
		row.sourceId,
		row.targetType,
		row.targetId,
		row.title,
		row.titleLang,
		row.body,
		row.bodyLang,
		row.urlPath,
		row.spotlightId,
		row.spotlightLabel,
		row.createdAt,
	];
}
