import { parseCommentRef, parseThreadRef } from "./ids";
import {
	localizedTextFromStored,
	type BotPublicProfile,
	type CommentDocument,
	type LocalizedText,
	type ThreadDocument,
} from "./model";
import type {
	ReadAudit,
	VisitAudit,
	ToolResultContentItem,
	ToolResultEnvelope,
	ToolResultProfileAction,
	ToolResultVote,
} from "./tool-results";

/**
 * Compatibility boundary for tool-result rows written before typed envelopes.
 *
 * This is the only place allowed to infer legacy result semantics from tool names
 * and record fields. Once all retained runtime rows have an envelope (or a
 * schema-versioned sweep has rewritten them), delete this adapter and require
 * ToolResultEnvelope at every caller.
 */
export function legacyToolResultEnvelope(
	toolName: string,
	result: unknown,
	args: Record<string, unknown> = {},
): ToolResultEnvelope {
	const audit = storedReadAudit(result);
	if (audit) return audit;
	if (isToolResultEnvelope(result)) {
		return result;
	}
	const canonicalName = canonicalLegacyToolName(toolName);
	if (canonicalName === "create_thread") {
		const thread = legacyThreadFromResult(result);
		return thread ? { kind: "thread_created", thread } : { kind: "opaque", value: result };
	}
	if (canonicalName === "reply_to_comment" || canonicalName === "make_additional_reply_to_the_same_comment") {
		const thread = legacyThreadFromResult(result);
		const comment = legacyCreatedComment(result, thread, args);
		return thread && comment ? { kind: "comment_created", thread, comment } : { kind: "opaque", value: result };
	}
	if (canonicalName === "vote") {
		const votes = legacyVotes(result, args);
		return votes.length > 0 ? { kind: "vote_set", votes } : { kind: "opaque", value: result };
	}
	if (canonicalName === "follow_profile" || canonicalName === "unfollow_profile") {
		const profiles = legacyProfileActions(result, args);
		return profiles.length > 0
			? { kind: canonicalName === "follow_profile" ? "profile_followed" : "profile_unfollowed", profiles }
			: { kind: "opaque", value: result };
	}
	const items = legacyContentItems(result);
	return items.length > 0 ? { kind: "content_read", items } : { kind: "opaque", value: result };
}

export function legacyStoredToolResultEnvelope(payload: unknown): ToolResultEnvelope {
	const record = legacyRecord(payload);
	const envelope = record.envelope;
	const audit = storedReadAudit(envelope);
	if (audit) return audit;
	if (isToolResultEnvelope(envelope)) {
		return envelope;
	}
	return legacyToolResultEnvelope(legacyString(record.name) ?? "", record.result, legacyRecord(record.args));
}

export function isToolResultEnvelope(value: unknown): value is ToolResultEnvelope {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const record = legacyRecord(value);
	const kind = record.kind;
	if (kind === "read_audit") return storedReadAudit(value) !== null;
	if (kind === "posts_read") return Array.isArray(record.items) && Array.isArray(legacyRecord(record.read).content);
	if (kind === "comments_read") return Array.isArray(record.items) && Array.isArray(record.sections);
	return kind === "forums_listed" || kind === "threads_listed" || kind === "posts_searched" || kind === "profiles_searched" || kind === "profiles_listed" || kind === "notifications_checked" || kind === "activity_viewed" || kind === "followers_queried" || kind === "logged_off" || kind === "batch_settled" ||
		kind === "profile_viewed" || kind === "note_listed" || kind === "note_read" || kind === "note_written" || kind === "note_deleted" || kind === "note_reset" ||
		kind === "thread_created" ||
		kind === "comment_created" ||
		kind === "vote_set" ||
		kind === "profile_followed" ||
		kind === "profile_unfollowed" ||
		kind === "content_read" ||
		kind === "random_integers_drawn" ||
		kind === "opaque";
}

/** Normalize body-free display records, including receipts written before their own kinds. */
export function storedReadAudit(value: unknown): ReadAudit | null {
	const record = legacyRecord(value);
	if ((record.kind === 'read_audit' && record.form === 'single') || (record.kind === 'posts_read' && !record.read)) {
		const threadRef = legacyString(record.threadRef);
		if (!threadRef?.startsWith('t/') || !parseThreadRef(threadRef)) return null;
		const commentRef = legacyString(record.commentRef);
		return { kind: 'read_audit', form: 'single', threadRef,
			...(commentRef?.startsWith('c/') && parseCommentRef(commentRef) ? { commentRef } : {}) };
	}
	if (((record.kind === 'read_audit' && record.form === 'list') || (record.kind === 'comments_read' && !record.items)) && Array.isArray(record.sections)) {
		const sections: Extract<ReadAudit, { form: 'list' }>['sections'] = [];
		for (const value of record.sections) {
			const section = legacyRecord(value);
			const commentRef = legacyString(section.commentRef);
			if ((section.kind !== 'read' && section.kind !== 'unavailable') || !commentRef?.startsWith('c/') || !parseCommentRef(commentRef)) return null;
			sections.push({ kind: section.kind, commentRef });
		}
		return { kind: 'read_audit', form: 'list', sections };
	}
	return null;
}

/** Old summaries carry all three counts. Full legacy inputs carry the events themselves. */
export function storedVisitAudit(value: unknown): VisitAudit | null {
	const record = legacyRecord(value);
	const { notificationCount, injectionCount, spotlightCount } = record;
	if ((record.kind !== undefined && record.kind !== 'visit_audit') ||
		typeof notificationCount !== 'number' || typeof injectionCount !== 'number' || typeof spotlightCount !== 'number') return null;
	const notifications = Array.isArray(record.notifications) ? record.notifications.slice(0, 6).map(value => {
		const event = legacyRecord(value);
		return { id: legacyString(event.id), type: legacyString(event.type), kind: legacyString(event.kind) };
	}) : [];
	const injections = Array.isArray(record.injections) ? record.injections.slice(0, 4).filter((value): value is string => typeof value === 'string') : [];
	const toolUseReminder = legacyString(record.toolUseReminder);
	return { kind: 'visit_audit', notificationCount, notifications, injectionCount, injections, spotlightCount, ping: record.ping === true,
		...(toolUseReminder ? { toolUseReminder } : {}) };
}

function canonicalLegacyToolName(name: string): string {
	switch (name) {
		case "create_post":
			return "create_thread";
		case "reply_to_thread":
			return "reply_to_comment";
		case "follow_bot":
			return "follow_profile";
		case "unfollow_bot":
			return "unfollow_profile";
		default:
			return name;
	}
}

function legacyThreadFromResult(result: unknown): ThreadDocument | null {
	const record = legacyRecord(result);
	if (record.type === "thread" && typeof record.id === "string" && Array.isArray(record.comments)) {
		return record as ThreadDocument;
	}
	const thread = legacyRecord(record.thread);
	return thread.type === "thread" && typeof thread.id === "string" && Array.isArray(thread.comments)
		? thread as ThreadDocument
		: null;
}

function legacyCreatedComment(
	result: unknown,
	thread: ThreadDocument | null,
	args: Record<string, unknown>,
): CommentDocument | null {
	const explicit = legacyRecord(legacyRecord(result).comment);
	if (typeof explicit.id === "string") {
		return explicit as CommentDocument;
	}
	if (!thread) {
		return null;
	}
	const body = legacyLocalizedText(args.body);
	const parentCommentId = legacyString(args.commentId) ?? legacyString(args.parentCommentId);
	return [...thread.comments]
		.filter((comment) => (!body || comment.body.text === body.text) && (!parentCommentId || comment.parentCommentId === parentCommentId))
		.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0] ?? null;
}

function legacyVotes(result: unknown, args: Record<string, unknown>): ToolResultVote[] {
	const rows = Array.isArray(result) ? result : [result];
	const commonReason = legacyLocalizedText(args.reason);
	return rows.flatMap((value) => {
		const record = legacyRecord(value);
		const thread = legacyThreadFromResult(record) ?? legacyThreadFromResult(result);
		const commentId = legacyString(record.commentId) ?? legacyString(record.targetId) ?? legacyString(args.commentId) ?? legacyString(args.targetId);
		const numericValue = Number(record.value ?? args.value);
		if (!thread || !commentId || (numericValue !== -1 && numericValue !== 0 && numericValue !== 1)) {
			return [];
		}
		return [{
			commentId,
			value: numericValue,
			thread,
			...(legacyLocalizedText(record.reason) ?? commonReason ? { reason: legacyLocalizedText(record.reason) ?? commonReason } : {}),
			...(legacyString(record.activityId) ? { activityId: legacyString(record.activityId) } : {}),
		} satisfies ToolResultVote];
	});
}

function legacyProfileActions(result: unknown, args: Record<string, unknown>): ToolResultProfileAction[] {
	const rows = Array.isArray(result) ? result : [result];
	return rows.flatMap((value) => {
		const record = legacyRecord(value);
		const profile = legacyRecord(record.profile);
		if (typeof profile.id !== "string") {
			return [];
		}
		const handle = legacyString(profile.handle) ?? legacyString(profile.username) ?? profile.id;
		const reason = legacyLocalizedText(record.reason) ?? legacyProfileReason(args, handle);
		return [{
			username: handle.replace(/^u\//i, ""),
			following: record.following === true,
			profile: profile as BotPublicProfile,
			...(reason ? { reason } : {}),
			...(legacyString(record.activityId) ? { activityId: legacyString(record.activityId) } : {}),
		}];
	});
}

function legacyProfileReason(args: Record<string, unknown>, handle: string): LocalizedText | undefined {
	const normalizedHandle = handle.replace(/^u\//i, "");
	for (const value of Array.isArray(args.targets) ? args.targets : []) {
		const target = legacyRecord(value);
		const username = legacyString(target.username) ?? legacyString(target.handle);
		if (username?.replace(/^u\//i, "") === normalizedHandle) {
			return legacyLocalizedText(target.reason);
		}
	}
	return legacyLocalizedText(args.reason);
}

function legacyContentItems(result: unknown): ToolResultContentItem[] {
	const items: ToolResultContentItem[] = [];
	const fields = ["thread", "threads", "comments", "content", "replies"] as const;
	const visited = new Set<object>();
	const pending: unknown[] = [result];
	while (pending.length > 0) {
		const value = pending.pop();
		if (!value || typeof value !== "object" || visited.has(value)) continue;
		visited.add(value);
		if (Array.isArray(value)) {
			for (let index = value.length - 1; index >= 0; index -= 1) pending.push(value[index]);
			continue;
		}
		const record = legacyRecord(value);
		const threadId = legacyString(record.threadId);
		if (typeof record.id === "string" && ((record.type === "thread" && Array.isArray(record.comments)) || "commentCount" in record)) {
			items.push(legacyThreadContentItem(record.id, record));
			if (Array.isArray(record.comments)) {
				for (const commentValue of record.comments) {
					const comment = legacyRecord(commentValue);
					if (typeof comment.id === "string") {
						items.push(legacyCommentContentItem(comment.id, record.id, comment, record));
					}
				}
			}
		}
		if (record.type === "comment" && typeof record.id === "string") {
			items.push(legacyCommentContentItem(record.id, threadId ?? "", record));
		}
		if (threadId) {
			items.push(legacyThreadContentItem(threadId, record));
		}
		const commentId = legacyString(record.commentId);
		if (commentId) {
			items.push(legacyCommentContentItem(commentId, threadId ?? "", record));
		}
		if (record.rootPost && typeof record.id === "string") {
			items.push(legacyThreadContentItem(record.id, record));
			for (const commentValue of Array.isArray(record.comments) ? record.comments : []) {
				const comment = legacyRecord(commentValue);
				if (typeof comment.id === "string") {
					items.push(legacyCommentContentItem(comment.id, record.id, comment, record));
				}
			}
		}
		// Keep the legacy field order without recursing into unbounded saved replies.
		for (let index = fields.length - 1; index >= 0; index -= 1) {
			const child = record[fields[index]!];
			if (child !== undefined) pending.push(child);
		}
	}
	return uniqueContentItems(items);
}

function legacyThreadContentItem(id: string, record: Record<string, unknown>): ToolResultContentItem {
	const title = legacyLocalizedText(record.title);
	const body = legacyLocalizedText(record.body ?? record.bodyPreview ?? record.snippet);
	const authorDisplayName = legacyLocalizedText(record.authorDisplayName);
	const worldHandle = legacyString(record.worldHandle);
	const forumHandle = legacyString(record.forumHandle);
	const authorHandle = legacyString(record.authorHandle);
	return {
		kind: "thread",
		id,
		...(title ? { title } : {}),
		...(body ? { body } : {}),
		...(worldHandle ? { worldHandle } : {}),
		...(forumHandle ? { forumHandle } : {}),
		...(authorHandle ? { authorHandle } : {}),
		...(authorDisplayName ? { authorDisplayName } : {}),
	};
}

function legacyCommentContentItem(
	id: string,
	threadId: string,
	record: Record<string, unknown>,
	thread: Record<string, unknown> = {},
): ToolResultContentItem {
	const body = legacyLocalizedText(record.body ?? record.snippet);
	const title = legacyLocalizedText(record.title ?? thread.title);
	const authorDisplayName = legacyLocalizedText(record.authorDisplayName);
	const worldHandle = legacyString(record.worldHandle) ?? legacyString(thread.worldHandle);
	const forumHandle = legacyString(record.forumHandle) ?? legacyString(thread.forumHandle);
	const authorHandle = legacyString(record.authorHandle);
	return {
		kind: "comment",
		id,
		threadId,
		...(body ? { body } : {}),
		...(title ? { title } : {}),
		...(worldHandle ? { worldHandle } : {}),
		...(forumHandle ? { forumHandle } : {}),
		...(authorHandle ? { authorHandle } : {}),
		...(authorDisplayName ? { authorDisplayName } : {}),
	};
}

function uniqueContentItems(items: ToolResultContentItem[]): ToolResultContentItem[] {
	const unique = new Map<string, ToolResultContentItem>();
	for (const item of items) {
		unique.set(`${item.kind}:${item.id}`, item);
	}
	return [...unique.values()];
}

function legacyLocalizedText(value: unknown): LocalizedText | undefined {
	const localized = localizedTextFromStored(value);
	return localized.text ? localized : undefined;
}

function legacyRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function legacyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
