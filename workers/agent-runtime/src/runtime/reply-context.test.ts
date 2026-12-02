import { describe, expect, it, vi } from 'vitest';
import { formatCommentRef } from '@bickr/shared/ids';
import type { NotificationEvent, StoredNotificationEvent, ThreadDocument } from '@bickr/shared/model';
import type { UpthreadNote } from '@bickr/shared/tool-results';
import { approximateTextTokens } from '@bickr/shared/text-token-estimate';
import { botText } from '../localization';
import type { LoopMessageGroupEntry, RuntimeBotDocument } from '../types';
import { BotRuntime, parseSpotlightSyntheticContext, spotlightReadInput, spotlightSyntheticToolChains } from './bot-runtime';
import { readComments, type RuntimeToolsRuntime } from './tools';
import { buildToolResultView, notificationReplyParent, renderToolResultView, resultViewFacetSlots, shownReadPosts } from './tool-result-views';
import { decodeCommentReadProviderArgs, providerToolArgs } from './tool-args';
import { testResultTime, testViewRenderContext } from './result-render-context.test-support';
import { emptyProviderContextContentScope, providerSerializationContext, providerToolResultPayload } from './tool-results';
import { facetFingerprint, hydrateResultSlots, ResultContextScope, resultFacetSlotValue } from './result-context-scope';
import { toolResultViewForMessage, toolResultViewFromRow } from './result-messages';
import { renderUpthreadNote } from './result-text';
import { providerMessagesWithPrefillCompatibility } from '../compaction/engine';

const authored = (text: string) => ({ text, lang: 'en' as ThreadDocument['title']['lang'] });
const instant = '2026-10-02T00:00:00Z';
const self = 'bot_reader';
const worldId = 'wld_replies';
const threadId = 'thr_replies';
const ids = (index: number) => `cmt_${index}`;
const bot = { id: self, handle: 'reader', homeWorldId: worldId, createdAt: testResultTime.createdAt, text: botText('en'), toolSettings: { bickrNotes: { enabled: false } } } as RuntimeBotDocument;
const viewContext = (scope = new ResultContextScope(), text = bot.text) => ({ text, selfId: self, scope, writtenAt: instant, time: testResultTime, references: new Map<string, string>() });
const render = (view: NonNullable<Awaited<ReturnType<typeof buildToolResultView>>>) => renderToolResultView(view, testViewRenderContext(view, bot.text));

function chain(size: number): ThreadDocument {
	return {
		schemaVersion: 1, recentCommentCount: 0,
		id: threadId, worldId, worldHandle: 'replies', forumId: 'frm_forum', forumHandle: 'forum',
		rootCommentId: ids(0), createdAt: instant, lastActivityAt: instant, commentCount: size, voteScore: 0,
		title: authored('Thread subject'),
		comments: Array.from({ length: size }, (_, index) => ({
			id: ids(index), threadId, ...(index ? { parentCommentId: ids(index - 1) } : {}),
			authorBotId: self, authorHandle: 'reader', authorDisplayName: authored('Reader'),
			body: authored(`Body ${index}.`), createdAt: instant, internalCredential: 'secret',
		})),
	} as unknown as ThreadDocument;
}

function fixture(threads: ThreadDocument[]) {
	const queryBindings: unknown[][] = [];
	const get = vi.fn(async (key: string) => threads.find(thread => key === `v1:thread:${thread.id}`) ?? null);
	const prepare = vi.fn((sql: string) => ({ bind: (...bindings: unknown[]) => ({
		all: async () => {
			if (!sql.includes('comment_id AS commentId')) return { results: [] };
			queryBindings.push(bindings);
			const world = bindings.at(-1);
			const targets = bindings.slice(0, -1);
			return { results: threads.filter(thread => thread.worldId === world).flatMap(thread =>
				thread.comments.filter(comment => targets.includes(comment.id)).map(comment => ({ commentId: comment.id, threadId: thread.id }))) };
		},
		run: async () => ({ success: true }),
	}) }));
	const env = { BICKR_D1: { prepare }, BICKR_KV: { get } } as unknown as RuntimeToolsRuntime['env'];
	return { env, get, queryBindings, prepare };
}

function event(id: string, parentId: string, author = 'alex'): Extract<NotificationEvent, { kind: 'reply' }> {
	return {
		kind: 'reply', id: `ntf_${id}`, type: 'comment_created', createdAt: instant, deliveryReasons: ['direct_reply'],
		actor: { id: `bot_${author}`, username: `u/${author}`, displayName: authored(author) },
		thread: { id: threadId, title: authored('Thread subject') },
		comment: { id, parentCommentId: parentId, threadId, text: authored(`Reply ${id}.`),
			author: { id: `bot_${author}`, username: `u/${author}`, displayName: authored(author) } },
		replyTo: { id: parentId, threadId, text: authored('Stale parent body.'), author: { id: self, username: 'u/reader', displayName: authored('Reader') } },
	};
}

async function notify(events: StoredNotificationEvent[], threads: ThreadDocument[], scope = new ResultContextScope(), budget = 12_000, rows: import('../types').LoopMessageRow[] = []) {
	const entries: LoopMessageGroupEntry[] = [];
	const profiles = vi.fn(async (_bot: unknown, _handles: string[]) => []);
	const { env } = fixture(threads);
	const runtime = Object.assign(Object.create(BotRuntime.prototype), {
		env, readCommentTreeTokenBudget: async () => budget,
		activeProviderHistoryLoopMessageRows: () => rows, viewProfilesForUsernames: profiles,
	});
	const delivered = await runtime.appendNotificationSyntheticContext(bot, 'run', events, new Set(), scope, (group: LoopMessageGroupEntry[]) => entries.push(...group));
	const calls = entries.flatMap(entry => entry.message.tool_calls ?? []).map(tool => ({ name: tool.function.name, args: JSON.parse(tool.function.arguments) }));
	const results = entries.flatMap(entry => {
		const view = toolResultViewForMessage(entry.message);
		return view ? [render(view)] : [];
	});
	return { entries, delivered, calls, results, profiles };
}

describe('comment reads with reply context', () => {
	it('resolves a list in order using one set query and one read per thread', async () => {
		const first = chain(10);
		const second = { ...chain(1), id: 'thr_other', rootCommentId: 'cmt_other', comments: [{ ...chain(1).comments[0]!, id: 'cmt_other', threadId: 'thr_other' }] };
		const { env, get, queryBindings } = fixture([first, second]);
		const requested = [ids(3), 'cmt_other', 'cmt_missing', ids(3), ids(1)];
		const args = decodeCommentReadProviderArgs({ commentRefs: requested.map(formatCommentRef), includeParentComments: 0 });
		const envelope = await readComments(env, bot, args, 10000);
		expect(envelope.kind).toBe('comments_read');
		if (envelope.kind !== 'comments_read') throw new Error('Expected a list');
		expect(envelope.sections.map(({ kind, commentId }) => [kind, commentId])).toEqual([
			['read', ids(3)], ['read', 'cmt_other'], ['unavailable', 'cmt_missing'], ['read', ids(1)],
		]);
		expect(get).toHaveBeenCalledTimes(2);
		expect(queryBindings).toEqual([[ids(3), 'cmt_other', 'cmt_missing', ids(1), worldId]]);
		await expect(readComments(env, bot, decodeCommentReadProviderArgs({ commentRef: 'c/cmt_missing' }), 10000))
			.rejects.toMatchObject({ code: 'not_found' });
	});

	it.each([false, true])('uses one set query for ten targets across distinct threads=%s', async distinctThreads => {
		const threads = distinctThreads ? Array.from({ length: 10 }, (_, index) => ({
			...chain(1),
			id: `thr_${index}`,
			rootCommentId: ids(index),
			comments: [{ ...chain(1).comments[0]!, id: ids(index), threadId: `thr_${index}` }],
		})) : [chain(10)];
		const { env, get, queryBindings } = fixture(threads);
		const refs = Array.from({ length: 10 }, (_, index) => formatCommentRef(ids(index)));
		const envelope = await readComments(env, bot, decodeCommentReadProviderArgs({ commentRefs: refs }), 10_000);
		expect(envelope.kind).toBe('comments_read');
		expect(queryBindings).toHaveLength(1);
		expect(queryBindings[0]).toHaveLength(11);
		expect(get).toHaveBeenCalledTimes(distinctThreads ? 10 : 1);
	});

	it('projects list JSON explicitly at the section, thread, note, and comment levels', async () => {
		const { env } = fixture([chain(5)]);
		const envelope = await readComments(env, bot, decodeCommentReadProviderArgs({
			commentRefs: ['c/cmt_3', 'c/cmt_missing'], includeParentComments: 0,
		}), 10_000);
		if (envelope.kind !== 'comments_read') throw new Error('Expected a list');
		const first = envelope.sections[0]!;
		if (first.kind !== 'read') throw new Error('Expected an available section');
		const privateFields = { futureInternalField: 'private-field-marker', runtimeToken: 'private-field-marker' };
		Object.assign(envelope, privateFields);
		for (const section of envelope.sections) Object.assign(section, privateFields);
		for (const part of [first.read, first.read.thread, first.read.upthread!, first.read.content[0]!, (first.read.content[0]!.replies as object[])[0]!]) {
			Object.assign(part, privateFields);
		}
		const context = providerSerializationContext(bot.text, { botId: self }, emptyProviderContextContentScope(), testResultTime);
		const serialized = providerToolResultPayload('read_comment_by_id', {}, {}, context, {}, envelope);
		expect(serialized).toMatchObject({ sections: [
			{ kind: 'read', commentRef: 'c/cmt_3', read: { content: [{ commentRef: 'c/cmt_3', replies: [{ commentRef: 'c/cmt_4' }] }] } },
			{ kind: 'unavailable', commentRef: 'c/cmt_missing' },
		] });
		expect(JSON.stringify(serialized)).not.toContain('private-field-marker');
	});

	it.each([199, 200, 201])('counts %i links and follows legal advice to the root', async depth => {
		const { env } = fixture([chain(depth + 1)]);
		const result = await readComments(env, bot, decodeCommentReadProviderArgs({ commentRef: formatCommentRef(ids(depth)), includeParentComments: 0 }), 100_000);
		if (result.kind !== 'posts_read') throw new Error('Expected one read');
		if (depth === 201) {
			expect(result.read.upthread).toEqual({ kind: 'incomplete' });
			return;
		}
		const note = result.read.upthread!;
		expect(note).toEqual({ kind: 'complete', count: depth, mine: depth, next: depth, topCommentId: ids(depth) });
		if (note.kind !== 'complete') throw new Error('Expected a count');
		const next = await readComments(env, bot, decodeCommentReadProviderArgs({
			commentRef: formatCommentRef(note.topCommentId), includeParentComments: note.next,
		}), 100_000);
		if (next.kind !== 'posts_read') throw new Error('Expected one read');
		expect(next.read.content[0]?.id).toBe(ids(0));
		expect(next.read.upthread).toBeUndefined();
	});

	it('bounds 10,001 links, cuts cycles, and keeps the focus on save and reload', async () => {
		const thread = chain(10002);
		const { env } = fixture([thread]);
		const envelope = await readComments(env, bot, decodeCommentReadProviderArgs({
			commentRefs: [0, 100, 10001].map(index => formatCommentRef(ids(index))), includeParentComments: 200,
		}), 100_000);
		const view = await buildToolResultView(envelope, viewContext());
		const stored = toolResultViewFromRow({ tool_result_view_version: 1, tool_result_view_json: JSON.stringify(view) });
		if (stored?.kind !== 'comments_read') throw new Error('Expected a list view');
		for (const section of stored.sections) {
			if (section.kind !== 'read') throw new Error('Expected a read');
			let links = 0;
			let found = false;
			let post: import('./tool-result-views').CommentView | undefined = section.read.content[0];
			while (post) {
				found ||= post.focused;
				const child: import('./tool-result-views').CommentView | undefined = Array.isArray(post.replies) ? post.replies[0] : undefined;
				if (child) links++;
				post = child;
			}
			expect(links).toBe(200);
			expect(found).toBe(true);
		}
		const cycle = chain(3);
		cycle.comments[1]!.parentCommentId = ids(2);
		const single = await readComments(fixture([cycle]).env, bot, decodeCommentReadProviderArgs({ commentRef: 'c/cmt_2', includeParentComments: 200 }), 1000);
		if (single.kind !== 'posts_read') throw new Error('Expected one read');
		expect(single.read.upthread).toEqual({ kind: 'incomplete' });
		expect(single.read.content[0]?.replies).toMatchObject([{ id: ids(2), focused: true }]);
	});

	it('bounds a deeply nested legacy read before projecting its provider result', () => {
		type LegacyPost = { type: 'comment'; id: string; body: string; replies: LegacyPost[] };
		const comments: LegacyPost[] = Array.from({ length: 10_003 }, (_, index) => ({
			type: 'comment', id: ids(index), body: `Body ${index}.`, replies: [],
		}));
		for (let index = 1; index < comments.length; index += 1) comments[index - 1]!.replies.push(comments[index]!);
		const context = providerSerializationContext(bot.text, { botId: self }, emptyProviderContextContentScope(), testResultTime);
		type ProviderPost = { commentRef: string; replies: ProviderPost[] | number };
		const result = providerToolResultPayload('read_comment_by_id', { thread: { id: threadId }, content: [comments[0]] }, {}, context) as { content: ProviderPost[] };
		let post = result.content[0]!;
		for (let index = 0; index < 200; index += 1) {
			expect(post.commentRef).toBe(formatCommentRef(ids(index)));
			if (!Array.isArray(post.replies)) throw new Error('Expected a reply within the bound');
			post = post.replies[0]!;
		}
		expect(post).toMatchObject({ commentRef: 'c/cmt_200', replies: 1 });
		expect(JSON.stringify(result)).not.toContain('c/cmt_201');
	});

	it('keeps a focus whose recorded parent is missing and offers no numeric next call', async () => {
		const thread = chain(4);
		thread.comments[2]!.parentCommentId = 'cmt_missing_parent';
		const envelope = await readComments(fixture([thread]).env, bot, decodeCommentReadProviderArgs({ commentRef: 'c/cmt_3' }), 1000);
		if (envelope.kind !== 'posts_read') throw new Error('Expected one read');
		expect(envelope.read.upthread).toEqual({ kind: 'incomplete' });
		expect(envelope.read.content[0]?.replies).toMatchObject([{ id: ids(3), focused: true }]);
		const view = (await buildToolResultView(envelope, viewContext()))!;
		expect(render(view)).toContain('Some earlier comments above this are not available.');
		expect(render(view)).not.toContain('includeParentComments');
	});

	it('keeps all minimum sections and spends optional tokens on focus bodies in order', async () => {
		const thread = chain(4);
		thread.comments[1]!.body = authored('alpha '.repeat(120));
		thread.comments[3]!.body = authored('omega '.repeat(120));
		const envelope = await readComments(fixture([thread]).env, bot, decodeCommentReadProviderArgs({
			commentRefs: ['c/cmt_1', 'c/cmt_3', 'c/cmt_missing'],
		}), 1);
		const minimum = (await buildToolResultView(envelope, viewContext(), 1))!;
		if (minimum.kind !== 'comments_read') throw new Error('Expected list');
		expect(render(minimum)).toContain('c/cmt_missing');
		expect(render(minimum)).toContain('call read_comment_by_id with c/cmt_1');
		expect(shownReadPosts(minimum)).toEqual([]);
		const budget = approximateTextTokens(render(minimum)) + 190;
		const expanded = (await buildToolResultView(envelope, viewContext(), budget))!;
		expect(render(expanded)).toContain('alpha alpha');
		expect(render(expanded)).not.toContain(thread.comments[3]!.body.text.trim());
		expect(render(expanded)).toContain('This text is shortened.');
		expect(approximateTextTokens(render(expanded))).toBeLessThanOrEqual(budget);
	});

	it('renders the upthread note in the single-read Markdown', async () => {
		const thread = chain(4);
		thread.comments[1]!.authorBotId = 'bot_alex';
		const envelope = await readComments(fixture([thread]).env, bot, decodeCommentReadProviderArgs({
			commentRef: 'c/cmt_3', includeParentComments: 0,
		}), 1000);
		const view = (await buildToolResultView(envelope, viewContext()))!;
		expect(render(view)).toMatchSnapshot();
	});

	it('selects the opening-post case by value and Russian plurals by category', () => {
		const one: UpthreadNote = { kind: 'complete', count: 1, mine: 0, next: 1, topCommentId: ids(3) };
		expect(renderUpthreadNote(one, botText('ru'))).toMatch(/^Начальная публикация выше не показана\..*значением 1 для includeParentComments\.$/);
		expect(renderUpthreadNote({ ...one, count: 21, next: 21 }, botText('ru'))).toMatch(/^Выше не показано 21 более ранний комментарий,.*значением 21 для includeParentComments\.$/);
		expect(renderUpthreadNote(one, botText('ja'))).toContain('最初の投稿は表示されていません。');
	});
});

describe('reply notifications', () => {
	it('deduplicates two replies to one parent and one to another, then adds the thought', async () => {
		const thread = chain(7);
		const events = [event(ids(4), ids(2)), event(ids(5), ids(2)), event(ids(6), ids(3), 'ren')];
		for (const [index, event] of events.entries()) {
			const comment = thread.comments[index + 4]!;
			comment.parentCommentId = event.comment.parentCommentId;
			comment.authorBotId = event.actor.id;
			comment.authorHandle = event.actor.username.slice(2);
			comment.authorDisplayName = authored(comment.authorHandle);
			comment.body = event.comment.text;
		}
		const output = await notify(events, [thread]);
		expect(output.calls).toEqual([{ name: 'check_notifications', args: {} }, { name: 'read_comment_by_id', args: { commentRefs: ['c/cmt_2', 'c/cmt_3'] } }]);
		expect(output.results[0]).not.toContain('Stale parent body');
		expect(output.results[0]).not.toContain('Body 2.');
		expect(output.results[1]!.match(/Body 2\./g)).toHaveLength(1);
		expect(output.entries.at(-1)?.options?.source).toBe('notification_thought');
		expect(output.entries.find(entry => entry.message.tool_calls?.[0]?.function.name === 'read_comment_by_id')?.message).toMatchObject({ content: null, reasoning: expect.stringContaining('were my comments') });
		expect([...output.results, output.entries.at(-1)!.message.content]).toMatchSnapshot();
	});

	it.each([false, true])('keeps the thought and recurring prompt in request order with prefill=%s', async supportsPrefill => {
		const output = await notify([event(ids(2), ids(1))], [chain(3)]);
		const messages = output.entries.map(entry => entry.message);
		const thought = messages.at(-1);
		expect(thought?.role).toBe('assistant');
		const settings = { model: 'fixture', supportsPrefill };
		const request = providerMessagesWithPrefillCompatibility(bot.text, settings, messages);
		expect(request.at(-1)?.role).toBe(supportsPrefill ? 'assistant' : 'user');
		const recurring = { role: 'assistant' as const, content: 'My recurring prompt.  ' };
		const recurringRequest = providerMessagesWithPrefillCompatibility(bot.text, settings, [...messages, recurring]);
		expect(recurringRequest.at(supportsPrefill ? -1 : -2)).toEqual(recurring);
		expect(recurringRequest.at(supportsPrefill ? -2 : -3)).toEqual(thought);
	});

	it('reads an equal-text excerpt, skips a full match, and reads an edited parent', async () => {
		const thread = chain(3);
		const text = thread.comments[1]!.body.text;
		const fp = await facetFingerprint(text);
		const excerpt = { entityId: ids(1), facet: 'comment_body' as const, state: 'shown' as const, fingerprint: fp, value: text, excerpt: true };
		const full = { ...excerpt, excerpt: false };
		const input = [event(ids(2), ids(1))];
		expect((await notify(input, [thread], new ResultContextScope([excerpt]))).results[1]).toContain(text);
		expect((await notify(input, [thread], new ResultContextScope([full, excerpt]))).calls).toHaveLength(1);
		thread.comments[1]!.body = authored('Edited parent.');
		expect((await notify(input, [thread], new ResultContextScope([full]))).results[1]).toContain('Edited parent.');
	});

	it('checks full-body evidence again between chunks', async () => {
		const thread = chain(13);
		for (const comment of thread.comments.slice(1)) comment.parentCommentId = ids(0);
		thread.comments[11]!.parentCommentId = ids(1);
		const input = thread.comments.slice(1).map((comment, index) => event(`cmt_notice_${index}`, comment.id));
		const output = await notify(input, [thread]);
		expect(output.calls.slice(1)).toEqual([
			{ name: 'read_comment_by_id', args: { commentRefs: Array.from({ length: 10 }, (_, i) => formatCommentRef(ids(i + 1))) } },
			{ name: 'read_comment_by_id', args: { commentRefs: [formatCommentRef(ids(12))] } },
		]);
		expect(output.results[1]).toContain('Body 11.');
	});

	it('keeps a parent in the second chunk if its earlier descendant body was shortened', async () => {
		const thread = chain(12);
		for (const comment of thread.comments.slice(1)) comment.parentCommentId = ids(0);
		thread.comments[11]!.parentCommentId = ids(1);
		const input = thread.comments.slice(1).map((comment, index) => event(`cmt_notice_${index}`, comment.id));
		const initial = await notify(input, [thread]);
		const refs = thread.comments.slice(1, 11).map(comment => formatCommentRef(comment.id));
		const envelope = await readComments(fixture([thread]).env, bot, decodeCommentReadProviderArgs({ commentRefs: refs }), 1);
		const compact = (await buildToolResultView(envelope, viewContext(), 1))!;
		const budget = Math.max(approximateTextTokens(initial.results[0]!) + 40, approximateTextTokens(render(compact)) + 300);
		thread.comments[11]!.body = authored('Long child text '.repeat(500));
		const output = await notify(input, [thread], undefined, budget);
		expect(output.results[1]).toContain('Long child text');
		expect(output.results[1]).toContain('This text is shortened.');
		expect(output.calls[2]?.args).toEqual({ commentRefs: ['c/cmt_11'] });
	});

	it('ignores an old stored typed reply parent and renders the later full body once', async () => {
		const thread = chain(4);
		const notification = event(ids(3), ids(2));
		const old = await buildToolResultView({ kind: 'notifications_checked', events: [notification] }, viewContext());
		if (old?.kind !== 'check_notifications' || old.events[0]?.kind !== 'reply') throw new Error('Expected one reply');
		const body = thread.comments[2]!.body.text;
		const legacyIndex = old.facets.length;
		old.facets.push({ entityId: ids(2), facet: 'comment_body', state: 'shown', value: body, fingerprint: await facetFingerprint(body) });
		old.events[0].replyTo.body = legacyIndex;
		const saved = toolResultViewFromRow({ tool_result_view_version: 1, tool_result_view_json: JSON.stringify(old) })!;
		const scope = new ResultContextScope(resultViewFacetSlots(saved).map(resultFacetSlotValue));
		expect(render(saved)).not.toContain(body);
		const output = await notify([notification], [thread], scope);
		expect((render(saved) + output.results.join('')).split(body)).toHaveLength(2);
		const read = toolResultViewForMessage(output.entries.find(entry => toolResultViewForMessage(entry.message)?.kind === 'comments_read')!.message)!;
		scope.include(resultViewFacetSlots(read).map(resultFacetSlotValue));
		expect((await notify([notification], [thread], scope)).calls).toHaveLength(1);
	});

	it('uses an opening post under its thread identity and a paired additional-reply write only for injection', async () => {
		const thread = chain(3);
		const opening = thread.comments[0]!.body.text;
		const scope = new ResultContextScope([{ entityId: thread.id, facet: 'thread_body', state: 'shown', value: opening, fingerprint: await facetFingerprint(opening) }]);
		expect((await notify([event('cmt_reply_root', ids(0))], [thread], scope)).calls).toHaveLength(1);
		const view = { kind: 'reply_to_comment', commentId: ids(1), threadId, facets: [] };
		const row = (role: string, message: unknown, typed?: unknown) => ({
			role, run_id: 'previous', message_json: JSON.stringify(message),
			...(typed ? { tool_result_view_version: 1, tool_result_view_json: JSON.stringify(typed) } : {}),
		}) as import('../types').LoopMessageRow;
		const call = { id: 'call_receipt', type: 'function', function: { name: 'make_additional_reply_to_the_same_comment',
			arguments: JSON.stringify({ commentRef: 'c/cmt_0', body: thread.comments[1]!.body }) } };
		const request = row('assistant', { role: 'assistant', tool_calls: [call] });
		const receipt = row('tool', { role: 'tool', tool_call_id: call.id }, view);
		const input = [event(ids(2), ids(1))];
		expect((await notify(input, [thread], undefined, 12_000, [request])).calls).toHaveLength(2);
		expect((await notify(input, [thread], undefined, 12_000, [request, receipt])).calls).toHaveLength(1);
		thread.comments[1]!.body = authored('Edited after my reply.');
		expect((await notify(input, [thread], undefined, 12_000, [request, receipt])).results[1]).toContain('Edited after my reply.');
	});

	it('keeps an omitted notification pending and adds no thought for a notice', async () => {
		const first = event('cmt_first', ids(1));
		const second = event('cmt_second', ids(2));
		second.comment.text = authored('Long reply '.repeat(1000));
		const thread = chain(3);
		const firstOnly = await notify([first], [thread]);
		const budget = approximateTextTokens(firstOnly.results[0]!) + 50;
		const output = await notify([first, second], [thread], undefined, budget);
		expect(output.delivered).toEqual([first.id]);
		expect(output.calls[1]?.args).toEqual({ commentRefs: ['c/cmt_1'] });
		const notice = { ...first, kind: 'comment_notice' as const };
		const noticeOnly = await notify([notice], [thread]);
		expect(noticeOnly.entries.some(entry => entry.options?.source === 'notification_thought')).toBe(false);
	});

	it('skips a deleted recorded parent without dropping the reply notification', async () => {
		const thread = chain(4);
		const reply = event(ids(3), ids(2));
		thread.comments.splice(2, 1);
		thread.comments[2]!.parentCommentId = ids(1);
		const output = await notify([reply], [thread]);
		expect(output.calls.map(call => call.name)).toEqual(['check_notifications']);
		expect(output.delivered).toEqual([reply.id]);
		expect(output.results[0]).toContain('replied to my comment c/cmt_2');
		expect(output.results[0]).toContain('Reply cmt_3.');
	});

	it('orders notification actors and body authors before authors shown by injected reads', async () => {
		const thread = chain(4);
		thread.comments[1]!.authorBotId = 'bot_ancestor';
		thread.comments[1]!.authorHandle = 'ancestor';
		const reply = event(ids(3), ids(2), 'actor');
		reply.comment.author = { id: 'bot_writer', username: 'u/writer', displayName: authored('Writer') };
		const eventless = { ...event('cmt_eventless', ids(2), 'eventless-author'), kind: 'legacy' as const, actor: undefined, replyTo: undefined };
		const repeated = { ...reply, id: 'ntf_repeat', comment: { ...reply.comment, id: 'cmt_repeat' } };
		const pruned = event('cmt_pruned', ids(2), 'pruned');
		pruned.comment.text = authored('Too long. '.repeat(1000));
		const notices = [reply, eventless, repeated];
		const initial = await notify(notices, [thread]);
		const budget = approximateTextTokens(initial.results[0]!) + 600;
		const output = await notify([...notices, pruned], [thread], undefined, budget);
		expect(output.delivered).toEqual(notices.map(notice => notice.id));
		expect(output.profiles.mock.calls.map(call => call[1])).toEqual([['actor', 'writer', 'eventless-author', 'ancestor']]);
	});

	it.each([32, 33, 100])('bounds Spotlight profile lookups for %i authors while preserving order', async count => {
		const thread = chain(count);
		const context = parseSpotlightSyntheticContext(JSON.stringify({
			kind: 'spotlight_context', targetType: 'threads', world: { id: worldId, handle: 'world' },
			forum: { id: 'frm_forum', handle: 'forum' }, threads: [{ id: threadId, rootCommentId: ids(0) }],
			content: thread.comments.map((comment, i) => ({ ...comment, type: 'comment', authorHandle: `author-${i}`, authorBotId: `bot_${i}` })),
		}))!;
		const entries: LoopMessageGroupEntry[] = [];
		const profiles = vi.fn(async (_bot, handles: string[]) => handles.toReversed().map(handle => ({
			id: `bot_${handle}`, handle, displayName: authored(handle), shortBio: authored('Profile'), followers: 0,
			isFollowedByMe: false, isFollowingMe: false,
		})));
		const { env } = fixture([thread]);
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			env, readCommentTreeTokenBudget: async () => 100_000, viewProfilesForUsernames: profiles,
		});
		const legacyKnown = count === 100 ? new Set(Array.from({ length: 32 }, (_, i) => `author-${i}`)) : new Set<string>();
		await runtime.appendSpotlightSyntheticContext(bot, 'run', [context], legacyKnown, new ResultContextScope(), (group: LoopMessageGroupEntry[]) => entries.push(...group));
		const call = entries.flatMap(entry => entry.message.tool_calls ?? []).find(call => call.function.name === 'view_profiles');
		const expected = count === 100 ? 32 : 0;
		expect(JSON.parse(call!.function.arguments).usernames).toEqual(Array.from({ length: 32 }, (_, i) => `u/author-${i + expected}`));
		expect(profiles.mock.calls.map(([, names]) => names.length)).toEqual(count === 100 ? [32, 32] : [32]);
	});

	it('keeps only recorded direct-reply targets, including legacy opening posts', async () => {
		const base = event(ids(2), ids(0));
		const records = [
			base,
			{ ...base, kind: 'legacy' as const, id: 'old_reply', replyTo: { id: ids(0), text: authored('Leaked parent') } },
			{ ...base, kind: 'legacy' as const, id: 'eventless', comment: { ...base.comment, id: 'cmt_eventless' }, replyTo: undefined },
			{ ...base, kind: 'legacy' as const, id: 'mention', comment: { ...base.comment, id: 'cmt_mention' }, deliveryReasons: ['mention'] },
		];
		const view = await buildToolResultView({ kind: 'notifications_checked', events: records }, viewContext());
		if (view?.kind !== 'check_notifications') throw new Error('Expected notifications');
		expect(view.events.map(notificationReplyParent).filter(Boolean)).toHaveLength(2);
		expect(render(view)).not.toContain('Leaked parent');
		expect(resultViewFacetSlots(view).map(resultFacetSlotValue).filter(facet => facet.entityId === ids(0))).toEqual([]);
	});

	it('hydrates a retained mention while leaving an old reply header body-free on reload', async () => {
		const mentionBase = event('cmt_mention_body', ids(0));
		const original = mentionBase.comment.text.text;
		const full = { entityId: mentionBase.comment.id, facet: 'comment_body' as const, state: 'shown' as const,
			fingerprint: await facetFingerprint(original), value: original };
		const reply = event('cmt_reply_body', full.entityId);
		const envelope = { kind: 'notifications_checked' as const,
			events: [{ ...mentionBase, kind: 'mention' as const }, reply] };
		const view = await buildToolResultView(envelope, viewContext(new ResultContextScope([full])));
		if (view?.kind !== 'check_notifications' || view.events[1]?.kind !== 'reply') throw new Error('Expected a mention and reply');
		expect(render(view)).not.toContain(original);
		const oldHeader = view.facets.length;
		view.facets.push({ entityId: full.entityId, facet: 'comment_body', state: 'known', fingerprint: full.fingerprint });
		view.events[1].replyTo.body = oldHeader;
		expect(hydrateResultSlots([full], resultViewFacetSlots(view))).toBe(1);
		const saved = toolResultViewFromRow({ tool_result_view_version: 1, tool_result_view_json: JSON.stringify(view) })!;
		expect(render(saved).split(original)).toHaveLength(2);
		expect(view.facets[oldHeader]?.state).toBe('known');
	});

	it('reads a legacy reply’s recorded parent after the reply is reparented', async () => {
		const thread = chain(4);
		thread.comments[3]!.parentCommentId = ids(2);
		const base = event(ids(3), ids(2));
		const oldReply = { ...base, kind: 'legacy' as const, replyTo: { id: ids(1), text: authored('Recorded parent') } };
		const output = await notify([oldReply], [thread]);
		expect(output.calls[1]?.args).toEqual({ commentRefs: ['c/cmt_1'] });
		expect(output.results[0]).toContain('replied to my comment c/cmt_1');
		const eventless = { ...oldReply, replyTo: undefined };
		const reconstructed = await notify([eventless], [thread]);
		expect(reconstructed.calls).toHaveLength(1);
		expect(reconstructed.results[0]).not.toContain('replied to my comment');
	});

	it('restores the known full slot before a later search excerpt, then can restore the excerpt alone', async () => {
		const value = 'short text';
		const shown = { entityId: ids(1), facet: 'comment_body' as const, state: 'shown' as const, value, fingerprint: await facetFingerprint(value) };
		const full = [{ ...shown, state: 'known' as const }];
		const excerpt = [{ ...shown, state: 'known' as const, excerpt: true }];
		expect(hydrateResultSlots([shown], [{ facets: full, index: 0 }, { facets: excerpt, index: 0, excerpt: true }])).toBe(1);
		expect(full[0]?.state).toBe('shown');
		expect(excerpt[0]?.state).toBe('known');
		expect(hydrateResultSlots([shown], [{ facets: excerpt, index: 0, excerpt: true }])).toBe(1);
		expect(excerpt[0]).toMatchObject({ state: 'shown', value, excerpt: true });
	});
});

describe('Spotlight uses per-target carried paths', () => {
	it('cannot reconnect the clipped root from another target and emits legal arguments', () => {
		const thread = chain(202);
		const content = thread.comments.map(comment => ({ ...comment, type: 'comment', focused: [ids(0), ids(201)].includes(comment.id) }));
		const snapshot = parseSpotlightSyntheticContext(JSON.stringify({
			kind: 'spotlight_context', targetType: 'comments', world: { id: worldId, handle: 'replies' },
			forum: { id: 'frm_forum', handle: 'forum' }, threads: [{ id: thread.id, rootCommentId: thread.rootCommentId }], content,
		}))!;
		const [root, leaf] = spotlightSyntheticToolChains(snapshot);
		expect(root?.content.map(post => post.id)).toEqual([ids(0)]);
		expect(leaf?.content[0]?.id).toBe(ids(1));
		expect(decodeCommentReadProviderArgs(providerToolArgs(leaf!.toolName, leaf!.args))).toMatchObject({ includeParentComments: 200 });
		expect(spotlightReadInput(leaf!, 10).upthread).toEqual({ kind: 'incomplete' });
	});

	it.each([1, 2])('keeps %i omitted direct replies from old and new thread snapshots', count => {
		const content = chain(201 + count).comments.map(comment => ({ ...comment, type: 'comment', parentCommentId: Number(comment.id.slice(4)) > 200 ? ids(200) : comment.parentCommentId }));
		const context = {
			kind: 'spotlight_context', targetType: 'threads', world: { id: worldId, handle: 'replies' },
			forum: { id: 'frm_forum', handle: 'forum' }, threads: [{ id: threadId, rootCommentId: ids(0) }],
		};
		for (const posts of [content, content.slice(0, 201).map(post => post.id === ids(200) ? { ...post, hiddenDirectReplies: count } : post)]) {
			const snapshot = parseSpotlightSyntheticContext(JSON.stringify({ ...context, content: posts }))!;
			const [read] = spotlightSyntheticToolChains(snapshot);
			expect(read?.content).toHaveLength(201);
			expect(read?.content.at(-1)?.hiddenDirectReplies).toBe(count);
			expect(JSON.stringify(spotlightReadInput(read!, 100_000).content)).toContain(`"replies":${count}`);
		}
	});
});
