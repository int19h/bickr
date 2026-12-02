import { formatParticipantTime } from "@bickr/shared/participant-time";
import type { ParticipantTimeSettings } from "@bickr/shared/model";
import { approximateTextTokens } from '@bickr/shared/text-token-estimate';
import type { BotText } from '../localization';
import { formatCommentRef, formatThreadRef, parseCommentRef, parseThreadRef } from '@bickr/shared/ids';
import { legacyToolResultEnvelope } from '@bickr/shared/legacy-tool-result-adapter';
import type { ToolResultEnvelope, ToolResultProfileAction, ToolResultVote, ViewedProfileResult } from '@bickr/shared/tool-results';
import {
	type BotFollowUsernameQueryResult,
	type LegacyNotificationEvent,
	type NotificationCommentPostRef,
	type NotificationCommentRef,
	type NotificationDeliveryReason,
	type NotificationEvent,
	type NotificationProfileRef,
	type NotificationThreadPostRef,
	type NotificationThreadRef,
	type StoredNotificationEvent,
	type ThreadDocument,
	storedNotificationEvent,
} from '@bickr/shared/model';
import type {
	ChatMessage,
	DeliveredNotificationEvent,
	ProviderNotificationEventGroup,
	ProviderNotificationPayloadResult,
	ProviderNotificationPruneResult,
	ProviderToolArrayPruneResult,
	ProviderToolResultPayloadOptions,
	ReadContentItem,
	ReadPruneResult,
} from '../types';
import { maxCommentReadDepth, providerSelfAuthor } from '../constants';
import { commentForest, commentParentPath, indexCommentLinks } from '@bickr/shared/comment-path';
import { canonicalToolName, localizedArgumentText } from './tool-args';
import { renderUpthreadNote } from './result-text';
import { legacyProviderBodyChildren, notificationBodyPart } from './notification-body';

function formatProviderContinuation(
	kind: 'search' | 'threads' | 'activity',
	context: ProviderSerializationContext,
	nextCursor: string | null | undefined,
	searchedBackTo: string | null | undefined,
): string | undefined {
	if (!nextCursor) {
		return undefined;
	}
	if (searchedBackTo) {
		const time = providerTimestamp(context, searchedBackTo) ?? searchedBackTo;
		return context.text.format(`result.${kind}.continue_from_time`, { time, cursor: nextCursor });
	}
	return context.text.format(`result.${kind}.continue`, { cursor: nextCursor });
}

function cursorPagedProviderPayload<T>(
	items: T[],
	kind: 'search' | 'threads' | 'activity',
	context: ProviderSerializationContext,
	options: {
		tokenBudget?: number;
		nextCursor: string | null;
		searchedBackTo: string | null;
	},
	build: (
		visible: T[],
		nextCursor: string | null,
		searchedBackTo: string | null,
		continuation: string | undefined,
	) => Record<string, unknown>,
): Record<string, unknown> {
	if (options.tokenBudget !== undefined) {
		throw new Error('Cursor-paged tool results must be budgeted through buildToolResultView, not providerToolResultPayload.');
	}
	const continuation = formatProviderContinuation(kind, context, options.nextCursor, options.searchedBackTo);
	return build(items, options.nextCursor, options.searchedBackTo, continuation);
}

export function providerToolResultPayload(
	name: string,
	result: unknown,
	args: Record<string, unknown>,
	context: ProviderSerializationContext,
	options: ProviderToolResultPayloadOptions = {},
	envelope?: ToolResultEnvelope,
): unknown {
	const text = context.text;
	const canonical = canonicalToolName(name);
	const semanticResult = envelope ?? legacyToolResultEnvelope(canonical, result, args);
	// New writers supply a complete discriminant. Only the marked legacy path
	// below can infer a result shape from its tool name and record fields.
	switch (semanticResult.kind) {
		case 'forums_listed': return pruneProviderArrayForBudget(semanticResult.forums.map(forum => providerForum(runtimeRecord(forum))), options.tokenBudget).items;
		case 'threads_listed': {
			const mapped = semanticResult.threads.map(thread => providerThreadSummary(runtimeRecord(thread), context, { includeForum: semanticResult.order === 'hot' }));
			if (semanticResult.order === 'recent' && (semanticResult.nextCursor !== undefined || semanticResult.searchedBackTo !== undefined)) {
				return cursorPagedProviderPayload(
					mapped,
					'threads',
					context,
					{
						tokenBudget: options.tokenBudget,
						nextCursor: semanticResult.nextCursor ?? null,
						searchedBackTo: semanticResult.searchedBackTo ?? null,
					},
					(items, nextCursor, searchedBackTo, continuation) => removeUndefinedProperties({
						threads: items,
						nextCursor,
						searchedBackTo,
						...(continuation ? { continuation } : {}),
					}),
				);
			}
			return pruneProviderArrayForBudget(mapped, options.tokenBudget).items;
		}
		case 'posts_searched': {
			const mapped = semanticResult.posts.map(post => providerSearchPost(runtimeRecord(post), context));
			if (semanticResult.nextCursor !== undefined || semanticResult.searchedBackTo !== undefined) {
				return cursorPagedProviderPayload(
					mapped,
					'search',
					context,
					{
						tokenBudget: options.tokenBudget,
						nextCursor: semanticResult.nextCursor ?? null,
						searchedBackTo: semanticResult.searchedBackTo ?? null,
					},
					(items, nextCursor, searchedBackTo, continuation) => removeUndefinedProperties({
						posts: items,
						nextCursor,
						searchedBackTo,
						...(continuation ? { continuation } : {}),
					}),
				);
			}
			return pruneProviderArrayForBudget(mapped, options.tokenBudget).items;
		}
		case 'posts_read': return providerTypedReadResult(semanticResult.read, context);
		case 'comments_read': {
			const shown = new Set<string>();
			return { sections: semanticResult.sections.map(section => section.kind === 'read'
				? { kind: 'read', commentRef: providerCommentRef(section.commentId), read: providerTypedReadResult(section.read, context, shown) }
				: { kind: 'unavailable', commentRef: providerCommentRef(section.commentId), message: text.format('result.comment.unavailable', { ref: formatCommentRef(section.commentId) }) }) };
		}
		case 'profiles_searched': return pruneProviderArrayForBudget(semanticResult.profiles.map(profile => providerProfile(runtimeRecord(profile))), options.tokenBudget).items;
		case 'profiles_listed': return providerProfileListResult(runtimeRecord(semanticResult.page), options.tokenBudget);
		case 'notifications_checked': return providerCheckNotificationsResult(semanticResult.events, context, options.tokenBudget);
		case 'activity_viewed': return providerActivityFeedResult(context, runtimeRecord(semanticResult.feed), options.tokenBudget);
		case 'followers_queried': return providerFollowerQueryResult(runtimeRecord(semanticResult.result));
		case 'logged_off': return { ok: true, status: 'finished', message: text.format('tool.log_off.finished') };
	}
	// Legacy adapter: after a census of active rows without views, force
	// compaction (WI-F), advance the view schema version, and delete this branch.
	if (canonical === 'check_notifications') {
		const record = runtimeRecord(result);
		return providerCheckNotificationsResult(Array.isArray(record.events) ? record.events : [], context, options.tokenBudget);
	}
	if (canonical === 'list_accessible_forums' && Array.isArray(result)) {
		const forums = result.map((item) => providerForum(runtimeRecord(item)));
		return pruneProviderArrayForBudget(forums, options.tokenBudget).items;
	}
	if (canonical === 'list_recent_threads' && Array.isArray(result)) {
		const threads = result.map((item) => providerThreadSummary(runtimeRecord(item), context, { includeForum: false }));
		return pruneProviderArrayForBudget(threads, options.tokenBudget).items;
	}
	if (canonical === 'list_hot_threads' && Array.isArray(result)) {
		const threads = result.map((item) => providerThreadSummary(runtimeRecord(item), context, { includeForum: true }));
		return pruneProviderArrayForBudget(threads, options.tokenBudget).items;
	}
	if (canonical === 'search_threads' || canonical === 'search_threads_semantic') {
		if (!Array.isArray(result)) {
			return providerUnavailableToolResult(text);
		}
		const posts = result.map((item) => providerSearchPost(runtimeRecord(item), context));
		return pruneProviderArrayForBudget(posts, options.tokenBudget).items;
	}
	if (canonical === 'search_profiles' && Array.isArray(result)) {
		const profiles = result.map((item) => providerProfile(runtimeRecord(item)));
		return pruneProviderArrayForBudget(profiles, options.tokenBudget).items;
	}
	if (canonical === 'list_profiles') {
		return providerProfileListResult(runtimeRecord(result), options.tokenBudget);
	}
	if (canonical === 'view_profiles') {
		if (semanticResult.kind === 'profile_viewed') return providerViewedProfiles(semanticResult.profiles, context.self, options.tokenBudget);
		const legacyProfiles = Array.isArray(runtimeRecord(result).profiles) ? runtimeRecord(result).profiles as unknown[] : [];
		const providerProfiles = legacyProfiles.map((profile) => providerProfile(runtimeRecord(profile)));
		return { profiles: pruneProviderArrayForBudget(providerProfiles, options.tokenBudget, (items) => ({ profiles: items })).items };
	}
	if (canonical === 'list_notes' && semanticResult.kind === 'note_listed') {
		return { ids: semanticResult.ids.map(id => id), nextCursor: semanticResult.nextCursor, total: semanticResult.total, unknownFilters: semanticResult.unknownFilters.map(filter => filter) };
	}
	if (canonical === 'read_note' && semanticResult.kind === 'note_read') {
		return { id: semanticResult.id, content: semanticResult.content, links: semanticResult.links.map(({ kind, handle, deleted }) => ({ kind, handle, deleted })) };
	}
	if (canonical === 'write_note' && semanticResult.kind === 'note_written') {
		return { outcome: semanticResult.outcome, id: semanticResult.id, links: semanticResult.links.map(({ kind, handle, deleted }) => ({ kind, handle, deleted })), unknownReferences: semanticResult.unknownReferences.map(reference => reference) };
	}
	if (canonical === 'delete_note' && semanticResult.kind === 'note_deleted') return { deleted: semanticResult.id };
	if (canonical === 'delete_note' && semanticResult.kind === 'note_reset') return { reset: semanticResult.id, content: semanticResult.content };
	if (canonical === 'query_followers') {
		return providerFollowerQueryResult(runtimeRecord(result));
	}
	if (canonical === 'view_activity') {
		return providerActivityFeedResult(context, runtimeRecord(result), options.tokenBudget);
	}
	if (canonical === 'follow_profile' || canonical === 'unfollow_profile') {
		if (semanticResult.kind === 'profile_followed' || semanticResult.kind === 'profile_unfollowed') {
			return semanticResult.profiles.map(providerFollowResult);
		}
		return providerUnavailableToolResult(text);
	}
	if (canonical === 'vote' && semanticResult.kind === 'vote_set') {
		return semanticResult.votes.map(providerVoteResult);
	}
	if (canonical === 'read_thread' || canonical === 'read_thread_by_id' || canonical === 'read_comment_by_id') {
		return providerReadResult(runtimeRecord(result), context);
	}
	if (canonical === 'create_thread') {
		return semanticResult.kind === 'thread_created' ? providerCreateThreadResult(semanticResult) : providerUnavailableToolResult(text);
	}
	if (canonical === 'reply_to_comment' || canonical === 'make_additional_reply_to_the_same_comment') {
		return semanticResult.kind === 'comment_created' ? providerReplyCommentResult(semanticResult) : providerUnavailableToolResult(text);
	}
	if (canonical === 'draw_random_integers') {
		// The bare array is the whole result: one number per range, in range order.
		// The participant still has its own call arguments in context, so position
		// is enough to tie each number back to the range that produced it.
		return semanticResult.kind === 'random_integers_drawn' ? semanticResult.numbers.map(number => number)
			: Array.isArray(result) && result.every(number => typeof number === 'number' && Number.isSafeInteger(number))
				? result.map(number => number) : providerUnavailableToolResult(text);
	}
	if (canonical === 'log_off' && runtimeRecord(result).ok === true && runtimeRecord(result).status === 'finished') {
		return { ok: true, status: 'finished', message: text.format('tool.log_off.finished') };
	}
	return providerUnavailableToolResult(text);
}

/** Legacy event adapter. Retire with the schema-version-1 history sweep. */
export function providerLegacyToolResultPayload(
	name: string, result: unknown, args: Record<string, unknown>, context: ProviderSerializationContext,
): unknown {
	const record = runtimeRecord(result);
	if (record.ok === false) {
		return removeUndefinedProperties({
			ok: false, code: stringValue(record.code), message: stringValue(record.message),
			guidance: stringValue(record.guidance),
		});
	}
	return providerToolResultPayload(name, result, args, context);
}

/** Legacy input adapter. Never copy event or injection records into memory. */
export function providerLegacyInputPayload(record: Record<string, unknown>, context: ProviderSerializationContext): unknown {
	return removeUndefinedProperties({
		notifications: providerCheckNotificationsResult(Array.isArray(record.notifications) ? record.notifications : [], context).events,
		injections: Array.isArray(record.injections) ? record.injections.map(item => stringValue(runtimeRecord(item).text)).filter(Boolean) : [],
		spotlightContexts: Array.isArray(record.spotlightContexts) ? record.spotlightContexts.map(value => {
			const spotlight = runtimeRecord(value);
			const threads = Array.isArray(spotlight.threads) ? spotlight.threads : [];
			return {
				forum: providerForumNameFromRecord(runtimeRecord(spotlight.forum)),
				threads: threads.map(thread => providerThreadSummary(runtimeRecord(thread), context)),
				content: Array.isArray(spotlight.content) ? providerReadContentTree(spotlight.content.map(runtimeRecord), context) : [],
			};
		}) : [],
		toolUseReminder: stringValue(record.toolUseReminder),
	});
}

function providerJsonTokenEstimate(value: unknown): number {
	return estimateTextTokens(JSON.stringify(value));
}

type ProviderViewedProfile = Record<string, unknown> & {
	myNoteIds?: string[];
	totalMyNoteCount?: number;
	omittedMyNoteIdCount?: number;
};

export type ProviderViewedProfilesResult = { profiles: ProviderViewedProfile[]; omittedProfileCount?: number };

export function providerViewedProfiles(profiles: ViewedProfileResult[], self: ProviderSelfParticipant, tokenBudget?: number): ProviderViewedProfilesResult {
	const payload = (items: ProviderViewedProfile[]): ProviderViewedProfilesResult => ({
		profiles: items,
		...(profiles.length > items.length ? { omittedProfileCount: profiles.length - items.length } : {}),
	});
	const withNoteLimit = (limit: number): ProviderViewedProfile[] => profiles.map((profile) => {
		// These IDs come from the reader's private note store, never from the viewed
		// participant. Keep that perspective explicit in every emitted key.
		const ids = profile.associatedNoteReaderBotId === self.botId ? profile.associatedNoteIds : undefined;
		if (!ids) return providerProfile(runtimeRecord(profile));
		const shown = ids.slice(0, limit);
		const omitted = ids.length - shown.length;
		return {
			...providerProfile(runtimeRecord(profile)),
			myNoteIds: shown,
			totalMyNoteCount: profile.associatedNoteCount ?? ids.length,
			...(omitted > 0 ? { omittedMyNoteIdCount: omitted } : {}),
		};
	});
	const maxIds = Math.max(0, ...profiles.map((profile) => profile.associatedNoteReaderBotId === self.botId ? profile.associatedNoteIds?.length ?? 0 : 0));
	const complete = withNoteLimit(maxIds);
	if (tokenBudget === undefined) return payload(complete);
	const budget = Math.max(1, Math.floor(tokenBudget));
	if (providerJsonTokenEstimate(payload(complete)) <= budget) return payload(complete);

	const withoutIds = withNoteLimit(0);
	if (providerJsonTokenEstimate(payload(withoutIds)) <= budget) {
		// Keep the newest IDs for every profile before discarding any profile.
		// A shared cap gives each requested profile the same chance to fit.
		let low = 0;
		let high = maxIds - 1;
		let accepted = withoutIds;
		while (low <= high) {
			const middle = Math.floor((low + high) / 2);
			const candidate = withNoteLimit(middle);
			if (providerJsonTokenEstimate(payload(candidate)) <= budget) {
				accepted = candidate;
				low = middle + 1;
			} else {
				high = middle - 1;
			}
		}
		return payload(accepted);
	}

	const pruned = pruneProviderArrayForBudget(withoutIds, budget, payload);
	// The smallest typed result can exceed a nearly exhausted budget.
	// Tool calls still need a truthful result rather than an unexplained null.
	return payload(pruned.items);
}

function pruneProviderArrayForBudget<T>(
	items: T[],
	tokenBudget: number | undefined,
	payloadForItems: (items: T[]) => unknown = (array) => array,
	removeFrom: 'head' | 'tail' = 'tail',
): ProviderToolArrayPruneResult<T> {
	if (tokenBudget === undefined) {
		return {
			items,
			omittedCount: 0,
			tokenEstimate: providerJsonTokenEstimate(payloadForItems(items)),
		};
	}
	const budget = Math.max(1, Math.floor(tokenBudget));
	const pruned = [...items];
	let omittedCount = 0;
	let tokenEstimate = providerJsonTokenEstimate(payloadForItems(pruned));
	while (pruned.length > 0 && tokenEstimate > budget) {
		if (removeFrom === 'head') {
			pruned.shift();
		} else {
			pruned.pop();
		}
		omittedCount += 1;
		tokenEstimate = providerJsonTokenEstimate(payloadForItems(pruned));
	}
	return {
		items: pruned,
		omittedCount,
		tokenEstimate,
	};
}

export function providerToolResultUsesTokenBudget(name: string): boolean {
	const canonical = canonicalToolName(name);
	return (
		canonical === 'check_notifications' ||
		canonical === 'list_accessible_forums' ||
		canonical === 'list_recent_threads' ||
		canonical === 'list_hot_threads' ||
		canonical === 'read_comment_by_id' ||
		canonical === 'search_threads' ||
		canonical === 'search_threads_semantic' ||
		canonical === 'search_profiles' ||
		canonical === 'list_profiles' ||
		canonical === 'view_profiles' ||
		canonical === 'view_activity'
	);
}

export type LegacyProviderContentScope = {
	commentsWithText: Set<string>;
	threadsWithText: Set<string>;
};

/**
 * Identity of the participant whose provider context is being composed. Forum content authored by
 * this participant is serialized with a {@link providerSelfAuthor} annotation on its usable
 * `u/<handle>` reference, or the standalone marker when no usable handle exists, so the participant
 * cannot mistake its own thread or comment for somebody else's.
 */
export type ProviderSelfParticipant = {
	readonly botId: string;
};

export { providerSelfAuthor };

/**
 * Everything provider-facing forum serialization needs beyond the raw result: who is reading, and
 * which thread/comment bodies the provider context already carries. Identity is a required part of
 * the boundary so no serialization path can silently lose it halfway down a content tree.
 */
export type ProviderSerializationContext = {
	readonly text: BotText;
	readonly self: ProviderSelfParticipant;
	readonly content: LegacyProviderContentScope;
	readonly time: { settings: ParticipantTimeSettings; createdAt: string } | null;
};

export function providerSerializationContext(
	text: BotText,
	self: ProviderSelfParticipant,
	content: LegacyProviderContentScope = emptyProviderContextContentScope(),
	time: { settings: ParticipantTimeSettings; createdAt: string } | null = null,
): ProviderSerializationContext {
	return { text, self, content, time };
}

export function emptyProviderContextContentScope(): LegacyProviderContentScope {
	return {
		commentsWithText: new Set(),
		threadsWithText: new Set(),
	};
}

export function cloneProviderContextContentScope(scope: LegacyProviderContentScope): LegacyProviderContentScope {
	return {
		commentsWithText: new Set(scope.commentsWithText),
		threadsWithText: new Set(scope.threadsWithText),
	};
}

function providerCheckNotificationsResult(
	events: unknown[],
	context: ProviderSerializationContext,
	tokenBudget?: number,
): Record<string, unknown> {
	return providerCheckNotificationsResultWithInclusions(events, context, tokenBudget).payload;
}

export function providerCheckNotificationsResultWithInclusions(
	events: unknown[],
	initialContext: ProviderSerializationContext,
	tokenBudget?: number,
): ProviderNotificationPayloadResult {
	const text = initialContext.text;
	const context = providerSerializationContext(text, initialContext.self, cloneProviderContextContentScope(initialContext.content), initialContext.time);
	const storedEvents = events
		.map(storedNotificationEvent)
		.filter((event): event is StoredNotificationEvent => Boolean(event));
	const providerEvents: ProviderBudgetEvent[] = coalescedCommentNoticeGroups(mergedProviderNotificationEventGroups(storedEvents)).map(group =>
		group.event.kind === 'follower_activity_digest'
			? { kind: 'follower_digest', notificationIds: group.notificationIds, payload: providerFollowerDigest(context, group.event, group.deliveryReasons) }
			: { kind: 'ordinary', notificationIds: group.notificationIds,
				payload: providerNotificationEvent(group.event, group.deliveryReasons, context) },
	);
	if (tokenBudget === undefined) {
		return {
			payload: providerNotificationResultPayload(text, providerEvents.map((event) => event.payload)),
			includedEventIds: providerEvents.flatMap((event) => event.notificationIds),
		};
	}
	const pruned = pruneProviderNotificationEventsForBudget(text, providerEvents, tokenBudget);
	return {
		payload: providerNotificationResultPayload(
			text,
			pruned.events.map((event) => event.payload),
			pruned,
		),
		includedEventIds: pruned.events.flatMap((event) => event.notificationIds),
	};
}

function providerNotificationResultPayload(
	text: BotText,
	events: Record<string, unknown>[],
	pruned?: Pick<ProviderNotificationPruneResult, 'omittedNotificationCount'>,
): Record<string, unknown> {
	return removeUndefinedProperties({
		...(pruned && pruned.omittedNotificationCount > 0 ? { context: providerNotificationResultContext(text, pruned) } : {}),
		events,
	});
}

function providerNotificationResultContext(text: BotText, pruned: Pick<ProviderNotificationPruneResult, 'omittedNotificationCount'>): string {
	return pruned.omittedNotificationCount > 0
		? text.format('notifications.check.omitted', { count: pruned.omittedNotificationCount })
		: text.format('notifications.check.complete');
}

/**
 * Events arrive in delivery order — most important first, newest first within a
 * rank — so the budget is spent from the front and whatever does not fit is
 * dropped from the END. Dropping from the front, as this did while the query
 * ordered oldest-first, would now discard exactly the notifications the ordering
 * exists to surface.
 *
 * Omitted events keep their D1 rows and documents: only what is included is
 * reported delivered, and therefore only what is included is deleted. The count
 * the note carries is therefore of notifications, not of rendered events: a
 * merged or coalesced group holds several notification ids, and every one of
 * them stays pending when its group is dropped.
 */
type ProviderFollowerDigestPayload = Record<string, unknown> & {
	activities: Record<string, unknown>[];
	olderActivityOmitted: boolean;
};
type ProviderBudgetEvent = { notificationIds: string[] } & (
	| { kind: 'ordinary'; payload: Record<string, unknown> }
	| { kind: 'follower_digest'; payload: ProviderFollowerDigestPayload }
);

function pruneProviderNotificationEventsForBudget(
	text: BotText,
	events: ProviderBudgetEvent[],
	tokenBudget: number,
): ProviderNotificationPruneResult {
	const budget = Math.max(1, Math.floor(tokenBudget));
	const prunedEvents: ProviderBudgetEvent[] = events.map(event => event.kind === 'follower_digest'
		? { ...event, payload: { ...event.payload, activities: event.payload.activities.map(item => ({ ...item })) } }
		: { ...event, payload: JSON.parse(JSON.stringify(event.payload)) as Record<string, unknown> });
	let omittedNotificationCount = 0;
	let tokenEstimate = providerNotificationTokenEstimate(
		text,		prunedEvents.map((event) => event.payload),
		{ omittedNotificationCount },
	);
	while (prunedEvents.length > 0 && tokenEstimate > budget) {
		const last = prunedEvents.at(-1)!;
		if (last.kind === 'follower_digest' && last.payload.activities.length > 1) {
			last.payload.activities.pop();
			last.payload.olderActivityOmitted = true;
		} else if (last.kind === 'follower_digest' && !last.payload.titlesOmitted) {
			for (const activity of last.payload.activities) delete activity.title;
			last.payload.titlesOmitted = true;
		} else {
			const dropped = prunedEvents.pop();
			// A group with no IDs still represents one omitted notification.
			omittedNotificationCount += Math.max(1, dropped?.notificationIds.length ?? 1);
		}
		tokenEstimate = providerNotificationTokenEstimate(
		text,			prunedEvents.map((event) => event.payload),
			{ omittedNotificationCount },
		);
	}
	return {
		events: prunedEvents,
		omittedNotificationCount,
		tokenEstimate,
	};
}

function providerNotificationTokenEstimate(
	text: BotText,
	events: Record<string, unknown>[],
	pruned: Pick<ProviderNotificationPruneResult, 'omittedNotificationCount'>,
): number {
	return estimateTextTokens(JSON.stringify(providerNotificationResultPayload(text, events, pruned)));
}

/**
 * Which stored events may collapse into one delivered payload. Content creation is immutable: a
 * comment is the same comment however many recipient classes were notified about it, so several
 * notifications naming one source object render once with their reasons unioned.
 *
 * Repeatable actions are not immutable. Two participants voting on one comment, one participant
 * moving from +1 to -1, and a follow/unfollow/follow sequence all share a source object while
 * differing in actor, value or direction — merging them would render the first payload alone while
 * marking every grouped notification delivered, so the rest would be silently lost. They stay one
 * group per notification.
 */
function providerNotificationEventMergesBySource(event: StoredNotificationEvent): boolean {
	switch (event.kind) {
		case 'thread_post':
		case 'reply':
		case 'mention':
		case 'comment_notice':
			return true;
		case 'follower_activity_digest':
		case 'bootstrap':
		case 'vote':
		case 'follow':
		case 'unfollow':
			return false;
		case 'legacy':
			// Legacy documents predate the payload kinds and carry only a type string, written by
			// several generations of writers: merge the content-creation vocabularies of all of
			// them and leave everything else — repeatable actions, and anything this build does
			// not recognize — distinct.
			return legacyMergeableNotificationTypes.has(event.type);
	}
}

const legacyMergeableNotificationTypes: ReadonlySet<string> = new Set([
	'thread_created',
	'comment_created',
	'reply',
	'mention',
	'personal_forum_post',
	'followed_activity',
]);

function mergedProviderNotificationEventGroups(events: StoredNotificationEvent[]): ProviderNotificationEventGroup[] {
	const bySource = new Map<string, ProviderNotificationEventGroup>();
	const order: string[] = [];
	let position = 0;
	for (const event of events) {
		const notificationId = stringValue(event.id);
		position += 1;
		const key =
			event.sourceObjectId && providerNotificationEventMergesBySource(event) ? `source:${event.type}:${event.sourceObjectId}` : '';
		if (!key) {
			// Position, not notification id: unique by construction, so an event with no id — or a
			// repeated one — still gets a group of its own rather than overwriting somebody else's.
			const uniqueKey = `event:${position}`;
			bySource.set(uniqueKey, {
				event,
				deliveryReasons: [...event.deliveryReasons],
				notificationIds: notificationId ? [notificationId] : [],
			});
			order.push(uniqueKey);
			continue;
		}
		const existing = bySource.get(key);
		if (!existing) {
			bySource.set(key, {
				event,
				deliveryReasons: [...event.deliveryReasons],
				notificationIds: notificationId ? [notificationId] : [],
			});
			order.push(key);
			continue;
		}
		if (notificationId) {
			existing.notificationIds.push(notificationId);
		}
		existing.deliveryReasons = orderedProviderDeliveryReasons([...existing.deliveryReasons, ...event.deliveryReasons]);
	}
	return order.map((key) => bySource.get(key)).filter((event): event is ProviderNotificationEventGroup => Boolean(event));
}

/**
 * Per-actor coalescing at delivery time (design doc §2.3). One busy account a participant follows
 * can otherwise fill the whole delivery window with near-identical notices, each spending its slot
 * to say the same thing about a different comment. Two or more slim notices from the same actor
 * therefore render as one event enumerating their comments — they carry no bodies, so enumerating
 * them loses nothing that was in the payload.
 *
 * A lone notice keeps its ordinary shape, and the coalesced event takes the position of the actor's
 * first notice, so delivery order is preserved. Every merged notification id travels with it: the
 * inclusion list is what the caller deletes, and a lost id would leave an undeliverable row behind.
 */
export function providerNotificationGroups(events: StoredNotificationEvent[]): ProviderNotificationEventGroup[] {
	return coalescedCommentNoticeGroups(mergedProviderNotificationEventGroups(events));
}

function coalescedCommentNoticeGroups(groups: ProviderNotificationEventGroup[]): ProviderNotificationEventGroup[] {
	const noticesByActor = new Map<string, Array<{ index: number; group: ProviderNotificationEventGroup; event: CommentNoticeEvent }>>();
	groups.forEach((group, index) => {
		if (group.event.kind !== 'comment_notice') {
			return;
		}
		const notices = noticesByActor.get(group.event.actor.id);
		const notice = { index, group, event: group.event };
		if (notices) {
			notices.push(notice);
		} else {
			noticesByActor.set(group.event.actor.id, [notice]);
		}
	});
	const coalesced = new Map<number, ProviderNotificationEventGroup>();
	const superseded = new Set<number>();
	for (const notices of noticesByActor.values()) {
		if (notices.length < 2) {
			continue;
		}
		const first = notices[0];
		if (!first) {
			continue;
		}
		coalesced.set(first.index, {
			event: {
				kind: 'coalesced_comment_notice',
				createdAt: first.event.createdAt,
				type: 'comment_created',
				actor: first.event.actor,
				notices: notices.map((notice) => ({ createdAt: notice.event.createdAt, thread: notice.event.thread, comment: notice.event.comment })),
			},
			deliveryReasons: orderedProviderDeliveryReasons(notices.flatMap((notice) => notice.group.deliveryReasons)),
			notificationIds: notices.flatMap((notice) => notice.group.notificationIds),
		});
		for (const notice of notices.slice(1)) {
			superseded.add(notice.index);
		}
	}
	if (coalesced.size === 0) {
		return groups;
	}
	return groups.map((group, index) => coalesced.get(index) ?? group).filter((_, index) => !superseded.has(index));
}

type CommentNoticeEvent = Extract<NotificationEvent, { kind: 'comment_notice' }>;

/**
 * The delivered form of one notification, per payload class. Slim and minimal payloads carry no
 * bodies, so what they render is exactly their references; the full ones spend their text budget
 * once each through the shared content scope.
 */
function providerNotificationEvent(
	event: DeliveredNotificationEvent,
	deliveryReasons: string[],
	context: ProviderSerializationContext,
): Record<string, unknown> {
	const header = {
		type: event.type,
		deliveryReasons: orderedProviderDeliveryReasons(deliveryReasons),
	};
	switch (event.kind) {
		case 'follower_activity_digest': return providerFollowerDigest(context, event, deliveryReasons);
		case 'bootstrap':
			if (event.bootstrapVersion === 1) return { ...header, message: event.composedMessage.text };
			// The bootstrap message is Bickr's own words to the participant, not
			// somebody's forum content, which is why it alone is rendered.
			return removeUndefinedProperties({ ...header, message: [
				event.customMessage?.text ?? context.text.format('factory.bootstrap'),
				...(event.introForum ? [context.text.format('factory.introAdvice', { forum: event.introForum })] : []),
			].join('\n\n') });
		case 'thread_post':
			return removeUndefinedProperties({
				...header,
				actor: providerNotificationProfileRef(event.actor),
				thread: providerNotificationThreadPostRef(event.thread, context),
			});
		case 'reply':
			return removeUndefinedProperties({
				...header,
				actor: providerNotificationProfileRef(event.actor),
				thread: providerNotificationThreadRef(event.thread),
				comment: providerNotificationCommentPostRef(event.comment, context),
				replyTo: providerNotificationCommentRef(event.replyTo),
			});
		case 'mention':
			return removeUndefinedProperties({
				...header,
				actor: providerNotificationProfileRef(event.actor),
				thread: providerNotificationThreadRef(event.thread),
				comment: providerNotificationCommentPostRef(event.comment, context),
			});
		case 'comment_notice':
			return removeUndefinedProperties({
				...header,
				actor: providerNotificationProfileRef(event.actor),
				thread: providerNotificationThreadRef(event.thread),
				comment: providerNotificationCommentRef(event.comment),
			});
		case 'coalesced_comment_notice':
			// One actor, several comments: the thread title travels with each entry
			// because notices from one actor routinely span threads.
			return removeUndefinedProperties({
				...header,
				actor: providerNotificationProfileRef(event.actor),
				comments: event.notices.map((notice) =>
					removeUndefinedProperties({
						...providerNotificationCommentRef(notice.comment),
						title: stringValue(notice.thread.title),
					}),
				),
			});
		case 'vote':
			// The vote reference names what was voted on and how, which is the whole
			// payload: a participant reading this already owns the comment.
			return removeUndefinedProperties({
				...header,
				actor: providerNotificationProfileRef(event.actor),
				vote: removeUndefinedProperties({
					threadRef: providerThreadRef(event.target.threadId),
					commentRef: providerCommentRef(event.target.id),
					value: event.value,
				}),
			});
		case 'follow':
		case 'unfollow':
			return removeUndefinedProperties({
				...header,
				actor: providerNotificationProfileRef(event.actor),
			});
		case 'legacy':
			return providerLegacyNotificationEvent(event, header, context);
	}
}

function providerFollowerDigest(
	context: ProviderSerializationContext, event: Extract<NotificationEvent, { kind: 'follower_activity_digest' }>, deliveryReasons: string[],
): ProviderFollowerDigestPayload {
	return {
		type: event.type,
		deliveryReasons: orderedProviderDeliveryReasons(deliveryReasons),
		actor: providerNotificationProfileRef(event.actor),
		olderActivityOmitted: event.olderActivityOmitted,
		activities: event.activities.map(item => ({
			kind: item.kind, when: providerTimestamp(context, item.createdAt), threadRef: providerThreadRef(item.thread.id), title: stringValue(item.thread.title),
			...(item.kind === 'comment' ? { commentRef: providerCommentRef(item.comment.id) } : {}),
		})),
	};
}

/**
 * Profile references (a notification's actor) name a participant rather than the author of a piece
 * of forum content, so they keep their `u/<handle>` form even when they point at the reading
 * participant.
 */
function providerNotificationProfileRef(profile: NotificationProfileRef): string | undefined {
	return providerUsername(profile.username);
}

function providerNotificationThreadRef(thread: NotificationThreadRef): Record<string, unknown> {
	return removeUndefinedProperties({
		threadRef: providerThreadRef(thread.id),
		title: stringValue(thread.title),
	});
}

function providerNotificationThreadPostRef(
	thread: NotificationThreadPostRef,
	context: ProviderSerializationContext,
): Record<string, unknown> {
	const includeText = !context.content.threadsWithText.has(thread.id);
	context.content.threadsWithText.add(thread.id);
	return removeUndefinedProperties({
		threadRef: providerThreadRef(thread.id),
		title: stringValue(thread.title),
		author: providerAuthorRef({ author: thread.author }, context.self),
		...(includeText ? { text: stringValue(thread.text) } : {}),
	});
}

function providerNotificationCommentRef(comment: NotificationCommentRef): Record<string, unknown> {
	return removeUndefinedProperties({
		commentRef: providerCommentRef(comment.id),
		threadRef: providerThreadRef(comment.threadId),
	});
}

function providerNotificationCommentPostRef(
	comment: NotificationCommentPostRef,
	context: ProviderSerializationContext,
): Record<string, unknown> {
	const includeText = !context.content.commentsWithText.has(comment.id);
	context.content.commentsWithText.add(comment.id);
	return removeUndefinedProperties({
		commentRef: providerCommentRef(comment.id),
		threadRef: providerThreadRef(comment.threadId),
		author: providerAuthorRef({ author: comment.author }, context.self),
		...(includeText ? { text: stringValue(comment.text) } : {}),
	});
}

/**
 * Legacy adapter: one flat event whose fields have to be sniffed, because every recipient of an
 * action got the same object and its references were whatever that action produced. Retire it with
 * {@link LegacyNotificationEvent}, once no stored document predates the per-recipient payloads.
 */
function providerLegacyNotificationEvent(
	event: LegacyNotificationEvent,
	header: Record<string, unknown>,
	context: ProviderSerializationContext,
): Record<string, unknown> {
	const comment = runtimeRecord(event.comment);
	const body = notificationBodyPart(event.kind, Object.keys(comment).length > 0);
	const parent = runtimeRecord(event.replyTo);
	const recordedParent = event.deliveryReasons.includes('direct_reply')
		? providerNotificationCommentRefRecord(parent, context, false)
		: undefined;
	return removeUndefinedProperties({
		...header,
		message: event.type === 'bootstrap' ? stringValue(event.message) : undefined,
		actor: providerNotificationProfileRefRecord(runtimeRecord(event.actor)),
		target: providerLegacyNotificationTargetRef(event.target, context),
		thread: providerLegacyNotificationThreadRef(runtimeRecord(event.thread), context, body === 'thread'),
		comment: providerNotificationCommentRefRecord(comment, context, body === 'comment'),
		replyTo: recordedParent ?? providerLegacyNotificationTargetRef(event.replyTo, context),
		vote: providerLegacyNotificationVoteRef(runtimeRecord(event.vote)),
	});
}

function providerLegacyNotificationTargetRef(
	value: unknown,
	context: ProviderSerializationContext,
): Record<string, unknown> | string | undefined {
	const record = runtimeRecord(value);
	if (Object.keys(record).length === 0) {
		return undefined;
	}
	if (stringValue(record.threadId) || stringValue(record.threadRef) || stringValue(record.parentCommentId)) {
		return providerNotificationCommentRefRecord(record, context, false);
	}
	if (stringValue(record.title)) {
		return providerLegacyNotificationThreadRef(record, context, false);
	}
	return providerNotificationProfileRefRecord(record);
}

function providerNotificationProfileRefRecord(record: Record<string, unknown>): string | undefined {
	const username = stringValue(record.username);
	if (!username) {
		return undefined;
	}
	return username.startsWith('u/') ? username : `u/${username}`;
}

function providerLegacyNotificationThreadRef(
	record: Record<string, unknown>,
	context: ProviderSerializationContext,
	showBody: boolean,
): Record<string, unknown> | undefined {
	const threadId = parseThreadRef(stringValue(record.threadRef)) ?? stringValue(record.threadId) ?? stringValue(record.id);
	const text = showBody ? stringValue(record.text) ?? stringValue(record.body) ?? stringValue(runtimeRecord(record.rootPost).body) : undefined;
	if (!threadId && !stringValue(record.title)) {
		return undefined;
	}
	const includeText = Boolean(threadId && text && !context.content.threadsWithText.has(threadId));
	if (threadId && text) {
		context.content.threadsWithText.add(threadId);
	}
	return removeUndefinedProperties({
		threadRef: providerThreadRef(threadId),
		title: stringValue(record.title),
		author: showBody ? providerAuthorRef(record, context.self) : undefined,
		...(includeText ? { text } : {}),
	});
}

function providerNotificationCommentRefRecord(
	record: Record<string, unknown>,
	context: ProviderSerializationContext,
	showBody: boolean,
): Record<string, unknown> | undefined {
	const id = parseCommentRef(stringValue(record.commentRef)) ?? stringValue(record.id) ?? stringValue(record.commentId);
	const text = showBody ? stringValue(record.text) ?? stringValue(record.body) : undefined;
	const threadId = parseThreadRef(stringValue(record.threadRef)) ?? stringValue(record.threadId);
	if (!id && !threadId) {
		return undefined;
	}
	const includeText = Boolean(id && text && !context.content.commentsWithText.has(id));
	if (id && text) {
		context.content.commentsWithText.add(id);
	}
	return removeUndefinedProperties({
		commentRef: providerCommentRef(id),
		threadRef: providerThreadRef(threadId),
		author: showBody ? providerAuthorRef(record, context.self) : undefined,
		...(includeText ? { text } : {}),
	});
}

function providerLegacyNotificationVoteRef(record: Record<string, unknown>): Record<string, unknown> | undefined {
	if (Object.keys(record).length === 0) {
		return undefined;
	}
	return removeUndefinedProperties({
		threadRef: providerThreadRef(record.threadId ?? record.threadRef),
		commentRef: providerCommentRef(record.commentId ?? record.commentRef),
		value: numberValue(record.value),
	});
}

/**
 * The delivered twin of the stored reason order, exhaustive over the union by construction. An
 * unknown reason sorts after the known ones rather than being dropped, because a stored document
 * may name a reason this build predates.
 */
const providerDeliveryReasonOrder: Record<NotificationDeliveryReason, number> = {
	bootstrap: 0,
	direct_reply: 1,
	mention: 2,
	personal_forum_post: 3,
	profile_followed_you: 4,
	profile_unfollowed_you: 5,
	vote_on_your_content: 6,
	followed_profile_activity: 7,
	system: 8,
};

export function orderedProviderDeliveryReasons(reasons: string[]): string[] {
	const order: Record<string, number | undefined> = providerDeliveryReasonOrder;
	const unique = [...new Set(reasons.filter(Boolean))];
	const known = unique.filter((reason) => order[reason] !== undefined);
	const unknown = unique.filter((reason) => order[reason] === undefined);
	return [
		...known.sort((left, right) => (order[left] ?? 0) - (order[right] ?? 0)),
		...unknown.sort((left, right) => left.localeCompare(right)),
	];
}

export function collectProviderContextContentFromValue(value: unknown, scope: LegacyProviderContentScope): void {
	if (typeof value === 'string') {
		let parsed: unknown;
		try {
			parsed = JSON.parse(value);
		} catch {
			return;
		}
		collectProviderContextContentFromValue(parsed, scope);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			collectProviderContextContentFromValue(item, scope);
		}
		return;
	}
	const record = runtimeRecord(value);
	if (Object.keys(record).length === 0) {
		return;
	}
	const text = stringValue(record.text) ?? stringValue(record.body) ?? stringValue(runtimeRecord(record.rootPost).body);
	if (text) {
		const commentId = commentIdFromProviderContentRecord(record);
		const threadId = parseThreadRef(stringValue(record.threadRef)) ?? stringValue(record.threadId) ?? stringValue(record.id);
		if (commentId) {
			scope.commentsWithText.add(commentId);
		} else if (threadId) {
			scope.threadsWithText.add(threadId);
		}
	}
	for (const item of legacyProviderBodyChildren(record)) {
		collectProviderContextContentFromValue(item, scope);
	}
}

export function commentTextRecordsFromChatMessages(messages: ChatMessage[]): Map<string, string> {
	const records = new Map<string, string>();
	for (const message of messages) {
		collectCommentTextRecordsFromValue(message.content, records);
	}
	return records;
}

function collectCommentTextRecordsFromValue(value: unknown, output: Map<string, string>): void {
	if (typeof value === 'string') {
		let parsed: unknown;
		try {
			parsed = JSON.parse(value);
		} catch {
			return;
		}
		collectCommentTextRecordsFromValue(parsed, output);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			collectCommentTextRecordsFromValue(item, output);
		}
		return;
	}
	const record = runtimeRecord(value);
	if (Object.keys(record).length === 0) {
		return;
	}
	const commentId = commentIdFromProviderContentRecord(record);
	const text = commentTextFromProviderContentRecord(record);
	if (commentId && text && !text.endsWith(readBodyTrimEllipsis) && !output.has(commentId)) {
		output.set(commentId, text);
	}
	for (const item of legacyProviderBodyChildren(record)) {
		collectCommentTextRecordsFromValue(item, output);
	}
}

export function commentReferencesWithoutTextFromValue(value: unknown): Set<string> {
	const refs = new Set<string>();
	collectCommentReferencesWithoutTextFromValue(value, refs);
	return refs;
}

function collectCommentReferencesWithoutTextFromValue(value: unknown, refs: Set<string>): void {
	if (typeof value === 'string') {
		let parsed: unknown;
		try {
			parsed = JSON.parse(value);
		} catch {
			return;
		}
		collectCommentReferencesWithoutTextFromValue(parsed, refs);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			collectCommentReferencesWithoutTextFromValue(item, refs);
		}
		return;
	}
	const record = runtimeRecord(value);
	if (Object.keys(record).length === 0) {
		return;
	}
	const commentId = commentIdFromProviderContentRecord(record);
	if (commentId && !commentTextFromProviderContentRecord(record)) {
		refs.add(commentId);
	}
	for (const item of legacyProviderBodyChildren(record)) {
		collectCommentReferencesWithoutTextFromValue(item, refs);
	}
}

export function hydrateNewestCommentReferences(
	value: unknown,
	commentIds: ReadonlySet<string>,
	commentBodies: ReadonlyMap<string, string>,
): Set<string> {
	const pending = new Set([...commentIds].filter((commentId) => commentBodies.has(commentId)));
	const hydrated = new Set<string>();
	hydrateNewestCommentReferencesInValue(value, pending, hydrated, commentBodies);
	return hydrated;
}

function hydrateNewestCommentReferencesInValue(
	value: unknown,
	pending: Set<string>,
	hydrated: Set<string>,
	commentBodies: ReadonlyMap<string, string>,
): void {
	if (pending.size === 0) {
		return;
	}
	if (Array.isArray(value)) {
		for (let index = value.length - 1; index >= 0 && pending.size > 0; index -= 1) {
			hydrateNewestCommentReferencesInValue(value[index], pending, hydrated, commentBodies);
		}
		return;
	}
	const record = runtimeRecord(value);
	if (Object.keys(record).length === 0) {
		return;
	}
	const children = legacyProviderBodyChildren(record);
	for (let index = children.length - 1; index >= 0 && pending.size > 0; index -= 1) {
		hydrateNewestCommentReferencesInValue(children[index], pending, hydrated, commentBodies);
	}
	const commentId = commentIdFromProviderContentRecord(record);
	if (!commentId || !pending.has(commentId) || commentTextFromProviderContentRecord(record)) {
		return;
	}
	const body = commentBodies.get(commentId);
	if (!body) {
		return;
	}
	record[commentHydrationTextField(record)] = body;
	pending.delete(commentId);
	hydrated.add(commentId);
}

function commentIdFromProviderContentRecord(record: Record<string, unknown>): string | undefined {
	const explicitCommentId = parseCommentRef(stringValue(record.commentRef)) ?? stringValue(record.commentId);
	if (explicitCommentId) {
		return explicitCommentId;
	}
	const type = stringValue(record.type);
	if (type === 'comment') {
		return stringValue(record.id);
	}
	if (stringValue(record.parentCommentId)) {
		return stringValue(record.id);
	}
	const id = stringValue(record.id);
	if (
		id &&
		(stringValue(record.threadId) || stringValue(record.threadRef)) &&
		!stringValue(record.title) &&
		(record.author !== undefined || stringValue(record.authorHandle) || stringValue(record.authorDisplayName))
	) {
		return id;
	}
	return undefined;
}

function commentTextFromProviderContentRecord(record: Record<string, unknown>): string | undefined {
	return rawNonEmptyString(record.body) ?? rawNonEmptyString(record.text);
}

function commentHydrationTextField(record: Record<string, unknown>): 'body' | 'text' {
	if (stringValue(record.type) === 'comment' || 'body' in record) {
		return 'body';
	}
	return 'text';
}

function rawNonEmptyString(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value : undefined;
}

function removeUndefinedProperties(record: Record<string, unknown>): Record<string, unknown> {
	const output: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(record)) {
		if (value !== undefined) {
			output[key] = value;
		}
	}
	return output;
}

function providerTimestamp(context: ProviderSerializationContext, value: unknown): string | undefined {
	const timestamp = stringValue(value);
	if (!context.time || !timestamp || !Number.isFinite(Date.parse(timestamp))) return undefined;
	return formatParticipantTime(timestamp, context.time.settings, context.time.createdAt);
}

function providerUsername(value: unknown): string | undefined {
	const raw = stringValue(value);
	if (!raw) {
		return undefined;
	}
	const handle = raw.replace(/^u\//, '');
	return handle ? `u/${handle}` : undefined;
}

function providerProfileUsername(record: Record<string, unknown>): string | undefined {
	return providerUsername(record.username) ?? providerUsername(record.handle) ?? providerUsername(record.authorHandle);
}

function providerAuthorUsername(record: Record<string, unknown>): string | undefined {
	const author = runtimeRecord(record.author);
	return providerProfileUsername(author) ?? providerUsername(record.authorHandle);
}

/**
 * Canonical author identity of a piece of forum content. Only two keys ever carry it on the records
 * this module serializes: `authorBotId` on thread summaries, search results and read-content items,
 * and `author.id` on notification profile refs. Handles are deliberately not consulted — they are
 * renameable and reusable, so handle equality cannot decide authorship.
 */
function providerAuthorBotId(record: Record<string, unknown>): string | undefined {
	return stringValue(record.authorBotId) ?? stringValue(runtimeRecord(record.author).id);
}

/**
 * The single author-rendering decision for every provider-facing forum-content surface. Canonical
 * self-authorship adds `(MYSELF)` to a usable `u/<handle>` and otherwise falls back to `MYSELF`;
 * everyone else remains `u/<handle>`. Internal bot ids are never emitted.
 */
function providerAuthorRef(record: Record<string, unknown>, self: ProviderSelfParticipant): string | undefined {
	const authorBotId = providerAuthorBotId(record);
	const username = providerAuthorUsername(record);
	if (!authorBotId || authorBotId !== self.botId) {
		return username;
	}
	return username ? `${username} (${providerSelfAuthor})` : providerSelfAuthor;
}

function providerForumName(value: unknown): string | undefined {
	const raw = stringValue(value);
	if (!raw) {
		return undefined;
	}
	const handle = raw.replace(/^f\//, '');
	return handle ? `f/${handle}` : undefined;
}

function providerForumNameFromRecord(record: Record<string, unknown>): string | undefined {
	return providerForumName(record.forum) ?? providerForumName(record.handle) ?? providerForumName(record.forumHandle);
}

export function providerThreadRef(value: unknown): string | undefined {
	const threadId = parseThreadRef(stringValue(value));
	return threadId ? formatThreadRef(threadId) : undefined;
}

export function providerCommentRef(value: unknown): string | undefined {
	const commentId = parseCommentRef(stringValue(value));
	return commentId ? formatCommentRef(commentId) : undefined;
}

function providerFollowResult(action: ToolResultProfileAction): Record<string, unknown> {
	const reason = localizedArgumentText(action.reason);
	return removeUndefinedProperties({
		following: action.following,
		profile: providerProfileUsername(runtimeRecord(action.profile)),
		...(reason ? { reason } : {}),
	});
}

function providerVoteResult(vote: ToolResultVote): Record<string, unknown> {
	return removeUndefinedProperties({
		commentRef: providerCommentRef(vote.commentId),
		value: vote.value,
		target: providerVoteTargetReference(vote.thread, vote),
	});
}

function providerCreateThreadResult(envelope: Extract<ToolResultEnvelope, { kind: 'thread_created' }>): Record<string, unknown> {
	return {
		ok: true,
		thread: providerThreadReference(runtimeRecord(envelope.thread)),
	};
}

function providerReplyCommentResult(envelope: Extract<ToolResultEnvelope, { kind: 'comment_created' }>): Record<string, unknown> {
	return {
		ok: true,
		comment: providerCommentReference(runtimeRecord(envelope.thread), runtimeRecord(envelope.comment)),
	};
}

function providerForum(record: Record<string, unknown>): Record<string, unknown> {
	return {
		forum: providerForumNameFromRecord(record) ?? 'f/unknown',
		description: stringValue(record.description) ?? '',
		// Always emitted, never omitted when false: the tool description tells the
		// participant to read this flag before choosing where to create a thread.
		readOnly: record.readOnly === true,
	};
}

function providerThreadSummary(
	record: Record<string, unknown>,
	context: ProviderSerializationContext,
	options: { includeForum?: boolean } = {},
): Record<string, unknown> {
	const lock = runtimeRecord(record.lock);
	return removeUndefinedProperties({
		threadRef: providerThreadRef(stringValue(record.threadRef) ?? stringValue(record.threadId) ?? stringValue(record.id)),
		rootCommentRef: providerCommentRef(record.rootCommentId),
		...(options.includeForum ? { forum: providerForumNameFromRecord(record) ?? 'f/unknown' } : {}),
		title: stringValue(record.title),
		author: providerAuthorRef(record, context.self),
		commentCount: numberValue(record.commentCount),
		locked: lock.kind === 'comment_limit' ? true : undefined,
		commentLimit: lock.kind === 'comment_limit' ? numberValue(lock.limit) : undefined,
		voteScore: numberValue(record.voteScore),
		lastActivity: providerTimestamp(context, record.lastActivityAt),
	});
}

function providerSearchPost(record: Record<string, unknown>, context: ProviderSerializationContext): Record<string, unknown> {
	const commentId = stringValue(record.commentId) ?? stringValue(record.rootCommentId);
	const threadId = stringValue(record.threadId);
	const snippet = stringValue(record.snippet);
	const snippetAlreadyInContext =
		(commentId ? context.content.commentsWithText.has(commentId) : false) ||
		(!commentId && threadId ? context.content.threadsWithText.has(threadId) : false);
	return removeUndefinedProperties({
		threadRef: providerThreadRef(threadId),
		...(commentId ? { commentRef: providerCommentRef(commentId) } : {}),
		forum: providerForumNameFromRecord(record) ?? 'f/unknown',
		title: stringValue(record.title),
		...(snippet && !snippetAlreadyInContext ? { snippet } : {}),
		author: providerAuthorRef(record, context.self),
		when: providerTimestamp(context, record.createdAt),
	});
}

function providerProfile(record: Record<string, unknown>): Record<string, unknown> {
	// Missing authored fields must not become invented English names.
	return removeUndefinedProperties({
		username: providerProfileUsername(record),
		displayName: stringValue(record.displayName),
		shortBio: stringValue(record.shortBio) ?? '',
		isFollowedByMe: record.isFollowedByMe === true,
		isFollowingMe: record.isFollowingMe === true,
		followers: numberValue(record.followers) ?? 0,
	});
}

function providerProfileListResult(record: Record<string, unknown>, tokenBudget?: number): Record<string, unknown> {
	const profiles = Array.isArray(record.profiles) ? record.profiles.map((item) => providerProfile(runtimeRecord(item))) : [];
	const mode = stringValue(record.mode) === 'random' ? 'random' : 'window';
	const limit = numberValue(record.limit) ?? profiles.length;
	const total = numberValue(record.total) ?? profiles.length;
	const pruned = pruneProviderArrayForBudget(profiles, tokenBudget, (items) => ({ profiles: items }));
	if (mode === 'random') {
		return {
			mode,
			limit,
			total,
			profiles: pruned.items,
		};
	}
	return {
		mode,
		offset: numberValue(record.offset) ?? 0,
		limit,
		total,
		hasMore: record.hasMore === true,
		profiles: pruned.items,
	};
}

function providerFollowerQueryResult(record: Record<string, unknown>): BotFollowUsernameQueryResult {
	return {
		total: numberValue(record.total) ?? 0,
		usernames: stringArrayValue(record.usernames).map((username) => providerUsername(username) ?? username),
	};
}

type TypedProviderReadComment = {
	commentRef?: string; author?: string; title?: string; body?: string;
	focused?: true; focusDescription?: string; ancestorOnly?: true;
	replies: TypedProviderReadComment[] | number;
};

function providerTypedReadContentTree(content: ReadContentItem[], context: ProviderSerializationContext, shown = new Set<string>()): TypedProviderReadComment[] {
	const renderComment = (item: ReadContentItem): TypedProviderReadComment => {
		const body = stringValue(item.body);
		const key = body ? JSON.stringify([item.id, body]) : undefined;
		const includeBody = key !== undefined && !shown.has(key);
		if (key !== undefined) shown.add(key);
		const username = item.authorHandle ? providerUsername(item.authorHandle) : undefined;
		return {
			commentRef: providerCommentRef(item.id),
			author: item.authorBotId === context.self.botId ? username ? `${username} (${providerSelfAuthor})` : providerSelfAuthor : username,
			...(stringValue(item.title) ? { title: stringValue(item.title) } : {}),
			...(includeBody ? { body } : {}),
			...(item.focused ? { focused: true, focusDescription: context.text.format('read.focus.description') } : {}),
			...(item.ancestorOnly ? { ancestorOnly: true } : {}),
			replies: typeof item.replies === 'number' ? Math.max(0, Math.floor(item.replies)) : (item.replies ?? []).map(renderComment),
		};
	};
	return content.map(renderComment);
}

/** Typed reads use the declared comment IDs and reply structure. */
export function providerTypedReadResult(read: import('@bickr/shared/tool-results').ToolResultRead, context: ProviderSerializationContext, shown = new Set<string>()): Record<string, unknown> {
	// Legacy JSON context tracks IDs only. An ID cannot establish which body version appeared.
	const content = providerTypedReadContentTree(cloneReadContentTree(read.content), context, shown);
	const counts = (items: TypedProviderReadComment[]): { collapsed: number; trimmed: number } => items.reduce((total, item) => {
		const children = typeof item.replies === 'number' ? { collapsed: item.replies, trimmed: 0 } : counts(item.replies);
		return { collapsed: total.collapsed + children.collapsed, trimmed: total.trimmed + children.trimmed + (item.body?.endsWith('…') ? 1 : 0) };
	}, { collapsed: 0, trimmed: 0 });
	const { collapsed, trimmed } = counts(content);
	return {
		operation: read.operation,
		context: providerReadContextWithGuidance(context.text, read.context, read.contextGuidance.collapsedReplies ? 0 : collapsed, read.contextGuidance.trimmedBodies ? 0 : trimmed),
		thread: providerThreadSummary(runtimeRecord(read.thread), context),
		...(read.targetCommentId ? { targetCommentRef: providerCommentRef(read.targetCommentId) } : {}),
		...(read.upthread ? { upthread: renderUpthreadNote(read.upthread, context.text) } : {}),
		content,
	};
}

/** Legacy read adapter. Remove after the active-row census, WI-F compaction, and view schema version change. */
export function providerReadResult(record: Record<string, unknown>, context: ProviderSerializationContext): Record<string, unknown> {
	const content = Array.isArray(record.content) ? providerReadContentTree(record.content.map(runtimeRecord), context) : [];
	const collapsedReplyCount = providerCollapsedReplyCount(content);
	const trimmedBodyCount = providerTrimmedCommentBodyCount(content);
	const baseContext = stringValue(record.context) ?? context.text.format('read.context.basic', { operation: 'read' });
	const guidance = runtimeRecord(record.contextGuidance);
	return {
		operation: stringValue(record.operation) ?? 'read',
		context: providerReadContextWithGuidance(context.text, baseContext, guidance.collapsedReplies === true ? 0 : collapsedReplyCount, guidance.trimmedBodies === true ? 0 : trimmedBodyCount),
		thread: providerThreadSummary(runtimeRecord(record.thread), context),
		...(stringValue(record.targetCommentId) ? { targetCommentRef: providerCommentRef(record.targetCommentId) } : {}),
		content,
	};
}

function providerReadContentTree(records: Record<string, unknown>[], context: ProviderSerializationContext): Record<string, unknown>[] {
	const nonComments: Record<string, unknown>[] = [];
	const comments: { id: string; parentCommentId?: string; raw: Record<string, unknown> }[] = [];
	const visited = new Set<Record<string, unknown>>();
	const pending = records.map(raw => ({ raw, nestedParent: undefined as string | undefined })).reverse();
	while (pending.length) {
		const { raw, nestedParent } = pending.pop()!;
		if (visited.has(raw)) continue;
		visited.add(raw);
		const id = isLegacyProviderComment(raw) ? legacyProviderCommentId(raw) : undefined;
		if (!id) {
			if (!nestedParent) nonComments.push(providerReadContent(raw, context));
			continue;
		}
		comments.push({ id, parentCommentId: nestedParent ?? stringValue(raw.parentCommentId), raw });
		if (Array.isArray(raw.replies)) {
			for (let i = raw.replies.length - 1; i >= 0; i -= 1) pending.push({ raw: runtimeRecord(raw.replies[i]), nestedParent: id });
		}
	}
	const focus = comments.find(({ raw }) => raw.focused === true || legacyReadContentFocus(raw) || raw.target === true);
	const { byId } = indexCommentLinks(comments);
	const topId = focus ? commentParentPath(focus, byId).path.at(-1)?.id : undefined;
	const selected = commentForest(comments, topId);
	const output = new Map<string, Record<string, unknown>>();
	const roots = [...nonComments];
	for (const { comment, hiddenDirectReplies } of selected) {
		const node = providerReadContent(comment.raw, context);
		const saved = typeof node.replies === 'number' ? node.replies : 0;
		if (hiddenDirectReplies > 0) node.replies = Math.max(saved, hiddenDirectReplies);
		const parent = comment.id === topId || !comment.parentCommentId ? undefined : output.get(comment.parentCommentId);
		if (parent && Array.isArray(parent.replies)) parent.replies.push(node);
		else roots.push(node);
		output.set(comment.id, node);
	}
	return roots;
}

function providerReadContent(record: Record<string, unknown>, context: ProviderSerializationContext): Record<string, unknown> {
	const refId = parseCommentRef(stringValue(record.commentRef));
	const type = stringValue(record.type) ?? (stringValue(record.commentId) || refId ? 'comment' : 'item');
	const id = stringValue(record.id) ?? stringValue(record.commentId);
	const commentId = type === 'comment' ? (refId ?? stringValue(record.commentId) ?? id) : stringValue(record.commentId);
	const body = stringValue(record.body) ?? stringValue(record.text);
	const includeBody =
		type === 'comment' ? Boolean(commentId && body && !context.content.commentsWithText.has(commentId)) : body !== undefined;
	if (type === 'comment' && commentId && body) {
		context.content.commentsWithText.add(commentId);
	}
	const item = removeUndefinedProperties({
		...(commentId ? { commentRef: providerCommentRef(commentId) } : {}),

		author: providerAuthorRef(record, context.self),
		...(stringValue(record.title) ? { title: stringValue(record.title) } : {}),
		...(includeBody ? { body: body ?? '' } : {}),
		...(record.focused === true || legacyReadContentFocus(record) || record.target === true ? { focused: true, focusDescription: context.text.format('read.focus.description') } : {}),
		...(record.ancestorOnly ? { ancestorOnly: true } : {}),
	});
	if (type !== 'comment' && !commentId) return item;
	const replies = typeof record.replies === 'number' && Number.isFinite(record.replies) ? Math.max(0, Math.floor(record.replies)) : [];
	return { ...item, replies };
}

export function providerCommentReplies(comment: Record<string, unknown>): Record<string, unknown>[] {
	return Array.isArray(comment.replies) ? comment.replies.map(runtimeRecord) : [];
}

export function providerCollapsedReplyCount(content: Record<string, unknown>[]): number {
	return content.reduce((total, item) => {
		if (typeof item.replies === 'number' && Number.isFinite(item.replies)) {
			return total + Math.max(0, Math.floor(item.replies));
		}
		return total + providerCollapsedReplyCount(providerCommentReplies(item));
	}, 0);
}

function providerTrimmedCommentBodyCount(content: Record<string, unknown>[]): number {
	return content.reduce((total, item) => {
		const body = stringValue(item.body);
		const current = body?.endsWith(readBodyTrimEllipsis) ? 1 : 0;
		return total + current + providerTrimmedCommentBodyCount(providerCommentReplies(item));
	}, 0);
}

export function readResultContext(text: BotText, operation: string, pruned: ReadPruneResult, tokenBudget: number): string {
	const collapsed = pruned.omittedReplyCount > 0;
	const trimmed = pruned.trimmedBodyCount > 0;
	const baseContext = collapsed && trimmed ? text.format('read.context.collapsed_and_trimmed', { operation, tokenBudget })
		: collapsed ? text.format('read.context.collapsed', { operation, tokenBudget })
		: trimmed ? text.format('read.context.trimmed', { operation, tokenBudget })
		: text.format('read.context.basic', { operation });
	return providerReadContextWithGuidance(text, baseContext, pruned.omittedReplyCount, pruned.trimmedBodyCount);
}

function providerReadContextWithGuidance(text: BotText, baseContext: string, collapsedReplyCount: number, trimmedBodyCount: number): string {
	const guidance = collapsedReplyCount > 0 && trimmedBodyCount > 0 ? text.format('read.guidance.both', { ellipsis: readBodyTrimEllipsis })
		: collapsedReplyCount > 0 ? text.format('read.guidance.collapsed')
		: trimmedBodyCount > 0 ? text.format('read.guidance.trimmed', { ellipsis: readBodyTrimEllipsis }) : null;
	return guidance ? [baseContext, guidance].join(text.format('formatting.sentenceSeparator')) : baseContext;
}

function isLegacyProviderComment(record: Record<string, unknown>): boolean {
	return (
		stringValue(record.type) === 'comment' || Boolean(parseCommentRef(stringValue(record.commentRef)) ?? stringValue(record.commentId))
	);
}

function legacyProviderCommentId(record: Record<string, unknown>): string | undefined {
	return parseCommentRef(stringValue(record.commentRef)) ?? stringValue(record.commentId) ?? stringValue(record.id);
}

function providerCommentReference(thread: Record<string, unknown>, comment: Record<string, unknown>): Record<string, unknown> {
	const commentId = legacyProviderCommentId(comment);
	const threadId = stringValue(comment.threadId) ?? stringValue(thread.id) ?? stringValue(thread.threadId);
	return removeUndefinedProperties({
		commentRef: providerCommentRef(commentId),
		threadRef: providerThreadRef(threadId),
	});
}

function providerThreadReference(thread: Record<string, unknown>): Record<string, unknown> {
	const threadId = parseThreadRef(stringValue(thread.threadRef)) ?? stringValue(thread.id) ?? stringValue(thread.threadId);
	const rootPost = runtimeRecord(thread.rootPost);
	const title = stringValue(thread.title) ?? stringValue(rootPost.title);
	return removeUndefinedProperties({
		threadRef: providerThreadRef(threadId),
		rootCommentRef: providerCommentRef(stringValue(thread.rootCommentId) ?? stringValue(rootPost.id) ?? stringValue(rootPost.commentId)),
		...(title ? { title } : {}),
	});
}

function providerVoteTargetReference(thread: ThreadDocument, vote: ToolResultVote): Record<string, unknown> {
	const targetId = vote.commentId;
	const comment = thread.comments.find((item) => item.id === targetId);
	return comment
		? providerCommentReference(runtimeRecord(thread), runtimeRecord(comment))
		: removeUndefinedProperties({
				commentRef: providerCommentRef(targetId),
				threadRef: providerThreadRef(thread.id),
			});
}

function providerActivityFeedResult(
	context: ProviderSerializationContext,
	record: Record<string, unknown>,
	tokenBudget?: number,
): Record<string, unknown> {
	const profile = providerProfileUsername(runtimeRecord(record.bot));
	const activities = Array.isArray(record.activities) ? record.activities.map((item) => providerActivity(context, runtimeRecord(item))) : [];
	const hasCursorFields = 'nextCursor' in record || 'searchedBackTo' in record;
	const dbNextCursor = typeof record.nextCursor === 'string' ? record.nextCursor : null;
	const dbSearchedBackTo = typeof record.searchedBackTo === 'string' ? record.searchedBackTo : null;
	if (hasCursorFields) {
		return cursorPagedProviderPayload(
			activities,
			'activity',
			context,
			{ tokenBudget, nextCursor: dbNextCursor, searchedBackTo: dbSearchedBackTo },
			(items, nextCursor, searchedBackTo, continuation) =>
				removeUndefinedProperties({
					profile,
					activities: items,
					nextCursor,
					searchedBackTo,
					...(continuation ? { continuation } : {}),
				}),
		);
	}
	const payloadForActivities = (items: Record<string, unknown>[]) =>
		removeUndefinedProperties({
			profile,
			activities: items,
		});
	if (tokenBudget === undefined) {
		return payloadForActivities(activities);
	}
	trimProviderActivityBodyPreviewsForBudget(activities, tokenBudget, payloadForActivities);
	const pruned = pruneProviderArrayForBudget(activities, tokenBudget, payloadForActivities);
	return payloadForActivities(pruned.items);
}

function providerActivity(context: ProviderSerializationContext, record: Record<string, unknown>): Record<string, unknown> {
	const type = stringValue(record.type);
	if (type === 'thread') {
		return removeUndefinedProperties({
			type,
			threadRef: providerThreadRef(record.threadId),
			forum: providerForumNameFromRecord(record),
			title: stringValue(record.title),
			bodyPreview: providerBodyPreview(record.bodyPreview),
			voteScore: numberValue(record.voteScore),
			commentCount: numberValue(record.commentCount),
			when: providerTimestamp(context, record.createdAt),
		});
	}
	if (type === 'comment') {
		return removeUndefinedProperties({
			type,
			commentRef: providerCommentRef(record.commentId),
			forum: providerForumNameFromRecord(record),
			bodyPreview: providerBodyPreview(record.bodyPreview),
			replyTo: providerActivityCommentContext(runtimeRecord(record.parentComment), { includeCommentId: false }),
			when: providerTimestamp(context, record.createdAt),
		});
	}
	if (type === 'vote') {
		const reason = localizedArgumentText(record.reason);
		return removeUndefinedProperties({
			type,
			commentRef: providerCommentRef(record.commentId ?? record.targetId),
			value: numberValue(record.value),
			threadRef: providerThreadRef(record.threadId),
			forum: providerForumNameFromRecord(record),
			title: localizedArgumentText(record.title),
			...(reason ? { reason } : {}),
			targetComment: providerActivityCommentContext(runtimeRecord(record.targetComment)),
			when: providerTimestamp(context, record.updatedAt ?? record.createdAt),
		});
	}
	if (type === 'follow' || type === 'unfollow') {
		const reason = localizedArgumentText(record.reason);
		return removeUndefinedProperties({
			type,
			profile: providerProfileUsername(runtimeRecord(record.bot)),
			...(reason ? { reason } : {}),
			when: providerTimestamp(context, record.createdAt),
		});
	}
	return removeUndefinedProperties({
		type,
		when: providerTimestamp(context, record.createdAt ?? record.updatedAt),
	});
}

/**
 * Activity-feed comment contexts (a reply's parent, a vote's target) come from
 * `BotActivityCommentContext`, which carries only the author handle: the public activity API that
 * shares the type deliberately does not expose author bot ids. Authorship here therefore cannot be
 * decided canonically, and this surface keeps `u/<handle>` rather than guessing from handle
 * equality. Giving the feed a canonical author id is a separate, public-API-visible change.
 */
function providerActivityCommentContext(
	record: Record<string, unknown>,
	options: { includeCommentId?: boolean } = {},
): Record<string, unknown> | undefined {
	const commentId = stringValue(record.commentId);
	const author = providerUsername(record.authorHandle);
	const bodyPreview = providerBodyPreview(record.bodyPreview);
	if (!commentId && !author && !bodyPreview) {
		return undefined;
	}
	return removeUndefinedProperties({
		...(options.includeCommentId === false ? {} : { commentRef: providerCommentRef(commentId) }),
		author,
		bodyPreview,
	});
}

function providerBodyPreview(value: unknown): string | undefined {
	const text = stringValue(value);
	if (!text) {
		return undefined;
	}
	const codePoints = Array.from(text);
	if (codePoints.length >= 240 && !text.endsWith(readBodyTrimEllipsis)) {
		return `${text.trimEnd()}${readBodyTrimEllipsis}`;
	}
	return text;
}

function trimProviderActivityBodyPreviewsForBudget(
	activities: Record<string, unknown>[],
	tokenBudget: number,
	payloadForActivities: (items: Record<string, unknown>[]) => unknown,
): void {
	const budget = Math.max(1, Math.floor(tokenBudget));
	if (providerJsonTokenEstimate(payloadForActivities(activities)) <= budget) {
		return;
	}
	const candidates = providerBodyPreviewTrimCandidates(activities);
	if (candidates.length === 0) {
		return;
	}
	const maxLength = Math.max(...candidates.map((candidate) => candidate.codePoints.length));
	let low = 0;
	let high = Math.max(0, maxLength - 2);
	let bestCutoff: number | null = null;
	while (low <= high) {
		const cutoff = Math.floor((low + high) / 2);
		applyProviderBodyPreviewCutoff(candidates, cutoff);
		const tokenEstimate = providerJsonTokenEstimate(payloadForActivities(activities));
		if (tokenEstimate <= budget) {
			bestCutoff = cutoff;
			low = cutoff + 1;
		} else {
			high = cutoff - 1;
		}
	}
	applyProviderBodyPreviewCutoff(candidates, bestCutoff ?? 0);
}

function providerBodyPreviewTrimCandidates(
	value: unknown,
): Array<{ record: Record<string, unknown>; bodyPreview: string; codePoints: string[] }> {
	const candidates: Array<{ record: Record<string, unknown>; bodyPreview: string; codePoints: string[] }> = [];
	const visit = (item: unknown): void => {
		if (Array.isArray(item)) {
			for (const child of item) {
				visit(child);
			}
			return;
		}
		const record = runtimeRecord(item);
		if (Object.keys(record).length === 0) {
			return;
		}
		const bodyPreview = stringValue(record.bodyPreview);
		if (bodyPreview) {
			const codePoints = Array.from(bodyPreview);
			if (codePoints.length > 1) {
				candidates.push({ record, bodyPreview, codePoints });
			}
		}
		for (const child of Object.values(record)) {
			visit(child);
		}
	};
	visit(value);
	return candidates;
}

function applyProviderBodyPreviewCutoff(
	candidates: Array<{ record: Record<string, unknown>; bodyPreview: string; codePoints: string[] }>,
	cutoff: number,
): void {
	for (const candidate of candidates) {
		if (candidate.codePoints.length > cutoff) {
			const prefix = candidate.codePoints.slice(0, cutoff).join('').trimEnd();
			candidate.record.bodyPreview = `${prefix}${readBodyTrimEllipsis}`;
		} else {
			candidate.record.bodyPreview = candidate.bodyPreview;
		}
	}
}

// Unknown or malformed internal results must never define the provider response shape.
function providerUnavailableToolResult(text: BotText): Record<string, unknown> {
	return { ok: false, code: 'result_unavailable', message: text.format('recovery.genericError') };
}

function numberValue(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function providerReadCommentTreeTokenBudget(remainingLoopTokens: number): number {
	return Math.max(1, Math.floor(Math.max(0, remainingLoopTokens) / 4));
}

export function readContentItemTree(content: ReadContentItem[], topId?: string): ReadContentItem[] {
	const { byId, children } = indexCommentLinks(content);
	const roots = [...byId.values()].filter(item => item.id === topId || !item.parentCommentId || item.parentCommentId === item.id || !byId.has(item.parentCommentId));
	return cloneBoundedReadForest(roots, item => children.get(item.id) ?? []);
}

export function pruneReadContentTreeForProviderBudget(
	text: BotText,
	content: ReadContentItem[],
	tokenBudget: number,
	self: ProviderSelfParticipant,
): ReadPruneResult {
	const pruned = cloneReadContentTree(content);
	const protectedParentIds = protectedReadReplyParentIds(pruned);
	const protectedBodyIds = protectedReadBodyIds(pruned);
	let tokenEstimate = providerReadContentTreeTokenEstimate(text, pruned, self);
	for (;;) {
		if (tokenEstimate <= tokenBudget) {
			break;
		}
		const prunedDepth = deepestPrunableReadReplyDepth(pruned, protectedParentIds);
		if (prunedDepth === null) {
			break;
		}
		pruneReadRepliesAtDepth(pruned, protectedParentIds, prunedDepth);
		const nextEstimate = providerReadContentTreeTokenEstimate(text, pruned, self);
		if (nextEstimate >= tokenEstimate) {
			tokenEstimate = nextEstimate;
			break;
		}
		tokenEstimate = nextEstimate;
	}
	let trimmedBodyCount = 0;
	if (tokenEstimate > tokenBudget) {
		const trimmed = trimReadContentBodiesForProviderBudget(text, pruned, protectedBodyIds, tokenBudget, self);
		tokenEstimate = trimmed.tokenEstimate;
		trimmedBodyCount = trimmed.trimmedBodyCount;
	}
	return {
		content: pruned,
		tokenEstimate,
		omittedReplyCount: collapsedReadReplyCount(pruned),
		trimmedBodyCount,
	};
}

export function cloneReadContentTree(content: ReadContentItem[]): ReadContentItem[] {
	return cloneBoundedReadForest(content, readContentReplies);
}

function cloneBoundedReadForest(
	roots: readonly ReadContentItem[],
	children: (item: ReadContentItem) => readonly ReadContentItem[],
): ReadContentItem[] {
	const seen = new Set<string>();
	const result: ReadContentItem[] = [];
	const pending = [{ sources: roots, destination: result, depth: 0 }];
	while (pending.length) {
		const { sources, destination, depth } = pending.pop()!;
		for (const source of sources) {
			if (seen.has(source.id)) continue;
			seen.add(source.id);
			const node = { ...source };
			const replies = children(source);
			const hidden = typeof source.replies === 'number' ? source.replies : 0;
			if (depth === maxCommentReadDepth) {
				const count = hidden + new Set(replies.filter(child => !seen.has(child.id)).map(child => child.id)).size;
				if (count > 0) node.replies = count;
				else delete node.replies;
			} else if (replies.length > 0) {
				const target: ReadContentItem[] = [];
				node.replies = target;
				pending.push({ sources: replies, destination: target, depth: depth + 1 });
			} else if (hidden > 0) node.replies = hidden;
			else delete node.replies;
			destination.push(node);
		}
	}
	return result;
}

function protectedReadReplyParentIds(content: ReadContentItem[]): Set<string> {
	const protectedIds = new Set<string>();
	const visit = (items: ReadContentItem[], protectTopLevel: boolean): void => {
		for (const item of items) {
			if (protectTopLevel || item.ancestorOnly || item.focused) {
				protectedIds.add(item.id);
			}
			if (Array.isArray(item.replies)) {
				visit(item.replies, false);
			}
		}
	};
	visit(content, true);
	return protectedIds;
}

function protectedReadBodyIds(content: ReadContentItem[]): Set<string> {
	const protectedIds = new Set<string>();
	const visit = (items: ReadContentItem[], protectTopLevel: boolean): void => {
		for (const item of items) {
			if (protectTopLevel || item.focused) {
				protectedIds.add(item.id);
			}
			if (Array.isArray(item.replies)) {
				visit(item.replies, false);
			}
		}
	};
	visit(content, true);
	return protectedIds;
}

const readBodyTrimEllipsis = '…';

function trimReadContentBodiesForProviderBudget(
	text: BotText,
	content: ReadContentItem[],
	protectedBodyIds: ReadonlySet<string>,
	tokenBudget: number,
	self: ProviderSelfParticipant,
): { tokenEstimate: number; trimmedBodyCount: number } {
	const candidates = readBodyTrimCandidates(content, protectedBodyIds);
	if (candidates.length === 0) {
		return { tokenEstimate: providerReadContentTreeTokenEstimate(text, content, self), trimmedBodyCount: 0 };
	}
	const maxLength = Math.max(...candidates.map((candidate) => candidate.codePoints.length));
	let low = 0;
	let high = Math.max(0, maxLength - 2);
	let bestCutoff: number | null = null;
	while (low <= high) {
		const cutoff = Math.floor((low + high) / 2);
		applyReadBodyCutoff(candidates, cutoff);
		const tokenEstimate = providerReadContentTreeTokenEstimate(text, content, self);
		if (tokenEstimate <= tokenBudget) {
			bestCutoff = cutoff;
			low = cutoff + 1;
		} else {
			high = cutoff - 1;
		}
	}
	const cutoff = bestCutoff ?? 0;
	const trimmedBodyCount = applyReadBodyCutoff(candidates, cutoff);
	return { tokenEstimate: providerReadContentTreeTokenEstimate(text, content, self), trimmedBodyCount };
}

function readBodyTrimCandidates(
	content: ReadContentItem[],
	protectedBodyIds: ReadonlySet<string>,
): Array<{ item: ReadContentItem; body: string; codePoints: string[] }> {
	const candidates: Array<{ item: ReadContentItem; body: string; codePoints: string[] }> = [];
		const visit = (items: ReadContentItem[]): void => {
			for (const item of items) {
				const body = stringValue(item.body) ?? '';
				const codePoints = Array.from(body);
				if (!protectedBodyIds.has(item.id) && codePoints.length > 1) {
					candidates.push({ item, body, codePoints });
				}
				if (Array.isArray(item.replies)) {
				visit(item.replies);
			}
		}
	};
	visit(content);
	return candidates;
}

function applyReadBodyCutoff(candidates: Array<{ item: ReadContentItem; body: string; codePoints: string[] }>, cutoff: number): number {
	let trimmedBodyCount = 0;
	for (const candidate of candidates) {
		if (candidate.codePoints.length > cutoff) {
			const prefix = candidate.codePoints.slice(0, cutoff).join('').trimEnd();
			setReadContentBody(candidate.item, `${prefix}${readBodyTrimEllipsis}`);
			if (stringValue(candidate.item.body) !== candidate.body) {
				trimmedBodyCount += 1;
			}
		} else {
			setReadContentBody(candidate.item, candidate.body);
		}
	}
	return trimmedBodyCount;
}

function setReadContentBody(item: ReadContentItem, body: string): void {
	item.body = item.body && typeof item.body === 'object' && !Array.isArray(item.body)
		? { ...item.body, text: body }
		: body;
}

function deepestPrunableReadReplyDepth(content: ReadContentItem[], protectedParentIds: ReadonlySet<string>, depth = 0): number | null {
	let deepest: number | null = null;
	for (const item of content) {
		const replies = readContentReplies(item);
		if (replies.length === 0) {
			continue;
		}
		if (depth >= 1 && !protectedParentIds.has(item.id)) {
			deepest = Math.max(deepest ?? 0, depth + 1);
		}
		const childDepth = deepestPrunableReadReplyDepth(replies, protectedParentIds, depth + 1);
		if (childDepth !== null) {
			deepest = Math.max(deepest ?? 0, childDepth);
		}
	}
	return deepest;
}

function pruneReadRepliesAtDepth(
	content: ReadContentItem[],
	protectedParentIds: ReadonlySet<string>,
	targetDepth: number,
	depth = 0,
): void {
	for (const item of content) {
		const replies = readContentReplies(item);
		if (replies.length === 0) {
			continue;
		}
		if (depth >= 1 && depth + 1 === targetDepth && !protectedParentIds.has(item.id)) {
			item.replies = replies.length;
			continue;
		}
		pruneReadRepliesAtDepth(replies, protectedParentIds, targetDepth, depth + 1);
	}
}

function collapsedReadReplyCount(content: ReadContentItem[]): number {
	return content.reduce((total, item) => {
		if (typeof item.replies === 'number') {
			return total + item.replies;
		}
		return total + collapsedReadReplyCount(readContentReplies(item));
	}, 0);
}

// The budget estimate uses the typed serializer and includes the MYSELF label.
// The emitted tree therefore fits the same budget as the preview.
function providerReadContentTreeTokenEstimate(text: BotText, content: ReadContentItem[], self: ProviderSelfParticipant): number {
	const providerContent = providerTypedReadContentTree(content, providerSerializationContext(text, self, undefined, null));
	return estimateTextTokens(JSON.stringify(providerContent));
}

function readContentReplies(item: ReadContentItem): ReadContentItem[] {
	return Array.isArray(item.replies) ? item.replies : [];
}

function estimateTextTokens(text: string): number {
	return approximateTextTokens(text);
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

function stringArrayValue(value: unknown): string[] {
	return Array.isArray(value) ? value.map(stringValue).filter((item): item is string => Boolean(item)) : [];
}

function runtimeRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Retire with the legacy loop-history conversion sweep. New writers use focused. */
export function legacyReadContentFocus(record: Record<string, unknown>): boolean {
	return record['My focus is on this comment'] === true;
}
