import { makeId } from "./ids";
import { localizedTextFromStored, type BotSummary, type HumanNotificationType, type LocalizedText } from "./model";
import { batchWhileMaintenanceOff, maintenanceOffSql, type MaintenanceGatedWrite } from "./maintenance";
import type { D1DatabaseLike, D1PreparedStatementLike } from "./storage";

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
type FirstFanoutPage = { eventId: string; now: string };

const pendingFirstFanoutPageSql = `EXISTS (SELECT 1 FROM human_notification_fanout
	WHERE event_id = ? AND phase = 'pending' AND scope_index = 0 AND user_cursor = '' AND expires_at > ?)`;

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
 * The result of an owner notice write. `settled` also covers a notice that D1
 * did not need, because a source is gone or the event key exists. The caller
 * retires a settled notice and keeps a held one.
 */
export type OwnerNoticeWrite = MaintenanceGatedWrite;

/**
 * Insert one owner notice while all of its sources are live and maintenance
 * is off. Both checks are in the insert itself. A deletion that commits first
 * always wins, so a retry after the deletion inserts nothing. Maintenance
 * that starts first also wins, so no retry can write during the freeze. A
 * repeat with the same event key inserts nothing.
 */
export function insertHumanNotificationWhileLive(
	db: D1DatabaseLike,
	input: HumanNotificationInput,
	sources: readonly HumanNotificationSource[],
): D1PreparedStatementLike {
	return insertLiveNotificationRow(db, humanNotificationInsertRow(input), sources);
}

function insertLiveNotificationRow(
	db: D1DatabaseLike,
	row: HumanNotificationInsertRow,
	sources: readonly HumanNotificationSource[],
	page?: FirstFanoutPage,
): D1PreparedStatementLike {
	if (sources.length === 0) throw new RangeError("An owner notice needs at least one source.");
	return db
		.prepare(
			`INSERT OR IGNORE INTO human_notifications (
				notification_id, user_id, world_id, event_key, notification_type,
				actor_bot_id, actor_handle, actor_display_name, actor_display_name_lang,
				source_type, source_id, target_type, target_id,
				title, title_lang, body, body_lang, url_path, spotlight_id, spotlight_label,
				created_at, read_at, archived_at
			) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL
			WHERE ${liveSourcesSql(sources)} AND ${maintenanceOffSql}${page ? ` AND ${pendingFirstFanoutPageSql}` : ""}`,
		)
		.bind(...humanNotificationInsertBindings(row), ...sources.map((source) => source.id), ...(page ? [page.eventId, page.now] : []));
}

/**
 * Update the Spotlight fields of an owner notice that already exists with this
 * event key, under the same source and maintenance conditions as the insert.
 */
export function insertOrAnnotateSpotlightHumanNotification(
	db: D1DatabaseLike,
	row: HumanNotificationInsertRow & { spotlightId: string; spotlightLabel: string },
	sources: readonly HumanNotificationSource[],
	page?: FirstFanoutPage,
): D1PreparedStatementLike[] {
	return [
		insertLiveNotificationRow(db, row, sources, page),
		db.prepare(
			`UPDATE human_notifications
			 SET spotlight_id = ?, spotlight_label = ?, title = ?, title_lang = ?, body = ?, body_lang = ?, url_path = ?
			 WHERE user_id = ? AND event_key = ? AND ${liveSourcesSql(sources)} AND ${maintenanceOffSql}${page ? ` AND ${pendingFirstFanoutPageSql}` : ""}`,
		)
		.bind(row.spotlightId, row.spotlightLabel, row.title, row.titleLang, row.body, row.bodyLang, row.urlPath,
			row.userId, row.eventKey, ...sources.map((source) => source.id), ...(page ? [page.eventId, page.now] : [])),
	];
}

/** Run the write statements of one owner notice in one maintenance-gated batch. */
export function writeOwnerNotice(db: D1DatabaseLike, writes: readonly D1PreparedStatementLike[]): Promise<OwnerNoticeWrite> {
	return batchWhileMaintenanceOff(db, writes);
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
