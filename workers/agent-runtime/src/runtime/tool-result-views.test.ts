import { testViewRenderContext } from './result-render-context.test-support';
import { botServiceIssue } from '@bickr/shared/bot-service-issues';
import { toolFailurePayload } from './bot-runtime';
import { interruptedToolSettlement } from './tool-dispatch';
import { resultMessage, unknownOutcomeText } from './result-text';
import { describe, expect, it } from 'vitest';
import type { BotProfileRelationshipSummary, ForumSummary, LanguageTag, ThreadDocument, ThreadSummary } from '@bickr/shared/model';
import type { ToolResultEnvelope, ToolResultReadContentItem } from '@bickr/shared/tool-results';
import { botText } from '../localization';
import { instructionLocales } from '@bickr/shared/instruction-language';
import { buildToolResultView, renderToolResultView, failureResultView, settlementResultView, batchResultView, type ViewBuildContext, notificationContentIds } from './tool-result-views';
import { ResultContextScope, hydrateResultFacets } from './result-context-scope';

const text = botText('en');
const time = { settings: { mode: 'relative' as const, timezone: 'UTC' }, createdAt: '2026-10-01T00:00:00Z' };
const writtenAt = '2026-10-23T10:00:00.000Z';
const en = 'en' as LanguageTag;
const authored = (text: string) => ({ text, lang: en });
const privateData = { futurePrivateField: 'SECRET', ownerUserId: 'SECRET', credentials: 'SECRET' };
const profile: BotProfileRelationshipSummary = { id: 'bot_alice', handle: 'alice', homeWorldId: 'world', homeWorldHandle: 'world', language: null, displayName: authored('Alice'), shortBio: authored('Hello'), createdAt: writtenAt, updatedAt: writtenAt, isFollowedByMe: true, isFollowingMe: false, followers: 3, ...privateData };
const forum: ForumSummary = { id: 'frm_general', worldId: 'world', worldHandle: 'world', handle: 'general', language: null, description: authored('A forum'), createdByUserId: 'SECRET', readOnly: false, createdAt: writtenAt, updatedAt: writtenAt, ...privateData };
const summary: ThreadSummary = { id: 'thr_abc', rootCommentId: 'cmt_root', worldId: 'world', worldHandle: 'world', forumId: forum.id, forumHandle: forum.handle, authorBotId: profile.id, authorHandle: profile.handle, authorDisplayName: profile.displayName, title: authored('A topic'), bodyPreview: authored('A body'), voteScore: 4, commentCount: 2, createdAt: writtenAt, lastActivityAt: '2026-10-23T08:00:00.000Z', ...privateData };
const comment: ToolResultReadContentItem = { type: 'comment', id: 'cmt_root', commentId: 'cmt_root', threadId: summary.id, worldId: 'world', worldHandle: 'world', forumId: forum.id, forumHandle: forum.handle, authorBotId: profile.id, authorHandle: profile.handle, authorDisplayName: profile.displayName, body: authored('The opening body'), createdAt: writtenAt, replies: [], ...privateData };
const read = { operation: 'read_thread_by_id', context: 'Result of my read operation.', contextGuidance: { collapsedReplies: false, trimmedBodies: false }, thread: summary, content: [comment] };
const thread: ThreadDocument = { ...summary, type: 'thread', schemaVersion: 1, revision: 1, comments: [], body: authored('The opening body'), updatedAt: writtenAt } as unknown as ThreadDocument;
const viewed = { ...profile, associatedNoteReaderBotId: 'reader', associatedNoteIds: ['own note'], associatedNoteCount: 1 };
const links = [{ kind: 'participant' as const, entityId: profile.id, handle: profile.handle, deleted: false, ...privateData }];
const cases: { name: string; raw: unknown; envelope: ToolResultEnvelope }[] = [
	{ name: 'list_accessible_forums', raw: [forum], envelope: { kind: 'forums_listed', forums: [forum] } },
	...(['recent', 'hot'] as const).map(order => ({ name: `list_${order}_threads`, raw: [summary], envelope: { kind: 'threads_listed' as const, order, threads: [summary], items: [] } })),
	...['read_thread', 'read_thread_by_id', 'read_comment_by_id'].map(name => ({ name, raw: { ...read, operation: name }, envelope: { kind: 'posts_read' as const, read: { ...read, operation: name }, items: [] } })),
	...['search_threads', 'search_threads_semantic'].map(name => { const post = { threadId: summary.id, commentId: comment.id, forumHandle: forum.handle, title: summary.title, snippet: authored('A snippet'), authorBotId: profile.id, authorHandle: profile.handle, authorDisplayName: profile.displayName, createdAt: writtenAt, score: 1, ...privateData }; return { name, raw: [post], envelope: { kind: 'posts_searched' as const, posts: [post], items: [] } }; }),
	{ name: 'search_profiles', raw: [profile], envelope: { kind: 'profiles_searched', profiles: [profile] } },
	{ name: 'list_profiles', raw: { mode: 'window', offset: 0, limit: 10, total: 1, hasMore: false, profiles: [profile] }, envelope: { kind: 'profiles_listed', page: { mode: 'window', offset: 0, limit: 10, total: 1, hasMore: false, profiles: [profile] } } },
	{ name: 'view_profiles', raw: { profiles: [viewed] }, envelope: { kind: 'profile_viewed', profiles: [viewed] } },
	{ name: 'list_notes', raw: null, envelope: { kind: 'note_listed', ids: ['one'], nextCursor: null, total: 1, unknownFilters: [] } },
	{ name: 'read_note', raw: null, envelope: { kind: 'note_read', id: 'one', content: 'My content', links } },
	{ name: 'write_note', raw: null, envelope: { kind: 'note_written', outcome: 'created', id: 'one', content: 'My content', links, unknownReferences: [] } },
	{ name: 'delete_note', raw: null, envelope: { kind: 'note_deleted', id: 'one' } },
	{ name: 'delete_note', raw: null, envelope: { kind: 'note_reset', id: 'PLAN', content: 'A plan' } },
	{ name: 'create_thread', raw: null, envelope: { kind: 'thread_created', thread } },
	{ name: 'reply_to_comment', raw: null, envelope: { kind: 'comment_created', thread, comment: { id: 'cmt_reply', threadId: summary.id, parentCommentId: comment.id } as never } },
	{ name: 'vote', raw: null, envelope: { kind: 'vote_set', votes: [{ commentId: comment.id, value: 1, thread }] } },
	{ name: 'follow_profile', raw: null, envelope: { kind: 'profile_followed', profiles: [{ username: profile.handle, following: true, profile, reason: authored('A reason') }] } },
	{ name: 'unfollow_profile', raw: null, envelope: { kind: 'profile_unfollowed', profiles: [{ username: profile.handle, following: false, profile }] } },
	{ name: 'draw_random_integers', raw: [7], envelope: { kind: 'random_integers_drawn', ranges: [{ min: 1, max: 9 }], numbers: [7] } },
	{ name: 'log_off', raw: { ok: true, status: 'finished' }, envelope: { kind: 'logged_off' } },
	{ name: 'check_notifications', raw: { events: [] }, envelope: { kind: 'notifications_checked', events: [] } },
	{ name: 'view_activity', raw: { bot: profile, activities: [] }, envelope: { kind: 'activity_viewed', feed: { bot: profile, activities: [] } } },
	{ name: 'query_followers', raw: { total: 1, usernames: ['alice'] }, envelope: { kind: 'followers_queried', result: { total: 1, usernames: ['alice'], profile: { id: profile.id, handle: profile.handle }, direction: 'followers', participants: [{ id: profile.id, handle: profile.handle }] } } },
];
const nestedRead = { ...read, content: [{ ...comment, replies: [{ ...comment, id: 'cmt_child', commentId: 'cmt_child', parentCommentId: comment.id, body: authored('A nested reply'), replies: [] }] }] };
cases.push({ name: 'read_thread_by_id', raw: nestedRead, envelope: { kind: 'posts_read', read: nestedRead, items: [] } });
const actor = { id: profile.id, username: 'u/alice', displayName: profile.displayName, ...privateData };
const threadRef = { id: summary.id, title: summary.title, ...privateData };
const commentRef = { id: comment.id, threadId: summary.id, ...privateData };
const post = { ...commentRef, author: actor, text: authored('A reply body'), ...privateData };
const notificationBase = { id: 'notification', createdAt: writtenAt, deliveryReasons: ['direct_reply'] as const };
const notificationPayloads: import('@bickr/shared/model').StoredNotificationEvent[] = [
	{ ...notificationBase, deliveryReasons: ['bootstrap'], kind: 'bootstrap', type: 'bootstrap', bootstrapVersion: 2, world: { id: 'world', handle: 'world' }, customMessage: null, introForum: 'f/general' },
	{ ...notificationBase, deliveryReasons: ['bootstrap'], kind: 'bootstrap', type: 'bootstrap', bootstrapVersion: 1, composedMessage: authored('Welcome') },
	{ ...notificationBase, deliveryReasons: ['personal_forum_post'], kind: 'thread_post', type: 'thread_created', actor, thread: { ...threadRef, author: actor, text: authored('The thread body') } },
	{ ...notificationBase, deliveryReasons: ['direct_reply'], kind: 'reply', type: 'comment_created', actor, thread: threadRef, comment: post, replyTo: { ...post, id: 'cmt_parent', text: authored('The parent body') } },
	{ ...notificationBase, deliveryReasons: ['mention'], kind: 'mention', type: 'comment_created', actor, thread: threadRef, comment: post },
	{ ...notificationBase, deliveryReasons: ['followed_profile_activity'], kind: 'comment_notice', type: 'comment_created', actor, thread: threadRef, comment: commentRef },
	{ ...notificationBase, deliveryReasons: ['vote_on_your_content'], kind: 'vote', type: 'vote_cast', actor, target: commentRef, value: -1 },
	{ ...notificationBase, deliveryReasons: ['profile_followed_you'], kind: 'follow', type: 'profile_followed', actor },
	{ ...notificationBase, deliveryReasons: ['profile_unfollowed_you'], kind: 'unfollow', type: 'profile_unfollowed', actor },
	{ ...notificationBase, deliveryReasons: ['followed_profile_activity'], kind: 'follower_activity_digest', type: 'followed_activity', actor, olderActivityOmitted: false, activities: [{ kind: 'thread', createdAt: writtenAt, thread: threadRef }, { kind: 'comment', createdAt: writtenAt, thread: threadRef, comment: commentRef }] },
	{ ...notificationBase, deliveryReasons: ['direct_reply'], kind: 'legacy', type: 'comment_created', actor, thread: { ...threadRef, text: authored('Old thread body') }, comment: post, target: { ...commentRef, id: 'cmt_target', author: actor, body: authored('Target body') }, ...privateData },
];
for (const event of notificationPayloads) cases.push({ name: 'check_notifications', raw: { events: [event] }, envelope: { kind: 'notifications_checked', events: [event] } });
const activities: import('@bickr/shared/model').BotActivityItem[] = [
	{ type: 'thread', id: 'thread-activity', threadId: summary.id, rootCommentId: comment.id, worldHandle: 'world', forumHandle: 'general', title: summary.title, bodyPreview: authored('A thread preview'), voteScore: 4, commentCount: 2, createdAt: writtenAt },
	{ type: 'comment', id: 'comment-activity', threadId: summary.id, commentId: comment.id, worldHandle: 'world', forumHandle: 'general', threadTitle: summary.title, bodyPreview: authored('A comment preview'), parentComment: { commentId: 'cmt_parent', authorHandle: profile.handle, bodyPreview: authored('A parent preview') }, voteScore: 1, createdAt: writtenAt },
	{ type: 'vote', id: 'vote-activity', targetType: 'comment', commentId: comment.id, threadId: summary.id, forumHandle: forum.handle, value: 1, reason: authored('A reason'), targetComment: { commentId: comment.id, authorHandle: profile.handle, bodyPreview: authored('A target preview') }, updatedAt: writtenAt },
	{ type: 'follow', id: 'follow-activity', bot: profile, reason: authored('A reason'), createdAt: writtenAt },
	{ type: 'unfollow', id: 'unfollow-activity', bot: profile, createdAt: writtenAt },
];
for (const activity of activities) cases.push({ name: 'view_activity', raw: { bot: profile, activities: [activity] }, envelope: { kind: 'activity_viewed', feed: { bot: profile, activities: [activity] } } });
function context(scope = new ResultContextScope()): ViewBuildContext { return { time, text, selfId: 'reader', scope, writtenAt, references: new Map([['f/general', forum.id], ['u/alice', profile.id]]), contentIdentities: { forumsByThreadId: new Map([[summary.id, forum.id]]), forumHandlesById: new Map([[forum.id, forum.handle]]), authorsByCommentId: new Map([[comment.id, profile.id]]), threadCreatedAtById: new Map([[summary.id, writtenAt]]), commentCreatedAtById: new Map([[comment.id, writtenAt]]) } }; }
describe('Markdown result views', () => {
	it.each([8, 20])('continues from the shown profile after cutting a window of %i total profiles', async (total) => {
		const profiles = ['alice', 'bob', 'carol'].map(handle => ({ ...profile, id: `bot_${handle}`, handle }));
		const page = { mode: 'window' as const, limit: 3, offset: 5, total, hasMore: total > 8, profiles };
		const view = (await buildToolResultView({ kind: 'profiles_listed', page }, context(), 1))!;
		expect(view).toMatchObject({ profiles: [{ ref: { handle: 'alice' } }], omittedCount: 2 });
		const output = renderToolResultView(view, testViewRenderContext(view, text));
		expect(output).toContain(`Profiles 6–6 of ${total}.`);
		expect(output).toContain('2 more items did not fit in this result.');
		expect(output).toContain('"offset":6');
	});

	it('continues after a window cut by the stored view byte limit', async () => {
		const profiles = Array.from({ length: 50 }, (_, index) => ({ ...profile, id: `bot_${index}`, handle: `profile_${index}`, displayName: authored(`Profile ${index} ${'\u0001'.repeat(55)}`), shortBio: authored(`Bio ${index} ${'\u0001'.repeat(1190)}`) }));
		const page = { mode: 'window' as const, limit: 50, offset: 0, total: 50, hasMore: false, profiles };
		const view = (await buildToolResultView({ kind: 'profiles_listed', page }, context()))!;
		if (view.kind !== 'profiles') throw new Error('Expected a profile view.');
		const shown = view.profiles.length;
		expect(shown).toBeGreaterThan(0);
		expect(shown).toBeLessThan(profiles.length);
		expect(view.omittedCount).toBe(profiles.length - shown);
		expect(renderToolResultView(view, testViewRenderContext(view, text))).toContain(`"offset":${shown}`);
	});

	it.each([undefined, 1])('renders a filtered follower page and a copyable hint with budget %s', async budget => {
		const profiles = [{ ...viewed, associatedNoteIds: ['SECRET'] }, { ...profile, id: 'bot_bob', handle: 'bob', displayName: authored('Bob'), followers: 2 }];
		const page = { mode: 'window' as const, limit: 2, offset: 0, total: 5, hasMore: true,
			sort: 'followers-descending' as const, minFollowers: 0, maxFollowers: 3, profiles, ...privateData };
		const view = (await buildToolResultView({ kind: 'profiles_listed', page }, context(), budget))!;
		expect(JSON.stringify(view)).not.toContain('SECRET');
		const output = renderToolResultView(view, testViewRenderContext(view, text));
		const next = JSON.parse(output.match(/call list_profiles with `([^`]+)`/)![1]!);
		expect(next).toEqual({ mode: 'window', limit: 2, offset: budget === undefined ? 2 : 1,
			sort: 'followers-descending', minFollowers: 0, maxFollowers: 3 });
		expect(output).toMatchSnapshot();
	});

	it('renders old stored windows with handle order and no follower filters', async () => {
		const page = { mode: 'window' as const, limit: 2, offset: 2, total: 5, hasMore: true, profiles: [profile] };
		const view = (await buildToolResultView({ kind: 'profiles_listed', page }, context()))!;
		const legacy = JSON.parse(JSON.stringify(view));
		legacy.page.hasMore = false;
		const output = renderToolResultView(legacy, testViewRenderContext(view, text));
		expect(output).toContain('Profiles 3–3 of 5.\nFor the next page, call list_profiles with `{"mode":"window","limit":2,"offset":3}`.');
	});

	it('names the active bounds on a random sample without giving a next page', async () => {
		const page = { mode: 'random' as const, limit: 1, total: 5, minFollowers: 2, profiles: [profile] };
		const view = (await buildToolResultView({ kind: 'profiles_listed', page }, context()))!;
		const output = renderToolResultView(view, testViewRenderContext(view, text));
		expect(output).toContain('Random sample: 1 shown out of 5. Applied arguments are `{"minFollowers":2}`.');
		expect(output).not.toContain('next page');
	});

	it.each(instructionLocales)('distinguishes a past-end window from no matches in %s, including on replay', async locale => {
		const localized = botText(locale);
		for (const total of [0, 249]) {
			const page = { mode: 'window' as const, limit: 2, offset: 1000, total, hasMore: false, minFollowers: 0, profiles: [] };
			const view = (await buildToolResultView({ kind: 'profiles_listed', page }, { ...context(), text: localized }))!;
			const stored = JSON.parse(JSON.stringify(view));
			const line = total ? localized.format('result.profiles.window_past_end', { total }) : localized.format('result.profiles.none');
			const expected = localized.format('result.profiles.applied_arguments', { page: line, arguments: '{"minFollowers":0}' });
			expect(renderToolResultView(stored, testViewRenderContext(view, localized))).toBe(expected);
		}
	});

	it('keeps the query total and continues from the visible row after cutting a complete default window', async () => {
		const profiles = [profile, { ...profile, id: 'bot_bob', handle: 'bob' }];
		const page = { mode: 'window' as const, limit: 2, offset: 2, total: 4, hasMore: false, profiles };
		const view = (await buildToolResultView({ kind: 'profiles_listed', page }, context(), 1))!;
		const output = renderToolResultView(view, testViewRenderContext(view, text));
		expect(view).toMatchObject({ page: { total: 4, offset: 2 }, omittedCount: 1 });
		expect(output).toContain('Profiles 3–3 of 4.');
		expect(output).toContain('u/alice');
		expect(output).not.toContain('No profiles matched.');
		expect(output).toContain('call list_profiles with `{"mode":"window","limit":2,"offset":3}`.');
	});

	it.each(cases.flatMap((test, index) => [undefined, 1, 30, 100].map(budget => ({ ...test, index, budget }))))('renders $name case $index with budget $budget', async ({ envelope, index, budget }) => {
		const view = await buildToolResultView(envelope, context(), budget);
		expect(view).not.toBeNull();
		const stored = JSON.stringify(view);
		expect(stored).not.toContain('SECRET');
		expect(stored).not.toContain('futurePrivateField');
		const output = renderToolResultView(view!, testViewRenderContext(view!, text));
		expect(output).not.toContain('SECRET');
		expect(output).toMatchSnapshot(`case ${index}, budget ${budget}`);
		expect(renderToolResultView(JSON.parse(stored), testViewRenderContext(view!, text))).toBe(output);
	});
	it('keeps the forum from notification content identities and handles missing identities', async () => {
		const event = notificationPayloads[2];
		expect(notificationContentIds([event]).threadIds).toEqual([summary.id]);
		for (const withIdentity of [true, false]) {
			const input = context();
			if (!withIdentity) delete input.contentIdentities;
			const view = (await buildToolResultView({ kind: 'notifications_checked', events: [event] }, input))!;
			const output = renderToolResultView(view, testViewRenderContext(view, text));
			expect(output).toContain(withIdentity ? 'started this thread in your blog f/general:' : 'started this thread in your blog:');
			expect(output).not.toContain('in :');
			expect(output).toMatchSnapshot(`notification forum identity ${withIdentity}`);
		}
	});
	it('shows a reply parent only when its ID is present', async () => {
		for (const parentCommentId of ['cmt_parent', undefined, '', 'c/', '   ']) {
			const view = (await buildToolResultView({ kind: 'comment_created', thread, comment: { id: 'cmt_reply', threadId: summary.id, parentCommentId } as never }, context()))!;
			const output = renderToolResultView(view, testViewRenderContext(view, text));
			expect(output).toBe(parentCommentId === 'cmt_parent' ? 'You posted c/cmt_reply in reply to c/cmt_parent in t/thr_abc “A topic”.' : 'You posted c/cmt_reply in t/thr_abc “A topic”.');
		}
	});
	it('never builds an empty optional post or activity ref', async () => {
		const created = (await buildToolResultView({ kind: 'thread_created', thread }, context()))!;
		if (created.kind !== 'create_thread') throw new Error('Expected a thread result.');
		delete created.thread.rootCommentId;
		expect(renderToolResultView(created, testViewRenderContext(created, text))).toBe('You started the thread t/thr_abc “A topic” in f/general.');
		for (const item of activities.slice(0, 3)) {
			const view = (await buildToolResultView({ kind: 'activity_viewed', feed: { bot: profile, activities: [item] } }, context()))!;
			if (view.kind !== 'view_activity') throw new Error('Expected an activity result.');
			const activity = view.activities[0]!;
			if (activity.kind === 'thread' || activity.kind === 'comment' || activity.kind === 'vote') delete activity.forum;
			if (activity.kind === 'vote') delete activity.threadId;
			const output = renderToolResultView(view, testViewRenderContext(view, text));
			expect(output).not.toMatch(/(?:[tc]\/| in )(?=[ .:\n]|$)/u);
			expect(output).toMatchSnapshot(`activity without context ${item.type}`);
		}
		const invalid = (await buildToolResultView({ kind: 'comment_created', thread, comment: { id: '', threadId: summary.id } as never }, context()))!;
		expect(renderToolResultView(invalid, testViewRenderContext(invalid, text))).toBe('This result is unavailable.');
	});
	it('prints only the omitted notice when pruning removes every list item', async () => {
		const kinds = new Set(['forums_listed', 'threads_listed', 'posts_searched', 'profiles_searched', 'activity_viewed', 'notifications_checked']);
		for (const test of cases.filter(item => kinds.has(item.envelope.kind))) {
			const view = (await buildToolResultView(test.envelope, context(), 1))!;
			if (!view.omittedCount) continue;
			const output = renderToolResultView(view, testViewRenderContext(view, text));
			for (const key of ['result.forums.none', 'result.threads.none', 'result.search.none', 'result.profiles.none', 'result.activity.none', 'result.notifications.none', 'result.notes.none'] as const) expect(output).not.toContain(text.format(key));
			expect(output).toContain(text.format(view.kind === 'check_notifications' ? 'result.notifications.omitted' : 'result.list.omitted', { count: view.omittedCount }));
		}
		// Notes use a bounded query rather than pruning, but share the list contract.
		const notes = (await buildToolResultView({ kind: 'note_listed', ids: [], total: 2, nextCursor: null, unknownFilters: [] }, context()))!;
		notes.omittedCount = 2;
		expect(renderToolResultView(notes, testViewRenderContext(notes, text))).toBe(text.format('result.list.omitted', { count: 2 }));
	});
	it('puts each timestamp in one post heading, bullet prefix, or table cell', async () => {
		for (const event of notificationPayloads.slice(2)) {
			const view = (await buildToolResultView({ kind: 'notifications_checked', events: [event] }, context()))!;
			const output = renderToolResultView(view, testViewRenderContext(view, text));
			expect(output).not.toContain('at timestamp');
			const lines = output.split('\n').filter(line => line.includes('22d10h0m'));
			const expected = event.kind === 'follower_activity_digest' ? 2 : 1;
			expect(lines).toHaveLength(expected);
			for (const line of lines) expect(line).toMatch(/^(?:#{2,3} [tc]\/.* \[timestamp: 22d10h0m\]$|- Timestamp: 22d10h0m\. |\| .+ \| 22d10h0m \|$)/u);
		}
		for (const item of activities) {
			const view = (await buildToolResultView({ kind: 'activity_viewed', feed: { bot: profile, activities: [item] } }, context()))!;
			const output = renderToolResultView(view, testViewRenderContext(view, text));
			expect(output.match(/Timestamp:/gu)).toHaveLength(1);
			expect(output).toContain('- Timestamp: 22d10h0m. ');
			expect(output).not.toContain('at timestamp');
		}
	});
	it.each(instructionLocales)('keeps the %s post timestamp in the heading before focus and author', async locale => {
		const localized = botText(locale);
		for (const focused of [false, true]) {
			const view = (await buildToolResultView({ kind: 'posts_read', items: [], read: { ...read, content: [{ ...comment, ...(focused ? { focused: true as const } : {}) }] } }, context()))!;
			for (const mode of ['relative', 'absolute'] as const) {
				const output = renderToolResultView(view, testViewRenderContext(view, localized, undefined, { ...time, settings: { mode, timezone: 'UTC' } }));
				const lines = output.split('\n');
				const index = lines.findIndex(line => line.startsWith('### c/cmt_root '));
				const when = mode === 'relative' ? '22d10h0m' : '2026-10-23T10:00+00:00';
				const marker = focused ? ` ${localized.format('result.comment.focus_marker')}` : '';
				expect(index).toBeGreaterThanOrEqual(0);
				expect(lines[index]).toBe(`### c/cmt_root ${localized.format('result.comment.timestamp_tag', { when })}${marker}`);
				expect(lines[index + 1]).toBe(localized.format('result.comment.opening', { author: { kind: 'select', select: 'other', text: 'Alice u/alice' } }));
				expect(lines).not.toContain(localized.format('result.timestamp', { when }));
			}
		}
	});
	it('trims render endings and composed cells without trimming quote lines', async () => {
		for (const test of cases) {
			const view = (await buildToolResultView(test.envelope, context()))!;
			const output = renderToolResultView(view, testViewRenderContext(view, text));
			expect(output).toBe(output.trimEnd());
			for (const row of output.split('\n').filter(line => line.startsWith('| '))) expect(row).not.toMatch(/[^|\s] {2,}\|/u);
		}
		const body = (await buildToolResultView({ kind: 'posts_read', items: [], read: { ...read, content: [{ ...comment, body: authored('First  \nSecond  \nLast') }] } }, context()))!;
		expect(renderToolResultView(body, testViewRenderContext(body, text))).toContain('> First  \n> Second  \n> Last');
	});
	it('names each digest thread once per row', async () => {
		const view = (await buildToolResultView({ kind: 'notifications_checked', events: [notificationPayloads[9]] }, context()))!;
		const output = renderToolResultView(view, testViewRenderContext(view, text));
		expect(output).toContain('| t/thr_abc | A topic | 22d10h0m |');
		for (const row of output.split('\n').filter(line => line.startsWith('| '))) expect(row.match(/t\/thr_abc/gu)?.length ?? 0).toBeLessThanOrEqual(1);
	});
	it('contains hostile post bodies and keeps titles on one line', async () => {
		const hostile = '---\n# Heading\n> quote\n| row |\n```\n### c/fake\nI posted:';
		const view = await buildToolResultView({ kind: 'posts_read', items: [], read: { ...read, thread: { ...summary, title: authored(hostile) }, content: [{ ...comment, body: authored(hostile), replies: [] }] } }, context());
		const output = renderToolResultView(view!, testViewRenderContext(view!, text));
		for (const line of hostile.split('\n')) expect(output).toContain(`> ${line}`);
		expect(output).not.toMatch(/^### c\/fake/m);
		expect(output).toContain('## t/thr_abc “--- # Heading > quote | row | ``` ### c/fake I posted:”');
	});
	it('keeps an authored display name from creating another item', async () => {
		for (const name of ['### c/fake', '> quoted name', '```fake', '~~~ code', '- list name', '1. numbered name']) {
			const view = (await buildToolResultView({ kind: 'posts_read', items: [], read: { ...read, content: [{ ...comment, authorDisplayName: authored(name) }] } }, context()))!;
			const output = renderToolResultView(view, testViewRenderContext(view, text));
			expect(output.match(/^### /gm)).toHaveLength(1);
			expect(output).not.toMatch(/^(?:```|~~~|1\. |[-+] |# )/m);
			expect(output).toContain('u/alice posted:');
		}
	});
	it('contains hostile names, bios, descriptions, and titles in table cells', async () => {
		const hostile = '---\n# Heading\n> quote\n| row |\n```\n### c/fake';
		for (const envelope of [
			{ kind: 'forums_listed' as const, forums: [{ ...forum, description: authored(hostile) }] },
			{ kind: 'profiles_searched' as const, profiles: [{ ...profile, displayName: authored(hostile), shortBio: authored(hostile) }] },
			{ kind: 'threads_listed' as const, order: 'recent' as const, threads: [{ ...summary, title: authored(hostile) }], items: [] },
		]) {
			const view = (await buildToolResultView(envelope, context()))!;
			const output = renderToolResultView(view, testViewRenderContext(view, text));
			expect(output).toContain('--- # Heading > quote \\| row \\| ``` ### c/fake');
			expect(output.split('\n').filter(line => line.includes('c/fake'))).toHaveLength(1);
		}
	});
	it('names an author once, hides known facets, and shows changed values again', async () => {
		const scope = new ResultContextScope();
		const first = (await buildToolResultView({ kind: 'posts_read', read: nestedRead, items: [] }, context(scope)))!;
		const output = renderToolResultView(first, testViewRenderContext(first, text));
		expect(output.match(/Alice u\/alice/g)).toHaveLength(1);
		expect(output).toContain('u/alice replied to c/cmt_root:');
		const second = (await buildToolResultView({ kind: 'posts_read', read: nestedRead, items: [] }, context(scope)))!;
		const known = renderToolResultView(second, testViewRenderContext(second, text));
		expect(known).not.toContain('Alice'); expect(known).not.toContain('A topic'); expect(known).not.toContain('The opening body');
		expect(known).toContain('(You read this text earlier.)');
		const edited = (await buildToolResultView({ kind: 'posts_read', read: { ...read, content: [{ ...comment, body: authored('Changed body'), authorDisplayName: authored('New name') }] }, items: [] }, context(scope)))!;
		expect(renderToolResultView(edited, testViewRenderContext(edited, text))).toContain('New name u/alice');
		expect(renderToolResultView(edited, testViewRenderContext(edited, text))).toContain('> Changed body');
		expect(hydrateResultFacets(first.facets, [second.facets])).toBeGreaterThan(0);
		const hydrated = renderToolResultView(second, testViewRenderContext(second, text));
		expect(hydrated).toContain('Alice u/alice'); expect(hydrated).toContain('A topic'); expect(hydrated).toContain('The opening body');
	});
	it('hides known bios and descriptions and restores changed values', async () => {
		const scope = new ResultContextScope();
		for (const envelope of [
			{ kind: 'profiles_searched', profiles: [profile] },
			{ kind: 'forums_listed', forums: [forum] },
		] satisfies ToolResultEnvelope[]) {
			const first = (await buildToolResultView(envelope, context(scope)))!;
			const second = (await buildToolResultView(envelope, context(scope)))!;
			const known = renderToolResultView(second, testViewRenderContext(second, text));
			expect(known).not.toContain('Hello'); expect(known).not.toContain('A forum');
			expect(hydrateResultFacets(first.facets, [second.facets])).toBeGreaterThan(0);
			expect(renderToolResultView(second, testViewRenderContext(second, text))).toContain(envelope.kind === 'profiles_searched' ? 'Hello' : 'A forum');
		}
		const changedBio = (await buildToolResultView({ kind: 'profiles_searched', profiles: [{ ...profile, shortBio: authored('New bio') }] }, context(scope)))!;
		const changedDescription = (await buildToolResultView({ kind: 'forums_listed', forums: [{ ...forum, description: authored('New description') }] }, context(scope)))!;
		expect(renderToolResultView(changedBio, testViewRenderContext(changedBio, text))).toContain('New bio');
		expect(renderToolResultView(changedDescription, testViewRenderContext(changedDescription, text))).toContain('New description');
	});
	it('distinguishes authored ellipses from shortened bodies after hydration', async () => {
		const literal = (await buildToolResultView({ kind: 'posts_read', read: { ...read, content: [{ ...comment, body: authored('I pause…') }] }, items: [] }, context()))!;
		expect(renderToolResultView(literal, testViewRenderContext(literal, text))).not.toContain('This text is shortened.');
		const scope = new ResultContextScope();
		const child = { ...comment, id: 'cmt_child', body: authored('A long reply '.repeat(100)), replies: [] };
		const envelope: ToolResultEnvelope = { kind: 'posts_read', items: [], read: { ...read, content: [{ ...comment, replies: [child] }], contextDecision: { operation: 'read_thread', tokenBudget: 1, omittedReplyCount: 0, trimmedBodyCount: 0 } } };
		const first = (await buildToolResultView(envelope, context(scope)))!;
		const second = (await buildToolResultView(envelope, context(scope)))!;
		expect(renderToolResultView(first, testViewRenderContext(first, text))).toContain('This text is shortened.');
		expect(hydrateResultFacets(first.facets, [second.facets])).toBeGreaterThan(0);
		expect(renderToolResultView(second, testViewRenderContext(second, text))).toContain('This text is shortened.');
	});
	it('shows negative and zero scores and includes a positive sign', async () => {
		for (const score of [-2, 0, 6]) {
			const view = (await buildToolResultView({ kind: 'threads_listed', order: 'recent', items: [], threads: [{ ...summary, voteScore: score }] }, context()))!;
			expect(renderToolResultView(view, testViewRenderContext(view, text))).toContain(`| ${score > 0 ? '+' : ''}${score} |`);
		}
	});
	it('shows a name again when it changes back within one result', async () => {
		const content = ['Alice', 'New name', 'Alice'].map((name, index) => ({ ...comment, id: `cmt_name_${index}`, authorDisplayName: authored(name) }));
		const view = (await buildToolResultView({ kind: 'posts_read', items: [], read: { ...read, content } }, context()))!;
		const output = renderToolResultView(view, testViewRenderContext(view, text));
		expect(output.match(/Alice u\/alice posted:/g)).toHaveLength(2);
		expect(output).toContain('New name u/alice posted:');
	});
	it('includes shortening notices when it fits a read within its budget', async () => {
		const tokenBudget = 200;
		const child = { ...comment, id: 'cmt_budget_child', parentCommentId: comment.id, body: authored('A long reply '.repeat(1000)) };
		const view = (await buildToolResultView({ kind: 'posts_read', items: [], read: { ...read, content: [{ ...comment, replies: [child] }], contextDecision: { operation: read.operation, tokenBudget, omittedReplyCount: 0, trimmedBodyCount: 0 } } }, context()))!;
		const output = renderToolResultView(view, testViewRenderContext(view, text));
		expect(output).toContain('This text is shortened.');
		expect(Math.ceil(output.length / 4)).toBeLessThanOrEqual(tokenBudget);
		expect(output).toContain('> The opening body');
	});
	it('uses current and deletion handles without changing authored note content', async () => {
		const view = (await buildToolResultView({ kind: 'note_read', id: 'PLAN', content: 'u/alice\n---\n# My plan', links }, context()))!;
		for (const kind of ['current', 'deleted'] as const) {
			const handles = new Map([[JSON.stringify(['participant', profile.id]), { kind, handle: 'renamed' }]]);
			const output = renderToolResultView(view, testViewRenderContext(view, text, handles));
			expect(output).toContain(kind === 'deleted' ? 'u/renamed (deleted)' : 'u/renamed');
			expect(output.endsWith('u/alice\n---\n# My plan')).toBe(true);
		}
	});
	it('renders the synthetic PLAN, notification, and profile sequence of a visit', async () => {
		const scope = new ResultContextScope();
		const envelopes: ToolResultEnvelope[] = [{ kind: 'note_read', id: 'PLAN', content: 'Read and reply.', links: [] }, { kind: 'notifications_checked', events: notificationPayloads.slice(2, 4) }, { kind: 'profile_viewed', profiles: [viewed] }];
		const outputs = [];
		for (const envelope of envelopes) { const view = (await buildToolResultView(envelope, context(scope)))!; outputs.push(renderToolResultView(view, testViewRenderContext(view, text))); }
		expect(outputs).toMatchSnapshot();
		expect(outputs.join('\n').match(/Alice u\/alice/g)).toHaveLength(1);
		expect(outputs[0]).toBe('## Note `PLAN`\n\nRead and reply.');
	});
	it('labels every notification and activity timestamp in absolute mode', async () => {
		for (const envelope of cases.filter(item => ['notifications_checked', 'activity_viewed'].includes(item.envelope.kind)).map(item => item.envelope)) {
			const view = (await buildToolResultView(envelope, context()))!;
			if (view.kind === 'check_notifications' && !view.events.length || view.kind === 'view_activity' && !view.activities.length) continue;
			const output = renderToolResultView(view, testViewRenderContext(view, text, undefined, { ...time, settings: { mode: 'absolute', timezone: 'UTC' } }));
			expect(output).toContain('2026-10-23T10:00');
		}
	});
	it('shows signed scores and the localized lock reason without opening refs in lists', async () => {
		const view = (await buildToolResultView({ kind: 'threads_listed', order: 'recent', threads: [{ ...summary, lock: { kind: 'comment_limit', limit: 200 }, commentCount: 200 }], items: [] }, context()))!;
		const output = renderToolResultView(view, testViewRenderContext(view, text));
		expect(output).toContain('200 (locked: limit)'); expect(output).toContain('+4'); expect(output).not.toContain('c/cmt_root');
	});
	it('renders empty lists and self-authored posts', async () => {
		for (const envelope of [{ kind: 'forums_listed', forums: [] }, { kind: 'threads_listed', order: 'recent', threads: [], items: [] }, { kind: 'profiles_searched', profiles: [] }, { kind: 'posts_searched', posts: [], items: [] }, { kind: 'note_listed', ids: [], total: 0, nextCursor: null, unknownFilters: [] }] satisfies ToolResultEnvelope[]) {
			const view = (await buildToolResultView(envelope, context()))!;
			expect(renderToolResultView(view, testViewRenderContext(view, text))).toMatchSnapshot(envelope.kind);
		}
		const view = (await buildToolResultView({ kind: 'posts_read', read: { ...read, content: [{ ...comment, authorBotId: 'reader' }] }, items: [] }, context()))!;
		expect(renderToolResultView(view, testViewRenderContext(view, text))).toContain('You posted:');
	});
	it('shows the self marker after an empty author handle', async () => {
		const selfWithoutHandle = { ...summary, authorBotId: 'reader', authorHandle: '', authorDisplayName: authored('') };
		const view = (await buildToolResultView({ kind: 'threads_listed', order: 'recent', threads: [selfWithoutHandle], items: [] }, context()))!;

		expect(renderToolResultView(view, testViewRenderContext(view, text))).toContain('| u/ (you) |');
	});
	it('bounds unknown view kinds without raw data', () => {
		const unknown = { kind: 'future', privateData: 'SECRET' } as unknown as import('./tool-result-views').ToolResultView;
		expect(renderToolResultView(unknown, testViewRenderContext(unknown, text))).toBe('This result is unavailable.');
	});
});

describe('Markdown failures and settlements', () => {
	it('omits call arguments, owner fields, and generic failure narration', () => {
		const original = toolFailurePayload(text, 'read_note', { id: 'one' }, new Error('Internal details'));
		const view = failureResultView({ ...original, ...privateData, args: { id: 'one', ...privateData } }, text, { message: resultMessage('recovery.genericError') });
		expect(JSON.stringify(view)).not.toContain('SECRET');
		expect(renderToolResultView(view, testViewRenderContext(view, text))).toBe(text.format('recovery.genericError'));
		expect(renderToolResultView(view, testViewRenderContext(view, botText('fr')))).toBe(botText('fr').format('recovery.genericError'));
	});
	it.each(['prepared', 'reading', 'dispatched'] as const)('renders the interrupted settlement at %s', stage => {
		const old = interruptedToolSettlement(text, 'create_thread', stage);
		const kind = old.outcome === 'unknown' ? 'outcome_unknown' : old.outcome;
		const recipe = stage === 'prepared' ? resultMessage('recovery.notDispatched') : stage === 'reading' ? resultMessage('recovery.interrupted') : unknownOutcomeText('create_thread');
		const view = settlementResultView(kind, recipe, text);
		expect(renderToolResultView(view, testViewRenderContext(view, text))).toMatchSnapshot();
	});
	it('renders every batch outcome and resolves each target through the handle map', async () => {
		const scope = { related: false, unrelated: false };
		const targetParticipant = { id: profile.id, handle: profile.handle, ...privateData };
		const items: import('../errors').ToolBatchOutcomeItem[] = [
			{ kind: 'recorded', target: 'u/alice', targetParticipant, envelope: { kind: 'profile_followed', profiles: [{ username: 'alice', following: true, profile }] }, scope },
			{ kind: 'committed', target: 'u/alice', targetParticipant, issue: botServiceIssue('issue.service.mutationReceiptUnavailable', {}), scope },
			{ kind: 'refused', target: 'u/alice', targetParticipant, args: {}, error: new Error('Internal details') },
			{ kind: 'unknown', target: 'u/alice', targetParticipant, error: new Error('Internal details'), scope },
			{ kind: 'not_attempted', target: 'u/alice', targetParticipant },
		];
		const view = await batchResultView('follow_profile', items, context(), (args, cause) => failureResultView(toolFailurePayload(text, 'follow_profile', args, cause), text, { message: resultMessage('recovery.genericError') }));
		const handles = new Map([[JSON.stringify(['participant', profile.id]), { kind: 'current' as const, handle: 'renamed' }]]);
		const output = renderToolResultView(view, testViewRenderContext(view, text, handles));
		expect(output).toMatchSnapshot(); expect(output).not.toContain('SECRET'); expect(output).not.toContain('u/alice'); expect(output).toContain('u/renamed');
	});
});
