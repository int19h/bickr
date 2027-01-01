import { deterministicId } from "./ids";
import { humanNotificationInsertRow, insertOrAnnotateSpotlightHumanNotification, liveCommentSql, liveParticipantSql, liveThreadSql, type HumanNotificationInput, type HumanNotificationInsertRow } from "./human-notifications";
import { maintenanceOffSql } from "./maintenance";
import type { HumanSubscriptionScope } from "./model";
import type { D1DatabaseLike } from "./storage";

export type HumanNotificationAudience =
	| { kind: "subscriptions"; scopes: Array<{ scopeType: HumanSubscriptionScope; scopeId: string }> }
	| { kind: "world_owners"; worldId: string; excludeUserId: string };
type Source = { kind: "thread" | "comment" | "bot"; id: string } | { kind: "world"; id: string; revision: number };
export type SpotlightSenderObligation = { version: 1; userId: string; spotlightId: string };
type Event = { audience: HumanNotificationAudience; source: Source; notification: HumanNotificationInsertRow; unifiedCursor?: string; spotlightSender?: SpotlightSenderObligation };
type Job = { eventSequence: number; eventId: string; eventJson: string; scopeIndex: number; userCursor: string; updatedAt: string };
type FanoutResult = { pages: number; recipients: number; pending: boolean };
type WaitUntilContext = { waitUntil(promise: Promise<unknown>): void };

export const humanNotificationFanoutPageSize = 50;
// Cap background work at 500 candidates; recovery owns any larger remainder.
export const humanNotificationDirectPageLimit = 10;
const defaultPagesPerRun = 100;
const preferredFirstPagesPerRun = 75;
const retentionMs = 30 * 24 * 60 * 60 * 1_000;

/** Enqueue only: thread coordinators stage this write before the content commit. */
export async function enqueueHumanNotificationFanout(
	db: D1DatabaseLike,
	input: { audience: HumanNotificationAudience; source: Source; notification: Omit<HumanNotificationInput, "userId">; spotlightSender?: SpotlightSenderObligation },
): Promise<string> {
	const createdAt = input.notification.now;
	const eventId = await deterministicId("hnt", JSON.stringify([input.notification.eventKey, input.source.kind === "world" ? input.source.revision : createdAt]));
	const audience = input.audience.kind === "subscriptions"
		? { ...input.audience, scopes: [...new Map(input.audience.scopes.map(scope => [JSON.stringify(scope), scope])).values()] }
		: input.audience;
	const event: Event = {
		audience,
		source: input.source,
		notification: humanNotificationInsertRow({ ...input.notification, userId: "" }),
		...(input.spotlightSender ? { spotlightSender: input.spotlightSender } : {}),
	};
	await db.prepare(`INSERT OR IGNORE INTO human_notification_fanout
		(event_id, event_json, scope_index, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
		.bind(eventId, JSON.stringify(event), 0, createdAt, createdAt, new Date(Date.parse(createdAt) + retentionMs).toISOString()).run();
	return eventId;
}

/** Start one event after its content commit; the recovery pump owns any remainder. */
export function scheduleHumanNotificationFanout(context: WaitUntilContext, db: D1DatabaseLike, eventId: string, now = new Date().toISOString()): void {
	const onError = (error: unknown) => {
		console.error(JSON.stringify({ event: "human_notification_direct_delivery_failed", eventId, error: String(error) }));
	};
	try {
		context.waitUntil(deliverHumanNotificationFanout(db, eventId, now).catch(onError));
	} catch (error) {
		onError(error);
	}
}

export async function deliverHumanNotificationFanout(db: D1DatabaseLike, eventId: string, now = new Date().toISOString()): Promise<FanoutResult> {
	let pages = 0;
	let recipients = 0;
	let pending = false;
	let job = await db.prepare(`SELECT sequence AS eventSequence, event_id AS eventId, event_json AS eventJson,
		scope_index AS scopeIndex, user_cursor AS userCursor, updated_at AS updatedAt FROM human_notification_fanout
		WHERE event_id = ? AND phase = 'pending' AND expires_at > ?`).bind(eventId, now).first<Job>();
	while (job && pages < humanNotificationDirectPageLimit) {
		const delivered = await deliverPage(db, job, now, true);
		pages += 1;
		recipients += delivered.recipients;
		pending = !delivered.advanced || delivered.nextJob !== null;
		if (!delivered.advanced) break;
		job = delivered.nextJob;
	}
	return { pages, recipients, pending };
}

/**
 * Each page returns at most 50 distinct audience candidates. New jobs seek all
 * scopes in that one page; old jobs finish their remaining per-scope pages.
 * Notification inserts and the cursor commit are atomic. Cursor and source
 * predicates prevent replay and pre-commit loss when direct and recovery work
 * overlap. Direct delivery also fences both writes against the maintenance freeze.
 */
export async function runHumanNotificationFanout(
	db: D1DatabaseLike,
	now = new Date().toISOString(),
	options: { maxPages?: number } = {},
): Promise<FanoutResult & { expiredJobs: number }> {
	const maxPages = options.maxPages ?? defaultPagesPerRun;
	if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100) throw new RangeError("maxPages must be between 1 and 100.");
	const expired = await db.prepare(`DELETE FROM human_notification_fanout WHERE event_id IN (
		SELECT event_id FROM human_notification_fanout WHERE expires_at <= ? ORDER BY expires_at, event_id LIMIT 500
	) RETURNING CASE WHEN phase = 'pending' AND scope_index = 0 AND user_cursor = ''
		AND json_extract(event_json, '$.spotlightSender.version') = 1
		THEN 1 ELSE 0 END AS pendingSpotlight`).bind(now).all<{ pendingSpotlight: number }>();
	const expiredJobs = expired.results?.length ?? 0;
	const expiredSpotlightJobs = expired.results?.filter(row => row.pendingSpotlight === 1).length ?? 0;
	if (expiredSpotlightJobs) console.warn(JSON.stringify({ event: "spotlight_sender_fanout_expired", count: expiredSpotlightJobs }));
	let pages = 0;
	let recipients = 0;
	const firstJobs = await db.prepare(`SELECT sequence AS eventSequence, event_id AS eventId, event_json AS eventJson,
		scope_index AS scopeIndex, user_cursor AS userCursor, updated_at AS updatedAt FROM human_notification_fanout
		WHERE phase = 'pending' AND expires_at > ? AND updated_at = created_at
		ORDER BY updated_at, event_id LIMIT ?`)
		.bind(now, maxPages).all<Job>();
	const queue = [...firstJobs.results ?? []];
	const resumable = new Map<string, Job>();
	const stalled = new Set<string>();
	const attempt = async (job: Job) => {
		const delivered = await deliverPage(db, job, now, false);
		pages += 1;
		recipients += delivered.recipients;
		if (delivered.nextJob) resumable.set(job.eventId, delivered.nextJob);
		else {
			resumable.delete(job.eventId);
			if (!delivered.advanced) stalled.add(job.eventId);
		}
	};
	// With both kinds waiting, 75 first pages leave at least 25 pages for
	// continuations. Unused slots and the catch-up phase keep the 100-page run
	// full without repeating a job that failed to advance.
	const preferred = Math.min(preferredFirstPagesPerRun, maxPages);
	for (const job of queue.slice(0, preferred)) await attempt(job);
	if (pages < maxPages) {
		const waiting = await db.prepare("SELECT event_id FROM human_notification_fanout WHERE phase = 'pending' AND expires_at > ? LIMIT 1").bind(now).first();
		if (!waiting) return { pages, recipients, expiredJobs, pending: false };
		const continuations = await db.prepare(`SELECT sequence AS eventSequence, event_id AS eventId, event_json AS eventJson,
			scope_index AS scopeIndex, user_cursor AS userCursor, updated_at AS updatedAt FROM human_notification_fanout
			WHERE phase = 'pending' AND expires_at > ? AND updated_at != created_at
			ORDER BY updated_at, event_id LIMIT ?`)
			.bind(now, maxPages - pages).all<Job>();
		for (const job of continuations.results ?? []) {
			if (pages < maxPages && !stalled.has(job.eventId)) await attempt(job);
		}
	}
	for (const job of queue.slice(preferred)) {
		if (pages < maxPages) await attempt(job);
	}
	while (pages < maxPages && resumable.size > 0) {
		const [eventId, job] = resumable.entries().next().value as [string, Job];
		resumable.delete(eventId);
		await attempt(job);
	}
	const pending = await db.prepare("SELECT event_id FROM human_notification_fanout WHERE phase = 'pending' AND expires_at > ? LIMIT 1").bind(now).first();
	return { pages, recipients, expiredJobs, pending: Boolean(pending) };
}

async function deliverPage(db: D1DatabaseLike, job: Job, now: string, direct: boolean): Promise<{ recipients: number; advanced: boolean; nextJob: Job | null }> {
	const event = JSON.parse(job.eventJson) as Event;
	const scopeCount = event.audience.kind === "subscriptions" ? event.audience.scopes.length : 1;
	const freshUnified = event.audience.kind === "subscriptions" && event.audience.scopes.length > 1
		&& event.unifiedCursor === undefined && job.scopeIndex === 0 && job.userCursor === "";
	// A later page is unified only while the cursor still equals the one written
	// by unified delivery. Any old-worker cursor drains per scope from its position.
	const unified = freshUnified || (event.audience.kind === "subscriptions" && job.scopeIndex === 0
		&& job.userCursor !== "" && event.unifiedCursor === job.userCursor);
	const users = await audiencePage(db, event, job, unified);
	const scopeDone = users.length < humanNotificationFanoutPageSize;
	const nextScope = unified ? 0 : scopeDone ? job.scopeIndex + 1 : job.scopeIndex;
	const nextCursor = scopeDone ? "" : users[users.length - 1]!;
	const complete = unified ? scopeDone : nextScope >= scopeCount;
	const deliveries = await Promise.all(users.map(async userId => ({ userId, notificationId: await deterministicId("hnt", JSON.stringify(["fanout", job.eventId, userId])) })));
	const sender = event.spotlightSender;
	const fenced = direct || sender?.version === 1;
	const notification = event.notification;
	// On page one the sender goes first, even with no subscribers. The ordinary
	// insert skips the existing sender row if that user is also in the audience.
	const statements = sender?.version === 1 && job.scopeIndex === 0 && job.userCursor === ""
		&& event.source.kind === "comment" && notification.actorBotId
		? insertOrAnnotateSpotlightHumanNotification(db, {
			...notification, userId: sender.userId, spotlightId: sender.spotlightId, spotlightLabel: "spotlight",
		}, [{ kind: "participant", id: notification.actorBotId }, { kind: "comment", id: event.source.id }], { eventId: job.eventId, now })
		: [];
	const audienceStatementIndex = statements.length;
	if (users.length) statements.push(notificationPageStatement(db, event, job, deliveries, now, unified, fenced));
	// Only thread/comment sources can be staged.
	const sourceGuard = event.source.kind === "thread" || event.source.kind === "comment" ? `AND ${sourcePresentSql(event.source)}` : "";
	statements.push(db.prepare(`UPDATE human_notification_fanout SET scope_index = ?, user_cursor = ?,
		phase = ?, event_json = CASE WHEN ? THEN NULL WHEN ? THEN json_set(event_json, '$.unifiedCursor', ?) ELSE event_json END, updated_at = ?
		WHERE event_id = ? AND phase = 'pending' AND scope_index = ? AND user_cursor = ?
		${sourceGuard} ${fenced ? `AND ${maintenanceOffSql}` : ""}`)
		.bind(nextScope, nextCursor, complete ? "complete" : "pending", complete ? 1 : 0, unified ? 1 : 0, unified ? nextCursor : null, now,
			job.eventId, job.scopeIndex, job.userCursor, ...(sourceGuard ? [event.source.id] : [])));
	const results = await db.batch(statements);
	const advanced = Boolean(results[results.length - 1]?.meta?.changes);
	if (!advanced) {
		// Move a stalled job behind its peers without changing its delivery cursor.
		// A competing winner has already changed updated_at and wins this check too.
		await db.prepare(`UPDATE human_notification_fanout SET updated_at = ?
			WHERE event_id = ? AND phase = 'pending' AND updated_at = ? ${fenced ? `AND ${maintenanceOffSql}` : ""}`)
			.bind(now, job.eventId, job.updatedAt).run();
	}
	return {
		recipients: (users.length ? results[audienceStatementIndex]?.meta?.changes ?? 0 : 0)
			+ (audienceStatementIndex ? results[0]?.meta?.changes ?? 0 : 0),
		advanced,
		nextJob: advanced && !complete ? { ...job, eventJson: unified ? JSON.stringify({ ...event, unifiedCursor: nextCursor }) : job.eventJson,
			scopeIndex: nextScope, userCursor: nextCursor, updatedAt: now } : null,
	};
}

async function audiencePage(db: D1DatabaseLike, event: Event, job: Job, unified: boolean): Promise<string[]> {
	const audience = event.audience;
	if (audience.kind === "world_owners") {
		// DISTINCT can scan every participant of one owner before reaching LIMIT.
		// Each step seeks past that owner's full index range, with at most 50 seeks.
		const rows = await db.prepare(`WITH RECURSIVE audience(user_id, count) AS (
			SELECT (SELECT owner_user_id FROM bots_index
				WHERE home_world_id = ? AND lifecycle_state = 'active' AND deleted_at IS NULL AND owner_user_id > ?
				ORDER BY owner_user_id LIMIT 1), 1
			UNION ALL
			SELECT (SELECT owner_user_id FROM bots_index
				WHERE home_world_id = ? AND lifecycle_state = 'active' AND deleted_at IS NULL AND owner_user_id > audience.user_id
				ORDER BY owner_user_id LIMIT 1), count + 1
			FROM audience WHERE user_id IS NOT NULL AND count < ?
		) SELECT user_id AS userId FROM audience WHERE user_id IS NOT NULL ORDER BY user_id`)
			.bind(audience.worldId, job.userCursor, audience.worldId, humanNotificationFanoutPageSize)
			.all<{ userId: string }>();
		return (rows.results ?? []).map(row => row.userId);
	}
	if (unified && audience.scopes.length > 1) {
		// Each scope contributes at most 50 index seeks. The outer page has at most
		// 50 distinct users; a scope cannot hide a user in that page behind its own
		// first 50, because those 50 would already fill the global page.
		const rows = await db.prepare(`WITH RECURSIVE audience(scope_type, scope_id, user_id, count) AS (
			SELECT json_extract(value, '$.scopeType'), json_extract(value, '$.scopeId'),
				(SELECT user_id FROM human_subscriptions
					WHERE scope_type = json_extract(value, '$.scopeType') AND scope_id = json_extract(value, '$.scopeId')
					AND active = 1 AND user_id > ? ORDER BY user_id LIMIT 1), 1
			FROM json_each(?)
			UNION ALL
			SELECT audience.scope_type, audience.scope_id,
				(SELECT user_id FROM human_subscriptions
					WHERE scope_type = audience.scope_type AND scope_id = audience.scope_id
					AND active = 1 AND user_id > audience.user_id ORDER BY user_id LIMIT 1), count + 1
			FROM audience WHERE user_id IS NOT NULL AND count < ?
		) SELECT DISTINCT user_id AS userId FROM audience WHERE user_id IS NOT NULL ORDER BY user_id LIMIT ?`)
			.bind(job.userCursor, JSON.stringify(audience.scopes), humanNotificationFanoutPageSize, humanNotificationFanoutPageSize)
			.all<{ userId: string }>();
		return (rows.results ?? []).map(row => row.userId);
	}
	const scope = audience.scopes[unified ? 0 : job.scopeIndex];
	if (!scope) return [];
	// Apply activation eligibility in the write, after this bounded candidate page.
	// Filtering here can scan an unlimited number of newer subscriptions.
	const rows = await db.prepare(`SELECT user_id AS userId FROM human_subscriptions
		WHERE scope_type = ? AND scope_id = ? AND active = 1 AND user_id > ?
		ORDER BY user_id LIMIT ?`)
		.bind(scope.scopeType, scope.scopeId, job.userCursor, humanNotificationFanoutPageSize)
		.all<{ userId: string }>();
	return (rows.results ?? []).map(row => row.userId);
}

function sourceSql(source: Source): string {
	switch (source.kind) {
		case "world": return "EXISTS (SELECT 1 FROM worlds_index WHERE world_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active')";
		case "bot": return liveParticipantSql("?");
		case "thread": return liveThreadSql("?");
		case "comment": return liveCommentSql("?");
	}
}

function sourcePresentSql(source: Source): string {
	const table = { world: "worlds_index", bot: "bots_index", thread: "threads_index", comment: "comments_index" }[source.kind];
	const column = { world: "world_id", bot: "bot_id", thread: "thread_id", comment: "comment_id" }[source.kind];
	return `EXISTS (SELECT 1 FROM ${table} WHERE ${column} = ?)`;
}

function notificationPageStatement(db: D1DatabaseLike, event: Event, job: Job, deliveries: Array<{ userId: string; notificationId: string }>, now: string, unified: boolean, direct: boolean) {
	const row = event.notification;
	const coalesce = row.notificationType === "world_settings_changed";
	const audience = event.audience;
	const unifiedScopes = audience.kind === "subscriptions" && unified && audience.scopes.length > 1;
	const scope = audience.kind === "subscriptions" && !unifiedScopes ? audience.scopes[unified ? 0 : job.scopeIndex]! : null;
	const audienceWhere = audience.kind === "subscriptions"
		? unifiedScopes
			? `EXISTS (SELECT 1 FROM json_each(?) AS requested_scope WHERE EXISTS (
				SELECT 1 FROM human_subscriptions AS subscription
				WHERE subscription.user_id = recipients.value
				AND subscription.scope_type = json_extract(requested_scope.value, '$.scopeType')
				AND subscription.scope_id = json_extract(requested_scope.value, '$.scopeId')
				AND subscription.active = 1 AND subscription.activation_after_sequence < data.sequence))`
			: `EXISTS (SELECT 1 FROM human_subscriptions WHERE user_id = recipients.value AND scope_type = ? AND scope_id = ? AND active = 1 AND activation_after_sequence < data.sequence)`
		: `EXISTS (SELECT 1 FROM bots_index WHERE owner_user_id = recipients.value AND home_world_id = ? AND owner_user_id != ? AND lifecycle_state = 'active' AND deleted_at IS NULL AND membership_after_sequence < data.sequence)`;
	const audienceBindings = audience.kind === "subscriptions"
		? unifiedScopes ? [JSON.stringify(audience.scopes)] : [scope!.scopeType, scope!.scopeId]
		: [audience.worldId, audience.excludeUserId];
	// Reuse the newest unread world-settings row, as the synchronous writer did.
	// The revision condition prevents a delayed older job overwriting newer text.
	const existing = `SELECT old.notification_id FROM human_notifications AS old
		WHERE old.user_id = recipients.value AND old.world_id = data.world_id
		AND old.notification_type = 'world_settings_changed' AND old.read_at IS NULL AND old.archived_at IS NULL
		ORDER BY old.created_at DESC, old.notification_id DESC LIMIT 1`;
	return db.prepare(`WITH data AS (SELECT ? AS sequence, ? AS event_id, ? AS world_id, ? AS event_key, ? AS notification_type,
		? AS actor_bot_id, ? AS actor_handle, ? AS actor_display_name, ? AS actor_display_name_lang,
		? AS source_type, ? AS source_id, ? AS target_type, ? AS target_id, ? AS title, ? AS title_lang,
		? AS body, ? AS body_lang, ? AS url_path, ? AS spotlight_id, ? AS spotlight_label, ? AS created_at, ? AS world_settings_revision),
		recipients AS (SELECT json_extract(value, '$.userId') AS value, json_extract(value, '$.notificationId') AS notification_id FROM json_each(?))
		INSERT INTO human_notifications (notification_id, user_id, world_id, event_key, notification_type,
		actor_bot_id, actor_handle, actor_display_name, actor_display_name_lang, source_type, source_id,
		target_type, target_id, title, title_lang, body, body_lang, url_path, spotlight_id, spotlight_label, created_at, read_at, archived_at, world_settings_revision)
		SELECT ${coalesce ? `COALESCE((${existing}), recipients.notification_id)` : "recipients.notification_id"},
		recipients.value, data.world_id, ${coalesce ? `COALESCE((SELECT event_key FROM human_notifications WHERE notification_id = (${existing})), data.event_key)` : "data.event_key"}, data.notification_type,
		data.actor_bot_id, data.actor_handle, data.actor_display_name, data.actor_display_name_lang,
		data.source_type, data.source_id, data.target_type, data.target_id, data.title, data.title_lang, data.body, data.body_lang,
		data.url_path, data.spotlight_id, data.spotlight_label, data.created_at, NULL, NULL, data.world_settings_revision
		FROM recipients CROSS JOIN data
		WHERE EXISTS (SELECT 1 FROM human_notification_fanout WHERE event_id = data.event_id
			AND phase = 'pending' AND scope_index = ? AND user_cursor = ? AND expires_at > ?)
		${direct ? `AND ${maintenanceOffSql}` : ""}
		AND EXISTS (SELECT 1 FROM users_index WHERE user_id = recipients.value AND deleted_at IS NULL AND lifecycle_state = 'active')
		AND EXISTS (SELECT 1 FROM worlds_index WHERE world_id = data.world_id AND deleted_at IS NULL AND lifecycle_state = 'active')
		AND (data.actor_bot_id IS NULL OR ${liveParticipantSql("data.actor_bot_id")})
		AND ${sourceSql(event.source)}
		AND ${audienceWhere}
		ON CONFLICT(notification_id) ${coalesce ? `DO UPDATE SET title = excluded.title, title_lang = excluded.title_lang,
			body = excluded.body, body_lang = excluded.body_lang, url_path = excluded.url_path,
			target_id = excluded.target_id, created_at = excluded.created_at, world_settings_revision = excluded.world_settings_revision
			WHERE (human_notifications.world_settings_revision IS NULL AND human_notifications.created_at <= excluded.created_at)
			OR human_notifications.world_settings_revision < excluded.world_settings_revision` : "DO NOTHING"}
		ON CONFLICT(user_id, event_key) DO NOTHING`)
		.bind(job.eventSequence, job.eventId, row.worldId, row.eventKey, row.notificationType, row.actorBotId, row.actorHandle,
			row.actorDisplayName, row.actorDisplayNameLang, row.sourceType, row.sourceId, row.targetType, row.targetId,
			row.title, row.titleLang, row.body, row.bodyLang, row.urlPath, row.spotlightId, row.spotlightLabel, row.createdAt,
			(event.source.kind === "world" ? event.source.revision : null),
			JSON.stringify(deliveries), job.scopeIndex, job.userCursor, now, event.source.id, ...audienceBindings);
}
