import { buildToolResultView, renderToolResultView, resultViewBuildRenderContext, shownReadPosts } from './tool-result-views';
import { scheduleHumanNotificationFanout } from '@bickr/shared/human-notification-fanout';
import { commentParentPath } from '@bickr/shared/comment-path';
import { formatCommentRef, formatThreadRef } from '@bickr/shared/ids';
import { maxCommentReadDepth } from '../constants';
import { readCommentSnapshots } from './read-comment-snapshots';
import { walkReadTree } from './read-tree';
import { resultContentIdentities } from './result-handles';
import type { ResultContextScope } from './result-context-scope';
import { participantTimeSettingsOf } from "@bickr/shared/participant-time-migration";
import { isCommittedBotServiceIssue } from '@bickr/shared/bot-service-issues';
import { isAbortError } from '../provider/sse';
import { TickStoppedError } from '../errors';
import { botServiceIssue } from '@bickr/shared/bot-service-issues';
import { AgentRepositoryError } from '../errors';
import { liveReplyParent, type RuntimeReplyCommand, type RuntimeReplyResult } from '@bickr/shared/runtime-reply';
import { agentIssue } from '../localization/issues';
import type { BotText } from '../localization';
import { boundedCleanup } from './run-liveness';
import type { D1DatabaseLike } from '@bickr/shared/storage';
import { guardRuntimeD1, type RuntimeDataBindings } from './guarded-storage';
import { runtimeErrorCause } from '../errors';
import { decodeKeyCursor, encodeKeyCursor, type KeyCursor } from '@bickr/shared/bounded-search';
import {
	botActivityFeedWithKeys,
	botProfileRelationshipSummaries,
	botPublicProfilesByHandles,
	followBot,
	followedBotIdSet,
	forumByHandle,
	listHotThreads,
	listThreadsWithReadStateAndKeys,
	listWorldPublicProfiles,
	markBotSeenContent,
	seenItemsFromToolResultEnvelope,
	type SeenContentItem,
	queryBotFollowUsernamesByHandle,
	readThread,
	rootCommentForThread,
	searchBots,
	searchThreadsWithKeys,
	unfollowBot,
} from '@bickr/shared/social';
import { forumInWorld, listSharedForums, RepositoryError } from '@bickr/shared/repository';
import { planEnabled } from '@bickr/shared/note-settings';
import { InputError, normalizeHandleText } from '@bickr/shared/validation';
import { legacyStoredToolResultEnvelope } from '@bickr/shared/legacy-tool-result-adapter';
import type {
	ToolActivityFeed,
	ToolResultContentItem,
	ToolResultCommentSection,
	ReadAudit,
	ToolResultEnvelope,
	ToolResultRead,
	ToolResultProfileAction,
	ToolResultVote,
	UpthreadNote,
} from '@bickr/shared/tool-results';
import {
	localizedTextString,
	type BotDocument,
	type BotProfileListResult,
	type BotPublicProfile,
	type BotSearchResult,
	type BotRuntimeEvent,
	type CommentDocument,
	type RequiredLocalizedText,
	type ThreadSearchHit,
	type ThreadDocument,
	type ThreadSummary,
} from '@bickr/shared/model';
import { ToolBatchOutcomeError, type ToolBatchOutcomeItem, ToolOutcomeUnknownError, ToolCommittedOutcomeError, SelfCorrectingToolCallError, ToolPreparationError, ToolCallArgumentValidationError } from '../errors';
import { repairInvalidUnicodeText, unicodeSafeSlice } from '../provider/sanitize';
import { randomIntegersForRanges } from './random-integers';
import { mutationIdentity, storedMutationIdentity, toolExecutionEffect, type MutationIdentity } from './tool-dispatch';
import { normalizeNoteId, normalizeNoteCursor, noteContent, noteFilterReferences, noteLinkViews, noteReferences, planNoteId, resolveNoteLinks, type BotNote, type NoteLink, type NoteListPage } from './notes';
import type { ViewedProfileResult } from '@bickr/shared/tool-results';
import type {
	DuplicateReply,
	FollowProfilesToolResult,
	FollowToolSkipReason,
	FollowToolTarget,
	FollowToolTargetPlan,
	FollowToolTargetSkip,
	ListProfilesToolArgs,
	PriorTargetReplies,
	ProfileRelationshipFields,
	ProfileRelationshipSearchResult,
	ReadContentItem,
	RunContext,
	RuntimeBotDocument,
	RuntimeRow,
	SpotlightActionScope,
	SpotlightMutationScope,
	ToolResult,
	VoteToolTarget,
} from '../types';
import {
	canonicalToolName,
	decodeCommentReadProviderArgs,
	followToolTargetsArg,
	listProfilesToolArgs,
	localizedArgumentText,
	localizedToolTextArg,
	normalizeToolArgs,
	numberArg,
	providerToolArgs,
	validateContentRefLengths,
	queryFollowersToolArgs,
	randomRangesArg,
	randomRangesArgIsCanonical,
	resolveToolArgs,
	stringArg,
	usernameArg,
	usernamesArg,
	voteTargetsArg,
	type CommentReadArgs,
} from './tool-args';
import {
	providerToolResultUsesTokenBudget,
	readContentItemTree,
} from './tool-results';

export type RuntimeToolsRuntime = {
	env: RuntimeDataBindings;
	notificationDb: D1DatabaseLike;
	waitUntil(promise: Promise<unknown>): void;
	appendEvent(runId: string, type: 'tool_call' | 'tool_result', payload: unknown): BotRuntimeEvent;
	replaceEventPayload(event: BotRuntimeEvent, payload: unknown): BotRuntimeEvent;
	throwIfStopped(runId: string, signal: AbortSignal): void;
	forumService<T>(path: string, botId: string, body: unknown, signal: AbortSignal, onDispatch?: () => void): Promise<T>;
	vectorSearchBots(worldId: string, query: string, limit: number): Promise<BotSearchResult[]>;
	readCommentTreeTokenBudget(bot: RuntimeBotDocument): Promise<number>;
	resultContextScope(): Promise<ResultContextScope>;
	markToolDispatched(): void;
	markToolReading(): void;
	recordMutationIdentity(identity: MutationIdentity | undefined): void;
	recentToolResultRows(): RuntimeRow[];
	setLastSuccessfulLogOffSeq(seq: number, source: 'tool_result'): void;
	listNotes(cursor: string | null, limit: number, links: readonly NoteLink[], unknownFilters: string[], includePlan: boolean): NoteListPage;
	readNote(id: string): BotNote | null;
	writeNote(id: string, content: string, links: readonly NoteLink[]): { kind: 'created' | 'replaced'; note: BotNote };
	deleteNote(id: string): { kind: 'deleted' | 'not_found' } | { kind: 'reset'; note: BotNote };
	viewProfiles(bot: RuntimeBotDocument, usernames: string[]): Promise<ViewedProfileResult[]>;
};

export class RuntimeTools {
	private readonly runtime: RuntimeToolsRuntime;

	constructor(runtime: RuntimeToolsRuntime) {
		this.runtime = runtime;
	}

	async executeTool(
		bot: RuntimeBotDocument,
		runId: string,
		name: string,
		args: Record<string, unknown>,
		runContext: RunContext,
		onResult?: (result: ToolResult) => void,
	): Promise<ToolResult> {
		this.runtime.throwIfStopped(runId, runContext.signal);
		const canonicalName = canonicalToolName(name);
		validateContentRefLengths(canonicalName, args);
		const commentReadArgs = canonicalName === 'read_comment_by_id' ? decodeCommentReadProviderArgs(args) : undefined;
		const normalizedArgs: Record<string, unknown> = commentReadArgs ?? await resolveToolArgs(canonicalName, normalizeToolArgs(canonicalName, args, bot.language), {
			rootCommentIdForThread: async (threadId) => rootCommentForThread(await readThread(this.runtime.env.BICKR_KV, threadId)).id,
		});
		const spotlightScope = runContext.spotlightId ? runContext.spotlightActionScope : undefined;
		let spotlightMutation = false;
		let spotlightTickTerminator = false;
		let postHocSpotlightReply = false;
		this.runtime.recordMutationIdentity(mutationIdentity(canonicalName, normalizedArgs));
		const toolCallEvent = this.runtime.appendEvent(runId, 'tool_call', {
			name: canonicalName,
			args: providerToolArgs(canonicalName, normalizedArgs),
		});
		let result: unknown;
		let envelope: ToolResultEnvelope;
		let effectiveArgs: Record<string, unknown> | undefined;
		let selfCorrectionMessages: string[] | undefined;
		let extraSeenItems: SeenContentItem[] = [];
		let itemCursors: string[] | undefined;
		// Read configuration before dispatch: a failed read must not hide an
		// already accepted mutation behind a failed tool outcome.
		const providerResultTokenBudget = providerToolResultUsesTokenBudget(canonicalName)
			? await boundedCleanup('Tool result budget', () => this.runtime.readCommentTreeTokenBudget(bot)).catch((cause) => { throw new ToolPreparationError(cause); })
			: undefined;
		this.runtime.throwIfStopped(runId, runContext.signal);
		if (toolExecutionEffect(canonicalName) === 'read') this.runtime.markToolReading();
		try {
		switch (canonicalName) {
			case 'check_notifications':
				result = { events: [] };
				envelope = { kind: 'notifications_checked', events: [] };
				break;
			case 'list_accessible_forums': {
				const forums = await listSharedForums(this.runtime.env.BICKR_D1, bot.homeWorldHandle);
				result = forums;
				envelope = { kind: 'forums_listed', forums };
				break;
			}
			case 'list_recent_threads': {
				const cursor = optionalKeyCursorArg(normalizedArgs.cursor);
				const forum = await this.forumFromArgs(bot, normalizedArgs);
				const page = await listThreadsWithReadStateAndKeys(
					this.runtime.env.BICKR_D1,
					forum.id,
					null,
					{ sort: 'recent', limit: numberArg(normalizedArgs.limit, 20), ...(cursor ? { cursor } : {}) },
				);
				const threads = await this.annotateThreadSummariesFollowStatus(bot.id, page.threads);
				itemCursors = page.keys.map(encodeKeyCursor);
				result = {
					threads,
					nextCursor: page.nextCursor,
					searchedBackTo: page.searchedBackTo,
				};
				envelope = {
					kind: 'threads_listed',
					order: 'recent',
					threads,
					items: uniqueToolResultContentItems(threads.map(threadSummaryContentItem)),
					nextCursor: page.nextCursor,
					searchedBackTo: page.searchedBackTo,
				};
				break;
			}
			case 'list_hot_threads': {
				const threads = await this.annotateThreadSummariesFollowStatus(
					bot.id,
					await listHotThreads(this.runtime.env.BICKR_D1, bot.homeWorldId, numberArg(normalizedArgs.limit, 20)),
				);
				result = threads;
				envelope = { kind: 'threads_listed', order: 'hot', threads, items: uniqueToolResultContentItems(threads.map(threadSummaryContentItem)) };
				break;
			}
			case 'read_thread':
			case 'read_thread_by_id': {
				const readResult = await this.threadReadResult(
					bot,
					await readThread(this.runtime.env.BICKR_KV, stringArg(normalizedArgs.threadId, 'threadRef')),
					canonicalName,
				);
				result = readResult;
				envelope = { kind: 'posts_read', read: readResult, items: uniqueToolResultContentItems(readResultContentItems(readResult)) };
				break;
			}
			case 'read_comment_by_id': {
				if (!commentReadArgs) throw new Error('Comment read arguments were not decoded.');
				effectiveArgs = commentReadArgs;
				envelope = await readComments(this.runtime.env, bot, commentReadArgs, providerResultTokenBudget ?? 1);
				result = envelope.kind === 'posts_read' ? envelope.read : { sections: envelope.sections };
				break;
			}
			case 'create_thread': {
				const forum = await this.forumFromArgs(bot, normalizedArgs);
				const mutation = spotlightMutationScopeForCreateThread(spotlightScope, forum.personalBotId);
				spotlightMutation = mutation.related;
				spotlightTickTerminator = mutation.unrelated;
				const title = localizedToolTextArg(normalizedArgs.title, { key: 'title' }, bot.language);
				const body = localizedToolTextArg(normalizedArgs.body, { key: 'body' }, bot.language);
				normalizedArgs.title = title;
				normalizedArgs.body = body;
				this.runtime.recordMutationIdentity({ kind: 'thread', forumHandle: forum.handle, title: title.text.trim() });
				this.assertNoUnresolvedThreadCreation(bot.text, forum.handle, title.text);
				const serviceResult = await this.runtime.forumService<{ thread: ThreadDocument }>(
					`/forums/${encodeURIComponent(forum.id)}/threads`,
					bot.id,
					{
						title,
						body,
						...(typeof normalizedArgs.url === 'string' ? { url: normalizedArgs.url } : {}),
					},
					runContext.signal,
				);
				if (!serviceResult?.thread || typeof serviceResult.thread.id !== 'string' || !serviceResult.thread.id) {
					throw new ToolCommittedOutcomeError(botServiceIssue('issue.service.mutationReceiptUnavailable', {}), 'Created thread identity was missing from the coordinator result.');
				}
				result = serviceResult;
				envelope = { kind: 'thread_created', thread: serviceResult.thread };
				spotlightMutation = mutation.related;
				spotlightTickTerminator = mutation.unrelated;
				break;
			}
			case 'reply_to_comment':
			case 'make_additional_reply_to_the_same_comment': {
				const body = localizedToolTextArg(normalizedArgs.body, { key: 'body' }, bot.language);
				normalizedArgs.body = body;
				const parentCommentId = stringArg(normalizedArgs.commentId, 'commentRef');
				const mutation = spotlightMutationScopeForComment(spotlightScope, parentCommentId);
				spotlightMutation = mutation.related;
				spotlightTickTerminator = mutation.unrelated;
				const threadId = await this.threadIdForComment(parentCommentId);
				this.assertNoRecentDuplicateReply(bot.id, body.text);
				await this.reconcileUnknownReply(bot.text, bot.id, threadId, parentCommentId, body.text);
				const command = {
					version: 1, parentCommentId, body,
					intent: canonicalName === 'reply_to_comment' ? 'ordinary' : 'additional',
					...(mutation.related && runContext.spotlightId ? { spotlightId: runContext.spotlightId } : {}),
				} satisfies RuntimeReplyCommand;
				const serviceResult = await this.postRuntimeReply(bot.id, threadId, command, runContext.signal);
				postHocSpotlightReply = serviceResult.kind === 'legacy_comment_created';
				const createdComment = createdReplyComment(serviceResult?.comment, parentCommentId, threadId);
				result = {
					thread: serviceResult.thread,
					comment: createdComment,
				};
				envelope = { kind: 'comment_created', thread: serviceResult.thread, comment: createdComment };
				spotlightMutation = mutation.related;
				spotlightTickTerminator = mutation.unrelated;
				effectiveArgs = normalizedArgs;
				break;
			}
			case 'vote': {
				const reason = localizedToolTextArg(normalizedArgs.reason, { key: 'reason' }, bot.language);
				normalizedArgs.reason = reason;
				const votes = voteTargetsArg(normalizedArgs.votes);
				const mutation = spotlightMutationScopeForVotes(spotlightScope, votes);
				const voteResults = await this.voteTool(bot, runId, votes, reason, runContext.signal, runContext.spotlightId, spotlightScope);
				result = voteResults;
				envelope = { kind: 'vote_set', votes: voteResults };
				spotlightMutation = mutation.related;
				spotlightTickTerminator = mutation.unrelated;
				break;
			}
			case 'follow_profile': {
				const followResult = await this.followProfilesTool(
					bot,
					runId,
					followToolTargetsArg(normalizedArgs.targets, bot.language),
					true,
					runContext.signal,
					runContext.spotlightId,
					spotlightScope,
					runContext.inferenceAttribution,
				);
				normalizedArgs.targets = followResult.effectiveTargets;
				result = followResult.results;
				envelope = { kind: 'profile_followed', profiles: followResult.results };
				spotlightMutation = followResult.spotlightMutation.related;
				spotlightTickTerminator = followResult.spotlightMutation.unrelated;
				if (followResult.selfCorrectionMessages.length > 0) {
					effectiveArgs = { ...normalizedArgs };
					selfCorrectionMessages = followResult.selfCorrectionMessages;
				}
				break;
			}
			case 'unfollow_profile': {
				const followResult = await this.followProfilesTool(
					bot,
					runId,
					followToolTargetsArg(normalizedArgs.targets, bot.language),
					false,
					runContext.signal,
					runContext.spotlightId,
					spotlightScope,
					runContext.inferenceAttribution,
				);
				normalizedArgs.targets = followResult.effectiveTargets;
				result = followResult.results;
				envelope = { kind: 'profile_unfollowed', profiles: followResult.results };
				spotlightMutation = followResult.spotlightMutation.related;
				spotlightTickTerminator = followResult.spotlightMutation.unrelated;
				if (followResult.selfCorrectionMessages.length > 0) {
					effectiveArgs = { ...normalizedArgs };
					selfCorrectionMessages = followResult.selfCorrectionMessages;
				}
				break;
			}
			case 'search_threads':
			case 'search_threads_semantic': {
				const cursor = optionalKeyCursorArg(normalizedArgs.cursor);
				const searched = await searchThreadsWithKeys(
					this.runtime.env.BICKR_D1,
					bot.homeWorldId,
					stringArg(normalizedArgs.query, 'query'),
					20,
					undefined,
					cursor,
				);
				const threads = await this.annotateSearchThreadsFollowStatus(
					bot.id,
					searched.posts,
				);
				itemCursors = searched.keys.map(encodeKeyCursor);
				result = {
					posts: threads,
					nextCursor: searched.nextCursor,
					searchedBackTo: searched.searchedBackTo,
				};
				envelope = {
					kind: 'posts_searched',
					posts: threads,
					items: uniqueToolResultContentItems(threads.flatMap(searchThreadContentItems)),
					nextCursor: searched.nextCursor,
					searchedBackTo: searched.searchedBackTo,
				};
				break;
			}
			case 'search_profiles': {
				const profiles = await this.searchBotsTool(bot, stringArg(normalizedArgs.query, 'query'), numberArg(normalizedArgs.limit, 10));
				result = profiles;
				envelope = { kind: 'profiles_searched', profiles };
				break;
			}
			case 'list_profiles': {
				const query = listProfilesToolArgs(normalizedArgs);
				const profileList = await this.listProfilesTool(bot, query);
				result = profileList;
				envelope = { kind: 'profiles_listed', page: profileList };
				break;
			}
			case 'query_followers': {
				const query = queryFollowersToolArgs(normalizedArgs);
				const followers = await queryBotFollowUsernamesByHandle(
					this.runtime.env.BICKR_KV,
					this.runtime.env.BICKR_D1,
					bot.homeWorldId,
					query.username,
					query.direction,
					query.usernameGlob,
					50,
				);
				result = followers;
				envelope = { kind: 'followers_queried', result: followers };
				break;
			}
			case 'view_profiles': {
				const profiles = await this.runtime.viewProfiles(bot, usernamesArg(normalizedArgs.usernames));
				result = { profiles };
				envelope = { kind: 'profile_viewed', profiles };
				break;
			}
			case 'list_notes': {
				const filters = noteFilterReferences(normalizedArgs.entities);
				const resolved = await resolveNoteLinks(this.runtime.env.BICKR_D1, bot.homeWorldId, filters);
				const cursor = normalizeNoteCursor(normalizedArgs.cursor);
				const page = this.runtime.listNotes(cursor, numberArg(normalizedArgs.limit, 50, 50), resolved.links, resolved.unknown, planEnabled(bot.toolSettings));
				result = page;
				envelope = { kind: 'note_listed', ...page };
				break;
			}
			case 'read_note': {
				const id = normalizeNoteId(normalizedArgs.id);
				if (id === planNoteId && !planEnabled(bot.toolSettings)) throw new AgentRepositoryError('forbidden', agentIssue('issue.note.planUnavailable', {}), 403, { noteCause: 'reserved_title' });
				const note = this.runtime.readNote(id);
				if (!note) throw new AgentRepositoryError('not_found', agentIssue('issue.note.notFound', {}), 404);
				const links = await noteLinkViews(this.runtime.env.BICKR_D1, bot.homeWorldId, note.links);
				result = { ...note, links };
				envelope = { kind: 'note_read', id, content: note.content, links };
				break;
			}
			case 'write_note': {
				const id = normalizeNoteId(normalizedArgs.id);
				if (id === planNoteId && !planEnabled(bot.toolSettings)) throw new AgentRepositoryError('forbidden', agentIssue('issue.note.planUnavailable', {}), 403, { noteCause: 'reserved_title' });
				const content = noteContent(normalizedArgs.content);
				const resolved = await resolveNoteLinks(this.runtime.env.BICKR_D1, bot.homeWorldId, noteReferences(id, content));
				this.runtime.throwIfStopped(runId, runContext.signal);
				const written = this.runtime.writeNote(id, content, resolved.links);
				const links = written.note.links.map((link) => ({ ...link, deleted: false }));
				result = { outcome: written.kind, ...written.note, links, unknownReferences: resolved.unknown };
				envelope = { kind: 'note_written', outcome: written.kind, id, content, links, unknownReferences: resolved.unknown };
				break;
			}
			case 'delete_note': {
				const id = normalizeNoteId(normalizedArgs.id);
				if (id === planNoteId && !planEnabled(bot.toolSettings)) throw new AgentRepositoryError('forbidden', agentIssue('issue.note.planUnavailable', {}), 403, { noteCause: 'reserved_title' });
				this.runtime.throwIfStopped(runId, runContext.signal);
				const outcome = this.runtime.deleteNote(id);
				if (outcome.kind === 'not_found') throw new AgentRepositoryError('not_found', agentIssue('issue.note.notFound', {}), 404);
				result = outcome.kind === 'reset' ? { reset: id, content: outcome.note.content } : { deleted: id };
				envelope = outcome.kind === 'reset' ? { kind: 'note_reset', id, content: outcome.note.content } : { kind: 'note_deleted', id };
				break;
			}
			case 'view_activity': {
				const cursor = optionalKeyCursorArg(normalizedArgs.cursor);
				const activityLimit = numberArg(normalizedArgs.limit, 10, 20);
				const feed = await botActivityFeedWithKeys(
					this.runtime.env.BICKR_KV,
					this.runtime.env.BICKR_D1,
					bot.homeWorldId,
					usernameArg(normalizedArgs.username),
					{ kind: 'all', limit: activityLimit, ...(cursor ? { cursor } : {}) },
				);
				extraSeenItems = [{ type: 'bot', id: feed.bot.id }];
				itemCursors = feed.keys.map(encodeKeyCursor);
				const annotated = await this.annotateActivityFeedFollowStatus(bot.id, {
					bot: feed.bot,
					activities: feed.activities,
				});
				const feedWithCursor = {
					bot: annotated.bot,
					activities: annotated.activities,
					nextCursor: feed.nextCursor,
					searchedBackTo: feed.searchedBackTo,
				};
				result = feedWithCursor;
				envelope = { kind: 'activity_viewed', feed: feedWithCursor };
				break;
			}
			case 'draw_random_integers': {
				const ranges = randomRangesArg(normalizedArgs.ranges);
				const numbers = randomIntegersForRanges(ranges);
				result = numbers;
				envelope = { kind: 'random_integers_drawn', ranges, numbers };
				if (!randomRangesArgIsCanonical(args.ranges, ranges)) {
					// Normalization changed the argument: the declared singular form was
					// wrapped, or a range carried extra properties that were dropped.
					// Republish the canonical array so the replayed assistant tool call
					// shows the shape the schema asks for rather than teaching the
					// participant the other one from its own history.
					effectiveArgs = { ...normalizedArgs };
				}
				break;
			}
			case 'log_off':
				normalizedArgs.reason = localizedToolTextArg(normalizedArgs.reason, { key: 'reason' }, bot.language);
				result = { ok: true, status: 'finished', message: bot.text.format('tool.log_off.finished') };
				envelope = { kind: 'logged_off' };
				break;
			default:
				throw new ToolCallArgumentValidationError('bad_request', agentIssue('issue.tool.unknown', { toolName: canonicalName }));
		}
		} catch (error) {
			if (error instanceof ToolCommittedOutcomeError || error instanceof ToolOutcomeUnknownError) error.scope = { related: spotlightMutation, unrelated: spotlightTickTerminator };
			throw error;
		}
		this.runtime.throwIfStopped(runId, runContext.signal);
		if (effectiveArgs) {
			this.runtime.replaceEventPayload(toolCallEvent, { name: canonicalName, args: providerToolArgs(canonicalName, effectiveArgs) });
		}
		const threadIds: string[] = [], commentIds: string[] = [];
		if (envelope.kind === 'posts_searched') threadIds.push(...envelope.posts.map(post => post.threadId));
		if (envelope.kind === 'activity_viewed') for (const item of envelope.feed.activities) {
			if ((item.type === 'thread' || item.type === 'comment' || item.type === 'vote') && item.threadId) threadIds.push(item.threadId);
			const comment = item.type === 'comment' ? item.parentComment : item.type === 'vote' ? item.targetComment : undefined;
			if (comment) commentIds.push(comment.commentId);
		}
		const contentIdentities = await resultContentIdentities(this.runtime.env.BICKR_D1, threadIds, commentIds);
		const references = new Map<string, string>();
		const view = await buildToolResultView(
			envelope,
			{
				time: { settings: participantTimeSettingsOf(bot), createdAt: bot.createdAt },
				text: bot.text,
				selfId: bot.id,
				scope: await this.runtime.resultContextScope(),
				writtenAt: new Date().toISOString(),
				references,
				contentIdentities,
				...(itemCursors ? { itemCursors } : {}),
			},
			providerResultTokenBudget,
		);
		if (!view) throw new Error('The tool result has no typed view.');
		if (view.kind === 'profiles') {
			extraSeenItems = view.profiles.map(({ ref }) => ({ type: 'bot', id: ref.entityId }));
		}
		// Both output views and seen-content bookkeeping must use the exact visible
		// hits after output-budget pruning, never pruned items (8.2).
		if (envelope.kind === 'posts_searched' && view.kind === 'search_threads') {
			const visiblePosts = envelope.posts.slice(0, view.posts.length);
			const nextCursor = view.nextCursor ?? null;
			const searchedBackTo = view.searchedBackTo ?? null;
			envelope = {
				kind: 'posts_searched',
				posts: visiblePosts,
				items: uniqueToolResultContentItems(visiblePosts.flatMap(searchThreadContentItems)),
				nextCursor,
				searchedBackTo,
			};
			result = { posts: visiblePosts, nextCursor, searchedBackTo };
		} else if (envelope.kind === 'threads_listed' && view.kind === 'list_threads') {
			const visibleThreads = envelope.threads.slice(0, view.threads.length);
			if (envelope.order === 'recent') {
				const nextCursor = view.nextCursor ?? null;
				const searchedBackTo = view.searchedBackTo ?? null;
				envelope = {
					kind: 'threads_listed',
					order: 'recent',
					threads: visibleThreads,
					items: uniqueToolResultContentItems(visibleThreads.map(threadSummaryContentItem)),
					nextCursor,
					searchedBackTo,
				};
				result = { threads: visibleThreads, nextCursor, searchedBackTo };
			} else {
				envelope = {
					kind: 'threads_listed',
					order: 'hot',
					threads: visibleThreads,
					items: uniqueToolResultContentItems(visibleThreads.map(threadSummaryContentItem)),
				};
				result = visibleThreads;
			}
		} else if (envelope.kind === 'activity_viewed' && view.kind === 'view_activity') {
			const visibleActivities = envelope.feed.activities.slice(0, view.activities.length);
			const nextCursor = view.nextCursor ?? null;
			const searchedBackTo = view.searchedBackTo ?? null;
			const visibleFeed = {
				bot: envelope.feed.bot,
				activities: visibleActivities,
				nextCursor,
				searchedBackTo,
			};
			envelope = { kind: 'activity_viewed', feed: visibleFeed };
			result = visibleFeed;
		} else if ((envelope.kind === 'posts_read' || envelope.kind === 'comments_read') &&
			(view.kind === 'read_thread' || view.kind === 'read_comment_by_id' || view.kind === 'comments_read')) {
			const shown = new Set(shownReadPosts(view).map(post => post.id));
			const reads = envelope.kind === 'posts_read' ? [envelope.read] : envelope.sections.flatMap(section => section.kind === 'read' ? [section.read] : []);
			const opened = new Set(reads.filter(read => read.thread.rootCommentId && shown.has(read.thread.rootCommentId)).map(read => read.thread.id));
			envelope.items = envelope.items.filter(item => item.kind === 'comment' ? shown.has(item.id) : opened.has(item.id));
		}
		const providerResult: unknown = renderToolResultView(view, resultViewBuildRenderContext(view, { text: bot.text, time: { settings: participantTimeSettingsOf(bot), createdAt: bot.createdAt } }));
		const toolResultPayload = {
			name: canonicalName,
			args: providerToolArgs(canonicalName, normalizedArgs),
			// A read's final typed view lives in its loop message. The event keeps
			// its requested sections and never copies a source or rendered tree.
			...(envelope.kind === 'comments_read'
				? { result: { kind: 'read_audit', form: 'list', sections: envelope.sections.map(section => ({ kind: section.kind, commentRef: formatCommentRef(section.commentId) })) } satisfies ReadAudit }
				: envelope.kind === 'posts_read'
					? { result: { kind: 'read_audit', form: 'single', threadRef: formatThreadRef(envelope.read.thread.id),
						...(envelope.read.targetCommentId ? { commentRef: formatCommentRef(envelope.read.targetCommentId) } : {}) } satisfies ReadAudit }
					: { result, envelope }),
			displayContext: { worldHandle: bot.homeWorldHandle },
		};
		const toolResultEvent = this.runtime.appendEvent(runId, 'tool_result', toolResultPayload);
		if (canonicalName === 'log_off' && successfulToolResultPayload(toolResultPayload)) {
			this.runtime.setLastSuccessfulLogOffSeq(toolResultEvent.seq, 'tool_result');
		}
		const seenItems = [...extraSeenItems, ...seenItemsFromToolResultEnvelope(envelope)];
		const spotlightId = spotlightMutation && (canonicalName === 'create_thread' || postHocSpotlightReply) ? runContext.spotlightId : undefined;
		const completed: ToolResult = {
			name: canonicalName,
			result,
			providerResult,
			view,
			envelope,
			...(seenItems.length || spotlightId ? { bookkeeping: { seenItems, ...(spotlightId ? { spotlightId } : {}) } } : {}),
			displayEventSeq: toolResultEvent.seq,
			...(effectiveArgs ? { effectiveArgs } : {}),
			...(selfCorrectionMessages ? { selfCorrectionMessages } : {}),
			...(spotlightMutation ? { spotlightMutation } : {}),
			...(spotlightTickTerminator ? { spotlightTickTerminator } : {}),
		};
		onResult?.(completed);
		return completed;
	}

	private async voteTool(
		bot: BotDocument, runId: string, votes: VoteToolTarget[], reason: RequiredLocalizedText,
		signal: AbortSignal, spotlightId?: string, spotlightScope?: SpotlightActionScope,
	): Promise<ToolResultVote[]> {
		const results: ToolResultVote[] = [];
		const completed: ToolBatchOutcomeItem[] = [];
		for (let index = 0; index < votes.length; index += 1) {
			const vote = votes[index]!;
			const target = `c/${vote.commentId}`;
			const related = Boolean(spotlightId && spotlightActionScopeIncludesComment(spotlightScope, vote.commentId));
			const scope = { related, unrelated: Boolean(spotlightScope && !related) };
			let dispatched = false;
			const args = { commentId: vote.commentId, value: vote.value, reason };
			try {
				this.runtime.throwIfStopped(runId, signal);
				const serviceResult = await this.runtime.forumService<{ thread: ThreadDocument }>('/votes', bot.id,
					{ ...args, ...(related ? { spotlightId } : {}) }, signal, () => { dispatched = true; });
				const result = { ...vote, reason, thread: serviceResult.thread };
				results.push(result);
				completed.push({ kind: 'recorded', target, envelope: { kind: 'vote_set', votes: [result] }, scope });
			} catch (error) {
				throw new ToolBatchOutcomeError([...completed, batchFailureItem(target, error, args, scope, dispatched, true),
					...votes.slice(index + 1).map((remaining): ToolBatchOutcomeItem => ({ kind: 'not_attempted', target: `c/${remaining.commentId}` }))], error);
			}
		}
		return results;
	}

	private async followProfilesTool(
		bot: RuntimeBotDocument,
		runId: string,
		targets: FollowToolTarget[],
		shouldFollow: boolean,
		signal: AbortSignal,
		spotlightId?: string,
		spotlightScope?: SpotlightActionScope,
		inferenceAttribution?: import('@bickr/shared/model').InferenceAttribution,
	): Promise<FollowProfilesToolResult> {
		const targetsByUsername = new Map(targets.map((target) => [target.username, target]));
		const usernames = targets.map((target) => target.username);
		const profiles = await botPublicProfilesByHandles(this.runtime.env.BICKR_KV, this.runtime.env.BICKR_D1, bot.homeWorldId, usernames);
		const foundHandles = new Set(profiles.map((profile) => profile.handle));
		const missingSkips = usernames
			.filter((username) => !foundHandles.has(username))
			.map((username): FollowToolTargetSkip => ({ username: `u/${username}`, reason: 'profile_not_found' }));
		const followed = await followedBotIdSet(
			this.runtime.env.BICKR_D1,
			bot.id,
			profiles.map((profile) => profile.id),
		);
		const targetPlan = planFollowToolTargets(bot.id, profiles, followed, shouldFollow);
		const toolName = shouldFollow ? 'follow_profile' : 'unfollow_profile';
		const skipsByUsername = new Map([...targetPlan.skipped, ...missingSkips].map((skip) => [skip.username, skip]));
		const currentSelfCorrectionMessages = (): string[] => {
			const currentSkipped = usernames.flatMap((username) => {
				const skip = skipsByUsername.get(`u/${username}`);
				return skip ? [skip] : [];
			});
			return currentSkipped.length > 0 ? [followToolSelfCorrectionMessage(bot.text, toolName, currentSkipped)] : [];
		};
		if (targetPlan.validProfiles.length === 0) {
			const messages = currentSelfCorrectionMessages();
			throw new SelfCorrectingToolCallError(messages[0] ?? followToolSelfCorrectionMessage(bot.text, toolName, []));
		}

		const results: ToolResultProfileAction[] = [];
		const effectiveTargets: FollowToolTarget[] = [];
		const humanNotificationEventIds: string[] = [];
		let relatedMutationCount = 0;
		let unrelatedMutationCount = 0;
		const completed: ToolBatchOutcomeItem[] = [];
		for (let index = 0; index < targetPlan.validProfiles.length; index += 1) {
			const profile = targetPlan.validProfiles[index]!;
			const target = targetsByUsername.get(profile.handle);
			if (!target) {
				continue;
			}
			const related = Boolean(spotlightId && spotlightActionScopeIncludesAuthor(spotlightScope, profile));
			const scope = { related, unrelated: Boolean(spotlightScope && !related) };
			const args = { targets: [target] };
			let dispatched = false;
			try {
				this.runtime.throwIfStopped(runId, signal);
				const options = { reason: target.reason, inferenceAttribution, ...(related ? { spotlightId } : {}), beforeWrite: () => {
					this.runtime.throwIfStopped(runId, signal);
					this.runtime.markToolDispatched();
					dispatched = true;
				}, onHumanNotificationEvent: (eventId: string) => {
					humanNotificationEventIds.push(eventId);
				} };
				const follow = shouldFollow
					? await followBot(this.runtime.env.BICKR_KV, this.runtime.env.BICKR_D1, bot.id, profile.id, undefined, options)
					: await unfollowBot(this.runtime.env.BICKR_KV, this.runtime.env.BICKR_D1, bot.id, profile.id, undefined, options);
				if (!follow.activityId) {
					// Another concurrent request already put this relationship in the
					// requested state: treat it as a skip so it earns no mutation credit
					// and is never recorded as a committed item.
					skipsByUsername.set(`u/${profile.handle}`, {
						username: `u/${profile.handle}`,
						reason: shouldFollow ? 'already_following' : 'not_following',
					});
					continue;
				}
				if (related) relatedMutationCount += 1;
				else if (spotlightScope) unrelatedMutationCount += 1;
				const result = { username: profile.handle, following: follow.following,
					profile: { ...profile, following: follow.following }, reason: target.reason,
					activityId: follow.activityId };
				results.push(result);
				effectiveTargets.push(target);
				completed.push({ kind: 'recorded', target: `u/${profile.handle}`, targetParticipant: { id: profile.id, handle: profile.handle },
					envelope: { kind: shouldFollow ? 'profile_followed' : 'profile_unfollowed', profiles: [result] }, scope });
			} catch (error) {
				throw new ToolBatchOutcomeError([...completed, { ...batchFailureItem(`u/${profile.handle}`, error, args, scope, dispatched), targetParticipant: { id: profile.id, handle: profile.handle } },
					...targetPlan.validProfiles.slice(index + 1).map((remaining): ToolBatchOutcomeItem => ({ kind: 'not_attempted', target: `u/${remaining.handle}`, targetParticipant: { id: remaining.id, handle: remaining.handle } }))], error, currentSelfCorrectionMessages());
			}
		}
		const selfCorrectionMessages = currentSelfCorrectionMessages();
		if (results.length === 0) {
			throw new SelfCorrectingToolCallError(selfCorrectionMessages[0] ?? followToolSelfCorrectionMessage(bot.text, toolName, []));
		}
		for (const eventId of humanNotificationEventIds) scheduleHumanNotificationFanout({ waitUntil: this.runtime.waitUntil }, this.runtime.notificationDb, eventId);
		return {
			results,
			effectiveTargets,
			selfCorrectionMessages,
			spotlightMutation: {
				related: relatedMutationCount > 0,
				unrelated: unrelatedMutationCount > 0,
			},
		};
	}

	private async postRuntimeReply(botId: string, threadId: string, command: RuntimeReplyCommand, signal: AbortSignal) {
		const parent = command.parentCommentId;
		let reply: RuntimeReplyResult;
		try {
			reply = await this.runtime.forumService<RuntimeReplyResult>(`/threads/${encodeURIComponent(threadId)}/runtime-replies`, botId, command, signal);
		} catch (error) {
			// The older Worker explicitly refused the route before dispatching
			// a write. Ambiguous failures never fall back to a different key.
			if (!(error instanceof RepositoryError && error.status === 404 && error.details?.botIssue?.key === 'issue.service.routeMissing')) throw error;
			if (command.intent === 'ordinary') await this.assertNoPriorReplyToTarget(botId, threadId, parent);
			const legacy = await this.runtime.forumService<{ thread: ThreadDocument; comment?: CommentDocument }>(
				`/comments/${encodeURIComponent(parent)}/replies`, botId, { body: command.body }, signal);
			return { kind: 'legacy_comment_created' as const, thread: legacy.thread, comment: legacy.comment };
		}
		if (reply?.kind === 'prior_reply') {
			throw new PriorTargetReplyError({ threadId, targetCommentId: parent, targetDescription: `comment ${parent}`, replies: [reply.reply] });
		}
		if (reply?.kind !== 'comment_created') throw new ToolOutcomeUnknownError(new Error('Invalid runtime reply result.'));
		return reply;
	}

	private async assertNoPriorReplyToTarget(botId: string, threadId: string, parentCommentId: string | undefined): Promise<void> {
		const thread = await readThread(this.runtime.env.BICKR_KV, threadId);
		const replies = thread.comments
			.filter(
				(comment) =>
					comment.authorBotId === botId && (parentCommentId ? comment.parentCommentId === parentCommentId : !comment.parentCommentId),
			)
			.sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))
			.map((comment) => ({
				commentId: comment.id,
				body: localizedTextString(comment.body),
				urlPath: commentUrlPathFromParts(thread.worldHandle, thread.forumHandle, thread.id, comment.id),
				createdAt: comment.createdAt,
			}));
		if (replies.length === 0) {
			return;
		}
		throw new PriorTargetReplyError({
			threadId: thread.id,
			...(parentCommentId ? { targetCommentId: parentCommentId } : {}),
			targetDescription: parentCommentId ? `comment ${parentCommentId}` : `thread ${thread.id}`,
			replies,
		});
	}

	private async threadIdForComment(commentId: string): Promise<string> {
		const row = await liveReplyParent(this.runtime.env.BICKR_D1, commentId);
		if (!row) {
			throw new AgentRepositoryError('not_found', agentIssue('issue.tool.commentNotFound', {}), 404);
		}
		return row.threadId;
	}

	private async searchBotsTool(bot: BotDocument, query: string, limit: number): Promise<ProfileRelationshipSearchResult[]> {
		const vectorResults = await this.runtime.vectorSearchBots(bot.homeWorldId, query, limit);
		const textResults = await searchBots(this.runtime.env.BICKR_KV, this.runtime.env.BICKR_D1, bot.homeWorldId, query, limit);
		const byId = new Map<string, BotSearchResult>();
		for (const result of vectorResults) {
			byId.set(result.id, result);
		}
		for (const result of textResults) {
			if (!byId.has(result.id)) {
				byId.set(result.id, result);
			}
		}
		return this.annotateProfilesFollowRelationships(bot.id, [...byId.values()].slice(0, limit));
	}

	private async listProfilesTool(bot: BotDocument, args: ListProfilesToolArgs): Promise<BotProfileListResult> {
		return listWorldPublicProfiles(this.runtime.env.BICKR_D1, bot.homeWorldId, bot.id, args);
	}

	private async annotateProfilesFollowRelationships<T extends BotPublicProfile>(
		botId: string,
		profiles: T[],
	): Promise<Array<T & ProfileRelationshipFields>> {
		return botProfileRelationshipSummaries(this.runtime.env.BICKR_D1, botId, profiles);
	}

	private async annotateActivityFeedFollowStatus(botId: string, feed: ToolActivityFeed): Promise<ToolActivityFeed> {
		const profileIds = [feed.bot.id, ...feed.activities.filter((item) => item.type === 'follow').map((item) => item.bot.id)];
		const followed = await followedBotIdSet(this.runtime.env.BICKR_D1, botId, profileIds);
		return {
			bot: withProfileFollowStatus(feed.bot, botId, followed),
			activities: feed.activities.map((item) =>
				item.type === 'follow'
					? {
							...item,
							bot: withProfileFollowStatus(item.bot, botId, followed),
						}
					: item,
			),
		};
	}

	private async annotateThreadSummariesFollowStatus(
		botId: string,
		threads: ThreadSummary[],
	): Promise<Array<ThreadSummary & { authorFollowing?: boolean }>> {
		const followed = await followedBotIdSet(
			this.runtime.env.BICKR_D1,
			botId,
			threads.map((thread) => thread.authorBotId),
		);
		return threads.map((thread) => withAuthorFollowStatus(thread, botId, followed));
	}

	private async annotateSearchThreadsFollowStatus<T extends ThreadSearchHit>(
		botId: string,
		threads: T[],
	): Promise<Array<T & { authorFollowing?: boolean }>> {
		const followed = await followedBotIdSet(
			this.runtime.env.BICKR_D1,
			botId,
			threads.map((thread) => thread.authorBotId),
		);
		return threads.map((thread) => withAuthorFollowStatus(thread, botId, followed));
	}

	private assertNoRecentDuplicateReply(botId: string, body: string): void {
		assertNoDuplicateReplyInToolResultRows(this.runtime.recentToolResultRows(), botId, body);
	}

	private assertNoUnresolvedThreadCreation(text: BotText, forumHandle: string, title: string): void {
		const unresolved = this.runtime.recentToolResultRows().find((row) => {
			const payload = parsePayloadJson(row.payload_json);
			if (canonicalToolName(stringValue(payload.name) ?? '') !== 'create_thread' || (payload.outcome !== 'unknown' && payload.outcome !== 'committed')) return false;
			const identity = storedMutationIdentity(payload);
			return identity?.kind === 'thread' && identity.forumHandle === forumHandle && identity.title === title.trim();
		});
		if (unresolved) throw new SelfCorrectingToolCallError(text.format(parsePayloadJson(unresolved.payload_json).outcome === 'committed' ? 'recovery.threadEarlierCommitted' : 'recovery.threadEarlierUnknown'));
	}

	private async reconcileUnknownReply(text: BotText, botId: string, threadId: string, parentCommentId: string, body: string): Promise<void> {
		const unresolved = this.runtime.recentToolResultRows().find((row) => {
			const payload = parsePayloadJson(row.payload_json);
			const identity = storedMutationIdentity(payload);
			return identity?.kind === 'reply' && identity.commentId === parentCommentId && (payload.outcome === 'unknown' || payload.outcome === 'committed')
				&& ['reply_to_comment', 'make_additional_reply_to_the_same_comment'].includes(canonicalToolName(stringValue(payload.name) ?? ''))
				&& identity.body === body.trim();
		});
		if (!unresolved) return;
		// Lost acknowledgement is not evidence of a failed write. Check the
		// authoritative thread, but even absence (or mention canonicalization)
		// cannot prove an accepted remote mutation will not still commit.
		const thread = await readThread(this.runtime.env.BICKR_KV, threadId);
		const comment = thread.comments.find((item) => item.authorBotId === botId
			&& item.parentCommentId === parentCommentId && localizedTextString(item.body).trim() === body.trim());
		if (comment) {
			throw new DuplicateReplyError({ threadId, commentId: comment.id,
				urlPath: commentUrlPathFromParts(thread.worldHandle, thread.forumHandle, threadId, comment.id), seq: unresolved.seq });
		}
		// This attempt was refused before dispatch. Let the participant choose a
		// different action without reclassifying it as a newly unknown mutation.
		throw new SelfCorrectingToolCallError(text.format(parsePayloadJson(unresolved.payload_json).outcome === 'committed' ? 'recovery.replyEarlierCommitted' : 'recovery.replyEarlierUnknown'));
	}

	private async threadReadResult(bot: RuntimeBotDocument, thread: ThreadDocument, operation: string) {
		const content = thread.comments.map(comment => commentReadItem(thread, comment));
		const tokenBudget = await this.runtime.readCommentTreeTokenBudget(bot);
		const summary = threadReadSummary(thread, rootCommentForThread(thread));
		const followed = await followedBotIdSet(this.runtime.env.BICKR_D1, bot.id, content.map(item => item.authorBotId));
		return {
			operation,
			context: '',
			contextDecision: { operation, tokenBudget, omittedReplyCount: 0, trimmedBodyCount: 0 },
			contextGuidance: { collapsedReplies: false, trimmedBodies: false },
			thread: summary.authorBotId ? { ...summary, authorFollowing: summary.authorBotId !== bot.id && followed.has(summary.authorBotId) } : summary,
			content: readContentItemTree(content.map(item => withAuthorFollowStatus(item, bot.id, followed)), thread.rootCommentId),
		};
	}


	private async forumFromArgs(bot: BotDocument, args: Record<string, unknown>) {
		if (typeof args.forumId === 'string') {
			const forum = await forumInWorld(this.runtime.env.BICKR_D1, bot.homeWorldHandle, args.forumId);
			if (!forum) {
				throw new AgentRepositoryError('not_found', agentIssue('issue.tool.forumNotFound', {}), 404);
			}
			return forum;
		}
		return forumByHandle(this.runtime.env.BICKR_KV, this.runtime.env.BICKR_D1, bot.homeWorldHandle, stringArg(args.forumHandle, 'forumHandle'));
	}


}

export async function readComments(
	env: RuntimeToolsRuntime['env'], bot: RuntimeBotDocument, args: CommentReadArgs, tokenBudget: number,
	snapshots?: Awaited<ReturnType<typeof readCommentSnapshots>>,
): Promise<Extract<ToolResultEnvelope, { kind: 'posts_read' | 'comments_read' }>> {
	snapshots ??= await readCommentSnapshots(env, bot.homeWorldId, args.commentIds);
	const sections = args.commentIds.map((commentId): ToolResultCommentSection => {
		const snapshot = snapshots.get(commentId);
		if (!snapshot) return { kind: 'unavailable', commentId };
		const { thread, comment, links } = snapshot;
		const { path, end } = commentParentPath(comment, links.byId, thread.rootCommentId);
		const visible = path.slice(0, 1 + (args.includeParentComments ?? 1));
		const omitted = path.slice(visible.length);
		const top = visible[visible.length - 1]!;
		const upthread: UpthreadNote | undefined = end !== 'root'
			? { kind: 'incomplete' }
			: omitted.length
				? { kind: 'complete', count: omitted.length, mine: omitted.filter(item => item.authorBotId === bot.id).length, topCommentId: top.id, next: omitted.length }
				: undefined;
		const selected = visible.reverse().map((item, index) => {
			const result = commentReadItem(thread, item, { focus: item.id === commentId, ancestorOnly: item.id !== commentId });
			// A header can still name an omitted parent, unless it closes a cycle.
			if (index === 0 && end === 'cycle') delete result.parentCommentId;
			return result;
		});
		const selectedIds = new Set(selected.map(item => item.id));
		const pending = [{ node: selected[selected.length - 1]!, depth: selected.length - 1 }];
		while (pending.length) {
			const { node, depth } = pending.pop()!;
			const replies = (links.children.get(node.id) ?? []).filter(child => !selectedIds.has(child.id));
			if (depth >= maxCommentReadDepth) {
				if (replies.length) node.replies = replies.length;
				continue;
			}
			for (const child of replies) {
				selectedIds.add(child.id);
				const next = commentReadItem(thread, child);
				selected.push(next);
				pending.push({ node: next, depth: depth + 1 });
			}
		}
		const operation = 'read_comment_by_id';
		return { kind: 'read', commentId, read: {
			operation, context: '', contextDecision: { operation, tokenBudget, omittedReplyCount: 0, trimmedBodyCount: 0 },
			contextGuidance: { collapsedReplies: false, trimmedBodies: false },
			thread: threadReadSummary(thread, links.byId.get(thread.rootCommentId)),
			targetCommentId: commentId, upthread, content: selected,
		} };
	});
	const first = sections[0]!;
	if (args.form === 'single' && first.kind === 'unavailable') {
		throw new AgentRepositoryError('not_found', agentIssue('issue.tool.commentNotFound', {}), 404);
	}
	const reads = sections.flatMap(section => section.kind === 'read' ? [section.read] : []);
	const followed = await followedBotIdSet(env.BICKR_D1, bot.id, reads.flatMap(read => [
		...(read.thread.authorBotId ? [read.thread.authorBotId] : []),
		...read.content.map(item => item.authorBotId),
	]));
	for (const read of reads) {
		read.content = readContentItemTree(read.content.map(item => withAuthorFollowStatus(item, bot.id, followed)), read.content[0]?.id);
		if (read.thread.authorBotId) read.thread.authorFollowing = read.thread.authorBotId !== bot.id && followed.has(read.thread.authorBotId);
	}
	const items = uniqueToolResultContentItems(reads.flatMap(readResultContentItems));
	return args.form === 'single' && first.kind === 'read'
		? { kind: 'posts_read', read: first.read, items }
		: { kind: 'comments_read', sections, items };
}


function batchFailureItem(target: string, error: unknown, args: Record<string, unknown>, scope: { related: boolean; unrelated: boolean }, dispatched: boolean, serviceRefusal = false): ToolBatchOutcomeItem {
	if (!dispatched && (error instanceof TickStoppedError || isAbortError(error))) return { kind: 'not_attempted', target };
	if (error instanceof ToolCommittedOutcomeError) return { kind: 'committed', target, issue: error.issue, scope };
	if (error instanceof RepositoryError && error.details?.botIssue && isCommittedBotServiceIssue(error.details.botIssue)) return { kind: 'committed', target, issue: error.details.botIssue, scope };
	if ((error instanceof RepositoryError && (error.details?.botIssue || error.details?.followCause === 'batch_rolled_back' || (serviceRefusal && error.status < 500))) || (error instanceof InputError && error.botIssue) || error instanceof ToolCallArgumentValidationError) {
		return { kind: 'refused', target, error, args };
	}
	if (!dispatched) return { kind: 'refused', target, error: error instanceof ToolPreparationError ? error : new ToolPreparationError(error), args };
	return { kind: 'unknown', target, scope, error: error instanceof ToolOutcomeUnknownError ? error.originalError : error };
}

export class DuplicateReplyError extends Error {
	readonly duplicate: DuplicateReply;

	constructor(duplicate: DuplicateReply) {
		super(`I already posted this exact comment recently: ${duplicate.urlPath}`);
		this.name = 'DuplicateReplyError';
		this.duplicate = duplicate;
	}
}

export class PriorTargetReplyError extends Error {
	readonly prior: PriorTargetReplies;

	constructor(prior: PriorTargetReplies) {
		const replyLines = prior.replies.map((reply) => `- ${reply.commentId}: ${quoteForContext(reply.body, 1_000)}`).join('\n');
		super(
			`I already replied to ${prior.targetDescription}. Past replies:\n${replyLines}`,
		);
		this.name = 'PriorTargetReplyError';
		this.prior = prior;
	}
}

function spotlightActionScopeIncludesComment(scope: SpotlightActionScope | undefined, commentId: string | undefined): boolean {
	return Boolean(scope && commentId && scope.commentIds.has(commentId));
}

function spotlightScopeHandle(value: string | undefined): string | undefined {
	const stripped = value?.trim().replace(/^u\//i, '');
	return stripped ? normalizeHandleText(stripped) : undefined;
}

function spotlightActionScopeIncludesAuthor(
	scope: SpotlightActionScope | undefined,
	author: { id?: string; handle?: string; username?: string },
): boolean {
	if (!scope) {
		return false;
	}
	if (author.id && scope.authorBotIds.has(author.id)) {
		return true;
	}
	const handle = spotlightScopeHandle(author.handle ?? author.username);
	return Boolean(handle && scope.authorHandles.has(handle));
}

function spotlightMutationScope(spotlightScope: SpotlightActionScope | undefined, totalTargets: number, relatedTargets: number): SpotlightMutationScope {
	if (!spotlightScope || totalTargets <= 0) {
		return { related: false, unrelated: false };
	}
	return {
		related: relatedTargets > 0,
		unrelated: relatedTargets < totalTargets,
	};
}

function spotlightMutationScopeForComment(
	spotlightScope: SpotlightActionScope | undefined,
	commentId: string | undefined,
): SpotlightMutationScope {
	return spotlightMutationScope(spotlightScope, commentId ? 1 : 0, spotlightActionScopeIncludesComment(spotlightScope, commentId) ? 1 : 0);
}

function spotlightMutationScopeForVotes(
	spotlightScope: SpotlightActionScope | undefined,
	votes: VoteToolTarget[],
): SpotlightMutationScope {
	const relatedTargets = votes.filter((vote) => spotlightActionScopeIncludesComment(spotlightScope, vote.commentId)).length;
	return spotlightMutationScope(spotlightScope, votes.length, relatedTargets);
}

function spotlightMutationScopeForCreateThread(
	spotlightScope: SpotlightActionScope | undefined,
	personalBotId: string | undefined,
): SpotlightMutationScope {
	const related = Boolean(personalBotId && spotlightScope?.authorBotIds.has(personalBotId));
	return spotlightMutationScope(spotlightScope, spotlightScope ? 1 : 0, related ? 1 : 0);
}

function threadSummaryContentItem(thread: ThreadSummary): ToolResultContentItem {
	return {
		kind: 'thread',
		id: thread.id,
		title: thread.title,
		body: thread.bodyPreview,
		worldHandle: thread.worldHandle,
		forumHandle: thread.forumHandle,
		authorHandle: thread.authorHandle,
		authorDisplayName: thread.authorDisplayName,
	};
}

function searchThreadContentItems(result: ThreadSearchHit): ToolResultContentItem[] {
	return [
		{ kind: 'thread', id: result.threadId, title: result.title, forumHandle: result.forumHandle },
		...(result.commentId ? [{
			kind: 'comment' as const,
			id: result.commentId,
			threadId: result.threadId,
			body: result.snippet,
			title: result.title,
			forumHandle: result.forumHandle,
			authorHandle: result.authorHandle,
			authorDisplayName: result.authorDisplayName,
		}] : []),
	];
}

function readResultContentItems(result: ToolResultRead): ToolResultContentItem[] {
	const items: ToolResultContentItem[] = [
		{
			kind: 'thread',
			id: result.thread.id,
			...(typeof result.thread.title === 'string' ? {} : { title: result.thread.title }),
		},
	];
	walkReadTree(result.content, item => {
		items.push({
			kind: 'comment',
			id: item.id,
			threadId: item.threadId,
			...(typeof item.body === 'string' ? {} : { body: item.body }),
			...(typeof item.title === 'string' ? {} : { title: item.title }),
			worldHandle: item.worldHandle,
			forumHandle: item.forumHandle,
			authorHandle: item.authorHandle,
			...(typeof item.authorDisplayName === 'string' ? {} : { authorDisplayName: item.authorDisplayName }),
			});
	});
	return items;
}

function uniqueToolResultContentItems(items: ToolResultContentItem[]): ToolResultContentItem[] {
	const unique = new Map<string, ToolResultContentItem>();
	for (const item of items) {
		unique.set(`${item.kind}:${item.id}`, item);
	}
	return [...unique.values()];
}

// The coordinator names the comment it just created. Authored text cannot
// identify it: the shared writer canonicalizes `@mentions` before storing, so
// the stored body legitimately differs from what this tool sent.
function createdReplyComment(comment: CommentDocument | undefined, parentCommentId: string, threadId: string): CommentDocument {
	if (!comment || comment.parentCommentId !== parentCommentId) {
		throw new ToolCommittedOutcomeError(botServiceIssue('issue.service.mutationReceiptUnavailableInThread', { threadRef: `t/${threadId}` }), 'Created reply was missing from the coordinator result.');
	}
	return comment;
}

function threadReadSummary(thread: ThreadDocument, root?: CommentDocument) {
	return {
		id: thread.id,
		threadId: thread.id,
		rootCommentId: thread.rootCommentId,
		worldId: thread.worldId,
		worldHandle: thread.worldHandle,
		forumId: thread.forumId,
		forumHandle: thread.forumHandle,
		title: thread.title,
		authorBotId: root?.authorBotId,
		authorHandle: root?.authorHandle,
		authorDisplayName: root?.authorDisplayName,
		commentCount: thread.commentCount,
		voteScore: thread.voteScore,
		lastActivityAt: thread.lastActivityAt,
	};
}

function withProfileFollowStatus<T extends BotPublicProfile>(
	profile: T,
	botId: string,
	followed: ReadonlySet<string>,
): T & { following: boolean } {
	return {
		...profile,
		following: profile.id !== botId && followed.has(profile.id),
	};
}

function withAuthorFollowStatus<T extends { authorBotId: string }>(
	item: T,
	botId: string,
	followed: ReadonlySet<string>,
): T & { authorFollowing?: boolean } {
	return item.authorBotId === botId
		? item
		: {
				...item,
				authorFollowing: followed.has(item.authorBotId),
			};
}

function commentReadItem(
	thread: ThreadDocument,
	comment: CommentDocument,
	options: { focus?: boolean; ancestorOnly?: boolean } = {},
): ReadContentItem {
	return {
		type: 'comment',
		id: comment.id,
		commentId: comment.id,
		threadId: thread.id,
		...(comment.parentCommentId ? { parentCommentId: comment.parentCommentId } : {}),
		worldId: thread.worldId,
		worldHandle: thread.worldHandle,
		forumId: thread.forumId,
		forumHandle: thread.forumHandle,
		authorBotId: comment.authorBotId,
		authorHandle: comment.authorHandle,
		authorDisplayName: comment.authorDisplayName,
		body: comment.body,
		createdAt: comment.createdAt,
		...(options.focus ? { focused: true } : {}),
		...(options.ancestorOnly ? { ancestorOnly: true } : {}),
	};
}

// Rejects a reply whose body this participant already authored in one of the
// retained tool-result rows, naming the comment that reply created.
export function assertNoDuplicateReplyInToolResultRows(rows: readonly RuntimeRow[], botId: string, body: string): void {
	for (const row of rows) {
		const duplicate = duplicateReplyFromToolResult(row, botId, body);
		if (duplicate) {
			throw new DuplicateReplyError(duplicate);
		}
	}
}

function duplicateReplyFromToolResult(row: RuntimeRow, botId: string, body: string): DuplicateReply | null {
	const payload = parsePayloadJson(row.payload_json);
	const toolName = canonicalToolName(stringValue(payload.name) ?? '');
	if (payload.error === true || (toolName !== 'reply_to_comment' && toolName !== 'make_additional_reply_to_the_same_comment')) {
		return null;
	}
	const envelope = legacyStoredToolResultEnvelope(payload);
	if (envelope.kind !== 'comment_created') {
		return null;
	}
	const thread = envelope.thread;
	const comment = repeatedReplyComment(envelope, runtimeRecord(payload.args), botId, body);
	if (!comment) {
		return null;
	}
	const threadId = stringValue(thread.id) ?? stringValue(comment.threadId);
	const commentId = comment.id;
	const worldHandle = stringValue(thread.worldHandle);
	const forumHandle = stringValue(thread.forumHandle);
	if (!threadId || !commentId || !worldHandle || !forumHandle) {
		return null;
	}
	return {
		threadId,
		commentId,
		urlPath: commentUrlPathFromParts(worldHandle, forumHandle, threadId, commentId),
		seq: row.seq,
	};
}

function commentUrlPathFromParts(worldHandle: string, forumHandle: string, threadId: string, commentId: string): string {
	return `/w/${encodeURIComponent(worldHandle)}/f/${encodeURIComponent(forumHandle)}/t/${encodeURIComponent(threadId)}/c/${encodeURIComponent(commentId)}`;
}

export function followToolSelfCorrectionMessage(
	text: BotText,
	toolName: 'follow_profile' | 'unfollow_profile',
	skipped: readonly FollowToolTargetSkip[],
): string {
	const groups = [
		['already_following', skippedUsernames(skipped, 'already_following')],
		['not_following', skippedUsernames(skipped, 'not_following')],
		['self', skippedUsernames(skipped, 'self_follow')],
		['missing', skippedUsernames(skipped, 'profile_not_found')],
	] as const;
	const clauses = groups.flatMap(([kind, names]) => names.length > 0
		? [text.format(`recovery.follow.${kind}`, { count: names.length, names: text.andList(names) })] : []);
	if (skipped.length === 0) return text.format('recovery.follow.empty');
	if (clauses.length === 0) throw new Error('Unknown follow skip reason.');
	const reasons = clauses.join(text.format('formatting.sentenceSeparator'));
	return text.format(`recovery.follow.${toolName}`, { reasons });
}

export function planFollowToolTargets(
	selfBotId: string,
	profiles: readonly BotPublicProfile[],
	followedIds: ReadonlySet<string>,
	shouldFollow: boolean,
): FollowToolTargetPlan {
	const validProfiles: BotPublicProfile[] = [];
	const skipped: FollowToolTargetSkip[] = [];
	for (const profile of profiles) {
		const username = `u/${profile.handle}`;
		if (shouldFollow && profile.id === selfBotId) {
			skipped.push({ username, reason: 'self_follow' });
			continue;
		}
		if (shouldFollow && followedIds.has(profile.id)) {
			skipped.push({ username, reason: 'already_following' });
			continue;
		}
		if (!shouldFollow && !followedIds.has(profile.id)) {
			skipped.push({ username, reason: 'not_following' });
			continue;
		}
		validProfiles.push(profile);
	}
	return { validProfiles, skipped };
}

function skippedUsernames(skipped: readonly FollowToolTargetSkip[], reason: FollowToolSkipReason): string[] {
	return skipped.filter((item) => item.reason === reason).map((item) => item.username);
}


export function successfulToolResultPayload(payload: Record<string, unknown>): boolean {
	if (payload.error === true) {
		return false;
	}
	const result = runtimeRecord(payload.result);
	return result.ok !== false;
}

function runtimeRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parsePayloadJson(payloadJson: string): Record<string, unknown> {
	try {
		return runtimeRecord(JSON.parse(payloadJson) as unknown);
	} catch {
		return {};
	}
}

/**
 * The comment a past reply created, if that reply authored the same text as the
 * one being written now.
 *
 * A duplicate is a property of what this participant authored, so the decision
 * compares the recorded reply argument against the new body. The stored comment
 * body cannot stand in for it: the shared writer canonicalizes mentions
 * (`@alice` to `u/alice`) before storing, so a verbatim repeat of a
 * mention-carrying reply no longer matches the comment it produced. Identity
 * comes from the typed envelope for the same reason — the coordinator names the
 * comment it created.
 *
 * A row that carries no recorded body argument predates canonicalization, so
 * its stored body still is the text that was authored and remains the only
 * thing left to match on.
 *
 * Two different spellings of the same mention are consequently not a repeat
 * here. Recognizing those would take the writer's world-scoped resolution, and
 * canonicalization deliberately lives at the write boundary rather than being
 * re-implemented in the runtime.
 */
function repeatedReplyComment(
	envelope: Extract<ToolResultEnvelope, { kind: 'comment_created' }>,
	args: Record<string, unknown>,
	botId: string,
	body: string,
): CommentDocument | null {
	// localizedArgumentText trims; trim the new body the same way so a repeat
	// that differs only in surrounding whitespace is still a repeat.
	const authoredBody = localizedArgumentText(args.body);
	if (authoredBody) {
		return authoredBody === body.trim() && envelope.comment.authorBotId === botId ? envelope.comment : null;
	}
	return matchingStoredReplyComment(envelope.thread, botId, body);
}

function matchingStoredReplyComment(
	thread: ThreadDocument,
	botId: string,
	body: string,
): CommentDocument | null {
	const matches = thread.comments.filter((comment) => comment.authorBotId === botId && localizedTextString(comment.body) === body);
	return (
		matches.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0] ?? null
	);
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

function quoteForContext(text: string, limit: number): string {
	return `"${safeContextText(text, limit).replaceAll('"', "'")}"`;
}

function safeContextText(text: string, limit: number): string {
	return truncateForContext(text.replace(/\s+/g, ' ').trim(), limit);
}

function truncateForContext(text: string, maxLength: number): string {
	const repaired = repairInvalidUnicodeText(text);
	if (repaired.length <= maxLength) {
		return repaired;
	}
	return `${unicodeSafeSlice(repaired, Math.max(0, maxLength - 1))}…`;
}

export function optionalKeyCursorArg(value: unknown): KeyCursor | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== 'string') {
		throw new InputError('This page link is no longer valid.');
	}
	return decodeKeyCursor(value);
}

export async function completeToolBookkeeping(
	db: RuntimeToolsRuntime['env']['BICKR_D1'], bot: BotDocument, runId: string, result: ToolResult,
	beforeDispatch: (signal: AbortSignal) => void = signal => signal.throwIfAborted(),
): Promise<{ operation: string; cause: ReturnType<typeof runtimeErrorCause> }[]> {
	const failures: { operation: string; cause: ReturnType<typeof runtimeErrorCause> }[] = [];
	const bookkeeping = result.bookkeeping;
	if (!bookkeeping) return failures;
	const attempt = async (operation: string, work: (db: D1DatabaseLike, signal: AbortSignal) => Promise<unknown>): Promise<void> => {
		try { await boundedCleanup(operation, signal => work(guardRuntimeD1(db, () => beforeDispatch(signal), signal), signal)); }
		catch (error) { failures.push({ operation, cause: runtimeErrorCause(error) }); }
	};
	// The spotlight owner's notices for this result go through the runtime's
	// pending owner notices (`BotRuntime.finishToolBookkeeping`), not here.
	await attempt('seen_content', (db, signal) => markBotSeenContent(db, bot.id, bookkeeping.seenItems, `tool:${result.name}`, runId, new Date().toISOString(), signal));
	return failures;
}
